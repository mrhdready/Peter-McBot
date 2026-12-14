/*
 * Farming mode: harvests ripe wheat, carrots, potatoes and beetroot (growth 7) around an anchor, collects the drops,
 * replants the harvested spots with the same crop and stores the surplus in the nearest chest.
 *
 * The round is an async loop that only the bot's 20-Hz tick advances: every wait is a promise that `step()`
 * resolves, so there are no timers of its own and tests can drive it with a controlled clock. A new token
 * per run cancels the running wait (off, pause, disconnect); the loop then ends quietly.
 *
 * Protocol recipe, verified live with scripts/smoke-farm.cjs (BDS 1.26.65, server-authoritative breaking):
 * - break: input tick with flag `block_action` and [start_break, predict_break], next tick [stop_break];
 * - pick up: walk onto the drop's column;
 * - plant: one input tick with [abort_break] first (else the server destroys the new crop at once), then
 *   mob_equipment with the seed's hotbar slot and a click_block on the farmland's top face.
 */
import type { ChestPlanner, ChestResult, Command } from './bot.js'
import type { ItemEntity, Position, WorldState } from './state.js'
import type { Navigator } from './navigation.js'
import { FARM_CROPS, WorldError, type CropKind } from './world.js'
import { isDeepStrictEqual } from 'node:util'
import { CHEST_CONTAINER, nextTransfer, playerContainer, shortName, stackSize, type Move, type Inventory, type Slot, type StackResponse, type TransferStep } from './inventory.js'
import { chestStandSpot } from './inventory-actions.js'
import { STORAGE_IDS } from './storage-blocks.js'
import { StorageRouting, type StorageHost } from './storage-routing.js'
import { jobResult, type JobReason, type JobResult, type ModeJob, type SuspendReason } from './jobs.js'

import { WoodSettings, type WoodTypes } from './wood-settings.js'
import { FarmSettings, CROP_GROUP } from './farm-settings.js'
import { EYE_HEIGHT } from './pathfinder.js'
import { Terrain } from './terrain.js'

import { dropColumn, nearestDrop, PICKUP_MS } from './item-collection.js'
import { BREAK_MS as TREE_BREAK_MS, MAX_SPREAD, PILLAR_BLOCK, PillarLog, canPlantSpruce, isPillarBlock, SPECIES, TREE_LEAVES_PERSISTENT, TREE_SOIL, isAir, key as blockKey, planTree, scanTree, sight, treeBases, type Aim, type Block, type Tree, type TreeSpecies } from './trees.js'

type Send = (name: string, params: unknown) => void
type Spot = Position & { kind: CropKind; direction?: number }
type Stand = { x: number; z: number; feetY: number }

/** Crop → the item that plants it. */
export const CROPS: Partial<Record<CropKind, string>> = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroot: 'beetroot_seeds', cocoa: 'cocoa_beans' }
/** Seeds and fruits the bot keeps for replanting; everything above goes into a chest. */
export const RESERVE: Record<string, number> = { wheat_seeds: 64, carrot: 16, potato: 16, beetroot_seeds: 64, cocoa_beans: 64, birch_sapling: 16, spruce_sapling: 16, dirt: 32 }
/** What the lumberjack stores; dirt for pillars and the sapling reserve stay in the inventory. */
const LUMBER_DEPOSIT = ['bamboo', 'birch_log', 'spruce_log', 'stick', 'birch_sapling', 'spruce_sapling']
// How long the lumberjack waits for the leaves of a felled tree to decay (live: about 70 % within 145 s).
const DECAY_MS = 120000
// During the decay wait, drops given up are tried again this often.
const DECAY_CHECK_MS = 30000
// Leaves within this many blocks (Manhattan) of a log may be kept by it and are not waited for (vanilla decays beyond 6).
const LEAF_RANGE = 6
// A tree is started only with this many free slots.
const TREE_FREE_SLOTS = 4
const TREE_ATTEMPTS = 3
// done: felled; later: try again next round (unknown blocks, no dirt); failed: counts towards TREE_ATTEMPTS; skip: never again.
type FellResult = 'done' | 'later' | 'failed' | 'skip'
/** Harvest items that are stored: wheat, beetroot and poisonous potatoes always, the others above their reserve. */
export const DEPOSIT = ['wheat', 'poisonous_potato', 'wheat_seeds', 'carrot', 'potato', 'beetroot', 'beetroot_seeds', 'sugar_cane', 'melon_slice', 'melon_block', 'pumpkin', 'cocoa_beans', 'sweet_berries']
const CROP_LABELS: Record<CropKind, string> = { wheat: 'Weizen', carrots: 'Karotten', potatoes: 'Kartoffeln', beetroot: 'Rote Bete', melon_block: 'Melonen', pumpkin: 'Kürbisse', reeds: 'Zuckerrohr', cocoa: 'Kakao', sweet_berry_bush: 'Süßbeeren', bamboo: 'Bambushalme' }
export const FARM_RADIUS = 24
const SCAN_MS = 30000
// Interaction reach from the eyes to a crop or chest centre, with some margin below the vanilla 6 blocks.
const REACH = 4.5
const PICKUP_WALKS = 4
const BREAK_MS = 1500
const PLANT_MS = 2000
// A new crop must still stand this long after it appeared (the server may destroy it in the same tick).
const PLANT_CONFIRM_MS = 500
// Surplus above this many items is stored after a round even while slots are free.
const DEPOSIT_THRESHOLD = 64
const MAX_CHESTS = 3
const log = (message: string) => console.log('[farm] ' + message)
const fixed = (n: number) => Math.round(n * 10) / 10
// Standing spots tried per drop before it is given up for the round; each failed walk can take up to the planner's 15 s.
const DROP_SPOTS = 3
const dropKey = (id: string, item: ItemEntity) => `${id}@${Math.floor(item.position.x)},${Math.floor(item.position.y)},${Math.floor(item.position.z)}`

class Cancelled extends Error {}

/** What the farmer needs from the bot; `BotController` supplies it. */
export interface FarmHost extends StorageHost {
  readonly state: WorldState
  /** Loaded radius in blocks. */
  readonly reach: number
  readonly navigator: Pick<Navigator, 'lookAt' | 'clickBlock' | 'jump' | 'airborne'>
  /** Tells the scheduler that this mode starts; it switches any other mode off. */
  activate? (): void
  /** End of the hold time after a command, while the mode waits for it. */
  holdUntil? (): number | null
  now (): number
  enqueue (command: Command): boolean
  entityId (): unknown
  useChest (chest: Position, next: ChestPlanner): Promise<ChestResult>
  cancelChest (): void
  /** Stops the running navigation if the farmer started it, without switching farming off. */
  stopNavigation (): void
  /** Publishes a snapshot soon. */
  publish (): void
}

export type FarmAnchor = { x: number; z: number; y?: number; label: string }
export type FarmStatus = {
  enabled: boolean; once: boolean; anchor: FarmAnchor | null; radius: number; activity: string
  pausedUntil: number | null; lastSummary: string | null; groups: import('./farm-settings.js').FarmGroups; woods?: WoodTypes
}
type Wait = { done: () => boolean; until: number; each?: (send: Send) => void; resolve: (ok: boolean) => void; reject: (error: Error) => void }
type Tally = { harvested: Record<CropKind, number>; planted: number; unplanted: number; trees: Record<TreeSpecies['id'], number>; logs: number; saplings: number }

export class Farmer implements ModeJob {
  private suspended = new Set<SuspendReason>()
  private pendingReplants = new Map<string, Spot>()

  /** A command or sleep interrupts the round; spots harvested but not yet replanted are remembered. */
  suspend (reason: SuspendReason) {
    if (this.suspended.has(reason)) return
    this.suspended.add(reason)
    if (this.suspended.size > 1 || (reason === 'command' && !this.enabled)) return
    if (reason === 'command') log('Pause für Auftrag.')
    for (const spot of this.pendingReplants.values()) {
      if (!this.unplanted.some(p => p.x === spot.x && p.y === spot.y && p.z === spot.z)) this.unplanted.push({ ...spot })
    }
    this.nextScanAt = 0
    this.cancel()
    // A bot on its pillar first climbs down; commands wait for that (see BotController).
    this.leavePillar()
    this.host.publish()
  }

  resume (reason: SuspendReason) {
    if (!this.suspended.delete(reason) || this.suspended.size) return
    this.nextScanAt = 0; this.equipped = null
    this.host.publish()
  }

  get on () { return this.enabled }
  interruptible () { return !this.inventoryBusy && !this.elevated }
  onEnded: (result: JobResult) => void = () => {}

  get inventoryBusy () { return this.inventoryOpening || this.inventoryWindow !== null }
  /** Chat output: on/off, problems and one summary per round. Without chat commands it only goes to the log. */
  onReport: (text: string) => void = () => {}
  private enabled = false
  private once = false
  private anchor: FarmAnchor | null = null
  private token = 0
  private running = false
  private wait: Wait | null = null
  private nextScanAt = 0
  private activity = 'Aus'
  private lastSummary: string | null = null
  private haltNavigation = false
  private navToken = 0
  private navEnd: string | null = null
  private inventoryWindow: { windowId: string | number; windowType: unknown } | null = null
  private inventoryOpening = false
  private inventoryClosing = false
  private inventoryFailure: string | null = null
  private chestOpen = false
  // Spots harvested by the bot that still wait for a seed; memory only.
  private unplanted: Spot[] = []
  // Problems already reported since the last start, so each one is said once.
  private reported = new Set<string>()
  private equipped: { slot: number; stackId: number } | null = null

  private settings = new FarmSettings()
  private returnBlocked = false

  private woodSettings = new WoodSettings()
  private pillar = new PillarLog()
  // True while the bot climbs down its pillar after a pause, stop or switch-off; no round starts meanwhile.
  private leaving = false
  // Set when climbing down after an interruption failed; commands then go ahead although the bot is still up.
  private stuck = false
  // Tree bases that cannot be felled since the start (rejected, or failed TREE_ATTEMPTS times), failed attempts per base,
  // trees whose upper logs were left standing (finished first in the next round), and empty trunk bases waiting for a sapling.
  private skippedTrees = new Set<string>()
  private treeFailures = new Map<string, number>()
  private unfinished = new Map<string, Tree>()
  private saplingSpots: { spot: Block; species: TreeSpecies }[] = []
  // Items fetched from a chest in this round, so each is tried once per round.
  private fetched = new Set<string>()
  // Drops given up in this round, by entity and block (`dropKey`).
  private droppedOut = new Set<string>()
  // Predicted count of the dirt stack in hand while pillaring (`model` is the inventory count it was derived from).
  private dirtHand: { slot: number; model: number; count: number } | null = null
  private dimension: number | string | null = null

  // Both jobs share navigation, acknowledged inventory moves, cancellation and chest handling.
  constructor (private host: FarmHost, private mode: 'farm' | 'lumberjack' = 'farm') {}

  private get label () { return this.mode === 'lumberjack' ? 'Holzfäller' : 'Farming' }
  private get depositItems () { return this.mode === 'lumberjack' ? LUMBER_DEPOSIT : DEPOSIT }

  loadSettings (file: string) {
    if (this.mode === 'lumberjack') {
      this.woodSettings = new WoodSettings(file)
      this.pillar = new PillarLog(file.replace(/\.json$/, '') + '.pillar.json')
    }
    else this.settings = new FarmSettings(file)
  }

  configure (groups: unknown) {
    if (this.mode === 'lumberjack') this.woodSettings.update(groups)
    else this.settings.update(groups)
    this.host.publish()
  }

  private selected (kind: CropKind) {
    if (kind === 'bamboo') return this.mode === 'lumberjack' && this.woodSettings.woods.bamboo
    return this.mode === 'farm' && this.settings.groups[CROP_GROUP[kind]]
  }


  get radius () { return Math.max(0, Math.min(FARM_RADIUS, this.host.reach - 16)) }

  /** Switches farming on around `anchor`; returns an error message or null. */
  start (anchor: FarmAnchor, once = false): string | null {
    const p = this.host.state.position
    if (this.host.state.status !== 'spawned' || !p) return 'Ich bin gerade nicht verbunden.'
    if (this.radius < 1) return 'Der geladene Bereich ist zu klein zum Farmen.'
    const distance = Math.round(Math.hypot(anchor.x - p.x, anchor.z - p.z))
    if (distance > this.host.reach) return `${anchor.label} ist zu weit weg (${distance} Blöcke).`
    if (![anchor.x, anchor.z, ...(anchor.y === undefined ? [] : [anchor.y])].every(n => Number.isFinite(n) && Math.abs(n) <= 30000000)) return 'Ungültiger Anker.'
    this.cancel()
    this.dimension = this.host.state.dimension
    this.host.activate?.()
    this.enabled = true; this.once = once; this.anchor = { ...anchor, ...(anchor.y === undefined && Math.floor(anchor.x) === Math.floor(p.x) && Math.floor(anchor.z) === Math.floor(p.z) ? { y: p.y - EYE_HEIGHT } : {}) }
    this.returnBlocked = false
    this.nextScanAt = 0; this.lastSummary = null
    this.unplanted = []; this.reported.clear(); this.skippedTrees.clear(); this.treeFailures.clear(); this.unfinished.clear(); this.saplingSpots = []
    this.setActivity('Startet')
    log(`An${once ? ' (ein Durchgang)' : ''}: Anker ${anchor.label} (${fixed(anchor.x)}, ${fixed(anchor.z)}), Radius ${this.radius}.`)
    this.onReport(`${this.label} ${once ? 'einmal' : 'an'}: ${anchor.label}, Radius ${this.radius}.`)
    return null
  }

  /** Switches farming off; returns false when it was already off. */
  off (reason: string | null = null, code: JobReason = 'manual') {
    if (!this.enabled) return false
    this.enabled = false
    this.cancel()
    this.leavePillar()
    this.unplanted = []
    this.setActivity('Aus')
    log('Aus' + (reason ? ': ' + reason : '') + '.')
    this.onEnded(jobResult(code, this.label + ' aus' + (reason ? ` (${reason})` : '') + '.'))
    return true
  }

  /** The connection is gone: the running action ends, farming stays on and continues after the next spawn. */
  disconnected () {
    this.cancel()
    this.inventoryWindow = null
    this.inventoryOpening = false
    this.inventoryClosing = false
    this.nextScanAt = 0
    this.equipped = null
  }

  /** Called by the bot when a navigation the farmer started has ended. */
  navigationEnded (token: number, status: string) {
    if (token === this.navToken) this.navEnd = status
  }

  inventoryOpened (windowId: string | number, windowType: unknown) {
    if (!this.inventoryOpening || (windowType !== 'inventory' && windowType !== -1)) return
    this.inventoryWindow = { windowId, windowType }
    this.inventoryOpening = false
    if (this.suspended.has('sleep')) this.inventoryClosing = true
  }

  inventoryClosed (windowId: string | number) {
    if (this.inventoryWindow?.windowId === windowId) this.inventoryWindow = null
  }

  acceptsNavigation (token: number) { return this.enabled && this.running && this.navToken === token }

  status (): FarmStatus {
    const paused = this.enabled && this.suspended.has('command')
    let activity = this.activity
    if (!this.enabled) activity = 'Aus'
    else if (this.suspended.has('sleep')) activity = 'Pausiert (Schlafen)'
    else if (paused) activity = 'Pausiert (Chat-Befehl)'
    else if (this.host.state.status !== 'spawned') activity = 'Wartet auf Verbindung'
    return { enabled: this.enabled, once: this.once, anchor: this.anchor && { ...this.anchor }, radius: this.radius, activity,
      pausedUntil: paused ? this.host.holdUntil?.() ?? null : null, lastSummary: this.lastSummary, groups: { ...this.settings.groups }, ...(this.mode === 'lumberjack' ? { woods: { ...this.woodSettings.woods } } : {}) }
  }

  /** One tick while the bot is spawned: starts a round when due and advances the running wait. */
  step (send: Send) {
    if (this.inventoryClosing && this.inventoryWindow) {
      const { windowId, windowType } = this.inventoryWindow
      this.inventoryWindow = null
      this.inventoryClosing = false
      send('container_close', { window_id: windowId, window_type: windowType, server: false })
    }
    // Climbing down a pillar goes on while the mode is paused or off.
    if (this.leaving) { this.advance(send); return }
    if (this.suspended.has('sleep')) return
    if (this.haltNavigation) { this.haltNavigation = false; this.host.stopNavigation() }
    if (!this.enabled) return
    if (this.mode === 'lumberjack' && this.host.state.dimension !== this.dimension) { this.off('Welt gewechselt', 'world_changed'); return }
    const now = this.host.now()
    if (!this.running) {
      if (this.suspended.size || now < this.nextScanAt || !this.host.state.inventory.known || !this.host.state.position) return
      this.running = true
      const token = this.token
      this.round().catch((error: unknown) => {
        if (error instanceof Cancelled || this.token !== token) return
        const message = error instanceof Error ? error.message : String(error)
        log('Fehler: ' + message)
        this.problem('error:' + message, this.label + '-Fehler: ' + message)
      }).finally(() => {
        if (this.token !== token) return
        this.pendingReplants.clear()
        this.running = false
        this.nextScanAt = this.host.now() + SCAN_MS
        if (this.once && this.enabled && !this.returnBlocked) this.off('ein Durchgang erledigt', 'finished')
        else if (this.enabled) this.setActivity(this.returnBlocked ? 'Anker nicht erreichbar; wartet' : this.mode === 'lumberjack' ? (!this.hasFreeSlot() ? 'Pausiert (Inventar voll)' : (this.woodSettings.woods.birch || this.woodSettings.woods.spruce) ? 'Wartet auf Holz' : 'Wartet auf Bambus') : 'Wartet auf reife Pflanzen')
      })
    }
    this.advance(send)
  }

  /** Resolves the running wait once its condition holds or its time is up; otherwise runs its per-tick action. */
  private advance (send: Send) {
    const wait = this.wait
    if (!wait) return
    if (wait.done()) { this.wait = null; wait.resolve(true) }
    else if (this.host.now() >= wait.until) { this.wait = null; wait.resolve(false) }
    else wait.each?.(send)
  }

  private cancel () {
    this.pendingReplants.clear()
    this.inventoryClosing = true
    this.token++
    this.running = false
    this.haltNavigation = true
    this.leaving = false
    if (this.chestOpen) { this.chestOpen = false; this.host.cancelChest() }
    const wait = this.wait
    this.wait = null
    wait?.reject(new Cancelled())
  }

  private setActivity (text: string) {
    if (this.activity === text) return
    this.activity = text
    this.host.publish()
  }

  private problem (key: string, text: string) {
    if (this.reported.has(key)) return
    this.reported.add(key)
    log(text)
    this.onReport(text)
  }

  // ---- waits, all resolved by step() ----

  /** Resolves true once `done` holds, false after `ms`; `each` runs on every tick in between. */
  private ticks (ms: number, done: () => boolean = () => false, each?: (send: Send) => void): Promise<boolean> {
    return new Promise((resolve, reject) => { this.wait = { done, until: this.host.now() + ms, each, resolve, reject } })
  }

  /** Runs `action` on the next tick and resolves on the tick after it. */
  private act (action: (send: Send) => void) {
    let sent = false
    return this.ticks(Infinity, () => sent, send => { action(send); sent = true })
  }

  /** Awaits a promise from outside (search, chest) so that a cancel still ends the loop at once. */
  private async external<T> (promise: Promise<T>): Promise<T> {
    const box: { settled: boolean; value?: T; error?: unknown; failed?: boolean } = { settled: false }
    promise.then(value => { box.settled = true; box.value = value }, error => { box.settled = true; box.failed = true; box.error = error })
    await this.ticks(Infinity, () => box.settled)
    if (box.failed) throw box.error
    return box.value as T
  }

  private async walk (x: number, z: number, label: string, y?: number): Promise<string> {
    const token = ++this.navToken
    this.navEnd = null
    if (!this.host.enqueue({ type: 'navigate', x, z, ...(y === undefined ? {} : { y }), origin: { player: '', label, job: { id: this.mode, token }, exactY: true } })) return 'busy'
    await this.ticks(130000, () => this.navEnd !== null)
    if (this.navEnd === null) this.host.stopNavigation()
    return this.navEnd ?? 'timeout'
  }

  // ---- one round ----

  private async returnToAnchor () {
    const anchor = this.anchor!
    const p = this.host.state.position!
    if (Math.floor(p.x) === Math.floor(anchor.x) && Math.floor(p.z) === Math.floor(anchor.z) &&
      Math.abs(p.y - EYE_HEIGHT - anchor.y!) < .15) { this.returnBlocked = false; return true }
    this.setActivity('Kehrt zum Anker zurück')
    this.returnBlocked = (await this.walk(Math.floor(anchor.x), Math.floor(anchor.z), this.label + '-Anker', anchor.y)) !== 'arrived'
    if (!this.returnBlocked && anchor.y === undefined) anchor.y = this.host.state.position!.y - EYE_HEIGHT
    if (this.returnBlocked) this.problem('anchor', `Ich komme nicht zum ${this.label}-Anker ${anchor.label}.`)
    else this.reported.delete('anchor')
    return !this.returnBlocked
  }

  private async round () {
    this.inventoryFailure = null
    const anchor = this.anchor!
    const state = this.host.state
    const here = () => state.position!
    // A pillar left standing on (error, restart) comes down before the bot walks anywhere.
    if (this.elevated) await this.descendPillar()
    if (anchor.y === undefined || this.returnBlocked || Math.hypot(here().x - anchor.x, here().z - anchor.z) > this.radius) {
      if (!(await this.returnToAnchor())) return
    }
    this.reported.delete('anchor')
    const tally: Tally = { harvested: Object.fromEntries(FARM_CROPS.map(kind => [kind, 0])) as Record<CropKind, number>, planted: 0, unplanted: 0, trees: { birch: 0, spruce: 0 }, logs: 0, saplings: 0 }
    this.fetched.clear(); this.droppedOut.clear()
    // Spots left without seed earlier come first, as long as a seed is there now.
    if (this.unplanted.length) {
      const waiting = this.unplanted.splice(0)
      this.unplanted.push(...waiting.filter(spot => !this.selected(spot.kind)))
      await this.plantAll(waiting.filter(spot => this.selected(spot.kind)), tally)
    }
    if (!this.hasFreeSlot()) {
      await this.deposit()
      if (!this.hasFreeSlot()) {
        this.problem('full', 'Mein Inventar ist voll; ich ernte erst weiter, wenn Platz ist.')
        await this.returnToAnchor()
        return
      }
    }
    this.reported.delete('full')
    if (this.mode === 'lumberjack') await this.collectBamboo()
    this.setActivity(this.mode === 'lumberjack' ? 'Sucht Bambus' : 'Sucht reife Pflanzen')
    const centre = { x: anchor.x, y: here().y, z: anchor.z }
    const crops = await this.external(state.ripeCrops(centre, this.radius, undefined, FARM_CROPS.filter(kind => this.selected(kind)))).catch((error: unknown) => {
      if (error instanceof WorldError) { log('Suche nicht möglich: ' + error.message); return [] }
      throw error
    })
    log(`${crops.length} reife Pflanze(n) im Bereich.`)
    let remaining: Spot[] = crops
    while (remaining.length) {
      if (!this.hasFreeSlot()) break
      remaining = remaining.filter(crop => this.selected(crop.kind))
      if (!remaining.length) break
      const choice = this.standFor(remaining)
      remaining = remaining.filter(crop => !choice.members.includes(crop))
      if (!choice.stand) { log(`Kein Standplatz für (${choice.members[0].x}, ${choice.members[0].y}, ${choice.members[0].z}).`); continue }
      await this.cluster(choice.stand, choice.members, tally)
    }
    if (this.mode === 'lumberjack') await this.fellTrees(tally)
    const harvested = FARM_CROPS.reduce((sum, kind) => sum + tally.harvested[kind], 0)
    if (this.unplanted.length) await this.fetchSeeds(tally)
    if (this.surplus() > DEPOSIT_THRESHOLD || !this.hasFreeSlot()) await this.deposit()
    if (harvested || Object.values(tally.trees).some(Boolean)) {
      const parts = FARM_CROPS.filter(kind => tally.harvested[kind]).map(kind => `${tally.harvested[kind]} ${kind === 'bamboo' && tally.harvested[kind] === 1 ? 'Bambushalm' : CROP_LABELS[kind]}`)
      const kinds = Object.values(SPECIES).filter(species => tally.trees[species.id]).map(species => `${tally.trees[species.id]} ${species.label}${tally.trees[species.id] === 1 ? '' : 'n'}`)
      const trees = kinds.length ? `${kinds.join(', ')} gefällt (${tally.logs} ${tally.logs === 1 ? 'Stamm' : 'Stämme'}), ${tally.saplings} ${tally.saplings === 1 ? 'Setzling' : 'Setzlinge'} gepflanzt` : ''
      const summary = [harvested ? `${parts.join(', ')} geerntet` + (this.mode === 'lumberjack' ? '' : `, ${tally.planted} neu gepflanzt`) : '', trees].filter(Boolean).join(', ') +
        (this.unplanted.length ? `, ${this.unplanted.length} Stelle(n) ohne Saatgut` : '') + (this.saplingSpots.length ? `, ${this.saplingSpots.length} Stelle(n) ohne Setzling` : '') + '.'
      this.lastSummary = summary
      log('Runde: ' + summary)
      this.onReport(summary)
    } else if (tally.planted) log(`Runde: ${tally.planted} Stelle(n) nachgepflanzt.`)
    await this.returnToAnchor()
  }

  // Harvests one cluster from one standing place, collects the drops and replants.
  private async cluster (stand: Stand, crops: Spot[], tally: Tally) {
    if (!(await this.goTo(stand, 'Feld'))) return
    this.setActivity('Erntet')
    const harvested: Spot[] = []
    for (const crop of [...crops].sort((a, b) => b.y - a.y)) {
      if (!this.selected(crop.kind)) continue
      const current = this.host.state.cropAt(crop.x, crop.y, crop.z)
      if (current?.kind !== crop.kind || !this.host.state.harvestable(crop.x, crop.y, crop.z, current)) continue
      if (crop.kind === 'cocoa') crop.direction = current.direction
      const centre = { x: crop.x + .5, y: crop.y + .5, z: crop.z + .5 }
      if (this.eyeDistance(centre) > REACH) { log(`(${crop.x}, ${crop.y}, ${crop.z}) außer Reichweite.`); continue }
      const pendingKey = `${crop.x}:${crop.y}:${crop.z}`
      if (CROPS[crop.kind]) this.pendingReplants.set(pendingKey, { ...crop })
      if (!(await this.harvest(crop, centre))) { this.pendingReplants.delete(pendingKey); continue }
      harvested.push(crop)
      tally.harvested[crop.kind]++
      if (crop.kind === 'bamboo') {
        // Let the cascade settle, then collect before breaking another stalk with a nearly full inventory.
        await this.ticks(2000, () => false, send => this.host.navigator.lookAt(send, centre))
        await this.collectBamboo()
        harvested.pop()
        if (!this.hasFreeSlot()) break
        this.setActivity('Erntet')
      }
      if (crop.kind === 'cocoa') {
        await this.collect(stand, crop)
        await this.plantAll([crop], tally)
        harvested.pop()
      }
    }
    if (!harvested.length) return
    log(`${harvested.length} Pflanze(n) bei (${stand.x}, ${stand.z}) geerntet.`)
    await this.collect(stand, harvested[0])
    await this.plantAll(harvested.filter(spot => CROPS[spot.kind]), tally)
  }

  private async harvest (crop: Spot, centre: Position) {
    const state = this.host.state
    if (crop.kind === 'sweet_berry_bush') {
      const runtime = state.blockRuntimeIdAt(crop.x, crop.y, crop.z)
      if (runtime === null) return false
      // Empty hand avoids fertilising with bone meal or using another held item on the bush.
      const slot = await this.holdEmpty(centre)
      if (slot === null) return false
      await this.act(send => {
        this.host.navigator.clickBlock(send, crop, runtime, state.inventory.packetItem(slot), { hotbarSlot: slot })
        this.host.navigator.lookAt(send, centre)
      })
    } else {
      const action = (name: string) => ({ action: name, position: { x: crop.x, y: crop.y, z: crop.z }, face: 1 })
      const duration = crop.kind === 'melon_block' || crop.kind === 'pumpkin' ? 1600 : crop.kind === 'cocoa' ? 350 : crop.kind === 'bamboo' ? 1500 : 0
      if (duration) {
        if (await this.holdEmpty(centre) === null) return false
        if (crop.kind === 'bamboo' && !state.harvestable(crop.x, crop.y, crop.z)) return false
        const valid = () => crop.kind !== 'bamboo' || state.harvestable(crop.x, crop.y, crop.z)
        await this.act(send => this.host.navigator.lookAt(send, centre, { flags: ['block_action'], fields: { block_action: [action(valid() ? 'start_break' : 'abort_break')] } }))
        await this.ticks(duration, () => !valid() || state.cropAt(crop.x, crop.y, crop.z)?.kind !== crop.kind,
          send => this.host.navigator.lookAt(send, centre, { flags: ['block_action'], fields: { block_action: [action('continue_break')] } }))
        if (crop.kind === 'bamboo' && !state.harvestable(crop.x, crop.y, crop.z)) {
          await this.act(send => this.host.navigator.lookAt(send, centre, { flags: ['block_action'], fields: { block_action: [action('abort_break')] } }))
          return false
        }
        await this.act(send => this.host.navigator.lookAt(send, centre, { flags: ['block_action'], fields: { block_action: [action(valid() ? 'predict_break' : 'abort_break')] } }))
      } else {
        await this.act(send => this.host.navigator.lookAt(send, centre, { flags: ['block_action'], fields: { block_action: [action('start_break'), action('predict_break')] } }))
      }
      await this.act(send => this.host.navigator.lookAt(send, centre, { flags: ['block_action'], fields: { block_action: [action('stop_break')] } }))
    }
    return this.ticks(BREAK_MS, () => {
      const now = state.cropAt(crop.x, crop.y, crop.z)
      return crop.kind === 'sweet_berry_bush' ? now?.kind === crop.kind && now.growth < 3 : now?.kind !== crop.kind
    }, send => this.host.navigator.lookAt(send, centre))
  }

  private async holdEmpty (look: Position): Promise<number | null> {
    const slot = await this.freeHotbarSlot()
    if (slot < 0) { this.problem('emptyhand', this.inventoryFailure ?? 'Kein Platz zum Freiräumen eines Hotbar-Slots.'); return null }
    await this.act(send => send('mob_equipment', { runtime_entity_id: this.host.entityId(), item: this.host.state.inventory.packetItem(slot), slot, selected_slot: slot, window_id: 'inventory' }))
    this.equipped = null
    await this.ticks(150, () => false, send => this.host.navigator.lookAt(send, look))
    return slot
  }

  private async moveStack (move: Move, swap = false) {
    if (this.inventoryFailure) return false
    const token = this.token
    const inventory = this.host.state.inventory
    try {
      await this.act(send => {
        this.inventoryOpening = true
        this.inventoryClosing = false
        send('interact', { action_id: 'open_inventory', target_entity_id: this.host.entityId(), has_position: false })
      })
      if (!(await this.ticks(3000, () => this.inventoryWindow !== null))) {
        this.inventoryFailure = 'Der Server hat mein Inventarfenster nicht geöffnet.'
        return false
      }
      const box: { request?: Promise<StackResponse | null> } = {}
      await this.act(send => { box.request = (swap ? inventory.swap(send, move, this.host.now()) : inventory.place(send, move, this.host.now())).catch(() => null) })
      const response = await this.external(box.request!)
      this.equipped = null
      if (!response || (response.status !== 'ok' && response.status !== 0)) {
        this.inventoryFailure = response ? `Der Server hat das Umlagern abgelehnt (Status ${response.status}).` : 'Der Server hat das Umlagern nicht bestätigt.'
        return false
      }
      return true
    } finally {
      // The heartbeat also closes after cancellation and after a delayed open acknowledgement.
      if (this.token === token) this.inventoryClosing = true
    }
  }

  // Clear a hotbar slot without discarding items; only use a merge if the entire stack fits.
  private async freeHotbarSlot (): Promise<number> {
    const inventory = this.host.state.inventory
    const slots = inventory.slotList()
    const empty = slots.findIndex((slot, i) => i < 9 && slot === null)
    if (empty >= 0) return empty
    for (let from = 0; from < 9; from++) {
      const source = slots[from]!
      let to = slots.findIndex((slot, i) => i >= 9 && slot === null)
      if (to < 0) to = slots.findIndex((slot, i) => i !== from && slot !== null && slot.name === source.name &&
        slot.raw !== null && source.raw !== null && isDeepStrictEqual({ ...slot.raw as object, count: 0, stack_id: 0 }, { ...source.raw as object, count: 0, stack_id: 0 }) &&
        slot.count + source.count <= stackSize(source.name))
      if (to < 0) continue
      const move = { name: source.name, count: source.count, from: { container: playerContainer(from), slot: from, stackId: source.stackId },
        to: { container: playerContainer(to), slot: to, stackId: slots[to]?.stackId ?? 0 } }
      if (!(await this.moveStack(move))) return -1
      return inventory.slotList()[from] === null ? from : -1
    }
    return -1
  }

  private collectBamboo () { return this.collectDrops(['bamboo'], 'Sammelt Bambus ein') }

  // Bamboo bases and tree stumps obstruct their column, so collect from safe neighbouring positions as well. A drop that cannot
  // be reached (one on leaves, say) is left for this round at that place; once it has fallen further it is tried again.
  private async collectDrops (names: readonly string[], activity: string, where: (item: ItemEntity) => boolean = () => true) {
    const state = this.host.state
    const anchor = this.anchor!
    for (let attempt = 0; attempt < 256 && this.hasFreeSlot(); attempt++) {
      const drop = this.openDrop(names, where)
      if (!drop) return
      this.setActivity(activity)
      const [id, item] = drop
      const column = dropColumn(item)
      const spots: Stand[] = []
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        const x = column.x + dx; const z = column.z + dz
        if (Math.hypot(x + .5 - anchor.x, z + .5 - anchor.z) > this.radius) continue
        for (const feetY of [Math.floor(item.position.y), Math.floor(item.position.y) - .5, Math.floor(item.position.y) - 1]) {
          if (state.canStandAt(x + .5, z + .5, feetY)) spots.push({ x, z, feetY })
        }
      }
      // Nearest to the drop first: from a neighbouring column it can lie just out of pickup range (near the far edge of its
      // block), so a failed pickup goes on to the next spot.
      const away = (s: Stand) => Math.hypot(s.x + .5 - item.position.x, s.z + .5 - item.position.z, s.feetY - item.position.y)
      spots.sort((a, b) => away(a) - away(b))
      if (!spots.length) {
        const freed = await this.clearLeavesAt(column, Math.floor(item.position.y))
        if (freed) spots.push(freed)
      }
      const taken = () => state.items.get(id)?.uniqueId !== item.uniqueId
      for (const spot of spots.slice(0, DROP_SPOTS)) {
        if (taken()) break
        if (!(await this.goTo(spot, 'Drop'))) continue
        if (await this.ticks(PICKUP_MS, taken, send => this.host.navigator.lookAt(send, state.items.get(id)?.position ?? item.position))) break
      }
      if (state.items.get(id)?.uniqueId === item.uniqueId) {
        log(`Drop ${shortName(item.name)} bei (${fixed(item.position.x)}, ${fixed(item.position.y)}, ${fixed(item.position.z)}) nicht erreicht.`)
        this.droppedOut.add(dropKey(id, item))
      }
    }
  }

  // A drop under a low crown or a bush has no standing place around it: breaks the natural leaves at the feet and head of the
  // nearest neighbouring columns whose other blocks there have no collision, and returns the first that becomes standable.
  private async clearLeavesAt (column: { x: number; z: number }, feetY: number): Promise<Stand | null> {
    const state = this.host.state
    const anchor = this.anchor!
    const p = state.position!
    const leaf = (b: Block) => /_leaves$/.test(state.blockNameAt(b.x, b.y, b.z) ?? '') &&
      ((state.treeFlagsAt(b.x, b.y, b.z) ?? 0) & TREE_LEAVES_PERSISTENT) === 0
    const free = (b: Block) => leaf(b) || state.collisionAt(b.x, b.y, b.z)?.boxes.length === 0
    const columns: Block[] = []
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const x = column.x + dx; const z = column.z + dz
      if (Math.hypot(x + .5 - anchor.x, z + .5 - anchor.z) > this.radius) continue
      const body = [{ x, y: feetY, z }, { x, y: feetY + 1, z }]
      if (body.some(leaf) && body.every(free)) columns.push({ x, y: feetY, z })
    }
    // Nearest to the bot first: that is the edge of the bush, where it can walk in; an inner column would stay walled in by
    // the leaves around it. A neighbouring column is close enough to pick the drop up, as for the other spots.
    columns.sort((a, b) => Math.hypot(a.x + .5 - p.x, a.z + .5 - p.z) - Math.hypot(b.x + .5 - p.x, b.z + .5 - p.z))
    for (const c of columns.slice(0, DROP_SPOTS)) {
      for (const b of [{ ...c, y: c.y + 1 }, c]) {
        if (!leaf(b)) continue
        const stand = this.standNear(b)
        if (!stand || !(await this.goTo(stand, 'Laub'))) break
        this.setActivity('Räumt Laub weg')
        if (!(await this.breakBlock(b, TREE_BREAK_MS.leaves, sight(state, state.position!, b).aim))) break
      }
      if (state.canStandAt(c.x + .5, c.z + .5, c.y)) return { x: c.x, z: c.z, feetY: c.y }
    }
    return null
  }

  // The nearest drop of `names` within the radius that was not given up at its current place in this round.
  private openDrop (names: readonly string[], where: (item: ItemEntity) => boolean = () => true) {
    const anchor = this.anchor!
    return nearestDrop(this.host.state, (id, item) => names.includes(shortName(item.name)) && where(item) && !this.droppedOut.has(dropKey(id, item)) &&
      Math.hypot(item.position.x - anchor.x, item.position.z - anchor.z) <= this.radius)
  }

  // Walks onto the columns of drops around the standing place until they are picked up (at most PICKUP_WALKS walks).
  private async collect (stand: Stand, lookAt: Position) {
    this.setActivity('Sammelt ein')
    const look = { x: lookAt.x + .5, y: lookAt.y, z: lookAt.z + .5 }
    await this.ticks(600, () => false, send => this.host.navigator.lookAt(send, look))
    const skipped = new Set<string>()
    for (let walk = 0; walk < PICKUP_WALKS; walk++) {
      const drop = nearestDrop(this.host.state, (id, item) => !skipped.has(id) &&
        Math.max(Math.abs(Math.floor(item.position.x) - stand.x), Math.abs(Math.floor(item.position.z) - stand.z)) <= 2 &&
        Math.abs(item.position.y - stand.feetY) <= 3)
      if (!drop) return
      const p = this.host.state.position!
      const [id, item] = drop
      const column = dropColumn(item)
      if (Math.floor(p.x) !== column.x || Math.floor(p.z) !== column.z) {
        const status = await this.walk(column.x, column.z, 'Drop')
        if (status !== 'arrived') { skipped.add(id); continue }
      }
      if (!(await this.ticks(PICKUP_MS, () => !this.host.state.items.has(id), send => this.host.navigator.lookAt(send, look)))) skipped.add(id)
    }
  }

  // Replants harvested spots with the same crop, cluster by cluster; spots without seed are kept for later.
  private async plantAll (spots: Spot[], tally: Tally) {
    let remaining = spots.filter(spot => this.plantable(spot))
    for (const spot of remaining) this.pendingReplants.set(`${spot.x}:${spot.y}:${spot.z}`, { ...spot })
    while (remaining.length) {
      const choice = this.standFor(remaining)
      remaining = remaining.filter(spot => !choice.members.includes(spot))
      if (!choice.stand || !(await this.goTo(choice.stand, 'Feld'))) { this.unplanted.push(...choice.members); tally.unplanted += choice.members.length; continue }
      this.setActivity('Pflanzt')
      for (const spot of choice.members) {
        if (!this.plantable(spot)) continue
        const result = await this.plant(spot)
        if (result === 'planted') tally.planted++
        else { this.unplanted.push(spot); tally.unplanted++ }
        this.pendingReplants.delete(`${spot.x}:${spot.y}:${spot.z}`)
      }
    }
  }

  private plantable (spot: Spot) {
    const state = this.host.state
    return state.blockNameAt(spot.x, spot.y, spot.z) === 'minecraft:air' &&
      (spot.kind === 'cocoa' ? this.cocoaSupport(spot) !== null : !!CROPS[spot.kind] && state.blockNameAt(spot.x, spot.y - 1, spot.z) === 'minecraft:farmland')
  }

  private cocoaSupport (spot: Spot) {
    // Bedrock direction points into the support: south, west, north, east.
    const offset = [[0, 1, 2], [-1, 0, 5], [0, -1, 3], [1, 0, 4]][spot.direction ?? -1]
    if (!offset) return null
    const [dx, dz, face] = offset
    const position = { x: spot.x + dx, y: spot.y, z: spot.z + dz }
    const name = this.host.state.blockNameAt(position.x, position.y, position.z)
    if (!name || !/^minecraft:(?:stripped_)?jungle_(?:log|wood)$/.test(name)) return null
    return { position, face, clickPos: { x: face === 4 ? 0 : face === 5 ? 1 : .5, y: .5, z: face === 2 ? 0 : face === 3 ? 1 : .5 } }
  }

  private async plant (spot: Spot): Promise<'planted' | 'failed' | 'no_seed'> {
    const state = this.host.state
    const seed = CROPS[spot.kind]!
    const support = spot.kind === 'cocoa' ? this.cocoaSupport(spot) : null
    if (spot.kind === 'cocoa' && !support) return 'failed'
    const soilTop = support ? { x: spot.x + .5, y: spot.y + .5, z: spot.z + .5 } : { x: spot.x + .5, y: spot.y - .0625, z: spot.z + .5 }
    const slot = await this.holdSeed(seed, soilTop)
    if (slot === null) return 'no_seed'
    const soil = support?.position ?? { x: spot.x, y: spot.y - 1, z: spot.z }
    const soilRuntime = state.blockRuntimeIdAt(soil.x, soil.y, soil.z)
    if (soilRuntime === null) return 'failed'
    // Ends the break state left from harvesting; without it the server destroys the new crop in the same tick (verified live).
    const position = { x: spot.x, y: spot.y, z: spot.z }
    await this.act(send => this.host.navigator.lookAt(send, soilTop, { flags: ['block_action'], fields: { block_action: [{ action: 'abort_break', position, face: 1 }] } }))
    await this.ticks(150, () => false, send => this.host.navigator.lookAt(send, soilTop))
    const held = state.inventory.packetItem(slot)
    await this.act(send => {
      this.host.navigator.clickBlock(send, soil, soilRuntime, held, { face: support?.face ?? 1, clickPos: support?.clickPos ?? { x: .5, y: 1, z: .5 }, hotbarSlot: slot })
      // The server handles the click only together with an input packet.
      this.host.navigator.lookAt(send, soilTop)
    })
    const grown = () => state.cropAt(spot.x, spot.y, spot.z)?.kind === spot.kind
    const look = (send: Send) => this.host.navigator.lookAt(send, soilTop)
    if (!(await this.ticks(PLANT_MS, grown, look))) { log(`(${spot.x}, ${spot.y}, ${spot.z}) nicht gepflanzt.`); return 'failed' }
    await this.ticks(PLANT_CONFIRM_MS, () => false, look)
    if (!grown()) { log(`(${spot.x}, ${spot.y}, ${spot.z}): Pflanze gleich wieder zerstört.`); return 'failed' }
    return 'planted'
  }

  // Puts a stack of the seed into the hotbar if needed and selects it; returns the hotbar slot, or null without seed.
  private async holdSeed (seed: string, lookAt: Position): Promise<number | null> {
    const inventory = this.host.state.inventory
    const matches = (slot: Slot | null) => slot !== null && shortName(slot.name) === seed
    let slots = inventory.slotList()
    let index = slots.findIndex((slot, i) => i < 9 && matches(slot))
    if (index < 0) {
      const from = slots.findIndex(matches)
      if (from < 0) return null
      const empty = slots.findIndex((slot, i) => i < 9 && slot === null)
      const to = empty < 0 ? 0 : empty
      const source = slots[from]!
      log(`Lege ${source.count} ${seed} aus Slot ${from} in die Hotbar (${to}).`)
      const move = { name: source.name, count: source.count, from: { container: playerContainer(from), slot: from, stackId: source.stackId }, to: { container: playerContainer(to), slot: to, stackId: slots[to]?.stackId ?? 0 } }
      if (!(await this.moveStack(move, empty < 0))) { log('Saatgut ließ sich nicht in die Hotbar legen.'); return null }
      slots = inventory.slotList()
      index = matches(slots[to]) ? to : -1
      if (index < 0) return null
    }
    const slot = slots[index]!
    if (this.equipped?.slot !== index || this.equipped.stackId !== slot.stackId) {
      const item = inventory.packetItem(index)
      await this.act(send => send('mob_equipment', { runtime_entity_id: this.host.entityId(), item, slot: index, selected_slot: index, window_id: 'inventory' }))
      await this.ticks(300, () => false, send => this.host.navigator.lookAt(send, lookAt))
      this.equipped = { slot: index, stackId: slot.stackId }
    }
    return index
  }

  // ---- trees (lumberjack) ----

  /** True while the bot stands on dirt it placed; commands and sleep wait until it is down again. */
  get elevated () {
    if (this.mode !== 'lumberjack' || !this.pillar.size) return false
    const p = this.host.state.position
    if (!p) return false
    const blocks = this.pillar.list()
    return blocks.some(b => b.x === Math.floor(p.x) && b.z === Math.floor(p.z)) && p.y - EYE_HEIGHT > blocks[0].y + .5
  }

  /** Whether other targets must wait: the bot is on its pillar and the descent has not failed. */
  get climbing () { return this.leaving || (this.elevated && !this.stuck) }

  /** Ends the running round and climbs down the pillar; runs on while the mode is paused or off. */
  leavePillar () {
    if (this.leaving || this.stuck || !this.elevated) return
    this.cancel()
    this.leaving = true
    const token = this.token
    log('Steigt vom Erdturm ab.')
    this.descendPillar().catch((error: unknown) => {
      if (!(error instanceof Cancelled) && this.token === token) log('Abstieg: ' + (error instanceof Error ? error.message : String(error)))
    }).finally(() => {
      if (this.token !== token) return
      this.leaving = false
      // A failed descent must not hold back commands for ever; the next round tries again.
      this.stuck = this.elevated
      this.host.publish()
    })
  }

  // Breaks the placed dirt under the feet from the top down; the navigator lets the bot fall one block each time.
  private async descendPillar () {
    const state = this.host.state
    this.stuck = false
    for (let block = this.pillar.top(); block; block = this.pillar.top()) {
      const name = state.blockNameAt(block.x, block.y, block.z)
      if (name === null) return
      if (!isPillarBlock(name)) { this.pillar.remove(block); continue }
      const p = state.position!
      if (Math.floor(p.x) !== block.x || Math.floor(p.z) !== block.z || Math.abs(p.y - EYE_HEIGHT - block.y - 1) > .05) return
      this.setActivity('Baut ab')
      const top = block
      if (!(await this.breakBlock(top, TREE_BREAK_MS.dirt, { point: { x: top.x + .5, y: top.y + .999, z: top.z + .5 }, face: 1 }))) {
        this.problem('descent', `Ich komme nicht von meinem Erdturm bei (${top.x}, ${top.y}, ${top.z}) herunter.`)
        return
      }
      this.pillar.pop()
      await this.ticks(2000, () => !this.host.navigator.airborne && Math.abs(state.position!.y - EYE_HEIGHT - top.y) < .05)
    }
  }

  /** Breaks a block by hand: start, continue every tick until the server breaks it or `ms` passed, then predict and stop. */
  private async breakBlock (block: Block, ms: number, aim: Aim) {
    const state = this.host.state
    const before = state.blockRuntimeIdAt(block.x, block.y, block.z)
    if (before === null) return false
    const changed = () => state.blockRuntimeIdAt(block.x, block.y, block.z) !== before
    const position = { x: block.x, y: block.y, z: block.z }
    const look = (send: Send, action: string) => this.host.navigator.lookAt(send, aim.point, { flags: ['block_action'], fields: { block_action: [{ action, position, face: aim.face }] } })
    await this.act(send => look(send, 'start_break'))
    await this.ticks(ms, changed, send => look(send, 'continue_break'))
    if (!changed()) await this.act(send => look(send, 'predict_break'))
    await this.act(send => look(send, 'stop_break'))
    if (await this.ticks(1000, changed, send => this.host.navigator.lookAt(send, aim.point))) return true
    await this.act(send => look(send, 'abort_break'))
    log(`(${block.x}, ${block.y}, ${block.z}) nicht abgebaut.`)
    return false
  }

  // Breaks one log of a tree if it is in reach, the leaves on the line of sight first. Logs already gone count as done.
  private async breakTreeBlock (log: Block, species: TreeSpecies, gone: Set<string>) {
    const state = this.host.state
    const name = state.blockNameAt(log.x, log.y, log.z)
    if (name === null) return false
    if (name !== species.log) { gone.add(blockKey(log)); return true }
    const eye = state.position!
    const view = sight(state, eye, log, gone)
    if (view.blocked || this.eyeDistance({ x: log.x + .5, y: log.y + .5, z: log.z + .5 }) > REACH) return false
    for (const leaf of view.leaves) {
      if (!/_leaves$/.test(state.blockNameAt(leaf.x, leaf.y, leaf.z) ?? '')) continue
      await this.breakBlock(leaf, TREE_BREAK_MS.leaves, sight(state, eye, leaf, gone).aim)
    }
    if (!(await this.breakBlock(log, TREE_BREAK_MS.log, sight(state, eye, log, gone).aim))) return false
    gone.add(blockKey(log))
    return true
  }

  private async breakReachable (tree: Tree, gone: Set<string>) {
    for (const log of tree.logs) {
      if (!gone.has(blockKey(log))) await this.breakTreeBlock(log, tree.species, gone)
    }
  }

  // Jumps and places dirt under the feet in the first tick the feet are a block higher (verified live). The held count is
  // predicted, because the server does not always report the new count before the next click. Returns why it failed, or null.
  private async placeUnderFeet (column: Block): Promise<string | null> {
    const state = this.host.state
    const feet = Math.round(state.position!.y - EYE_HEIGHT)
    const target = { x: column.x, y: feet, z: column.z }
    const below = { x: column.x, y: feet - 1, z: column.z }
    const slot = await this.holdSeed(PILLAR_BLOCK, { x: column.x + .5, y: feet, z: column.z + .5 })
    if (slot === null) { this.problem('dirt', 'Mir fehlt Erde zum Hochbauen; hohe Bäume bleiben stehen.'); return 'keine Erde in der Hand' }
    const runtime = state.blockRuntimeIdAt(below.x, below.y, below.z)
    if (runtime === null) return 'Block unter den Füßen unbekannt'
    const model = state.inventory.slotList()[slot]?.count ?? 0
    if (!this.dirtHand || this.dirtHand.slot !== slot || this.dirtHand.model !== model) this.dirtHand = { slot, model, count: model }
    const hand = this.dirtHand
    if (!(await this.ticks(1000, () => !this.host.navigator.airborne))) return 'steht nicht still'
    if (!this.host.navigator.jump(89)) return 'Sprung nicht möglich'
    // Recorded before the click, so a pillar interrupted mid-jump is still cleaned up.
    this.pillar.push(target)
    const placed = () => isPillarBlock(state.blockNameAt(target.x, target.y, target.z))
    let clicked = false
    await this.ticks(2000, () => clicked && !this.host.navigator.airborne, send => {
      if (clicked || state.position!.y - EYE_HEIGHT < feet + 1) return
      this.host.navigator.clickBlock(send, below, runtime, { ...state.inventory.packetItem(slot), count: hand.count }, { face: 1, clickPos: { x: .5, y: 1, z: .5 }, hotbarSlot: slot })
      clicked = true
    })
    if (!placed()) await this.ticks(1000, placed)
    if (!placed()) {
      this.pillar.remove(target)
      this.dirtHand = null
      return `Erde bei (${target.x}, ${target.y}, ${target.z}) nicht gesetzt${clicked ? '' : ' (Sprung zu niedrig)'}`
    }
    hand.count--
    const height = state.position!.y - EYE_HEIGHT
    return Math.abs(height - feet - 1) < .05 ? null : `steht nach dem Setzen auf ${height.toFixed(2)} statt ${feet + 1}`
  }

  // Why `log` cannot be broken from where the bot stands (for the log).
  private whyNot (log: Block, gone: Set<string>) {
    const view = sight(this.host.state, this.host.state.position!, log, gone)
    const distance = this.eyeDistance({ x: log.x + .5, y: log.y + .5, z: log.z + .5 })
    return `(${log.x}, ${log.y}, ${log.z}) ${view.blocked ? 'verdeckt von ' + view.blocked.name : `Abstand ${distance.toFixed(2)}`}`
  }

  // From the trunk column: breaks what is reachable, frees the headroom and builds one dirt block higher, until every log is
  // gone. Returns why it stopped with logs left, or null.
  private async pillarUp (tree: Tree, gone: Set<string>): Promise<string | null> {
    const state = this.host.state
    const { base, species } = tree
    if (!(await this.goTo({ x: base.x, z: base.z, feetY: base.y }, species.label + 'nstamm'))) return 'Stammspalte nicht erreicht'
    // The prediction holds within one climb only: dirt picked up since (the descent's, say) can bring the count back to the
    // model it was derived from, and a wrong count in the click makes the server refuse every placement.
    this.dirtHand = null
    const stop = (reason: string) => {
      const left = tree.logs.filter(l => !gone.has(blockKey(l))).map(l => this.whyNot(l, gone))
      return `${reason} auf Höhe ${(state.position!.y - EYE_HEIGHT).toFixed(2)}; ${left.join(', ')}`
    }
    for (;;) {
      this.setActivity('Fällt ' + species.label)
      await this.breakReachable(tree, gone)
      if (tree.logs.every(log => gone.has(blockKey(log)))) return null
      // Higher only while a log is left above the eyes; the dirt in the inventory is the only other limit.
      if (!tree.logs.some(l => !gone.has(blockKey(l)) && l.y + .5 > state.position!.y)) return stop('kein Stamm mehr über mir')
      this.setActivity('Baut hoch')
      const feet = Math.round(state.position!.y - EYE_HEIGHT)
      for (const dy of [2, 3]) {
        const b = { x: base.x, y: feet + dy, z: base.z }
        const name = state.blockNameAt(b.x, b.y, b.z)
        if (name === species.log) { if (!(await this.breakTreeBlock(b, species, gone))) return stop(`Stamm über dem Kopf (y ${b.y}) nicht abgebaut`) }
        else if (name !== null && /_leaves$/.test(name)) { if (!(await this.breakBlock(b, TREE_BREAK_MS.leaves, { point: { x: b.x + .5, y: b.y + .001, z: b.z + .5 }, face: 0 }))) return stop(`Laub über dem Kopf (y ${b.y}) nicht abgebaut`) }
        else if (name === null || !isAir(name)) return stop(`kein Platz über dem Kopf: ${name ?? 'unbekannt'}`)
      }
      const failed = await this.placeUnderFeet(base)
      if (failed) return stop(failed)
    }
  }

  // A standing column near `target` from which it is reachable with a free line of sight, nearest to the bot first.
  private standNear (target: Block): Stand | null {
    const state = this.host.state
    const p = state.position!
    let best: { stand: Stand; distance: number } | null = null
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (!dx && !dz) continue
      const x = target.x + dx; const z = target.z + dz
      for (const feetY of [target.y + 1, target.y + .5, target.y, target.y - .5, target.y - 1, target.y - 2, target.y - 3]) {
        if (!state.canStandAt(x + .5, z + .5, feetY)) continue
        // On top of leaves (a bush, a crown) there is rarely a way up; look lower in the column.
        if (/_leaves$/.test(state.blockNameAt(x, Math.ceil(feetY) - 1, z) ?? '')) continue
        const eye = { x: x + .5, y: feetY + EYE_HEIGHT, z: z + .5 }
        if (Math.hypot(target.x + .5 - eye.x, target.y + .5 - eye.y, target.z + .5 - eye.z) > REACH || sight(state, eye, target).blocked) continue
        const distance = Math.hypot(x + .5 - p.x, z + .5 - p.z)
        if (!best || distance < best.distance) best = { stand: { x, z, feetY }, distance }
        break
      }
    }
    return best?.stand ?? null
  }

  // Removes dirt of a pillar left by a disconnect, restart or failed descent, only where dirt still stands.
  private async clearPillarRemains () {
    const state = this.host.state
    if (this.elevated) await this.descendPillar()
    for (const block of this.pillar.list().reverse()) {
      const name = state.blockNameAt(block.x, block.y, block.z)
      if (name === null) continue
      if (!isPillarBlock(name)) { this.pillar.remove(block); continue }
      const stand = this.standNear(block)
      if (!stand || !(await this.goTo(stand, 'Erdturm'))) { this.problem('pillar:' + blockKey(block), `Alte Erde bei (${block.x}, ${block.y}, ${block.z}) erreiche ich nicht.`); continue }
      this.setActivity('Räumt Erde ab')
      if (await this.breakBlock(block, TREE_BREAK_MS.dirt, sight(state, state.position!, block).aim)) this.pillar.remove(block)
    }
  }

  // Waits up to DECAY_MS for the natural leaves of a felled tree to decay, collects drops on the bot's level meanwhile (given-up ones
  // again every DECAY_CHECK_MS) and calls `between` after each pass; at the end it collects the rest.
  private async waitForDecay (tree: Tree, between: () => Promise<void>) {
    const state = this.host.state
    const { base, species } = tree
    const top = (tree.logs.at(-1)?.y ?? base.y) + 3
    // Only leaves without any other log within LEAF_RANGE decay; those of a neighbouring tree would keep the bot waiting.
    const natural = () => {
      const logs: Block[] = []
      for (let x = base.x - 4 - LEAF_RANGE; x <= base.x + 4 + LEAF_RANGE; x++) for (let z = base.z - 4 - LEAF_RANGE; z <= base.z + 4 + LEAF_RANGE; z++) {
        for (let y = base.y - LEAF_RANGE; y <= top + LEAF_RANGE; y++) if (/_(?:log|wood|stem|hyphae)$/.test(state.blockNameAt(x, y, z) ?? '')) logs.push({ x, y, z })
      }
      for (let x = base.x - 4; x <= base.x + 4; x++) for (let z = base.z - 4; z <= base.z + 4; z++) for (let y = base.y; y <= top; y++) {
        if (state.blockNameAt(x, y, z) !== species.leaves || ((state.treeFlagsAt(x, y, z) ?? 0) & TREE_LEAVES_PERSISTENT) !== 0) continue
        if (!logs.some(l => Math.abs(l.x - x) + Math.abs(l.y - y) + Math.abs(l.z - z) <= LEAF_RANGE)) return true
      }
      return false
    }
    const drops = [...species.drops, PILLAR_BLOCK]
    // While waiting, only drops on the bot's level; those still on the leaves come down with them or are collected at the end.
    const level = (item: ItemEntity) => Math.abs(item.position.y - (state.position!.y - EYE_HEIGHT)) <= 1.5
    const lying = () => this.openDrop(drops, level) !== null
    const until = this.host.now() + DECAY_MS
    let retryAt = this.host.now() + DECAY_CHECK_MS
    for (;;) {
      await this.collectDrops(drops, 'Sammelt Holz ein', level)
      await between()
      const left = until - this.host.now()
      if (!natural() || left <= 0 || !this.hasFreeSlot()) break
      this.setActivity('Wartet auf Laubzerfall')
      await this.ticks(Math.max(50, Math.min(retryAt - this.host.now(), left)), lying)
      // Every DECAY_CHECK_MS drops given up before are tried again.
      if (this.host.now() >= retryAt) { this.droppedOut.clear(); retryAt = this.host.now() + DECAY_CHECK_MS }
    }
    await this.collectDrops(drops, 'Sammelt Holz ein')
  }

  // Plants a sapling on the trunk base: from drops, the inventory or a chest. Same click recipe as for crops.
  private async plantSapling (spot: Block, species: TreeSpecies, search = true): Promise<'planted' | 'failed' | 'no_sapling' | 'blocked'> {
    const state = this.host.state
    const block = 'minecraft:' + species.sapling
    const name = state.blockNameAt(spot.x, spot.y, spot.z)
    if (name === block) return 'planted'
    const soil = { x: spot.x, y: spot.y - 1, z: spot.z }
    if (name === null || !isAir(name) || !TREE_SOIL.test(state.blockNameAt(soil.x, soil.y, soil.z) ?? '')) return 'failed'
    const safe = () => species.id !== 'spruce' || canPlantSpruce(state, spot)
    if (!safe()) return 'blocked'
    const have = () => this.count(state.inventory.slotList(), species.sapling) > 0
    if (!have() && search) await this.collectDrops([species.sapling], 'Sammelt Setzlinge ein')
    if (!have() && search) await this.fetchFromChest(species.sapling, RESERVE[species.sapling] ?? 1)
    if (!have()) return 'no_sapling'
    const stand = this.standNear(soil)
    if (!stand || !(await this.goTo(stand, 'Setzling'))) return 'failed'
    this.setActivity('Pflanzt Setzling')
    const soilTop = { x: spot.x + .5, y: spot.y, z: spot.z + .5 }
    const slot = await this.holdSeed(species.sapling, soilTop)
    if (slot === null) return 'no_sapling'
    const soilRuntime = state.blockRuntimeIdAt(soil.x, soil.y, soil.z)
    if (soilRuntime === null) return 'failed'
    await this.act(send => this.host.navigator.lookAt(send, soilTop, { flags: ['block_action'], fields: { block_action: [{ action: 'abort_break', position: { ...spot }, face: 1 }] } }))
    await this.ticks(150, () => false, send => this.host.navigator.lookAt(send, soilTop))
    const held = state.inventory.packetItem(slot)
    let blocked = false
    await this.act(send => {
      // Walking, fetching and equipping yield; check again in the tick that sends the planting click.
      if (!safe()) { blocked = true; return }
      this.host.navigator.clickBlock(send, soil, soilRuntime, held, { face: 1, clickPos: { x: .5, y: 1, z: .5 }, hotbarSlot: slot })
      this.host.navigator.lookAt(send, soilTop)
    })
    if (blocked) return 'blocked'
    const grown = () => state.blockNameAt(spot.x, spot.y, spot.z) === block
    const look = (send: Send) => this.host.navigator.lookAt(send, soilTop)
    if (!(await this.ticks(PLANT_MS, grown, look))) { log(`Setzling bei (${spot.x}, ${spot.y}, ${spot.z}) nicht gepflanzt.`); return 'failed' }
    await this.ticks(PLANT_CONFIRM_MS, () => false, look)
    return grown() ? 'planted' : 'failed'
  }

  // Fetches `name` from the chests in the area up to `count` in the inventory, once per round.
  private async fetchFromChest (name: string, count: number) {
    if (this.fetched.has(name)) return
    this.fetched.add(name)
    this.setActivity('Holt ' + name)
    const planner: ChestPlanner = (inventory: Inventory, window, moved) => {
      const own = inventory.slotList()
      const full = window.slots.find(slot => slot && shortName(slot.name) === name)?.name
      if (this.count(own, name) >= count || !full) return { stop: moved ? 'done' : 'source_empty' } as TransferStep
      return nextTransfer(window.slots, () => CHEST_CONTAINER, own, playerContainer, full, count - this.count(own, name))
    }
    const result = await this.visitChests(planner, true, ['minecraft:' + name])
    log(`${name} aus Kiste: ${result ?? 'keine Kiste'}.`)
  }

  private freeSlots () { return this.host.state.inventory.slotList().filter(slot => slot === null).length }

  // Birch and spruce round: old pillars and lying tree drops first, remembered sapling spots, then the trees nearest to the bot.
  private async fellTrees (tally: Tally) {
    const selected = () => Object.values(SPECIES).filter(species => this.woodSettings.woods[species.id])
    if (!selected().length) return
    const state = this.host.state
    const anchor = this.anchor!
    await this.clearPillarRemains()
    await this.collectDrops([...new Set(selected().flatMap(species => species.drops)), PILLAR_BLOCK], 'Sammelt Holz ein')
    for (const pending of [...this.saplingSpots]) {
      if (!this.woodSettings.woods[pending.species.id]) continue
      const result = await this.plantSapling(pending.spot, pending.species)
      if (result === 'planted') tally.saplings++
      if (result === 'planted' || result === 'failed') this.saplingSpots = this.saplingSpots.filter(p => p !== pending)
    }
    for (const tree of [...this.unfinished.values()]) {
      if (!this.woodSettings.woods[tree.species.id]) continue
      if (!(await this.treeRoom())) return
      await this.tryTree(tree.base, () => this.fellRest(tree, tally))
    }
    this.setActivity('Sucht Bäume')
    const centre = { x: anchor.x, y: state.position!.y, z: anchor.z }
    // Logs left of unfinished trees have their trunk base in the air; they are not new trees.
    const left = new Set([...this.unfinished.values()].flatMap(tree => tree.logs.map(blockKey)))
    let candidates: { base: Block; species: TreeSpecies }[] = []
    for (const species of selected()) {
      const found = await this.external(state.searchBlocks(species.log, 100, centre)).catch((error: unknown) => {
        if (error instanceof WorldError) { log('Baumsuche nicht möglich: ' + error.message); return null }
        throw error
      })
      if (!found) continue
      const all = treeBases(state, found.hits, species, state.position!)
        .filter(base => Math.hypot(base.x + .5 - anchor.x, base.z + .5 - anchor.z) <= this.radius && !left.has(blockKey(base)))
      const bases = all.filter(base => !this.skippedTrees.has(blockKey(base)))
      log(`${bases.length} ${species.label}(n) im Bereich${all.length > bases.length ? `, ${all.length - bases.length} übersprungen` : ''}.`)
      candidates.push(...bases.map(base => ({ base, species })))
    }
    while (candidates.length) {
      candidates = candidates.filter(({ species }) => this.woodSettings.woods[species.id])
      if (!candidates.length || !(await this.treeRoom())) return
      const p = state.position!
      candidates.sort((a, b) => Math.hypot(a.base.x + .5 - p.x, a.base.z + .5 - p.z) - Math.hypot(b.base.x + .5 - p.x, b.base.z + .5 - p.z))
      const { base, species } = candidates.shift()!
      if (!this.woodSettings.woods[species.id]) continue
      await this.tryTree(base, () => this.fellTree(base, species, tally))
    }
  }

  // At least TREE_FREE_SLOTS free slots, after a deposit if needed.
  private async treeRoom () {
    if (this.freeSlots() >= TREE_FREE_SLOTS) return true
    await this.deposit()
    if (this.freeSlots() >= TREE_FREE_SLOTS) return true
    this.problem('full', 'Mein Inventar ist zu voll zum Baumfällen.')
    return false
  }

  // Runs one felling attempt. A rejected tree is skipped from now on, a failed one (walk, logs left) after TREE_ATTEMPTS.
  private async tryTree (base: Block, fell: () => Promise<FellResult>) {
    const id = blockKey(base)
    const result = await fell()
    if (result === 'skip') { this.skippedTrees.add(id); return }
    if (result !== 'failed') { this.treeFailures.delete(id); return }
    const failures = (this.treeFailures.get(id) ?? 0) + 1
    this.treeFailures.set(id, failures)
    if (failures < TREE_ATTEMPTS) return
    this.skippedTrees.add(id)
    // The logs left standing would otherwise come back as trees of their own, with their base in the air.
    for (const left of this.unfinished.get(id)?.logs ?? []) this.skippedTrees.add(blockKey(left))
    this.unfinished.delete(id)
    this.problem('tree:' + id, `Den Baum bei (${base.x}, ${base.y}, ${base.z}) schaffe ich nach ${failures} Versuchen nicht.`)
  }

  // Fells one tree found by the search.
  private async fellTree (base: Block, species: TreeSpecies, tally: Tally): Promise<FellResult> {
    const scan = scanTree(this.host.state, base, species)
    if ('rejected' in scan) {
      if (scan.rejected === 'unknown' || scan.rejected === 'no_log') return 'later'
      log(`${species.label} bei (${base.x}, ${base.y}, ${base.z}) übersprungen: ${scan.rejected}.`)
      return 'skip'
    }
    return this.fell(scan.tree, tally)
  }

  // Finishes a tree whose upper logs were left standing in an earlier round (unknown blocks are kept).
  private async fellRest (tree: Tree, tally: Tally): Promise<FellResult> {
    const state = this.host.state
    const logs = tree.logs.filter(l => (state.blockNameAt(l.x, l.y, l.z) ?? tree.species.log) === tree.species.log)
    log(`${tree.species.label} bei (${tree.base.x}, ${tree.base.y}, ${tree.base.z}): ${logs.length} Stamm/Stämme übrig.`)
    const result = await this.fell({ ...tree, logs }, tally)
    if (result === 'done' || result === 'skip') this.unfinished.delete(blockKey(tree.base))
    return result
  }

  // Plans a straight access corridor through natural leaves, from a real standing place outside the crown to the trunk.
  private planTreeAccess (tree: Tree): Stand[] | null {
    const state = this.host.state
    const { base, species } = tree
    const terrain = new Terrain((x, y, z) => state.blockNameAt(x, y, z) === species.leaves &&
      ((state.treeFlagsAt(x, y, z) ?? TREE_LEAVES_PERSISTENT) & TREE_LEAVES_PERSISTENT) === 0
      ? { boxes: [], support: false } : state.collisionAt(x, y, z))
    const paths: Stand[][] = []
    // shortcut: corridors stay at trunk-base height; add stepped corridors if crowns on slopes need clearing.
    for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const path: Stand[] = []
      for (let distance = 1; distance <= MAX_SPREAD + 1; distance++) {
        const x = base.x + dx * distance; const z = base.z + dz * distance
        if (Math.hypot(x + .5 - this.anchor!.x, z + .5 - this.anchor!.z) > this.radius || !terrain.canStandAt(x + .5, z + .5, base.y)) break
        path.unshift({ x, z, feetY: base.y })
        if (!state.canStandAt(x + .5, z + .5, base.y)) continue
        if (path.length > 1) paths.push(path)
        break
      }
    }
    const p = state.position!
    paths.sort((a, b) => Math.hypot(a[0].x + .5 - p.x, a[0].z + .5 - p.z) - Math.hypot(b[0].x + .5 - p.x, b[0].z + .5 - p.z))
    return paths[0] ?? null
  }

  private async openTreeAccess (path: Stand[], species: TreeSpecies): Promise<boolean> {
    const state = this.host.state
    if (!(await this.goTo(path[0], 'Laubzugang'))) return false
    if (await this.holdEmpty(state.position!) === null) return false
    for (const stand of path.slice(1)) {
      for (const y of [stand.feetY + 1, stand.feetY]) {
        const block = { x: stand.x, y, z: stand.z }
        const name = state.blockNameAt(block.x, block.y, block.z)
        if (name !== species.leaves) {
          if (name === null || state.collisionAt(block.x, block.y, block.z)?.boxes.length !== 0) return false
          continue
        }
        if (((state.treeFlagsAt(block.x, block.y, block.z) ?? TREE_LEAVES_PERSISTENT) & TREE_LEAVES_PERSISTENT) !== 0) return false
        const view = sight(state, state.position!, block)
        if (view.blocked || this.eyeDistance({ x: block.x + .5, y: block.y + .5, z: block.z + .5 }) > REACH) return false
        this.setActivity('Räumt Laub weg')
        if (!(await this.breakBlock(block, TREE_BREAK_MS.leaves, view.aim))) return false
      }
      if (!state.canStandAt(stand.x + .5, stand.z + .5, stand.feetY) || !(await this.goTo(stand, 'Laubzugang'))) return false
    }
    return true
  }

  // Fells the logs of `tree` from the ground and the rest from a dirt pillar in the trunk column, then waits for the leaves,
  // collects and replants. Logs left standing make it an unfinished tree, finished first in the next round.
  private async fell (tree: Tree, tally: Tally): Promise<FellResult> {
    const state = this.host.state
    const { base, species } = tree
    const gone = new Set<string>()
    const done = () => tree.logs.every(log => gone.has(blockKey(log)))
    if (tree.logs.length) {
      let planned = planTree(state, tree, state.position!)
      let access: Stand[] | null = null
      if ('rejected' in planned && planned.rejected === 'no_stand') {
        access = this.planTreeAccess(tree)
        if (access) {
          const stand = access.at(-1)!
          // Plan with the future standing place before touching leaves, including the dirt needed for the entire tree.
          planned = planTree({
            blockNameAt: (x, y, z) => state.blockNameAt(x, y, z),
            treeFlagsAt: (x, y, z) => state.treeFlagsAt(x, y, z),
            collisionAt: (x, y, z) => state.collisionAt(x, y, z),
            canStandAt: (x, z, feetY) => x === stand.x + .5 && z === stand.z + .5 && feetY === stand.feetY
          }, tree, state.position!)
        }
      }
      if ('rejected' in planned) {
        const reason = { unreachable: 'Stämme nicht erreichbar', no_stand: 'kein Standplatz', trunk_blocked: 'Stamm nicht erreichbar' }[planned.rejected]
        this.problem('tree:' + blockKey(base), `Die ${species.label} bei (${base.x}, ${base.y}, ${base.z}) kann ich nicht fällen (${reason}).`)
        return 'skip'
      }
      const plan = planned.plan
      const dirt = () => this.count(state.inventory.slotList(), PILLAR_BLOCK)
      if (dirt() < plan.pillar) await this.fetchFromChest(PILLAR_BLOCK, Math.max(RESERVE[PILLAR_BLOCK], plan.pillar))
      if (dirt() < plan.pillar) {
        this.problem('dirt', `Mir fehlt Erde zum Hochbauen (${plan.pillar} nötig); hohe Bäume bleiben stehen.`)
        return 'later'
      }
      if (access && !(await this.openTreeAccess(access, species))) return 'failed'
      if (!(await this.goTo(plan.stand, species.label))) return 'failed'
      this.setActivity('Fällt ' + species.label)
      if (await this.holdEmpty({ x: base.x + .5, y: base.y + .5, z: base.z + .5 }) === null) return 'later'
      await this.breakReachable(tree, gone)
      // Also without a planned pillar: the bot may stand anywhere in its block, so a log planned from the ground can be out of reach.
      let reason: string | null = null
      if (!done()) {
        reason = await this.pillarUp(tree, gone)
        if (this.elevated) await this.descendPillar()
      }
      tally.logs += tree.logs.filter(log => gone.has(blockKey(log))).length
      if (!done()) {
        const left = tree.logs.filter(log => !gone.has(blockKey(log)))
        log(`${species.label} bei (${base.x}, ${base.y}, ${base.z}) nicht ganz gefällt, noch ${left.map(l => `(${l.x}, ${l.y}, ${l.z})`).join(', ')}: ${reason ?? 'unbekannt'}.`)
        this.unfinished.set(blockKey(base), { ...tree, logs: left })
        await this.collectDrops([...species.drops, PILLAR_BLOCK], 'Sammelt Holz ein')
        return 'failed'
      }
    }
    tally.trees[species.id]++
    // Remember the species before any yielding work, so an interruption cannot lose a finished tree's replant.
    const pending = { spot: base, species }
    this.saplingSpots.push(pending)
    // The sapling goes in as soon as one is in the inventory, not only after the leaves have decayed; the chest comes last.
    let planted = await this.plantSapling(base, species, false)
    await this.waitForDecay(tree, async () => { if (planted === 'no_sapling') planted = await this.plantSapling(base, species, false) })
    if (planted !== 'planted') planted = await this.plantSapling(base, species)
    if (planted === 'planted') tally.saplings++
    if (planted === 'planted' || planted === 'failed') this.saplingSpots = this.saplingSpots.filter(p => p !== pending)
    else if (planted === 'no_sapling') this.problem('sapling:' + species.id, `Keine ${species.label}nsetzlinge zum Nachpflanzen; die Stelle bleibt leer.`)
    else this.problem('sapling:' + blockKey(base), `Fichtensetzling bei (${base.x}, ${base.y}, ${base.z}) ausgelassen: 2×2-Quadrat oder unbekannte Nachbarblöcke.`)
    return 'done'
  }

  // ---- chests ----

  /** Harvest items above the reserve (wheat, beetroot and poisonous potatoes count fully). */
  private surplus (slots = this.host.state.inventory.slotList()) {
    return this.depositItems.reduce((sum, name) => sum + Math.max(0, this.count(slots, name) - (RESERVE[name] ?? 0)), 0)
  }

  private count (slots: (Slot | null)[], name: string) {
    return slots.reduce((sum, slot) => sum + (slot && shortName(slot.name) === name ? slot.count : 0), 0)
  }

  private hasFreeSlot () { return this.host.state.inventory.slotList().some(slot => slot === null) }

  private async deposit () {
    if (this.surplus() === 0) return
    this.setActivity('Lagert ein')
    const result = await this.visitChests()
    if (result === null) return this.problem('nochest', `Keine erreichbare Kiste im ${this.label}-Bereich zum Einlagern; ${this.surplus()} Gegenstände bleiben im Inventar.`)
    log(`${result} Gegenstände eingelagert.`)
    this.reported.delete('nochest')
    const left = this.surplus()
    if (left) this.problem('storage_remaining', `${left} Gegenstände konnten nicht eingelagert werden und bleiben im Inventar.`)
    else this.reported.delete('storage_remaining')
  }

  private depositAmounts () {
    const own = this.host.state.inventory.slotList()
    const amounts = new Map<string, number>()
    for (const name of this.depositItems) {
      const excess = this.count(own, name) - (RESERVE[name] ?? 0)
      const full = own.find(slot => slot && shortName(slot.name) === name)?.name
      if (full && excess > 0) amounts.set(full, excess)
    }
    return amounts
  }

  // Fetches seeds for spots left without one, once per round, and plants them.
  private async fetchSeeds (tally: Tally) {
    const needed = new Map<string, number>()
    for (const spot of this.unplanted) {
      const seed = CROPS[spot.kind]
      if (seed && this.selected(spot.kind)) needed.set(seed, (needed.get(seed) ?? 0) + 1)
    }
    if (!needed.size) return
    this.setActivity('Holt Saatgut')
    const planner: ChestPlanner = (inventory: Inventory, window, moved) => {
      const own = inventory.slotList()
      for (const [seed, count] of needed) {
        if (this.count(own, seed) >= count) continue
        const full = window.slots.find(slot => slot && shortName(slot.name) === seed)?.name
        if (!full) continue
        const step = nextTransfer(window.slots, () => CHEST_CONTAINER, own, playerContainer, full, count - this.count(own, seed))
        if ('move' in step) return step
      }
      return { stop: moved ? 'done' : 'source_empty' } as TransferStep
    }
    const result = await this.visitChests(planner, true, [...needed.keys()].map(seed => 'minecraft:' + seed))
    log(`Saatgut aus Kiste: ${result ?? 'keine Kiste'}.`)
    const waiting = this.unplanted.splice(0)
    this.unplanted.push(...waiting.filter(spot => !this.selected(spot.kind)))
    tally.unplanted -= waiting.length
    await this.plantAll(waiting.filter(spot => this.selected(spot.kind)), tally)
    for (const [seed] of needed) {
      if (this.unplanted.some(spot => CROPS[spot.kind] === seed)) this.problem('seed:' + seed, `Kein ${seed} zum Nachpflanzen; die Stellen bleiben leer.`)
    }
  }

  // Opens the nearest chests in the farm area one after another; returns the moved total, or null when none could be opened.
  private async visitChests (planner?: ChestPlanner, untilMoved = false, getNames: string[] = []): Promise<number | null> {
    const state = this.host.state
    const anchor = this.anchor!
    const p = state.position!
    const result = await this.external(state.searchBlocks(STORAGE_IDS, 20, p)).catch((error: unknown) => {
      if (error instanceof WorldError) { log('Kistensuche nicht möglich: ' + error.message); return null }
      throw error
    })
    if (!result) return null
    const routing = await this.external(StorageRouting.load(this.host, result.hits, hit => Math.hypot(hit.x + .5 - anchor.x, hit.z + .5 - anchor.z) <= this.radius + 2))
    const chests = routing.candidates
    let opened = 0; let moved = 0; let tried = 0
    while (chests.length && opened < MAX_CHESTS && tried++ < MAX_CHESTS * 2) {
      const names = planner ? getNames : [...this.depositAmounts().keys()]
      if (!names.length) break
      const chest = routing.take(chests, names, planner ? 'get' : 'put', state.position!)!
      const eye = state.position!
      if (Math.hypot(chest.x + .5 - eye.x, chest.y + .5 - eye.y, chest.z + .5 - eye.z) > REACH) {
        const spot = chestStandSpot(state, chest, eye)
        if (!spot || (await this.walk(spot.x, spot.z, 'Kiste')) !== 'arrived') continue
      }
      this.chestOpen = true
      const visit = await this.external(this.host.useChest(chest, planner ?? ((inventory, window) => routing.depositStep(chest, inventory.slotList(), window.slots, this.depositAmounts(), chests, state.position!)))).finally(() => { this.chestOpen = false })
      if (visit.storageError) throw new Error(visit.storageError)
      if (!visit.opened) continue
      opened++
      moved += visit.moved
      routing.opened(chests, chest, visit)
      if (planner ? visit.stop !== 'target_full' && (visit.stop !== 'source_empty' || !untilMoved) : this.surplus() === 0) break
      if (['cancelled', 'closed', 'rejected', 'timeout'].includes(visit.stop)) break
    }
    return opened ? moved : null
  }

  // ---- standing places ----

  // The column to stand on for the target nearest to the bot: within the 3×3 around it, the one that reaches the most targets
  // (Chebyshev distance ≤ 1), then the nearer one. Without a standable column the target alone is returned with stand null.
  private standFor<T extends Position & { kind?: CropKind; direction?: number }> (targets: T[]): { stand: Stand | null; members: T[] } {
    const p = this.host.state.position!
    const first = targets.reduce((best, target) => Math.hypot(target.x + .5 - p.x, target.z + .5 - p.z) < Math.hypot(best.x + .5 - p.x, best.z + .5 - p.z) ? target : best)
    let best: { stand: Stand; members: T[]; distance: number } | null = null
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const x = first.x + dx; const z = first.z + dz
      const support = first.kind === 'cocoa' ? [[0, 1], [-1, 0], [0, -1], [1, 0]][first.direction ?? -1] : null
      // Replant beside the pod so the new cocoa cannot occupy the bot's head space.
      if (first.kind === 'cocoa' && (!support || (!dx && !dz) || dx * support[0] + dz * support[1] > 0)) continue
      // Farmland top, level ground, a slab, one block up or down.
      // Include ground below tall cane and cocoa, including farmland and half slabs; prefer the bot's current floor.
      const heights = Array.from({ length: 7 }, (_, i) => first.y + 1 - i).flatMap(y => [y, y - .0625, y - .5])
      heights.sort((a, b) => Math.abs(a - (p.y - EYE_HEIGHT)) - Math.abs(b - (p.y - EYE_HEIGHT)))
      const feetY = heights.find(y => this.host.state.canStandAt(x + .5, z + .5, y) &&
        Math.hypot(first.x - x, first.y + .5 - y - EYE_HEIGHT, first.z - z) <= REACH)
      if (feetY === undefined) continue
      const eye = { x: x + .5, y: feetY + 1.62, z: z + .5 }
      const members = targets.filter(target => {
        if (target.kind === 'cocoa') {
          const support = [[0, 1], [-1, 0], [0, -1], [1, 0]][target.direction ?? -1]
          if (!support || (x === target.x && z === target.z) || (x - target.x) * support[0] + (z - target.z) * support[1] > 0) return false
        }
        return Math.max(Math.abs(target.x - x), Math.abs(target.z - z)) <= 1 &&
          Math.hypot(target.x + .5 - eye.x, target.y + .5 - eye.y, target.z + .5 - eye.z) <= REACH
      })
      if (!members.includes(first)) continue
      const distance = Math.hypot(x + .5 - p.x, z + .5 - p.z)
      if (!best || members.length > best.members.length || (members.length === best.members.length && distance < best.distance)) best = { stand: { x, z, feetY }, members, distance }
    }
    return best ? { stand: best.stand, members: best.members } : { stand: null, members: [first] }
  }

  private async goTo (stand: Stand, label: string) {
    const p = this.host.state.position!
    if (Math.floor(p.x) === stand.x && Math.floor(p.z) === stand.z && Math.abs(p.y - EYE_HEIGHT - stand.feetY) < .15) return true
    this.setActivity('Läuft zum Feld')
    const status = await this.walk(stand.x, stand.z, label, stand.feetY)
    if (status !== 'arrived') log(`Standplatz (${stand.x}, ${stand.z}) nicht erreicht: ${status}.`)
    return status === 'arrived'
  }

  private eyeDistance (point: Position) {
    const p = this.host.state.position!
    return Math.hypot(point.x - p.x, point.y - p.y, point.z - p.z)
  }
}
