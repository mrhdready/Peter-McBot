import type { ChestPlanner, ChestResult, Command } from './bot.js'
import { FishingLoot } from './fishing-loot.js'
import { FARM_RADIUS } from './farming.js'
import { chestStandSpot } from './inventory-actions.js'
import { STORAGE_IDS } from './storage-blocks.js'
import { StorageRouting, type StorageHost } from './storage-routing.js'
import type { Entity } from './entities.js'
import { playerContainer, shortName } from './inventory.js'
import { jobResult, type JobReason, type JobResult, type ModeJob, type SuspendReason } from './jobs.js'
import type { Navigator } from './navigation.js'
import { EYE_HEIGHT } from './pathfinder.js'
import type { Position, WorldState } from './state.js'

type Send = (name: string, params: unknown) => void
type Host = StorageHost & {
  readonly state: WorldState; readonly reach: number; readonly navigator: Pick<Navigator, 'lookAt' | 'useItem'>
  now (): number; entityId (): unknown; ownerId (): unknown; send: Send
  activate (): void; publish (): void; busy (): boolean; holdUntil (): number | null
  enqueue (command: Command): boolean; stopNavigation (): void
  useChest (chest: Position, planner: ChestPlanner): Promise<ChestResult>; cancelChest (): void
}
type Phase = 'ready' | 'opening' | 'moving' | 'aiming' | 'casting' | 'waiting' | 'reeling' | 'cooldown' | 'storage' | 'returning' | 'storage_wait'
export type FishingState = { enabled: boolean; phase: Phase; suspended: SuspendReason[]; bites: number; failedCasts: number; stored: number }
const RADIUS = 4
const ACK_MS = 3000
const RETRY_MS = 30000
const distance = (a: Position, b: Position) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
class Cancelled extends Error {}
const isRod = (slot: { name: string; count: number } | null) => !!slot && slot.count > 0 && shortName(slot.name) === 'fishing_rod'
const water = (name: string | null) => name === 'minecraft:water' || name === 'minecraft:flowing_water'

/** Stationary fishing, driven entirely by the shared heartbeat; only the owner's hook can trigger a reel. */
export class Angler implements ModeJob {
  onReport: (text: string) => void = () => {}
  onState: (state: FishingState) => void = () => {}
  onEnded: (result: JobResult) => void = () => {}
  private enabled = false
  private suspended = new Set<SuspendReason>()
  private phase: Phase = 'ready'
  private activity = 'Aus'
  private anchor: (Position & { label: string }) | null = null
  private dimension: WorldState['dimension'] = null
  private session = 0
  private target: Position | null = null
  private selected = 0
  private previous: number | null = null
  private hook: string | null = null
  private castPending = false
  private reeled = false
  private bite = false
  private deadline = 0
  private failures = 0
  private bites = 0
  private token = 0
  private requested = false
  private openingUntil = 0
  private window: { id: string | number; type: unknown } | null = null
  private moving = false
  private lastSummary: string | null = null
  private loot: FishingLoot
  private stored = 0
  private needsStorage = false
  private needsReturn = false
  private storageRunning = false
  private nextStorage = 0
  private chestOpen = false
  private navToken = 0
  private navigating = false
  private navEnd: string | null = null
  private storageWait: { done: () => boolean; until: number; resolve: (ok: boolean) => void; reject: (error: Error) => void } | null = null

  constructor (private host: Host) { this.loot = new FishingLoot(host) }
  get on () { return this.enabled }
  private get paused () { return this.suspended.size > 0 }
  interruptible () { return !this.requested && !this.window && !this.moving && !this.castPending && !this.hook && !this.chestOpen }
  acceptsNavigation (token: number) { return this.enabled && !this.paused && this.storageRunning && this.navigating && token === this.navToken }
  navigationEnded (token: number, status: string) { if (this.acceptsNavigation(token)) this.navEnd = status }
  itemSpawned (id: string, raw: unknown, position: Position, fromFishing: boolean) { if (this.enabled) this.loot.spawned(id, raw, position, fromFishing) }
  itemPickedUp (id: string) { if (this.enabled) this.loot.picked(id) }
  private rods () { return this.host.state.inventory.slotList().findIndex(isRod) }
  private own (entity: Entity) { return entity.type === 'fishing_hook' && entity.ownerId === String(this.host.ownerId()) }
  private findHook () { return [...this.host.state.entities].find(([, entity]) => this.own(entity))?.[0] ?? null }

  start (): string | null {
    const state = this.host.state
    if (state.status !== 'spawned' || !state.position) return 'Ich bin gerade nicht verbunden.'
    if (!this.interruptible() || this.enabled) return 'Der Angler ist noch aktiv oder holt die Angel ein.'
    if (!state.inventory.known) return 'Inventardaten fehlen.'
    if (this.rods() < 0) return 'Mindestens eine Angel im Inventar erforderlich.'
    if (!state.inventory.slotCounts()?.free) return 'Inventar voll; Angler nicht gestartet.'
    const target = this.findWater()
    if (!target) return 'Keine erreichbare freie Wasseroberfläche innerhalb von vier Blöcken.'
    this.token++; this.phase = 'ready'; this.target = target
    this.anchor = { ...state.position, label: 'Bot-Position' }; this.dimension = state.dimension; this.session = state.worldSession
    this.previous = state.inventory.selected; this.failures = 0; this.bites = 0; this.stored = 0; this.lastSummary = null
    this.loot.reset(); this.needsStorage = false; this.needsReturn = false; this.nextStorage = 0
    this.host.activate(); this.enabled = true
    this.setActivity('Startet'); this.onReport('Angler an: angelt an meiner Position.')
    return null
  }
  off (reason: string | null = null, code: JobReason = 'manual') {
    if (!this.enabled) return false
    this.enabled = false; this.cancel(); this.setActivity('Aus')
    this.lastSummary = `Angler beendet: ${reason ?? 'manuell'}; ${this.bites} Bisse eingeholt.`
    this.onEnded(jobResult(code, this.lastSummary, { bites: this.bites, stored: this.stored })); this.host.publish()
    return true
  }
  suspend (reason: SuspendReason) {
    if (this.suspended.has(reason)) return
    this.suspended.add(reason)
    if (this.enabled) { this.cancel(); this.emitState(); this.host.publish() }
  }
  resume (reason: SuspendReason) {
    if (this.suspended.delete(reason)) { this.emitState(); this.host.publish() }
  }
  disconnected () {
    this.off('Verbindung getrennt', 'disconnected'); this.token++
    this.requested = false; this.window = null; this.moving = false
    this.hook = null; this.castPending = false; this.previous = null; this.loot.reset()
  }
  inventoryOpened (id: string | number, type: unknown) {
    if (!this.requested || (type !== 'inventory' && type !== -1)) return
    this.requested = false; this.window = { id, type }
    if (!this.enabled || this.paused || this.phase !== 'opening') this.closeWindow(this.host.send)
  }
  inventoryClosed (id: string | number) { if (this.window?.id === id) this.window = null }
  entityEvent (id: string, event: string) {
    if (!this.enabled || this.paused || !['casting', 'waiting'].includes(this.phase)) return
    const entity = this.host.state.entities.get(id)
    if (!entity || !this.own(entity) || (this.hook !== null && this.hook !== id)) return
    // Bedrock actor event 13 (FISH_HOOK_HOOK) is the bite, not bubbles or an approaching fish.
    if (event === 'fish_hook_hook' || event === '13') { this.hook = id; this.castPending = false; this.bite = true }
  }
  status () {
    const command = this.enabled && this.suspended.has('command')
    return { enabled: this.enabled, anchor: this.anchor && { ...this.anchor, y: this.anchor.y - EYE_HEIGHT }, radius: RADIUS,
      activity: !this.enabled ? 'Aus' : this.suspended.has('sleep') ? 'Pausiert (Schlafen)' : command ? 'Pausiert (Chat-Befehl)' : this.activity,
      pausedUntil: command ? this.host.holdUntil() : null, lastSummary: this.lastSummary, bites: this.bites, stored: this.stored }
  }
  step (send: Send) {
    const state = this.host.state; const now = this.host.now()
    if (state.status !== 'spawned' || !state.position) return
    if (this.enabled && (this.session !== state.worldSession || this.dimension !== state.dimension)) {
      // A hook from another world must never be reeled with an air click in the new one.
      this.hook = null; this.castPending = false; this.off('Welt oder Dimension gewechselt', 'world_changed'); return
    }
    if (this.requested && now >= this.openingUntil) {
      this.requested = false
      if (this.enabled && !this.paused) this.off('Inventar konnte nicht geöffnet werden', 'inventory_error')
    }
    if (this.hook && !state.entities.has(this.hook)) { this.hook = null; this.reeled = false }
    if (this.castPending && !this.hook) this.hook = this.findHook()
    if (this.hook) this.castPending = false
    if (this.enabled) this.loot.step()
    if (!this.enabled || this.paused) {
      this.closeWindow(send)
      this.reel(send)
      if (this.castPending && now >= this.deadline) this.castPending = false
      if (this.hook && now >= this.deadline && this.reeled) this.hook = null
      if (!this.castPending && !this.hook && !this.moving && !this.requested) this.restore(send)
      return
    }
    if (!state.inventory.known) { this.off('Inventardaten fehlen', 'data_missing'); return }
    if (this.rods() < 0) { this.off('Keine Angel mehr im Inventar', 'no_rod'); return }
    if (this.storageRunning) {
      const wait = this.storageWait
      if (wait && (wait.done() || now >= wait.until)) { this.storageWait = null; wait.resolve(wait.done()) }
      return
    }
    if (!state.inventory.slotCounts()?.free) this.needsStorage = true
    if (this.needsStorage || this.needsReturn) {
      this.closeWindow(send)
      if (this.hook) {
        this.reel(send)
        if (now >= this.deadline) this.off('Einholen wurde nicht bestätigt', 'reel_failed')
        return
      }
      if (this.castPending) { if (now < this.deadline) return; this.castPending = false }
      if (this.moving || this.requested || this.host.busy()) return
      if (!this.needsReturn && now < this.nextStorage) return
      this.beginStorage()
      return
    }
    if (this.phase === 'moving') return
    if (this.phase === 'opening') { if (this.window) this.moveRod(send); return }
    if (this.phase === 'reeling') {
      if (!this.hook) { this.phase = 'cooldown'; this.deadline = now + 750 }
      else if (now >= this.deadline) this.off('Einholen wurde nicht bestätigt', 'reel_failed')
      return
    }
    if (this.phase === 'cooldown') { if (now >= this.deadline) this.phase = 'ready'; return }
    if (this.phase === 'casting' || this.phase === 'waiting') {
      if (!isRod(state.inventory.slotList()[this.selected])) {
        this.reel(send); this.phase = 'reeling'; this.deadline = now + ACK_MS; return
      }
      if (!this.target || Math.hypot(state.position.x - this.target.x, state.position.z - this.target.z) > RADIUS || !this.surface(this.target)) { this.off('Wasseroberfläche nicht mehr verfügbar', 'no_water'); return }
      if (this.bite && this.hook) {
        this.bites++; this.failures = 0; this.bite = false
        const caughtAt = state.entities.get(this.hook)?.position
        if (caughtAt) this.loot.reel(caughtAt, this.hook)
        this.reel(send); this.phase = 'reeling'; this.setActivity('Holt Biss ein')
        this.onReport(`Angler: ${this.bites} Bisse eingeholt.`); return
      }
      if (this.hook && this.hookInWater()) { this.phase = 'waiting'; this.setActivity('Wartet auf Biss'); return }
      if (this.phase === 'waiting' || now >= this.deadline) this.miscast(send)
      return
    }
    if (this.host.busy()) return
    if (this.phase === 'aiming') {
      if (!isRod(state.inventory.slotList()[this.selected])) { this.phase = 'ready'; return }
      if (!this.target || !this.surface(this.target) || !this.sight(this.target)) { this.off('Kein freier Wurf zum Wasser', 'no_water'); return }
      this.host.navigator.lookAt(send, this.target)
      if (now < this.deadline) return
      this.hook = this.findHook()
      if (this.hook) { this.reel(send); this.phase = 'reeling'; return }
      this.bite = false; this.reeled = false; this.castPending = true; this.phase = 'casting'; this.deadline = now + ACK_MS
      this.setActivity('Wirft aus'); this.host.navigator.useItem(send, this.selected); this.host.navigator.lookAt(send, this.target)
      return
    }
    this.target = this.findWater()
    if (!this.target) { this.off('Keine erreichbare freie Wasseroberfläche innerhalb von vier Blöcken', 'no_water'); return }
    this.previous ??= state.inventory.selected
    const slots = state.inventory.slotList(); const from = isRod(slots[state.inventory.selected]) ? state.inventory.selected : this.rods()
    if (from >= 9) {
      this.selected = slots.slice(0, 9).findIndex(slot => slot === null)
      if (this.selected < 0) this.selected = this.previous
      this.requested = true; this.openingUntil = now + ACK_MS; this.phase = 'opening'; this.setActivity('Rüstet Angel aus')
      send('interact', { action_id: 'open_inventory', target_entity_id: this.host.entityId(), has_position: false })
    } else { this.selected = from; this.equip(send, from); this.aim() }
  }
  private emitState () { this.onState({ enabled: this.enabled, phase: this.phase, suspended: [...this.suspended], bites: this.bites, failedCasts: this.failures, stored: this.stored }) }
  private setActivity (text: string) { if (this.activity !== text) { this.activity = text; this.emitState(); this.host.publish() } }
  private aim () { this.phase = 'aiming'; this.deadline = this.host.now() + 250; this.setActivity('Zielt auf Wasser') }
  private closeWindow (send: Send) {
    if (this.window) { send('container_close', { window_id: this.window.id, window_type: this.window.type, server: false }); this.window = null }
  }
  private moveRod (send: Send) {
    const inventory = this.host.state.inventory; const slots = inventory.slotList(); const from = this.rods(); const to = this.selected
    if (from < 0) { this.off('Keine Angel mehr im Inventar', 'no_rod'); return }
    if (from < 9) { this.closeWindow(send); this.selected = from; this.equip(send, from); this.aim(); return }
    const item = slots[from]!
    const move = { name: item.name, count: item.count, from: { container: playerContainer(from), slot: from, stackId: item.stackId },
      to: { container: playerContainer(to), slot: to, stackId: slots[to]?.stackId ?? 0 } }
    const token = this.token; this.moving = true; this.phase = 'moving'
    const request = slots[to] ? inventory.swap(send, move, this.host.now()) : inventory.place(send, move, this.host.now())
    void request.then(response => {
      this.moving = false; this.closeWindow(this.host.send)
      if (token !== this.token || !this.enabled || this.paused) return
      if ((response.status !== 'ok' && response.status !== 0) || !isRod(inventory.slotList()[to])) {
        this.off('Angel konnte nicht ausgerüstet werden', 'inventory_error'); return
      }
      this.equip(this.host.send, to); this.aim()
    }, () => {
      this.moving = false; this.closeWindow(this.host.send)
      if (token === this.token && this.enabled && !this.paused) this.off('Inventartransaktion fehlgeschlagen', 'inventory_error')
    })
  }
  private equip (send: Send, slot: number) {
    send('mob_equipment', { runtime_entity_id: this.host.entityId(), item: this.host.state.inventory.packetItem(slot), slot, selected_slot: slot, window_id: 'inventory' })
    this.host.state.inventory.selected = slot
  }
  private restore (send: Send) { if (this.previous !== null) { this.equip(send, this.previous); this.previous = null } }
  private reel (send: Send) {
    if (!this.hook || this.reeled) return
    if (isRod(this.host.state.inventory.slotList()[this.selected])) {
      this.equip(send, this.selected); this.host.navigator.useItem(send, this.selected)
      if (this.target) this.host.navigator.lookAt(send, this.target)
    }
    this.reeled = true; this.deadline = this.host.now() + ACK_MS
  }
  private cancel () {
    this.token++; this.bite = false; this.loot.cancelCatch()
    this.navToken++; this.navigating = false; this.host.stopNavigation()
    if (this.chestOpen) this.host.cancelChest()
    this.storageRunning = false
    const wait = this.storageWait; this.storageWait = null; wait?.reject(new Cancelled())
    if (this.session === this.host.state.worldSession && this.dimension === this.host.state.dimension) this.hook ??= this.findHook()
    else { this.hook = null; this.castPending = false }
    this.closeWindow(this.host.send); this.reel(this.host.send)
    this.phase = this.hook ? 'reeling' : 'ready'
    if (!this.castPending && !this.hook && !this.moving && !this.requested) this.restore(this.host.send)
  }
  private miscast (send: Send) {
    this.failures++; this.bite = false; this.castPending = false
    if (this.failures >= 3) { this.off('Drei Fehlwürfe hintereinander', 'cast_failed'); return }
    this.setActivity(`Fehlwurf ${this.failures}/3`); this.reel(send)
    this.phase = this.hook ? 'reeling' : 'cooldown'; this.deadline = this.host.now() + (this.hook ? ACK_MS : 750)
  }
  private safe () { return this.enabled && !this.paused && this.session === this.host.state.worldSession && this.dimension === this.host.state.dimension && this.host.state.status === 'spawned' }
  private ticks (ms: number, done: () => boolean) {
    if (!this.safe() || !this.storageRunning) return Promise.reject(new Cancelled())
    const token = this.token
    return new Promise<boolean>((resolve, reject) => { this.storageWait = { done, until: this.host.now() + ms, resolve, reject } }).then(ok => {
      if (token !== this.token || !this.safe()) throw new Cancelled()
      return ok
    })
  }
  private async external<T> (promise: Promise<T>) {
    let settled = false; let failed = false; let value: T; let error: unknown
    promise.then(v => { value = v; settled = true }, e => { error = e; failed = true; settled = true })
    await this.ticks(Infinity, () => settled)
    if (failed) throw error
    return value!
  }
  private async walk (point: { x: number; z: number; y?: number }) {
    if (!this.safe()) throw new Cancelled()
    const token = ++this.navToken; this.navigating = true; this.navEnd = null
    if (!this.host.enqueue({ type: 'navigate', x: Math.floor(point.x), z: Math.floor(point.z), ...(point.y === undefined ? {} : { y: point.y, exactY: true }),
      origin: { player: '', label: 'Angler', job: { id: 'angler', token }, restrict: () => this.safe() } })) { this.navigating = false; return false }
    await this.ticks(30000, () => this.navEnd !== null)
    if (!this.navEnd) this.host.stopNavigation()
    this.navigating = false
    return this.navEnd === 'arrived'
  }
  private beginStorage () {
    this.storageRunning = true; this.needsReturn = true
    const token = this.token
    void this.storageRound().catch((error: unknown) => {
      if (error instanceof Cancelled || token !== this.token) return
      this.off('Lagerweg fehlgeschlagen: ' + (error instanceof Error ? error.message : String(error)), 'storage_error')
    }).finally(() => { if (token === this.token) this.storageRunning = false })
  }
  private async storageRound () {
    const state = this.host.state; const anchor = this.anchor!; const token = this.token
    const radius = Math.max(0, Math.min(FARM_RADIUS, this.host.reach - 16))
    const amounts = () => {
      const result = new Map<string, number>()
      for (const slot of this.loot.slots()) if (slot) result.set(slot.name, (result.get(slot.name) ?? 0) + slot.count)
      return result
    }
    if (this.needsStorage && this.host.now() >= this.nextStorage && amounts().size) {
      this.phase = 'storage'; this.setActivity('Sucht Lagerplatz für Fänge')
      const result = await this.external(state.searchBlocks(STORAGE_IDS, 20, anchor))
      const routing = await this.external(StorageRouting.load(this.host, result.hits, c => Math.hypot(c.x + .5 - anchor.x, c.z + .5 - anchor.z) <= radius + 2))
      const chests = routing.candidates
      let opened = 0; let tried = 0
      while (chests.length && opened < 3 && tried++ < 6 && amounts().size) {
        const chest = routing.take(chests, [...amounts().keys()], 'put', state.position!)!
        const planner: ChestPlanner = (inventory, window) => {
          if (token !== this.token || !this.safe()) return { stop: 'done' }
          return routing.depositStep(chest, this.loot.slots(), window.slots, amounts(), chests, state.position!)
        }
        if (distance(state.position!, { x: chest.x + .5, y: chest.y + .5, z: chest.z + .5 }) > 4.5) {
          const spot = chestStandSpot(state, chest, state.position!)
          if (!spot || !await this.walk(spot)) continue
        }
        this.setActivity('Lagert geangelte Gegenstände ein'); this.chestOpen = true
        try {
          const visit = await this.external(this.host.useChest(chest, planner))
          this.stored += visit.moved; this.loot.step()
          if (visit.opened) { opened++; routing.opened(chests, chest, visit) }
          if (visit.storageError) throw new Error(visit.storageError)
          if (['cancelled', 'closed', 'rejected', 'timeout'].includes(visit.stop)) break
        } finally { this.chestOpen = false }
      }
    }
    this.phase = 'returning'; this.setActivity('Kehrt zum Angelplatz zurück')
    if (Math.hypot(state.position!.x - anchor.x, state.position!.z - anchor.z) > .2 || Math.abs(state.position!.y - anchor.y) > .1) {
      if (!await this.walk({ x: anchor.x, y: anchor.y - EYE_HEIGHT, z: anchor.z })) { this.off('Ursprünglicher Angelplatz nicht mehr erreichbar', 'navigation_failed'); return }
    }
    this.needsReturn = false
    this.needsStorage = !state.inventory.slotCounts()?.free
    if (this.needsStorage) {
      this.phase = 'storage_wait'; this.nextStorage = this.host.now() + RETRY_MS
      this.setActivity('Pausiert: Inventar voll, wartet auf Lagerplatz (30 s)')
    } else {
      this.phase = 'ready'; this.nextStorage = 0
      this.lastSummary = `${this.stored} geangelte Gegenstände eingelagert.`
      this.onReport(this.lastSummary); this.setActivity('Prüft Angelplatz')
    }
  }
  private hookInWater () {
    const p = this.hook && this.host.state.entities.get(this.hook)?.position
    return !!p && [Math.floor(p.y), Math.floor(p.y - .25)].some(y => water(this.host.state.blockNameAt(Math.floor(p.x), y, Math.floor(p.z))))
  }
  private surface (p: Position) {
    const state = this.host.state; const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z)
    const above = state.collisionAt(x, y + 1, z)
    const aboveName = state.blockNameAt(x, y + 1, z)
    return water(state.blockNameAt(x, y, z)) && !!above && aboveName !== null && above.boxes.length === 0 && !water(aboveName)
  }
  private sight (point: Position) {
    const eye = this.host.state.position!
    const steps = Math.ceil(Math.hypot(point.x - eye.x, point.y - eye.y, point.z - eye.z) * 16)
    for (let i = 1; i < steps; i++) {
      const p = { x: eye.x + (point.x - eye.x) * i / steps, y: eye.y + (point.y - eye.y) * i / steps, z: eye.z + (point.z - eye.z) * i / steps }
      for (let y = Math.floor(p.y) - 1; y <= Math.floor(p.y); y++) {
        const x = Math.floor(p.x); const z = Math.floor(p.z); const cell = this.host.state.collisionAt(x, y, z)
        if (!cell || cell.boxes.some(b => p.x > x + b[0] && p.x < x + b[3] && p.y > y + b[1] && p.y < y + b[4] && p.z > z + b[2] && p.z < z + b[5])) return false
      }
    }
    return true
  }
  private findWater (): Position | null {
    const p = this.host.state.position
    if (!p) return null
    const candidates: Position[] = []
    for (let x = Math.floor(p.x) - RADIUS; x <= Math.floor(p.x) + RADIUS; x++) for (let z = Math.floor(p.z) - RADIUS; z <= Math.floor(p.z) + RADIUS; z++) {
      if (Math.hypot(x + .5 - p.x, z + .5 - p.z) > RADIUS) continue
      for (let y = Math.floor(p.y - EYE_HEIGHT) - RADIUS; y <= Math.floor(p.y); y++) {
        const target = { x: x + .5, y: y + .875, z: z + .5 }
        if (this.surface(target) && this.sight(target)) candidates.push(target)
      }
    }
    candidates.sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y, a.z - p.z) - Math.hypot(b.x - p.x, b.y - p.y, b.z - p.z))
    return candidates[0] ?? null
  }
}
