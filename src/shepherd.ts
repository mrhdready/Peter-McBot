import type { ChestPlanner, ChestResult, Command } from './bot.js'
import type { Entity } from './entities.js'
import { FARM_RADIUS, type FarmAnchor } from './farming.js'
import { chestStandSpot } from './inventory-actions.js'
import { STORAGE_IDS } from './storage-blocks.js'
import { StorageRouting, type StorageHost } from './storage-routing.js'
import { playerContainer, shortName } from './inventory.js'
import { nearestDrop, PICKUP_MS, WOOL } from './item-collection.js'
import { jobResult, type JobReason, type JobResult, type ModeJob, type SuspendReason } from './jobs.js'
import type { Navigator } from './navigation.js'
import { EYE_HEIGHT } from './pathfinder.js'
import type { Position, WorldState } from './state.js'

type Send = (name: string, params: unknown) => void
type Host = StorageHost & {
  readonly state: WorldState; readonly reach: number
  readonly navigator: Pick<Navigator, 'lookAt' | 'interactEntity'>
  now (): number; entityId (): unknown; enqueue (command: Command): boolean
  activate (): void; stopNavigation (): void; publish (): void; holdUntil? (): number | null; busy? (): boolean
  useChest (chest: Position, planner: ChestPlanner): Promise<ChestResult>; cancelChest (): void
}
type Wait = { done: () => boolean; until: number; each?: (send: Send) => void; resolve: (ok: boolean) => void; reject: (error: Error) => void }
const WOOL_ITEMS = new Set(['wool', ...WOOL])
const RETRY_MS = 30000
const distance = (a: Position, b: Position) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const shearable = (e: Entity) => e.type === 'sheep' && e.flagsKnown === true && (e.health === undefined || e.health > 0) && !e.flags.has('baby') && !e.flags.has('sheared')
class Cancelled extends Error {}

/** A permanent routine: every wait advances through the shared heartbeat, and cancellation invalidates the whole round. */
export class Shepherd implements ModeJob {
  onReport: (text: string) => void = () => {}
  onEnded: (result: JobResult) => void = () => {}
  private enabled = false
  private anchor: FarmAnchor | null = null
  private dimension: WorldState['dimension'] = null
  private activity = 'Aus'
  private lastSummary: string | null = null
  private sheared = 0
  private suspended = new Set<SuspendReason>()
  private token = 0
  private running = false
  private wait: Wait | null = null
  private nextRound = 0
  private navToken = 0
  private navigating = false
  private navEnd: string | null = null
  private opening = false
  private inventoryRequested = false
  private inventoryDeadline = 0
  private window: { id: string | number; type: unknown } | null = null
  private closing = false
  private chestOpen = false
  private skipped = new Map<string, number>()

  constructor (private host: Host) {}
  get on () { return this.enabled }
  get radius () { return Math.max(0, Math.min(FARM_RADIUS, this.host.reach - 16)) }
  interruptible () { return !this.opening && this.window === null && !this.chestOpen }
  private get paused () { return this.suspended.size > 0 }
  private hasShears () { return this.host.state.inventory.slotList().some(s => s && shortName(s.name) === 'shears' && s.count > 0) }
  private inRange (p: { x: number; z: number }, margin = 0) { return !!this.anchor && Math.hypot(p.x - this.anchor.x, p.z - this.anchor.z) <= this.radius + margin }
  private safe () { return this.enabled && !this.paused && this.host.state.status === 'spawned' && this.host.state.position !== null && this.host.state.dimension === this.dimension }

  start (anchor: FarmAnchor): string | null {
    const state = this.host.state; const p = state.position
    if (state.status !== 'spawned' || !p) return 'Ich bin gerade nicht verbunden.'
    if (![anchor.x, anchor.z].every(n => Number.isFinite(n) && Math.abs(n) <= 30000000)) return 'Ungültiger Anker.'
    if (this.radius < 1) return 'Der geladene Bereich ist zu klein zum Scheren.'
    if (Math.hypot(anchor.x - p.x, anchor.z - p.z) > this.host.reach) return `${anchor.label} ist zu weit weg.`
    if (!state.inventory.known) return 'Inventardaten fehlen.'
    if (!this.hasShears()) return 'Mindestens eine Schere im Inventar erforderlich.'
    this.cancel(); this.host.activate()
    this.enabled = true; this.anchor = { ...anchor }; this.dimension = state.dimension
    this.nextRound = 0; this.sheared = 0; this.lastSummary = null; this.skipped.clear()
    this.setActivity('Startet'); this.onReport(`Schäfer an: ${anchor.label}, Radius ${this.radius}.`)
    return null
  }
  off (reason: string | null = null, code: JobReason = 'manual') {
    if (!this.enabled) return false
    this.enabled = false; this.cancel(); this.setActivity('Aus')
    this.lastSummary = `Schäfer beendet: ${reason ?? 'manuell'}; ${this.sheared} Schafe geschoren.`
    this.onEnded(jobResult(code, this.lastSummary, { sheared: this.sheared })); this.host.publish()
    return true
  }
  suspend (reason: SuspendReason) {
    if (this.suspended.has(reason)) return
    this.suspended.add(reason)
    if (this.suspended.size === 1 && this.enabled) { this.cancel(); this.host.publish() }
  }
  resume (reason: SuspendReason) {
    if (this.suspended.delete(reason) && !this.paused) { this.nextRound = 0; this.host.publish() }
  }
  disconnected () {
    this.off('Verbindung getrennt', 'disconnected'); this.cancel()
    this.opening = false; this.inventoryRequested = false; this.window = null; this.closing = false; this.skipped.clear()
  }
  acceptsNavigation (token: number) { return this.enabled && this.running && this.navigating && this.navToken === token }
  navigationEnded (token: number, status: string) { if (this.acceptsNavigation(token)) this.navEnd = status }
  inventoryOpened (id: string | number, type: unknown) {
    if (this.inventoryRequested && (type === 'inventory' || type === -1)) {
      this.window = { id, type }; this.closing ||= !this.opening || !this.running || this.paused
      this.opening = false; this.inventoryRequested = false
    }
  }
  inventoryClosed (id: string | number) { if (this.window?.id === id) this.window = null }
  status () {
    const paused = this.enabled && this.suspended.has('command')
    return { enabled: this.enabled, anchor: this.anchor && { ...this.anchor }, radius: this.radius,
      activity: !this.enabled ? 'Aus' : this.suspended.has('sleep') ? 'Pausiert (Schlafen)' : paused ? 'Pausiert (Chat-Befehl)' : this.activity,
      pausedUntil: paused ? this.host.holdUntil?.() ?? null : null, lastSummary: this.lastSummary, sheared: this.sheared }
  }
  step (send: Send) {
    if (this.closing && this.window) {
      send('container_close', { window_id: this.window.id, window_type: this.window.type, server: false }); this.window = null; this.closing = false
    }
    const now = this.host.now(); const state = this.host.state
    if (this.opening && now >= this.inventoryDeadline) this.opening = false
    if (!this.enabled || state.status !== 'spawned' || !state.position) return
    if (state.dimension !== this.dimension) { this.off('Dimension gewechselt', 'world_changed'); return }
    if (!state.inventory.known) { if (!this.paused) this.setActivity('Wartet auf Inventar'); return }
    if (this.paused) {
      if (!this.hasShears()) this.off('Keine Schere mehr im Inventar', 'no_shears')
      return
    }
    const wait = this.wait
    if (wait) {
      if (wait.done()) { this.wait = null; wait.resolve(true); return }
      if (now >= wait.until) { this.wait = null; wait.resolve(false); return }
    }
    if (!this.hasShears()) { this.off('Keine Schere mehr im Inventar', 'no_shears'); return }
    if (!this.running && now >= this.nextRound && this.interruptible() && !this.host.busy?.()) {
      this.running = true; const token = this.token
      void this.round().catch((error: unknown) => {
        if (error instanceof Cancelled || token !== this.token) return
        this.setActivity('Pausiert: ' + (error instanceof Error ? error.message : String(error)))
      }).finally(() => { if (token === this.token) { this.running = false; this.nextRound = this.host.now() + 1000 } })
    }
    this.wait?.each?.(send)
  }
  private setActivity (text: string) { if (text !== this.activity) { this.activity = text; this.host.publish() } }
  private cancel () {
    this.token++; this.navToken++; this.running = false; this.navigating = false; this.host.stopNavigation()
    if (this.chestOpen) { this.host.cancelChest(); this.chestOpen = false }
    this.closing = true
    const wait = this.wait; this.wait = null; wait?.reject(new Cancelled())
  }
  private ticks (ms: number, done = () => false, each?: (send: Send) => void) {
    if (!this.running || !this.safe()) return Promise.reject(new Cancelled())
    const token = this.token
    return new Promise<boolean>((resolve, reject) => { this.wait = { done, each, until: this.host.now() + ms, resolve, reject } }).then(ok => {
      if (token !== this.token) throw new Cancelled()
      return ok
    })
  }
  private act (action: (send: Send) => void) {
    let sent = false
    return this.ticks(Infinity, () => sent, send => { if (!this.safe()) throw new Cancelled(); action(send); sent = true })
  }
  private async external<T> (promise: Promise<T>) {
    let settled = false; let failed = false; let value: T; let error: unknown
    promise.then(v => { value = v; settled = true }, e => { error = e; failed = true; settled = true })
    await this.ticks(Infinity, () => settled)
    if (failed) throw error
    return value!
  }
  private async walk (p: { x: number; z: number; y?: number }, interrupted?: () => boolean, exactY = false) {
    if (!this.safe()) throw new Cancelled()
    const token = ++this.navToken; this.navEnd = null; this.navigating = true
    if (!this.host.enqueue({ type: 'navigate', x: Math.floor(p.x), z: Math.floor(p.z), ...(p.y === undefined ? {} : { y: p.y }),
      // Restricted navigation uses physical collisions and never opens doors or gates.
      origin: { player: '', label: 'Schäfer', job: { id: 'shepherd', token }, restrict: () => this.safe(), ...(exactY ? { exactY: true } : {}) } })) { this.navigating = false; return false }
    await this.ticks(30000, () => this.navEnd !== null || interrupted?.() === true)
    if (!this.navEnd) this.host.stopNavigation()
    this.navigating = false
    return this.navEnd === 'arrived'
  }
  private point (e: Entity) { return { ...e.position, y: e.position.y + .7 } }
  private sight (point: Position) {
    const eye = this.host.state.position!
    const steps = Math.ceil(distance(eye, point) * 16)
    for (let i = 1; i < steps; i++) {
      const p = { x: eye.x + (point.x - eye.x) * i / steps, y: eye.y + (point.y - eye.y) * i / steps, z: eye.z + (point.z - eye.z) * i / steps }
      for (let by = Math.floor(p.y) - 1; by <= Math.floor(p.y); by++) {
        const x = Math.floor(p.x); const z = Math.floor(p.z); const cell = this.host.state.collisionAt(x, by, z)
        if (!cell || cell.boxes.some(b => p.x > x + b[0] && p.x < x + b[3] && p.y > by + b[1] && p.y < by + b[4] && p.z > z + b[2] && p.z < z + b[5])) return false
      }
    }
    return true
  }
  private reachable (e: Entity) { return distance(this.host.state.position!, this.point(e)) <= 3 && this.sight(this.point(e)) }
  private async approach (e: Entity, valid: () => boolean) {
    for (let attempt = 0; attempt < 3 && valid(); attempt++) {
      if (this.reachable(e)) return true
      const target = { ...e.position }; const candidates: Position[] = []; const state = this.host.state
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const y of [target.y, Math.floor(target.y), Math.floor(target.y) - .5, Math.floor(target.y) + 1, Math.floor(target.y) - 1]) {
        const p = { x: Math.floor(target.x) + dx + .5, y, z: Math.floor(target.z) + dz + .5 }
        if (this.inRange(p) && distance({ ...p, y: y + EYE_HEIGHT }, this.point(e)) <= 2.8 && state.canStandAt(p.x, p.z, p.y)) candidates.push(p)
      }
      candidates.sort((a, b) => distance(a, state.position!) - distance(b, state.position!))
      const stand = candidates[attempt]
      if (!stand) return false
      this.setActivity('Läuft zum Schaf')
      await this.walk(stand, () => !valid() || distance(e.position, target) > 1, true)
    }
    return valid() && this.reachable(e)
  }
  private woolSpace (names: readonly string[], amount: number) {
    const slots = this.host.state.inventory.slotList()
    return slots.some(s => s === null) || names.every(name => slots.reduce((n, s) => n + (s && shortName(s.name) === name ? Math.max(0, 64 - s.count) : 0), 0) >= amount)
  }
  private dropNames (e: Entity) { return Number.isInteger(e.color) && WOOL[e.color!] ? [WOOL[e.color!]] : [...WOOL_ITEMS] }
  private async collect () {
    const state = this.host.state
    for (let tries = 0; tries < 200; tries++) {
      const drop = nearestDrop(state, (_, item) => this.inRange(item.position) && WOOL_ITEMS.has(shortName(item.name)) &&
        (this.skipped.get('drop:' + item.uniqueId) ?? 0) <= this.host.now() && this.woolSpace([shortName(item.name)], item.count))
      if (!drop) return
      const [id, original] = drop
      const current = () => { const item = state.items.get(id); return item?.uniqueId === original.uniqueId && this.inRange(item.position) && WOOL_ITEMS.has(shortName(item.name)) ? item : null }
      this.setActivity('Sammelt Wolle ein')
      const blocked = new Set<string>()
      for (let attempt = 0; attempt < 3 && current(); attempt++) {
        const target = { ...current()!.position }
        const moved = () => {
          const item = current()
          return !!item && (Math.floor(item.position.x) !== Math.floor(target.x) || Math.floor(item.position.z) !== Math.floor(target.z) || distance(item.position, target) > .5)
        }
        // Drops can overlap a fence; the bot only needs a safe stand in pickup range beside it.
        const stands: Position[] = []
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
          const x = Math.floor(target.x) + dx + .5; const z = Math.floor(target.z) + dz + .5
          const y = state.terrain.surfaceAt(x, z, target.y + .5, target.y - 1.25)
          if (y === null) continue
          const stand = { x, y, z }
          if (this.inRange(stand) && distance(stand, target) <= 1.25 && !blocked.has(`${x}:${y}:${z}`)) stands.push(stand)
        }
        stands.sort((a, b) => distance(a, target) - distance(b, target) || distance(a, state.position!) - distance(b, state.position!))
        const stand = stands[0]
        if (!stand) break
        const arrived = await this.walk(stand, () => !current() || moved(), true)
        if (!current()) break
        if (moved()) { blocked.clear(); continue }
        if (arrived) await this.ticks(PICKUP_MS, () => !current() || moved(), send => { const item = current(); if (item) this.host.navigator.lookAt(send, item.position) })
        if (moved()) blocked.clear()
        else blocked.add(`${stand.x}:${stand.y}:${stand.z}`)
      }
      if (current()) this.skipped.set('drop:' + original.uniqueId, this.host.now() + RETRY_MS)
    }
  }
  private async deposit () {
    const state = this.host.state
    const hasWool = () => state.inventory.slotList().some(s => s && WOOL_ITEMS.has(shortName(s.name)))
    if (!hasWool()) return
    this.setActivity('Lagert Wolle ein')
    const token = this.token
    const result = await this.external(state.searchBlocks(STORAGE_IDS, 20, state.position!))
    const routing = await this.external(StorageRouting.load(this.host, result.hits, c => this.inRange({ x: c.x + .5, z: c.z + .5 }, 2)))
    const chests = routing.candidates
    const amounts = () => {
      const result = new Map<string, number>()
      for (const slot of state.inventory.slotList()) if (slot && WOOL_ITEMS.has(shortName(slot.name))) result.set(slot.name, (result.get(slot.name) ?? 0) + slot.count)
      return result
    }
    let opened = 0; let tried = 0
    while (chests.length && opened < 3 && tried++ < 6 && hasWool()) {
      const chest = routing.take(chests, [...amounts().keys()], 'put', state.position!)!
      const planner: ChestPlanner = (inventory, window) => {
        if (token !== this.token || !this.safe()) return { stop: 'done' }
        return routing.depositStep(chest, inventory.slotList(), window.slots, amounts(), chests, state.position!)
      }
      if (distance(state.position!, { x: chest.x + .5, y: chest.y + .5, z: chest.z + .5 }) > 4.5) {
        const spot = chestStandSpot(state, chest, state.position!)
        if (!spot || !await this.walk(spot)) continue
      }
      this.chestOpen = true
      try {
        const visit = await this.external(this.host.useChest(chest, planner))
        if (visit.opened) { opened++; routing.opened(chests, chest, visit) }
        if (visit.storageError) throw new Error(visit.storageError)
        if (['cancelled', 'closed', 'rejected', 'timeout'].includes(visit.stop)) break
      } finally { if (token === this.token) this.chestOpen = false }
    }
    const left = [...amounts().values()].reduce((a, b) => a + b, 0)
    if (left) { this.lastSummary = `${left} Wolle konnte nicht eingelagert werden und bleibt im Inventar.`; this.onReport(this.lastSummary) }
  }
  private async round () {
    for (const [id, until] of this.skipped) if (until <= this.host.now()) this.skipped.delete(id)
    await this.deposit(); await this.collect(); await this.deposit()
    const state = this.host.state
    const sheep = [...state.entities].filter(([, e]) => shearable(e) && this.inRange(e.position) && (this.skipped.get('sheep:' + e.uniqueId) ?? 0) <= this.host.now())
      .sort(([, a], [, b]) => distance(a.position, state.position!) - distance(b.position, state.position!))
    for (const [id, e] of sheep) {
      const valid = () => state.entities.get(id) === e && shearable(e) && this.inRange(e.position)
      if (!valid()) continue
      if (!this.woolSpace(this.dropNames(e), 3)) {
        await this.deposit()
        if (!this.woolSpace(this.dropNames(e), 3)) { await this.returnToAnchor(); this.setActivity('Pausiert: Inventar voll, kein Ablageplatz'); return }
      }
      if (!await this.approach(e, valid)) { this.skipped.set('sheep:' + e.uniqueId, this.host.now() + RETRY_MS); continue }
      const slot = await this.hold(this.point(e))
      if (slot === null) { this.setActivity('Pausiert: Schere konnte nicht ausgerüstet werden'); return }
      let sent = false
      await this.act(send => {
        if (!valid() || !this.reachable(e) || shortName(state.inventory.slotList()[slot]?.name ?? '') !== 'shears' || !this.woolSpace(this.dropNames(e), 3)) return
        this.host.navigator.interactEntity(send, id, this.point(e), 'interact', slot); sent = true
      })
      if (!sent) continue
      this.setActivity('Schert Schaf')
      const confirmed = await this.ticks(3000, () => state.entities.get(id) !== e || e.flags.has('sheared'), send => this.host.navigator.lookAt(send, this.point(e)))
      if (confirmed && state.entities.get(id) === e && e.flags.has('sheared')) {
        this.sheared++; this.lastSummary = `${this.sheared} Schafe geschoren.`; this.onReport(this.lastSummary); this.host.publish()
        // Item entities may arrive after the metadata confirming the cut.
        await this.ticks(500)
        await this.collect(); await this.deposit()
      } else this.skipped.set('sheep:' + e.uniqueId, this.host.now() + RETRY_MS)
    }
    await this.returnToAnchor()
    const blockedDrop = [...state.items.values()].some(item => this.inRange(item.position) && WOOL_ITEMS.has(shortName(item.name)) && !this.woolSpace([shortName(item.name)], item.count))
    this.setActivity(blockedDrop ? 'Pausiert: Inventar voll, kein Ablageplatz' : 'Wartet auf scherbare Schafe und Wolle')
  }
  private async returnToAnchor () {
    const p = this.host.state.position!; const anchor = this.anchor!
    if (Math.floor(p.x) !== Math.floor(anchor.x) || Math.floor(p.z) !== Math.floor(anchor.z)) {
      this.setActivity('Läuft zum Anker'); await this.walk(anchor)
    }
  }
  private async hold (look: Position): Promise<number | null> {
    const token = this.token
    const inventory = this.host.state.inventory; let slots = inventory.slotList()
    const from = slots.findIndex(slot => slot && shortName(slot.name) === 'shears')
    if (from < 0) return null
    let selected = from
    if (from >= 9) {
      const to = slots.slice(0, 9).findIndex(slot => slot === null); selected = to < 0 ? 0 : to
      const source = slots[from]
      const a = from; const b = selected; const item = source!
      await this.act(send => { this.opening = true; this.inventoryRequested = true; this.closing = false; this.inventoryDeadline = this.host.now() + 3000; send('interact', { action_id: 'open_inventory', target_entity_id: this.host.entityId(), has_position: false }) })
      if (!(await this.ticks(3000, () => this.window !== null))) { this.closing = true; return null }
      const move = { name: item.name, count: item.count, from: { container: playerContainer(a), slot: a, stackId: item.stackId },
        to: { container: playerContainer(b), slot: b, stackId: slots[b]?.stackId ?? 0 } }
      let request: ReturnType<typeof inventory.swap> | undefined
      try {
        await this.act(send => { request = (slots[b] ? inventory.swap(send, move, this.host.now()) : inventory.place(send, move, this.host.now())); void request.catch(() => {}) })
        const response = await this.external(request!)
        if (response.status !== 'ok' && response.status !== 0) return null
      } finally { if (this.token === token) this.closing = true }
      await this.ticks(500, () => this.window === null)
      slots = inventory.slotList()
    }
    if (shortName(slots[selected]?.name ?? '') !== 'shears') return null
    await this.act(send => send('mob_equipment', { runtime_entity_id: this.host.entityId(), item: inventory.packetItem(selected), slot: selected, selected_slot: selected, window_id: 'inventory' }))
    await this.ticks(250, () => false, send => this.host.navigator.lookAt(send, look))
    return selected
  }

}
