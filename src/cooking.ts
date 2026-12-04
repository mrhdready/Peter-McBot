import type { Command } from './bot.js'
import { FARM_RADIUS, type FarmAnchor } from './farming.js'
import { jobResult, type JobReason, type JobResult, type ModeJob, type SuspendReason } from './jobs.js'
import { playerContainer, shortName, type Move, type StackResponse } from './inventory.js'
import { nearestDrop, dropColumn, PICKUP_MS } from './item-collection.js'
import type { Navigator } from './navigation.js'
import type { Target } from './pathfinder.js'
import type { Position, WorldState } from './state.js'

// Vanilla food recipes; custom server recipes need explicit recipe support before being used here.
export const COOKING_RECIPES: Readonly<Record<string, string>> = {
  beef: 'cooked_beef', porkchop: 'cooked_porkchop', chicken: 'cooked_chicken',
  mutton: 'cooked_mutton', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon',
  potato: 'baked_potato', kelp: 'dried_kelp'
}
const COOKED = new Set(Object.values(COOKING_RECIPES))
const DATA_MS = 10000
const ACTION_MS = 3000
const PICKUP_ATTEMPTS = 3
const REACH = 4.5
type Send = (name: string, params: unknown) => void
type Host = {
  readonly state: WorldState; readonly reach: number; readonly navigator: Pick<Navigator, 'lookAt' | 'clickBlock'>
  now (): number; entityId (): unknown; enqueue (command: Command): boolean
  activate (): void; stopNavigation (): void; publish (): void; holdUntil? (): number | null
}
type Phase = 'scan' | 'fire' | 'walkFire' | 'walkDrop' | 'pickup' | 'opening' | 'moving' | 'moveWait' | 'equip' | 'click' | 'confirm'

/** One server-confirmed action at a time, driven by the bot's heartbeat. */
export class Cook implements ModeJob {
  onReport: (text: string) => void = text => console.log('[cook] ' + text)
  onEnded: (result: JobResult) => void = result => console.log('[cook] ' + result.message)
  private suspended = new Set<SuspendReason>()
  private enabled = false
  private anchor: FarmAnchor | null = null
  private activity = 'Aus'
  private lastSummary: string | null = null
  private phase: Phase = 'scan'
  private fire: Position | null = null
  private candidates: Position[] = []
  private searched = false
  private dimension: WorldState['dimension'] = null
  private search: AbortController | null = null
  private token = 0
  private navToken = 0
  private navEnd: string | null = null
  private deadline = 0
  private unknownSince: number | null = null
  private lastProgress = 0
  private fireRevision = -1
  private observedOccupancy: number | null = null
  private emptySince: number | null = null
  private targetDrop: { id: string; uniqueId: string; position: Position; attempts: number } | null = null
  private selectedSlot = -1
  private ingredient: string | null = null
  private beforeCount = 0
  private beforeRevision = 0
  private move: Move | null = null
  private swap = false
  private moveResult: StackResponse | null | undefined
  private opening = false
  private window: { windowId: string | number; windowType: unknown } | null = null
  private closing = false
  private placed = 0
  private collected = 0
  private pickupCounts = new Map<string, { entities: number; inventory: number | null }>()

  constructor (private host: Host) {}
  get radius () { return Math.max(0, Math.min(FARM_RADIUS, this.host.reach - 16)) }
  get inventoryBusy () { return this.opening || this.window !== null }
  start (anchor: FarmAnchor): string | null {
    const p = this.host.state.position
    if (this.host.state.status !== 'spawned' || !p) return 'Ich bin gerade nicht verbunden.'
    if (![anchor.x, anchor.z].every(n => Number.isFinite(n) && Math.abs(n) <= 30000000)) return 'Ungültiger Anker.'
    if (this.radius < 1) return 'Der geladene Bereich ist zu klein zum Kochen.'
    if (Math.hypot(anchor.x - p.x, anchor.z - p.z) > this.host.reach) return `${anchor.label} ist zu weit weg.`
    this.cancel(); this.host.activate()
    this.enabled = true; this.anchor = { ...anchor }; this.fire = null; this.candidates = []; this.searched = false; this.dimension = this.host.state.dimension
    this.placed = 0; this.collected = 0; this.lastSummary = null
    this.pickupCounts.clear()
    this.setActivity('Sucht Lagerfeuer'); this.onReport(`Koch an: ${anchor.label}, Radius ${this.radius}.`)
    return null
  }
  off (reason: string | null = null, code: JobReason = 'manual') {
    if (!this.enabled) return false
    const warning = this.fire ? ' Eventuell noch aufgelegte Lebensmittel bleiben liegen.' : ''
    this.enabled = false; this.cancel(); this.fire = null; this.setActivity('Aus')
    this.lastSummary = `Koch beendet: ${reason ?? 'manuell'}; ${this.placed} aufgelegt, ${this.collected} eingesammelt.${warning}`
    this.onEnded(jobResult(code, this.lastSummary, { placed: this.placed, collected: this.collected })); this.host.publish()
    return true
  }
  get on () { return this.enabled }
  interruptible () { return !this.inventoryBusy }
  private get paused () { return this.suspended.size > 0 }
  suspend (reason: SuspendReason) {
    if (this.suspended.has(reason)) return
    this.suspended.add(reason)
    if (this.suspended.size === 1 && (reason === 'sleep' || this.enabled)) { this.cancel(); this.host.publish() }
  }
  resume (reason: SuspendReason) { if (this.suspended.delete(reason) && !this.suspended.size) this.host.publish() }
  disconnected () { this.cancel(); this.window = null; this.opening = false; this.closing = false }
  acceptsNavigation (token: number) { return this.enabled && this.navToken === token && ['walkFire', 'walkDrop'].includes(this.phase) }
  navigationEnded (token: number, status: string) { if (this.acceptsNavigation(token)) this.navEnd = status }
  inventoryOpened (windowId: string | number, windowType: unknown) {
    if (!this.opening || (windowType !== 'inventory' && windowType !== -1)) return
    this.window = { windowId, windowType }; this.opening = false
    if (this.phase !== 'opening' || !this.enabled || this.paused) this.closing = true
  }
  inventoryClosed (windowId: string | number) {
    if (this.window?.windowId === windowId) {
      this.window = null
      if (['moving', 'moveWait'].includes(this.phase)) this.off('Inventarfenster unerwartet geschlossen', 'inventory_error')
    }
  }
  pickedUp (item: { name: string; count: number; position: Position }) {
    if (this.enabled && !this.paused && this.nearFire(item.position)) this.recordPickup(item.name, item.count, 'entities')
  }
  inventoryPickedUp (name: string, count: number) {
    const p = this.host.state.position
    if (this.enabled && !this.paused && p && this.nearFire({ ...p, y: p.y - 1.62 })) this.recordPickup(name, count, 'inventory')
  }
  private recordPickup (name: string, count: number, source: 'entities' | 'inventory') {
    name = shortName(name)
    if (!COOKED.has(name) || !Number.isInteger(count) || count <= 0) return
    const totals = this.pickupCounts.get(name) ?? { entities: 0, inventory: null }
    totals[source] = (totals[source] ?? 0) + count
    this.pickupCounts.set(name, totals)
    // Transactions contain the credited quantity even when entity counts or pickup animations lag behind.
    this.collected = [...this.pickupCounts.values()].reduce((sum, total) => sum + (total.inventory ?? total.entities), 0)
    this.host.publish()
  }
  status () {
    const paused = this.enabled && this.suspended.has('command')
    return { enabled: this.enabled, anchor: this.anchor && { ...this.anchor }, radius: this.radius,
      activity: !this.enabled ? 'Aus' : this.suspended.has('sleep') ? 'Pausiert (Schlafen)' : this.host.state.status !== 'spawned' ? 'Wartet auf Verbindung' : paused ? 'Pausiert (Chat-Befehl)' : this.activity,
      pausedUntil: paused ? this.host.holdUntil?.() ?? null : null, lastSummary: this.lastSummary,
      fire: this.fire && { ...this.fire }, placed: this.placed, collected: this.collected }
  }

  step (send: Send) {
    if (this.closing && this.window) {
      const window = this.window; this.window = null; this.closing = false
      send('container_close', { window_id: window.windowId, window_type: window.windowType, server: false })
    }
    const state = this.host.state; const now = this.host.now(); const p = state.position
    if (this.opening && now >= this.deadline) this.opening = false
    if (!this.enabled || this.paused || state.status !== 'spawned' || !p) return
    if (state.dimension !== this.dimension) { this.off('Dimension gewechselt', 'world_changed'); return }
    if (!state.inventory.known) { this.waitForData('Inventardaten fehlen'); return }
    if (['walkFire', 'walkDrop'].includes(this.phase)) {
      if (this.phase === 'walkDrop' && !this.currentDrop()) { this.cancel(); return }
      if (this.phase === 'walkDrop') {
        const p = this.currentDrop()!.position; const previous = this.targetDrop!.position
        if (Math.floor(p.x) !== Math.floor(previous.x) || Math.floor(p.z) !== Math.floor(previous.z) || Math.abs(p.y - previous.y) > .75) {
          this.walkToDrop(); return
        }
      }
      if (this.navEnd === null && now < this.deadline) return
      const arrived = this.navEnd === 'arrived'; const walkingFire = this.phase === 'walkFire'
      this.host.stopNavigation(); this.navEnd = null
      if (!arrived) {
        if (walkingFire) { this.fire = null; this.phase = 'scan' }
        else this.walkToDrop()
        return
      }
      this.phase = walkingFire ? 'fire' : 'pickup'; this.deadline = now + PICKUP_MS
    }
    if (this.phase === 'pickup') {
      if (this.currentDrop()) {
        if (now >= this.deadline) { this.walkToDrop(); return }
        this.host.navigator.lookAt(send, this.currentDrop()!.position); return
      }
      this.targetDrop = null; this.phase = 'fire'
    }
    if (this.phase === 'scan') {
      if (this.fire) { this.phase = 'fire'; this.lastProgress = now }
      else { this.scan(); return }
    }
    const fire = this.fire && state.campfireAt(this.fire)
    if (!fire) { this.waitForData('Lagerfeuerdaten fehlen oder das Feuer wurde entfernt'); return }
    if (!fire.lit) { this.off('Lagerfeuer ist erloschen', 'fire_out'); return }
    if (fire.occupied === null) { this.waitForData('Lagerfeuerbelegung unbekannt'); return }
    this.unknownSince = null
    if (fire.revision !== this.fireRevision) {
      if (fire.occupied !== this.observedOccupancy) this.lastProgress = now
      this.observedOccupancy = fire.occupied; this.fireRevision = fire.revision
    }
    if (this.phase === 'opening') {
      if (this.window) this.phase = 'moving'
      else if (now >= this.deadline) this.off('Inventarfenster wurde nicht geöffnet', 'inventory_error')
      return
    }
    if (this.phase === 'moving') {
      if (!this.window || !this.move) { this.off('Inventar ist nicht bereit', 'inventory_error'); return }
      this.phase = 'moveWait'; this.moveResult = undefined; this.deadline = now + ACTION_MS
      const token = this.token
      const result = this.swap ? state.inventory.swap(send, this.move, now) : state.inventory.place(send, this.move, now)
      void result.then(value => { if (token === this.token) this.moveResult = value }, () => { if (token === this.token) this.moveResult = null })
      return
    }
    if (this.phase === 'moveWait') {
      if (this.moveResult === undefined && now < this.deadline) return
      this.closing = true
      if (!this.moveResult || !['ok', 0].includes(this.moveResult.status!)) { this.off('Hotbar-Umlagerung nicht bestätigt', 'inventory_error'); return }
      this.phase = 'fire'; return
    }
    if (this.phase === 'equip') { if (now < this.deadline) return; this.phase = 'click' }
    if (this.phase === 'click') {
      const slot = state.inventory.slotList()[this.selectedSlot]
      if (!slot || shortName(slot.name) !== this.ingredient || fire.occupied >= 4) { this.phase = 'fire'; return }
      if (!this.canInteract()) { this.off('Lagerfeuer ist nicht sicher erreichbar', 'unreachable'); return }
      const runtime = state.blockRuntimeIdAt(this.fire!.x, this.fire!.y, this.fire!.z)
      if (runtime === null) { this.off('Lagerfeuerdaten fehlen', 'data_missing'); return }
      this.beforeCount = this.count(this.ingredient!); this.beforeRevision = fire.revision
      this.host.navigator.clickBlock(send, this.fire!, runtime, state.inventory.packetItem(this.selectedSlot), { hotbarSlot: this.selectedSlot, face: 1, clickPos: { x: .5, y: .4375, z: .5 } })
      this.host.navigator.lookAt(send, this.look())
      this.phase = 'confirm'; this.deadline = now + ACTION_MS; this.setActivity('Legt Lebensmittel auf'); return
    }
    if (this.phase === 'confirm') {
      if (this.count(this.ingredient!) < this.beforeCount && fire.revision > this.beforeRevision) {
        this.placed++; this.lastProgress = now; this.phase = 'fire'
      } else {
        if (now >= this.deadline) this.off('Auflegen nicht durch Inventar und Feuerbelegung bestätigt', 'inventory_error')
        return
      }
    }
    if (this.phase !== 'fire') return
    if (!state.inventory.slotList().some(slot => slot === null)) { this.off('Inventar voll', 'inventory_full'); return }
    const drop = nearestDrop(state, (_, item) => this.nearFire(item.position) && COOKED.has(shortName(item.name)))
    if (drop) {
      this.emptySince = null
      this.targetDrop = { id: drop[0], uniqueId: drop[1].uniqueId, position: { ...drop[1].position }, attempts: 0 }
      this.walkToDrop(); return
    }
    const slots = state.inventory.slotList()
    const ingredientSlot = slots.findIndex(slot => slot !== null && Object.hasOwn(COOKING_RECIPES, shortName(slot.name)))
    if (ingredientSlot < 0 && fire.occupied === 0) {
      // Give the item-entity packets following the empty block-entity update time to arrive.
      this.emptySince ??= now; this.setActivity('Prüft auf fertige Lebensmittel')
      if (now - this.emptySince >= PICKUP_MS) { this.fire = null; this.off('Fertig: keine garbaren Zutaten mehr und Lagerfeuer leer', 'finished') }
      return
    }
    this.emptySince = null
    if (ingredientSlot >= 0 && fire.occupied < 4) {
      if (!this.canInteract()) {
        const stand = this.standFor(this.fire!)
        if (!stand) { this.off('Lagerfeuer ist nicht sicher erreichbar', 'unreachable'); return }
        this.walk(stand, 'walkFire', 'Lagerfeuer'); return
      }
      if (ingredientSlot >= 9) {
        const empty = slots.findIndex((slot, i) => i < 9 && slot === null)
        const to = empty < 0 ? 0 : empty; const source = slots[ingredientSlot]!
        this.move = { name: source.name, count: source.count,
          from: { container: playerContainer(ingredientSlot), slot: ingredientSlot, stackId: source.stackId },
          to: { container: playerContainer(to), slot: to, stackId: slots[to]?.stackId ?? 0 } }
        this.swap = empty < 0; this.phase = 'opening'; this.opening = true; this.closing = false; this.deadline = now + ACTION_MS
        send('interact', { action_id: 'open_inventory', target_entity_id: this.host.entityId(), has_position: false }); return
      }
      this.selectedSlot = ingredientSlot; this.ingredient = shortName(slots[ingredientSlot]!.name)
      this.phase = 'equip'; this.deadline = now + 300
      send('mob_equipment', { runtime_entity_id: this.host.entityId(), item: state.inventory.packetItem(ingredientSlot), slot: ingredientSlot, selected_slot: ingredientSlot, window_id: 'inventory' })
      return
    }
    this.setActivity(`Wartet auf Grillgut (${fire.occupied}/4)`)
    this.host.navigator.lookAt(send, this.look())
    if (now - this.lastProgress >= 90000) this.off('Kein Garfortschritt bestätigt', 'no_progress')
  }

  private scan () {
    if (this.search) return
    if (!this.host.state.coverage().ready) { this.waitForData('Weltdaten fehlen'); return }
    if (this.searched) { this.tryFire(); return }
    this.setActivity('Sucht Lagerfeuer')
    const search = this.search = new AbortController(); const token = this.token
    void this.host.state.searchBlocks(['campfire', 'soul_campfire'], 100, this.host.state.position, search.signal).then(result => {
      if (this.token !== token) return
      this.search = null; this.searched = true
      this.candidates = result.hits.filter(p => Math.hypot(p.x + .5 - this.anchor!.x, p.z + .5 - this.anchor!.z) <= this.radius && this.host.state.campfireAt(p)?.lit)
      this.tryFire()
    }, error => {
      if (this.token !== token) return
      this.search = null
      this.off('Lagerfeuersuche fehlgeschlagen: ' + (error instanceof Error ? error.message : String(error)), 'error')
    })
  }
  private tryFire () {
    while (this.candidates.length) {
      const fire = this.candidates.shift()!
      const stand = this.standFor(fire)
      if (!stand) continue
      this.fire = fire; this.lastProgress = this.host.now(); this.unknownSince = null
      this.walk(stand, 'walkFire', 'Lagerfeuer'); return
    }
    this.off('Kein erreichbares brennendes Lagerfeuer im geladenen Arbeitsbereich', 'no_fire')
  }
  private standFor (fire: Position, p = this.host.state.position!) {
    const state = this.host.state
    const stands: Target[] = []
    for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
      if (!dx && !dz) continue
      for (const y of [fire.y, fire.y - 1, fire.y + 1]) {
        const x = fire.x + dx; const z = fire.z + dz
        const eye = { x: x + .5, y: y + 1.62, z: z + .5 }
        if (Math.hypot(eye.x - this.anchor!.x, eye.z - this.anchor!.z) <= this.radius && state.canStandAt(eye.x, eye.z, y) && state.canSeeBlock(eye, fire)) stands.push({ x, z, y })
      }
    }
    return stands.sort((a, b) => Math.hypot(a.x + .5 - p.x, a.y! + 1.62 - p.y, a.z + .5 - p.z) - Math.hypot(b.x + .5 - p.x, b.y! + 1.62 - p.y, b.z + .5 - p.z))[0] ?? null
  }
  private walkToDrop () {
    const item = this.currentDrop()
    if (!item) { this.cancel(); return }
    this.host.stopNavigation()
    if (!this.host.state.inventory.slotList().some(slot => slot === null)) { this.off('Inventar voll', 'inventory_full'); return }
    if (this.targetDrop!.attempts >= PICKUP_ATTEMPTS) {
      console.log('[cook] pickup-unconfirmed ' + JSON.stringify({ id: this.targetDrop!.id, item, bot: this.host.state.position, server: this.host.state.lastServerPosition, inventoryCount: this.count(shortName(item.name)), collected: this.collected, navigation: this.host.state.navigation.message }))
      this.off('Fertige Lebensmittel konnten nicht eingesammelt werden', 'pickup_failed'); return
    }
    const column = dropColumn(item)
    const y = this.host.state.terrain.surfaceAt(column.x + .5, column.z + .5, item.position.y + 1, item.position.y - 1)
    // A cooking stand can be on the wrong side of the fire for a drop at its far edge.
    const target = y === null ? this.standFor(this.fire!, { ...item.position, y: item.position.y + 1.62 }) : { ...column, y }
    if (!target) { this.off('Kein sicherer Sammelplatz am Lagerfeuer', 'unreachable'); return }
    this.targetDrop!.attempts++; this.targetDrop!.position = { ...item.position }
    this.walk(target, 'walkDrop', 'Fertiges Essen')
  }
  private walk (target: Target, phase: 'walkFire' | 'walkDrop', label: string) {
    this.phase = phase; this.navEnd = null; this.deadline = this.host.now() + 130000
    this.setActivity(phase === 'walkFire' ? 'Läuft zum Lagerfeuer' : 'Sammelt fertige Lebensmittel')
    if (!this.host.enqueue({ type: 'navigate', ...target, origin: { player: '', label, job: { id: 'cook', token: ++this.navToken }, exactY: true } })) this.off('Navigation konnte nicht gestartet werden', 'navigation_failed')
  }
  private look () { return { x: this.fire!.x + .5, y: this.fire!.y + .4375, z: this.fire!.z + .5 } }
  private canInteract () {
    const p = this.host.state.position!; const look = this.look()
    return Math.hypot(p.x - look.x, p.y - look.y, p.z - look.z) <= REACH && this.host.state.canSeeBlock(p, this.fire!)
  }
  private nearFire (p: Position) { return this.fire !== null && Math.hypot(p.x - this.fire.x - .5, p.z - this.fire.z - .5) <= 2.5 && Math.abs(p.y - this.fire.y) <= 2 && Math.hypot(p.x - this.anchor!.x, p.z - this.anchor!.z) <= this.radius }
  private currentDrop () { const item = this.targetDrop && this.host.state.items.get(this.targetDrop.id); return item && item.uniqueId === this.targetDrop!.uniqueId && this.nearFire(item.position) && COOKED.has(shortName(item.name)) ? item : null }
  private count (name: string) { return this.host.state.inventory.slotList().reduce((sum, slot) => sum + (slot && shortName(slot.name) === name ? slot.count : 0), 0) }
  private waitForData (reason: string) {
    this.unknownSince ??= this.host.now(); this.setActivity('Wartet: ' + reason)
    if (this.host.now() - this.unknownSince >= DATA_MS) this.off(reason + ' (Zeitüberschreitung)', 'data_missing')
  }
  private cancel () {
    this.token++; this.navToken++; this.search?.abort(); this.search = null
    this.host.stopNavigation(); this.phase = 'scan'; this.navEnd = null; this.targetDrop = null
    this.unknownSince = null; this.emptySince = null; this.closing = true
    this.searched = false; this.candidates = []
  }
  private setActivity (text: string) { if (text !== this.activity) { this.activity = text; this.host.publish() } }
}
