import { EventEmitter } from 'node:events'
import type { Config } from './config.js'
import { WorldState, type Player, type Position } from './state.js'
import { Navigator, DEBUG_YAW } from './navigation.js'
import { RoutePlanner, EYE_HEIGHT, type PreviewRoute, type Target } from './pathfinder.js'
import { WorldError, dimensionId } from './world.js'
import { TrailRecorder, type TrailNode } from './nav-archive.js'
import type { CoarseSource } from './coarse-planner.js'
import type { ContainerWindow, Inventory, TransferStep } from './inventory.js'
import { InventoryActions } from './inventory-actions.js'
import { Cook } from './cooking.js'
import { Breeder } from './breeding.js'
import { Collector } from './collector.js'
import { inventoryPickups, type PickupAction } from './item-collection.js'
import { stackSize } from './inventory.js'
import { Farmer } from './farming.js'
import { WorldConditions } from './world-conditions.js'
import { AutoSleeper } from './sleep.js'
import { applyMetadata, applyPlayerMetadata, byteAngle, type Entity } from './entities.js'

export interface BotClient extends EventEmitter {
  queue(name: string, params: unknown): void
  close(): void
  viewDistance?: number
  entityId?: unknown
}
/** Who asked for a navigation via chat; navigations from the web UI have none. */
export type NavigationOrigin = { player: string; label: string; give?: number; chest?: number; farm?: number; lumberjack?: number; collect?: number; cook?: number; breed?: number }
export type Command = 'connect' | 'disconnect' | 'stop_navigation' | { type: 'navigate'; x: number; z: number; y?: number; origin?: NavigationOrigin }
export type NavigationEnd = (origin: NavigationOrigin | null, status: string, message: string | null) => void
export type ClientFactory = (config: Config) => BotClient
/** One line of the web UI's chat log; `event` lines mark connects and disconnects. */
export type ChatLine = { at: number; kind: 'chat' | 'whisper' | 'bot' | 'event'; name: string; text: string }
const CHAT_LOG_SIZE = 100
const isPosition = (position: Position | undefined): position is Position =>
  Boolean(position) && [position!.x, position!.y, position!.z].every(Number.isFinite)
const finite = (value?: number) => Number.isFinite(value) ? value! : 0
/** Updates the angles a packet carries; missing ones keep their value. */
function turn (entity: Entity, yaw?: number, headYaw?: number, pitch?: number) {
  if (Number.isFinite(yaw)) entity.yaw = yaw!
  if (Number.isFinite(headYaw)) entity.headYaw = headYaw!
  if (Number.isFinite(pitch)) entity.pitch = pitch!
}
const isInventoryWindow = (id: string | number | undefined) => id === 'inventory' || id === 0
const isHotbarSlot = (slot: unknown): slot is number => Number.isInteger(slot) && (slot as number) >= 0 && (slot as number) < 9

/**
 * Whether an outgoing packet swings the bot's arm, like the vanilla client does: starting to break a block
 * (`block_action` with `start_break`), a block or air click (`item_use`), using or hitting an entity
 * (`item_use_on_entity`) and dropping items (an `item_stack_request` with a `drop` action).
 */
export function swingPacket (name: string, params: unknown) {
  const packet = params as Record<string, any> | null
  if (!packet) return false
  if (name === 'player_auth_input') return Array.isArray(packet.block_action) && packet.block_action.some((entry: { action?: unknown }) => entry?.action === 'start_break')
  if (name === 'inventory_transaction') return ['item_use', 'item_use_on_entity'].includes(packet.transaction?.transaction_type)
  if (name === 'item_stack_request') return Array.isArray(packet.requests) && packet.requests.some((request: { actions?: unknown }) =>
    Array.isArray(request?.actions) && request.actions.some((action: { type_id?: unknown }) => action?.type_id === 'drop'))
  return false
}
type DropJob = { name: string; count: number; toward?: Position; resolve: (dropped: number) => void; reject: (error: Error) => void }
type DropWindow = { job: DropJob; phase: 'opening' | 'ready' | 'waiting' | 'closing'; since: number; windowId: string | number | null; windowType: unknown }
/** Why a chest visit ended: the transfer is complete, the source ran out, the target is full, or something interrupted it. */
export type ChestStop = 'done' | 'source_empty' | 'target_full' | 'not_opened' | 'rejected' | 'timeout' | 'closed' | 'cancelled'
export type ChestResult = { opened: boolean; size: number; moved: number; stop: ChestStop }
/** Decides the next move while the chest is open; called again after every confirmed move. */
export type ChestPlanner = (inventory: Inventory, window: ContainerWindow, moved: number) => TransferStep
type ChestJob = {
  chest: Position; next: ChestPlanner; phase: 'click' | 'opening' | 'content' | 'move' | 'waiting' | 'closing' | 'closed'
  since: number; windowId: number | string | null; windowType: unknown; size: number; moved: number; stop: ChestStop | null; cancelled: boolean
  resolve: (result: ChestResult) => void; reject: (error: Error) => void
}
// The server answers a chest click within this time once an input tick followed; content and close answers come at once.
const CHEST_OPEN_MS = 2000
const CHEST_CONTENT_MS = 1000
const CHEST_CLOSE_MS = 1000
// On open the server resends the bot's inventory with new stack IDs right after the chest content; wait for it before the first move.
const CHEST_SETTLE_MS = 100
const chestLog = (message: string) => console.log('[chest] ' + message)

export class BotController {
  readonly state: WorldState
  /** The farming mode; it lives with the bot so the web UI can switch it without chat commands. */
  readonly farm: Farmer
  readonly lumberjack: Farmer
  readonly inventoryActions: InventoryActions
  readonly collector: Collector
  readonly cook: Cook
  readonly breeder: Breeder
  readonly conditions = new WorldConditions()
  readonly sleep: AutoSleeper
  private suspendedRun: { target: Target; origin: NavigationOrigin | null; session: number } | null = null
  private deferredChest: Array<{ run: () => void; reject: (error: Error) => void }> = []
  private navigator: Navigator
  private commands: Command[] = []
  private client: BotClient | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private wanted = false
  private attempts = 0
  private retryAt = 0
  private connectDeadline = 0
  private stopped = false
  private publishAt = 0
  private previewJob: { step: () => void; cancel: () => void } | null = null
  private runActive = false
  private runOrigin: NavigationOrigin | null = null
  private serverWorld: string | null = null
  private chatLines: ChatLine[] = []
  private chatLogRevision = 0
  private drops: DropJob[] = []
  private dropWindow: DropWindow | null = null
  private chestJob: ChestJob | null = null
  /** Called for every chat or whisper line from another player. */
  onChat: (sender: string, message: string) => void = () => {}
  /** Called once when a navigation run ends: arrived, failed, stopped, replaced or lost with the connection. */
  onNavigationEnd: NavigationEnd = () => {}
  /** Called for every step between two neighbouring standable positions the bot walked (the persistent trail). */
  onTrail: ((dimension: number, from: TrailNode, to: TrailNode) => void) | null = null
  private trail = new TrailRecorder()
  /** Persistent navigation knowledge for targets outside the loaded chunks; null limits navigation to loaded chunks. */
  coarseSource: CoarseSource | null = null
  /** Arm swings the bot has sent so far (break, click, entity use, drop); the 3D viewer animates each increase. */
  swings = 0

  get username () { return this.config.username }

  constructor (
    private config: Config,
    private createClient: ClientFactory,
    private publish: () => void = () => {},
    private now: () => number = Date.now
  ) {
    this.state = new WorldState(config.radius, config.version); this.state.openDoors = config.openDoors !== false
    this.navigator = new Navigator(this.state, () => this.coarseSource)
    this.inventoryActions = new InventoryActions(this, config.radius * 16)
    // Getters, because tests replace state and navigator after construction.
    const bot = this
    this.farm = new Farmer({
      get state () { return bot.state }, get navigator () { return bot.navigator }, reach: config.radius * 16,
      now: () => this.now(),
      enqueue: command => this.enqueue(command),
      activate: () => { this.sleep?.manualWork(); this.lumberjack?.off('Farming gestartet'); this.collector.off('Farming gestartet'); this.cook.off('Farming gestartet'); this.breeder?.off('Farming gestartet') },
      entityId: () => this.client?.entityId,
      useChest: (chest, next) => this.useChest(chest, next),
      cancelChest: () => this.cancelChest(),
      stopNavigation: () => {
        if (!this.runActive || this.runOrigin?.farm === undefined) return
        this.navigator.stop()
        this.settleNavigation()
      },
      publish: () => { this.publishAt = 0 }
    })
    this.lumberjack = new Farmer({
      get state () { return bot.state }, get navigator () { return bot.navigator }, reach: config.radius * 16,
      now: () => this.now(),
      enqueue: command => this.enqueue(command),
      activate: () => { this.sleep?.manualWork(); this.farm.off('Holzfäller gestartet'); this.collector.off('Holzfäller gestartet'); this.cook.off('Holzfäller gestartet'); this.breeder?.off('Holzfäller gestartet') },
      entityId: () => this.client?.entityId,
      useChest: (chest, next) => this.useChest(chest, next),
      cancelChest: () => this.cancelChest(),
      stopNavigation: () => {
        this.commands = this.commands.filter(command => typeof command !== 'object' || command.origin?.lumberjack === undefined)
        if (!this.runActive || this.runOrigin?.lumberjack === undefined) return
        this.navigator.stop()
        this.settleNavigation()
      },
      publish: () => { this.publishAt = 0 }
    }, 'lumberjack')
    this.collector = new Collector({
      get state () { return bot.state }, get navigator () { return bot.navigator }, reach: config.radius * 16,
      now: () => this.now(), enqueue: command => this.enqueue(command),
      activate: () => { this.sleep?.manualWork(); this.farm.off('Collector gestartet'); this.lumberjack.off('Collector gestartet'); this.cook.off('Collector gestartet'); this.breeder?.off('Collector gestartet'); this.cancelChest() },
      stopNavigation: () => {
        this.commands = this.commands.filter(command => typeof command !== 'object' || command.origin?.collect === undefined)
        if (!this.runActive || this.runOrigin?.collect === undefined) return
        this.navigator.stop(); this.settleNavigation()
      },
      publish: () => { this.publishAt = 0 }
    })
    this.cook = new Cook({
      get state () { return bot.state }, get navigator () { return bot.navigator }, reach: config.radius * 16,
      now: () => this.now(), entityId: () => this.client?.entityId, enqueue: command => this.enqueue(command),
      activate: () => { this.sleep?.manualWork(); this.farm.off('Koch gestartet'); this.lumberjack.off('Koch gestartet'); this.collector.off('Koch gestartet'); this.breeder?.off('Koch gestartet'); this.cancelChest() },
      stopNavigation: () => {
        this.commands = this.commands.filter(command => typeof command !== 'object' || command.origin?.cook === undefined)
        if (!this.runActive || this.runOrigin?.cook === undefined) return
        this.navigator.stop(); this.settleNavigation()
      },
      publish: () => { this.publishAt = 0 }
    })
    this.breeder = new Breeder({
      get state () { return bot.state }, get navigator () { return bot.navigator }, reach: config.radius * 16,
      busy: () => this.sleep?.active || this.inventoryActions.status().busy || this.farm.inventoryBusy || this.lumberjack.inventoryBusy || this.cook.inventoryBusy || this.chestBusy || this.dropWindow !== null,
      now: () => this.now(), entityId: () => this.client?.entityId, enqueue: command => this.enqueue(command),
      activate: () => { this.sleep?.manualWork(); this.farm.off('Züchter gestartet'); this.lumberjack.off('Züchter gestartet'); this.collector.off('Züchter gestartet'); this.cook.off('Züchter gestartet'); this.cancelChest() },
      useChest: (chest, next) => this.useChest(chest, next), cancelChest: () => this.cancelChest(),
      stopNavigation: () => {
        this.commands = this.commands.filter(command => typeof command !== 'object' || command.origin?.breed === undefined)
        if (!this.runActive || this.runOrigin?.breed === undefined) return
        this.navigator.stop(); this.navigator.restrictTo(); this.settleNavigation()
      },
      publish: () => { this.publishAt = 0 }
    })
    this.sleep = new AutoSleeper({
      get state () { return bot.state }, get navigator () { return bot.navigator }, conditions: this.conditions,
      now: () => this.now(), send: (name, params) => this.client?.queue(name, params), entityId: () => this.client?.entityId,
      pause: () => {
        this.previewJob?.cancel()
        this.suspendedRun = this.runActive && this.state.navigation.target ? { target: { ...this.state.navigation.target }, origin: this.runOrigin, session: this.state.worldSession } : null
        this.runActive = false
        this.navigator.stop()
        this.navigator.restrictTo()
        this.farm.suspendForSleep(true); this.lumberjack.suspendForSleep(true); this.collector.suspendForSleep(true); this.cook.suspendForSleep(true); this.breeder.suspendForSleep(true)
      },
      resume: discard => {
        this.farm.suspendForSleep(false); this.lumberjack.suspendForSleep(false); this.collector.suspendForSleep(false); this.cook.suspendForSleep(false); this.breeder.suspendForSleep(false)
        const run = this.suspendedRun; this.suspendedRun = null
        if (discard || !run || this.state.status !== 'spawned' || run.session !== this.state.worldSession) return
        if (run.origin?.breed !== undefined && !this.breeder.acceptsNavigation(run.origin.breed)) return
        this.navigator.restrictTo(run.origin?.breed !== undefined ? p => this.breeder.allows(p) : undefined)
        if (run.origin?.lumberjack !== undefined && !this.lumberjack.acceptsNavigation(run.origin.lumberjack)) return
        if (run.origin?.farm !== undefined && !this.farm.acceptsNavigation(run.origin.farm)) return
        if (run.origin?.cook !== undefined && !this.cook.acceptsNavigation(run.origin.cook)) return
        if (run.origin?.collect !== undefined && !this.collector.acceptsNavigation(run.origin.collect)) return
        this.navigator.start({ ...run.target, ...((run.origin?.breed !== undefined || run.origin?.farm !== undefined || run.origin?.lumberjack !== undefined || (run.origin?.cook !== undefined && this.cook.exactNavigation(run.origin.cook))) && run.target.y !== undefined ? { exactY: true } : {}) }, this.now())
        this.runActive = true; this.runOrigin = run.origin
      },
      busy: () => this.chestBusy || this.farm.inventoryBusy || this.lumberjack.inventoryBusy || this.cook.inventoryBusy || this.breeder.inventoryBusy || this.dropWindow !== null
    })
  }

  enqueue (command: Command) {
    if (this.stopped) return false
    if (typeof command === 'object' && (!command || command.type !== 'navigate' || ![command.x, command.z].every(n => Number.isInteger(n) && Math.abs(n) <= 30000000) ||
      (command.y !== undefined && (!Number.isFinite(command.y) || Math.abs(command.y) > 30000000)) ||
      (command.origin !== undefined && (typeof command.origin?.player !== 'string' || typeof command.origin.label !== 'string')))) return false
    if (command === 'stop_navigation') {
      this.commands = this.commands.filter(command => typeof command === 'string' && command !== 'stop_navigation')
      this.commands.unshift(command)
      return true
    }
    if (this.commands.length >= 32) return false
    if (typeof command === 'object' && command.origin?.farm === undefined && command.origin?.lumberjack === undefined && command.origin?.collect === undefined && command.origin?.cook === undefined && command.origin?.breed === undefined) this.sleep.manualWork()
    this.commands.push(command)
    return true
  }

  start () {
    if (this.stopped || this.timer) return
    this.timer = setInterval(() => this.step(), 50)
  }

  step () {
    if (this.stopped) return
    this.state.flushSurfaceChanges()
    this.state.tick++
    for (const command of this.commands.splice(0)) {
      if (typeof command === 'object') {
        if (this.sleep.active) { this.commands.push(command); continue }
        if (command.origin?.breed !== undefined && !this.breeder.acceptsNavigation(command.origin.breed)) continue
        if (command.origin?.cook !== undefined && !this.cook.acceptsNavigation(command.origin.cook)) continue
        if (command.origin?.collect !== undefined && !this.collector.acceptsNavigation(command.origin.collect)) continue
        if (command.origin?.lumberjack !== undefined && !this.lumberjack.acceptsNavigation(command.origin.lumberjack)) continue
        if (command.origin?.farm !== undefined && !this.farm.acceptsNavigation(command.origin.farm)) continue
        this.previewJob?.cancel()
        // A target from the web UI ends farming; the farmer's own targets keep it running.
        if (!command.origin) { this.farm.off('UI-Navigation'); this.lumberjack.off('UI-Navigation'); this.collector.off('UI-Navigation'); this.cook.off('UI-Navigation'); this.breeder.off('UI-Navigation') }
        if (command.origin?.chest === undefined) this.inventoryActions.cancel()
        this.cancelChest()
        // A new target replaces the running one; report that run as stopped first.
        if (this.runActive) { this.runActive = false; this.endRun(this.runOrigin, 'stopped', 'Neues Ziel gesetzt.') }
        this.navigator.restrictTo(command.origin?.breed !== undefined ? p => this.breeder.allows(p) : undefined)
        this.navigator.start({ x: command.x, z: command.z, ...(command.y !== undefined ? { y: command.y, ...((command.origin?.breed !== undefined || command.origin?.farm !== undefined || command.origin?.lumberjack !== undefined || (command.origin?.cook !== undefined && this.cook.exactNavigation(command.origin.cook))) ? { exactY: true } : {}) } : {}) }, this.now())
        this.runActive = true; this.runOrigin = command.origin ? { ...command.origin } : null
        this.settleNavigation()
      } else if (command === 'stop_navigation') {
        this.inventoryActions.cancel()
        this.farm.off('Stopp')
        this.lumberjack.off('Stopp')
        this.collector.off('Stopp')
        this.cook.off('Stopp')
        this.breeder.off('Stopp')
        this.cancelChest()
        this.suspendedRun = null
        this.sleep.stop()
        for (const job of this.drops.splice(0)) job.reject(new Error('Gestoppt.'))
        if (this.dropWindow && ['opening', 'ready'].includes(this.dropWindow.phase)) {
          this.dropWindow.phase = 'closing'; this.dropWindow.job.reject(new Error('Gestoppt.'))
        }
        for (const job of this.deferredChest.splice(0)) job.reject(new Error('Gestoppt.'))
        this.navigator.stop()
        this.settleNavigation()
      } else if (command === 'disconnect') {
        this.wanted = false
        this.closeClient()
        this.state.status = 'disconnected'
      } else if (!this.wanted) {
        this.wanted = true
        this.attempts = 0
        this.retryAt = 0
        this.state.lastError = null
      }
    }
    if (this.client && this.state.status === 'connecting' && this.now() >= this.connectDeadline) {
      this.failed('Login/spawn timeout (30 s)')
    }
    if (this.wanted && !this.client && this.now() >= this.retryAt) this.connect()
    if (this.client && this.state.status === 'spawned') {
      const send = (name: string, params: unknown) => this.client?.queue(name, params)
      try {
        this.state.requestSubchunks(send, this.now())
        this.sleep.step()
        if (!this.sleep.active) {
          if (!this.chestBusy && !this.dropWindow) this.deferredChest.shift()?.run()
          if (this.drops.some(job => !job.toward)) this.stopInventoryNavigation()
          this.breeder.prepare()
          this.navigator.step(send, this.now())
          this.stepDrops(send)
          this.stepChest(send)
          this.farm.step(send); this.lumberjack.step(send)
          this.collector.step(send)
          this.cook.step(send)
          this.breeder.step(send)
        } else if (this.sleep.preparing) {
          // Finish an already sent chest transfer before changing position; no new jobs start here.
          this.stepChest(send); this.farm.step(send); this.lumberjack.step(send); this.cook.step(send); this.breeder.step(send)
        }
        this.state.inventory.expire(this.now())
        this.recordTrail()
      }
      catch (error) { this.failed(error instanceof Error ? error.message : String(error)) }
      this.settleNavigation()
    }
    if (this.now() >= this.publishAt) {
      this.publishAt = this.now() + 1000
      this.publish()
    }
    this.previewJob?.step()
  }

  previewRoute (target: Target, signal?: AbortSignal): Promise<PreviewRoute> {
    this.previewJob?.cancel()
    if (this.stopped || this.state.status !== 'spawned' || !this.state.position) return Promise.reject(new WorldError('Bot must be spawned before preview', 409))
    if (['planning', 'moving'].includes(this.state.navigation.status)) return Promise.reject(new WorldError('Stop navigation before previewing another target', 409))
    if (signal?.aborted) return Promise.reject(new WorldError('Preview cancelled', 499))
    const origin = { ...this.state.position }; const session = this.state.worldSession
    let planner: RoutePlanner
    try { planner = new RoutePlanner(this.state, origin, target) }
    catch (error) { return Promise.reject(new WorldError(error instanceof Error ? error.message : String(error), 409)) }
    const deadline = this.now() + 15000
    return new Promise((resolve, reject) => {
      const finish = (error?: WorldError, result?: PreviewRoute) => {
        signal?.removeEventListener('abort', job.cancel)
        if (this.previewJob === job) this.previewJob = null
        if (error) reject(error); else resolve(result!)
      }
      const job = {
        cancel: () => finish(new WorldError('Preview cancelled; repeat selection', 409)),
        step: () => {
          const p = this.state.position
          const floating = p && this.state.terrain.canFloatAt(p.x, p.z, p.y - EYE_HEIGHT) && this.state.terrain.canFloatAt(origin.x, origin.z, origin.y - EYE_HEIGHT)
          if (this.state.status !== 'spawned' || session !== this.state.worldSession || !p || Math.hypot(p.x-origin.x, p.z-origin.z) > .001 || Math.abs(p.y-origin.y) > (floating ? .5 : .001)) return job.cancel()
          if (this.now() >= deadline) return finish(new WorldError('Preview timed out (15 s)', 409))
          try {
            const path = planner.step()
            if (path?.some(p => !this.state.terrain.canNavigateAt(p.x, p.z, p.y))) throw new Error('World changed; repeat selection')
            if (path) finish(undefined, {target:{...target}, origin, path, session, revision:this.state.worldRevision})
          } catch (error) { finish(new WorldError(error instanceof Error ? error.message : String(error), 409)) }
        }
      }
      this.previewJob = job
      signal?.addEventListener('abort', job.cancel, {once:true})
    })
  }

  private connect () {
    this.conditions.reset()
    this.state.resetWorld()
    this.state.status = 'connecting'
    this.connectDeadline = this.now() + 30000
    try {
      const client = this.createClient(this.config)
      this.client = client
      client.viewDistance = this.config.radius
      const active = () => this.client === client
      // Held slot and arm swings for the viewer's hand come from what the bot sends, so no job has to report them.
      const queue = client.queue.bind(client)
      client.queue = (name, params) => {
        if (active()) this.observeOutgoing(name, params)
        queue(name, params)
      }
      let initialSpawnPending = true
      let loadingFinished = false
      let selfUniqueId: string | null = null
      const finishLoading = () => {
        if (!loadingFinished && !initialSpawnPending && this.state.status === 'spawned') {
          loadingFinished = true
          client.queue('serverbound_loading_screen', { type: 1, loading_screen_id: undefined })
          client.queue('serverbound_loading_screen', { type: 2, loading_screen_id: undefined })
        }
      }
      client.on('error', (error: Error) => { if (active()) this.failed(error.message) })
      client.on('kick', (packet: { message?: string }) => { if (active()) this.failed(packet.message || 'Server kick') })
      client.on('close', () => { if (active()) this.failed('Connection closed') })
      client.on('start_game', (packet: { entity_id?: bigint | string; player_position: Position; rotation?: { x: number; z: number }; dimension: number | string; level_id?: string; world_name?: string; block_network_ids_are_hashes?: boolean; current_tick?: bigint }) => {
        if (!active()) return
        const world = packet.level_id || packet.world_name
        if (typeof world === 'string' && world) {
          if (this.serverWorld !== null && this.serverWorld !== world) this.lumberjack.off('Serverwelt gewechselt')
          this.serverWorld = world
        }
        this.conditions.start(packet as { rain_level?: number; lightning_level?: number })
        if (packet.entity_id !== undefined) selfUniqueId = String(packet.entity_id)
        if (typeof packet.block_network_ids_are_hashes === 'boolean') this.state.beginWorld(packet.dimension, packet.block_network_ids_are_hashes)
        if (typeof packet.current_tick === 'bigint') this.navigator.synchroniseTick(packet.current_tick)
        this.updatePosition(packet.player_position)
        if (Number.isFinite(packet.rotation?.x)) this.state.pitch = packet.rotation!.x
        if (Number.isFinite(packet.rotation?.z)) this.state.yaw = packet.rotation!.z
        this.state.dimension = packet.dimension
      })
      client.on('set_time', packet => { if (active()) this.conditions.legacyTime(packet.time, this.now()) })
      client.on('sync_world_clocks', packet => { if (active()) this.conditions.clocks(packet, this.now()) })
      client.on('level_event', packet => { if (active()) this.conditions.weather(packet.event) })
      client.on('set_entity_data', packet => {
        if (!active() || !Array.isArray(packet.metadata)) return
        this.conditions.metadata(String(packet.runtime_entity_id), String(client.entityId), packet.metadata)
        if (String(packet.runtime_entity_id) === String(client.entityId)) {
          for (const entry of packet.metadata) if (entry.key === 'air' && typeof entry.value === 'number' && Number.isFinite(entry.value)) this.state.airSupply = entry.value
        }
        const entity = this.state.entities.get(String(packet.runtime_entity_id))
        if (entity) applyMetadata(entity, packet.metadata)
        const player = this.state.players.get(String(packet.runtime_entity_id))
        if (player) applyPlayerMetadata(player, packet.metadata)
      })
      client.on('text', packet => { if (active()) this.conditions.notice(packet, this.config.username, this.now()) })
      client.on('container_open', packet => {
        if (DEBUG_YAW) console.log(`[nav] yaw marker container_open ${packet.window_type}`)
        if (active()) this.sleep.opened(packet)
      })
      client.on('container_close', packet => {
        if (DEBUG_YAW) console.log('[nav] yaw marker container_close')
        if (active()) this.sleep.closed(packet.window_id)
      })
      client.on('add_player', packet => {
        if (active() && String(packet.runtime_id) !== String(client.entityId)) this.conditions.player(String(packet.runtime_id), packet.username, packet.metadata ?? [])
      })
      client.on('level_chunk', packet => { if (active()) this.state.receiveColumn(packet) })
      client.on('block_entity_data', packet => { if (active()) this.state.receiveBlockEntity(packet) })
      client.on('subchunk', packet => { if (active()) this.state.receiveSubchunks(packet) })
      client.on('update_block', packet => { if (active()) this.state.updateBlock(packet.position, packet.block_runtime_id, packet.layer) })
      client.on('update_subchunk_blocks', packet => {
        if (!active()) return
        for (const block of packet.blocks) this.state.updateBlock(block.position, block.runtime_id, 0)
        for (const block of packet.extra) this.state.updateBlock(block.position, block.runtime_id, 1)
      })
      client.on('spawn', () => {
        if (!active() || !this.wanted) return
        this.state.status = 'spawned'
        this.state.lastError = null
        this.attempts = 0
        client.queue('request_chunk_radius', { chunk_radius: this.config.radius, max_radius: this.config.radius })
        finishLoading()
        this.logChat('event', '', 'Verbunden')
        this.publish()
      })
      client.on('respawn', (packet: { state: number; position: Position }) => {
        // BDS uses respawn 0/1 during initial login too; state 1 supplies the final position.
        if (!active() || !initialSpawnPending || packet.state !== 1) return
        initialSpawnPending = false
        this.updatePosition(packet.position)
        this.navigator.acknowledgeTeleport()
        client.queue('respawn', { position: packet.position, state: 2, runtime_entity_id: client.entityId })
        finishLoading()
      })
      client.on('move_player', (packet: { runtime_id: bigint | string; position: Position; yaw?: number; pitch?: number; mode?: string | number }) => {
        if (!active()) return
        if (String(packet.runtime_id) === String(client.entityId)) {
          if (DEBUG_YAW) console.log(`[nav] yaw server move_player ${packet.yaw} pitch ${packet.pitch} mode ${packet.mode}`)
          this.updatePosition(packet.position)
          if (Number.isFinite(packet.yaw)) this.state.yaw = packet.yaw!
          if (Number.isFinite(packet.pitch)) this.state.pitch = packet.pitch!
          if (packet.mode === 'teleport' || packet.mode === 'reset' || packet.mode === 1 || packet.mode === 2) this.navigator.acknowledgeTeleport()
        } else this.movePlayer(packet.runtime_id, packet.position, packet.yaw, packet.pitch)
      })
      client.on('add_player', (packet: { runtime_id: bigint | string; unique_id?: bigint | string; uuid?: string; username: string; position: Position; yaw?: number; pitch?: number; metadata?: { key: string; value: unknown }[] }) => {
        const id = String(packet.runtime_id)
        if (active() && id !== String(client.entityId) && isPosition(packet.position)) {
          const player: Player = { name: String(packet.username ?? ''), position: { ...packet.position }, uniqueId: String(packet.unique_id ?? id), uuid: String(packet.uuid ?? '') }
          applyPlayerMetadata(player, packet.metadata ?? [])
          this.state.players.set(id, player)
          this.movePlayer(id, packet.position, packet.yaw, packet.pitch)
        }
      })
      // Mobs, vehicles and other entities; players and dropped items have their own packets.
      client.on('add_entity', (packet: { unique_id: bigint | string; runtime_id: bigint | string; entity_type: string; position: Position; yaw?: number; head_yaw?: number;
        pitch?: number; attributes?: { name?: string; current?: number }[]; metadata?: { key: string; value: unknown }[] }) => {
        if (!active() || !isPosition(packet.position)) return
        const entity: Entity = { uniqueId: String(packet.unique_id), type: String(packet.entity_type ?? '').replace(/^minecraft:/, ''), position: { ...packet.position },
          yaw: finite(packet.yaw), headYaw: finite(packet.head_yaw ?? packet.yaw), pitch: finite(packet.pitch),
          living: !!packet.attributes?.some(attribute => attribute.name === 'minecraft:health'), name: '', flags: new Set() }
        const health = packet.attributes?.find(attribute => attribute.name === 'minecraft:health')?.current
        if (Number.isFinite(health)) entity.health = health
        applyMetadata(entity, packet.metadata ?? [])
        this.state.entities.set(String(packet.runtime_id), entity)
      })
      // Delta packets carry only the changed absolute coordinates. Rotations are raw bytes (256 per turn):
      // rot_x is pitch, rot_y (body) yaw and rot_z head yaw.
      client.on('move_entity_delta', (packet: { runtime_entity_id: bigint | string; x?: number; y?: number; z?: number; rot_x?: number; rot_y?: number; rot_z?: number }) => {
        const id = String(packet.runtime_entity_id)
        const entity = active() ? this.state.players.get(id) ?? this.state.items.get(id) ?? this.state.entities.get(id) : undefined
        if (!entity) return
        const position = {
          x: Number.isFinite(packet.x) ? packet.x! : entity.position.x,
          y: Number.isFinite(packet.y) ? packet.y! : entity.position.y,
          z: Number.isFinite(packet.z) ? packet.z! : entity.position.z
        }
        const angle = (value?: number) => Number.isFinite(value) ? byteAngle(value!) : undefined
        if (this.state.players.has(id)) { this.movePlayer(packet.runtime_entity_id, position, angle(packet.rot_y), angle(packet.rot_x)); return }
        entity.position = position
        const mob = this.state.entities.get(id)
        if (mob) turn(mob, angle(packet.rot_y), angle(packet.rot_z), angle(packet.rot_x))
      })
      // Absolute moves carry byterot angles, which bedrock-protocol already converts to degrees.
      client.on('move_entity', (packet: { runtime_entity_id: bigint | string; position: Position; rotation?: { yaw?: number; pitch?: number; head_yaw?: number } }) => {
        if (!active() || !isPosition(packet.position)) return
        const id = String(packet.runtime_entity_id)
        const entity = this.state.players.get(id) ?? this.state.items.get(id) ?? this.state.entities.get(id)
        if (entity) entity.position = { ...packet.position }
        const mob = this.state.entities.get(id)
        if (mob) turn(mob, packet.rotation?.yaw, packet.rotation?.head_yaw, packet.rotation?.pitch)
      })
      // Dropped items (e.g. from harvesting) until someone picks them up or they despawn; the farmer walks onto them.
      client.on('add_item_entity', (packet: { runtime_entity_id: bigint | string; entity_id_self?: bigint | string; item?: { network_id?: number; count?: number }; position: Position }) => {
        if (!active() || !isPosition(packet.position)) return
        const id = String(packet.runtime_entity_id)
        this.state.items.set(id, { uniqueId: String(packet.entity_id_self ?? id), name: this.state.inventory.itemName(packet.item?.network_id ?? 0),
          count: packet.item?.count ?? 0, position: { ...packet.position } })
      })
      client.on('take_item_entity', (packet: { runtime_entity_id: bigint | string; target?: bigint | string | number }) => {
        if (!active()) return
        const id = String(packet.runtime_entity_id)
        const item = this.state.items.get(id)
        if (item && packet.target !== undefined && String(packet.target) === String(client.entityId)) { this.collector.pickedUp(item); this.cook.pickedUp(item) }
        this.state.items.delete(id)
      })
      // remove_entity carries the unique entity ID, which differs from the runtime ID on BDS.
      client.on('remove_entity', (packet: { entity_id_self: bigint | string }) => {
        if (!active()) return
        const uniqueId = String(packet.entity_id_self)
        for (const [id, player] of this.state.players) if (player.uniqueId === uniqueId) { this.conditions.remove(id); this.state.players.delete(id) }
        for (const [id, item] of this.state.items) if (item.uniqueId === uniqueId) this.state.items.delete(id)
        for (const [id, entity] of this.state.entities) if (entity.uniqueId === uniqueId) this.state.entities.delete(id)
      })
      // player_list names every player on the server; each record carries its own add/remove type.
      // The bot itself is recognised by unique ID or name.
      client.on('player_list', (packet: { records?: { type?: string; uuid?: string; entity_unique_id?: bigint | string; username?: string }[] }) => {
        if (!active() || !Array.isArray(packet.records)) return
        for (const record of packet.records) {
          if (!record.uuid) continue
          const uuid = String(record.uuid)
          if (record.type === 'add') {
            if (String(record.entity_unique_id) === selfUniqueId || record.username === this.config.username) continue
            this.state.roster.set(uuid, String(record.username ?? ''))
          } else if (record.type === 'remove') {
            const name = this.state.roster.get(uuid)
            if (name) this.conditions.offline(name)
            this.state.roster.delete(uuid)
            for (const [id, player] of this.state.players) if (player.uuid === uuid) { this.conditions.remove(id); this.state.players.delete(id) }
          }
        }
      })
      // Only player-authored lines; the bot's own echo, system and translated messages are ignored.
      client.on('text', (packet: { type?: string; source_name?: string; message?: string }) => {
        if (!active() || (packet.type !== 'chat' && packet.type !== 'whisper')) return
        // Servers append formatting codes such as §r to sender names, also to the echo of the bot's own lines.
        const sender = String(packet.source_name ?? '').replace(/§./g, '').trim()
        if (sender && sender !== this.config.username && typeof packet.message === 'string') {
          this.logChat(packet.type, sender, packet.message)
          this.onChat(sender, packet.message)
        }
      })
      // Item names arrive once per login; the inventory (window 0) arrives complete after spawning and slot by slot afterwards.
      client.on('item_registry', (packet: { itemstates?: unknown }) => { if (active()) this.state.inventory.setRegistry(packet.itemstates) })
      // The server may change the held slot itself (e.g. after a pick-block); the bot's own choice comes from mob_equipment.
      client.on('player_hotbar', (packet: { selected_slot?: number; window_id?: string | number; select_slot?: boolean }) => {
        if (active() && packet.select_slot !== false && isInventoryWindow(packet.window_id) && isHotbarSlot(packet.selected_slot)) this.state.inventory.selected = packet.selected_slot
      })
      client.on('inventory_content', (packet: { window_id?: string | number; input?: unknown }) => {
        if (active() && isInventoryWindow(packet.window_id)) { this.state.inventory.setContent(packet.input); this.publishAt = 0 }
        // The opened chest's slots come with the window ID from container_open (54 for a double chest).
        const job = this.chestJob
        if (active() && job?.phase === 'content' && packet.window_id === job.windowId) {
          job.size = this.state.inventory.openWindow(job.windowId, job.windowType, packet.input).slots.length
          job.phase = 'move'; job.since = this.now()
        }
      })
      client.on('container_open', (packet: { window_id?: string | number; window_type?: unknown; coordinates?: Position }) => {
        if (active() && packet.window_id !== undefined) {
          const drop = this.dropWindow
          if (drop && (packet.window_type === 'inventory' || packet.window_type === -1)) {
            drop.windowId = packet.window_id; drop.windowType = packet.window_type
            if (drop.phase === 'opening') drop.phase = 'ready'
          } else { this.farm.inventoryOpened(packet.window_id, packet.window_type); this.lumberjack.inventoryOpened(packet.window_id, packet.window_type); this.cook.inventoryOpened(packet.window_id, packet.window_type); this.breeder.inventoryOpened(packet.window_id, packet.window_type) }
        }
        const job = this.chestJob
        if (!active() || job?.phase !== 'opening' || packet.window_id === undefined) return
        chestLog(`Kiste bei (${job.chest.x}, ${job.chest.y}, ${job.chest.z}) offen: Fenster ${packet.window_id}, Typ ${String(packet.window_type)}.`)
        job.windowId = packet.window_id; job.windowType = packet.window_type
        job.phase = 'content'; job.since = this.now()
      })
      client.on('container_close', (packet: { window_id?: string | number }) => {
        if (active() && packet.window_id !== undefined) {
          this.farm.inventoryClosed(packet.window_id)
          this.lumberjack.inventoryClosed(packet.window_id)
          this.cook.inventoryClosed(packet.window_id)
          this.breeder.inventoryClosed(packet.window_id)
          const drop = this.dropWindow
          if (drop && drop.windowId === packet.window_id && drop.phase !== 'closing') {
            drop.windowId = null
            if (drop.phase !== 'waiting') {
              drop.phase = 'closing'; drop.job.reject(new Error('Das Inventarfenster wurde geschlossen.'))
            }
          }
        }
        const job = this.chestJob
        if (!active() || !job || job.windowId === null || packet.window_id !== job.windowId) return
        // Our own close is confirmed; any other close comes from the server (e.g. the chest was broken).
        if (job.phase !== 'closing' && job.phase !== 'closed') { job.stop ??= 'closed'; chestLog('Der Server hat die Kiste geschlossen.') }
        this.finishChest(true)
      })
      client.on('inventory_slot', (packet: { window_id?: string | number; slot?: number; item?: unknown }) => {
        if (active() && isInventoryWindow(packet.window_id)) { this.state.inventory.setSlot(packet.slot, packet.item); this.publishAt = 0 }
      })
      // Pickups arrive as a server-sent inventory_transaction whose container action carries the slot's new item (verified live).
      client.on('inventory_transaction', (packet: { transaction?: { actions?: PickupAction[] } }) => {
        if (!active()) return
        for (const action of packet.transaction?.actions ?? []) {
          if (action.source_type === 'container' && isInventoryWindow(action.window_id)) { this.state.inventory.setSlot(action.slot, action.new_item); this.publishAt = 0 }
        }
        for (const pickup of inventoryPickups(packet.transaction?.actions ?? [])) this.cook.inventoryPickedUp(this.state.inventory.itemName(pickup.id), pickup.count)
      })
      client.on('item_stack_response',(packet: { responses?: unknown }) => {
        if (active()) { this.state.inventory.response(packet.responses); this.publishAt = 0 }
      })
      client.on('server_post_move', (packet: { position: Position }) => {
        if (active()) this.updatePosition(packet.position)
      })
      client.on('correct_player_move_prediction', (packet: { position: Position; tick?: bigint; prediction_type?: string | number; delta?: Position; on_ground?: boolean }) => {
        if (active() && packet.prediction_type !== 'vehicle' && packet.prediction_type !== 1 && packet.position && [packet.position.x, packet.position.y, packet.position.z].every(Number.isFinite)) this.navigator.serverCorrection(packet.position, packet.tick, packet.delta, packet.on_ground)
      })
      client.on('change_dimension', () => {
        if (active()) this.halt('Dimension changed; reconnect manually', 'error')
      })
      client.on('set_health', (packet: { health: number }) => {
        if (active() && Number.isFinite(packet.health)) this.state.health = packet.health
        if (active() && packet.health <= 0) this.halt('Bot died; intervene manually', 'dead')
      })
      client.on('update_attributes', (packet: { runtime_entity_id: bigint | string; attributes?: { name: string; current: number }[] }) => {
        if (!active()) return
        for (const attribute of packet.attributes ?? []) if (attribute.name === 'minecraft:health' && Number.isFinite(attribute.current)) {
          if (String(packet.runtime_entity_id) === String(client.entityId)) this.state.health = attribute.current
          else { const entity = this.state.entities.get(String(packet.runtime_entity_id)); if (entity) entity.health = attribute.current }
        }
      })
      client.on('entity_event', (packet: { runtime_entity_id: bigint | string; event_id: number | string; data?: number }) => {
        if (!active()) return
        const id = String(packet.runtime_entity_id)
        this.breeder.entityEvent(id, String(packet.event_id))
        const item = this.state.items.get(id)
        // Bedrock's merge event carries the new total, not the number added to the stack.
        if (item && (packet.event_id === 69 || packet.event_id === 'item_entity_merge') && Number.isInteger(packet.data) && packet.data! >= 0 && packet.data! <= stackSize(item.name)) {
          if (packet.data === 0) this.state.items.delete(id)
          else item.count = packet.data!
          this.publishAt = 0
        }
        if (id === String(client.entityId) && (packet.event_id === 3 || packet.event_id === 'death_animation')) this.halt('Bot died; intervene manually', 'dead')
      })
    } catch (error) {
      this.failed(error instanceof Error ? error.message : String(error))
    }
  }

  // Only players announced by add_player are tracked, so other entities' movement is ignored.
  /** Tracks the held hotbar slot and counts arm swings from the bot's own packets (see `swingPacket`). */
  private observeOutgoing (name: string, params: unknown) {
    const slot = (params as { selected_slot?: unknown } | null)?.selected_slot
    const windowId = (params as { window_id?: string | number } | null)?.window_id
    if (name === 'mob_equipment' && isInventoryWindow(windowId) && isHotbarSlot(slot)) this.state.inventory.selected = slot
    if (swingPacket(name, params)) this.swings++
  }

  // Ground positions only: the block centre must be standable at the bot's feet height (1/16 precision).
  private recordTrail () {
    const p = this.state.position; const dimension = dimensionId(this.state.dimension)
    if (!this.onTrail || !p || dimension === null) return
    const node = { x: Math.floor(p.x), y: Math.round((p.y - EYE_HEIGHT) * 16) / 16, z: Math.floor(p.z) }
    const link = this.trail.observe(this.state.worldSession, this.state.tick,
      this.state.standableAt(node.x, node.y, node.z) ? node : null)
    if (link) this.onTrail(dimension, link[0], link[1])
  }

  private movePlayer (runtimeId: bigint | string, position: Position, yaw?: number, pitch?: number) {
    const player = this.state.players.get(String(runtimeId))
    if (!player || !isPosition(position)) return
    player.position = { x: position.x, y: position.y, z: position.z }
    if (Number.isFinite(yaw)) player.yaw = yaw
    if (Number.isFinite(pitch)) player.pitch = pitch
  }

  private updatePosition (position: Position) {
    if (isPosition(position)) {
      this.state.position = { ...position }
      this.state.lastServerPosition = { ...position }
      this.state.positionSource = 'server'
      this.state.setCenter(position)
      if (['moving', 'planning'].includes(this.state.navigation.status)) this.navigator.serverCorrection(position)
    }
  }

  searchBlocks (blockId: string, limit = 50, signal?: AbortSignal) {
    return this.state.searchBlocks(blockId, limit, this.state.position, signal)
  }

  /** Sends a public chat line; returns false while not spawned. */
  say (message: string) {
    if (!this.client || this.state.status !== 'spawned') return false
    this.client.queue('text', {
      needs_translation: false, category: 'authored', type: 'chat', source_name: this.config.username, message,
      xuid: '', platform_chat_id: '', has_filtered_message: false
    })
    this.logChat('bot', this.config.username, message)
    return true
  }

  /** Queues a drop after opening the inventory, optionally facing `toward`; resolves with the server-confirmed amount. */
  dropItems (name: string, count: number, toward?: Position): Promise<number> {
    if (this.stopped || !this.client || this.state.status !== 'spawned') return Promise.reject(new Error('Bot ist nicht verbunden.'))
    return new Promise((resolve, reject) => this.drops.push({ name, count, toward: toward && { ...toward }, resolve, reject }))
  }

  // Drop requests, like the farmer's stack moves, need an acknowledged inventory screen.
  private stepDrops (send: (name: string, params: unknown) => void) {
    let window = this.dropWindow
    if (window?.phase === 'closing') {
      if (window.windowId !== null) {
        send('container_close', { window_id: window.windowId, window_type: window.windowType, server: false })
      } else if (this.now() - window.since < 3000) return
      this.dropWindow = null; window = null
    }
    if (!window) {
      if (!this.drops.length || this.chestBusy || this.farm.inventoryBusy || this.lumberjack.inventoryBusy || this.cook.inventoryBusy || this.breeder.inventoryBusy) return
      const job = this.drops.shift()!
      window = this.dropWindow = { job, phase: 'opening', since: this.now(), windowId: null, windowType: 'inventory' }
      send('interact', { action_id: 'open_inventory', target_entity_id: this.client?.entityId, has_position: false })
    }
    if (window.phase === 'opening' && this.now() - window.since >= 3000) {
      window.job.reject(new Error('Der Server hat mein Inventarfenster nicht geöffnet.'))
      this.dropWindow = null
    } else if (window.phase === 'ready') {
      window.phase = 'waiting'
      const { job } = window; const opened = window
      // The bot turns towards the receiver first; the server throws dropped items in the facing direction.
      if (job.toward) this.navigator.face(send, job.toward)
      this.state.inventory.drop(send, job.name, job.count, this.now()).then(
        dropped => { if (this.dropWindow === opened) { opened.phase = 'closing'; job.resolve(dropped) } },
        (error: Error) => { if (this.dropWindow === opened) { opened.phase = 'closing'; job.reject(error) } })
    }
  }

  /** Stops movement before a local drop; keeps the current facing direction. */
  stopInventoryNavigation () {
    this.commands = this.commands.filter(command => typeof command !== 'object')
    this.suspendedRun = null
    this.navigator.stop()
    this.settleNavigation()
  }

  /**
   * Opens the chest at `chest` (the bot must already stand within reach), moves items one stack portion at a time
   * as `next` decides, and closes it again. Resolves with what the server confirmed; rejects only on disconnect.
   */
  useChest (chest: Position, next: ChestPlanner): Promise<ChestResult> {
    if (this.stopped || !this.client || this.state.status !== 'spawned') return Promise.reject(new Error('Bot ist nicht verbunden.'))
    if (this.sleep.active || this.dropWindow) {
      if (this.deferredChest.length >= 32) return Promise.reject(new Error('Zu viele wartende Kistenaufträge.'))
      return new Promise((resolve, reject) => this.deferredChest.push({ run: () => { void this.useChest(chest, next).then(resolve, reject) }, reject }))
    }
    if (this.chestJob) return Promise.reject(new Error('Es ist schon eine Kiste offen.'))
    return new Promise((resolve, reject) => {
      this.chestJob = { chest: { ...chest }, next, phase: 'click', since: this.now(), windowId: null, windowType: null, size: 0, moved: 0, stop: null, cancelled: false, resolve, reject }
    })
  }

  /** True while a chest visit runs. */
  get chestBusy () { return this.chestJob !== null }

  /** Ends a chest visit early: a running request is still awaited, then the chest is closed. */
  cancelChest () {
    const job = this.chestJob
    if (!job || job.cancelled) return
    job.cancelled = true
    job.stop ??= 'cancelled'
    chestLog('Kistenzugriff abgebrochen.')
    if (job.phase === 'click' || job.phase === 'opening') this.finishChest(false)
    else if (job.phase === 'content' || job.phase === 'move') job.phase = 'closing'
  }

  // One tick of the chest visit: click, keep sending input until the server opens it, move, close.
  private stepChest (send: (name: string, params: unknown) => void) {
    const job = this.chestJob
    if (!job) return
    const now = this.now()
    const center = { x: job.chest.x + .5, z: job.chest.z + .5 }
    if (job.phase === 'click') {
      const runtimeId = this.state.blockRuntimeIdAt(job.chest.x, job.chest.y, job.chest.z)
      if (runtimeId === null) { job.stop = 'not_opened'; return this.finishChest(false) }
      chestLog(`Klicke Kiste bei (${job.chest.x}, ${job.chest.y}, ${job.chest.z}).`)
      this.navigator.clickBlock(send, job.chest, runtimeId, this.state.inventory.heldItem(0))
      // The server handles the click only together with the next input packet (verified live).
      this.navigator.face(send, center)
      job.phase = 'opening'; job.since = now
    } else if (job.phase === 'opening') {
      if (now - job.since > CHEST_OPEN_MS) { chestLog('Kiste hat sich nicht geöffnet.'); job.stop = 'not_opened'; return this.finishChest(false) }
      this.navigator.face(send, center)
    } else if (job.phase === 'content') {
      if (now - job.since > CHEST_CONTENT_MS) { job.stop = 'timeout'; job.phase = 'closing' }
    } else if (job.phase === 'move' && now - job.since >= CHEST_SETTLE_MS) {
      const window = this.state.inventory.window
      const decision = window ? job.next(this.state.inventory, window, job.moved) : { stop: 'timeout' as const }
      if ('stop' in decision) { job.stop = decision.stop; job.phase = 'closing' }
      else {
        job.phase = 'waiting'
        const move = decision.move
        this.state.inventory.place(send, move, now).then(response => {
          if (this.chestJob !== job) return
          if (response.status === 'ok' || response.status === 0) job.moved += move.count
          else job.stop = 'rejected'
          job.phase = job.stop === 'rejected' || job.cancelled ? 'closing' : 'move'
        }, () => {
          if (this.chestJob !== job) return
          job.stop ??= 'timeout'; job.phase = 'closing'
        })
      }
    }
    if (job.phase === 'closing') {
      send('container_close', { window_id: job.windowId, window_type: job.windowType, server: false })
      job.phase = 'closed'; job.since = now
    } else if (job.phase === 'closed' && now - job.since > CHEST_CLOSE_MS) this.finishChest(true)
  }

  private finishChest (opened: boolean) {
    const job = this.chestJob
    if (!job) return
    this.chestJob = null
    this.state.inventory.window = null
    const result = { opened, size: job.size, moved: job.moved, stop: job.stop ?? 'done' }
    chestLog(`Kiste fertig: ${JSON.stringify(result)}.`)
    job.resolve(result)
  }

  /** Revision of the chat log; it changes with every new line. */
  get chatRevision () { return this.chatLogRevision }

  /** The last 100 chat lines, oldest first; kept in memory only. */
  chatLog () { return { revision: this.chatLogRevision, lines: this.chatLines.map(line => ({ ...line })) } }

  private logChat (kind: ChatLine['kind'], name: string, text: string) {
    // Minecraft formatting codes (§x) are dropped; the UI shows plain text.
    const plain = (value: string) => value.replace(/§./g, '')
    this.chatLines.push({ at: this.now(), kind, name: plain(name), text: plain(text) })
    if (this.chatLines.length > CHAT_LOG_SIZE) this.chatLines.shift()
    this.chatLogRevision++
    // The next tick publishes, so a burst of lines costs one broadcast.
    this.publishAt = 0
  }

  /** The chat origin of the running navigation, or null when none runs or it came from the web UI. */
  get navigationOrigin () { return this.runActive ? this.runOrigin : null }

  private settleNavigation () {
    if (!this.runActive || ['planning', 'moving'].includes(this.state.navigation.status)) return
    this.runActive = false
    this.endRun(this.runOrigin, this.state.navigation.status, this.state.navigation.message)
  }

  // The farmer's own runs go back to the farmer; all others to onNavigationEnd.
  private endRun (origin: NavigationOrigin | null, status: string, message: string | null) {
    if (origin?.breed !== undefined) this.breeder.navigationEnded(origin.breed, status)
    else if (origin?.cook !== undefined) this.cook.navigationEnded(origin.cook, status)
    else if (origin?.collect !== undefined) this.collector.navigationEnded(origin.collect, status)
    else if (origin?.lumberjack !== undefined) this.lumberjack.navigationEnded(origin.lumberjack, status)
    else if (origin?.farm !== undefined) this.farm.navigationEnded(origin.farm, status)
    else if (origin?.chest !== undefined) this.inventoryActions.navigationEnded(origin.chest, status)
    else this.onNavigationEnd(origin, status, message)
  }

  private failed (message: string) {
    console.error('[connection] ' + message)
    this.closeClient()
    this.state.lastError = message
    this.attempts++
    if (!this.wanted || this.attempts >= 5) {
      this.wanted = false
      this.state.status = 'error'
    } else {
      this.state.status = 'reconnecting'
      this.retryAt = this.now() + Math.min(1000 * 2 ** (this.attempts - 1), 30000)
    }
    this.publish()
  }

  private halt (message: string, status: 'dead' | 'error') {
    this.wanted = false
    this.closeClient()
    this.state.status = status
    this.state.lastError = message
    this.publish()
  }

  private closeClient () {
    this.inventoryActions.cancel()
    this.sleep.reset(); this.suspendedRun = null; this.conditions.reset()
    this.farm.suspendForSleep(false); this.lumberjack.suspendForSleep(false); this.collector.suspendForSleep(false); this.cook.suspendForSleep(false); this.breeder.suspendForSleep(false)
    for (const job of this.deferredChest.splice(0)) job.reject(new Error('Verbindung getrennt.'))
    this.previewJob?.cancel()
    if (this.state.status === 'spawned') this.logChat('event', '', 'Verbindung getrennt')
    const old = this.client
    this.client = null
    for (const job of this.drops.splice(0)) job.reject(new Error('Verbindung getrennt.'))
    this.dropWindow?.job.reject(new Error('Verbindung getrennt.')); this.dropWindow = null
    this.chestJob?.reject(new Error('Verbindung getrennt.'))
    this.chestJob = null
    this.farm.disconnected()
    this.lumberjack.disconnected()
    this.collector.disconnected()
    this.cook.disconnected()
    this.breeder.disconnected()
    this.navigator.reset()
    this.settleNavigation()
    this.state.resetWorld()
    old?.close()
  }

  stop () {
    this.stopped = true
    this.wanted = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.commands = []
    this.closeClient()
    this.state.status = 'disconnected'
  }

  environment () {
    const now = this.now(); const sky = this.conditions.skyLight(now)
    return { ...this.conditions.snapshot(now), light: this.state.status === 'spawned' && this.state.position && sky !== null ? this.state.estimatedLight(this.state.position, sky) : null }
  }
}
