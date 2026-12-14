import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { ChestPlanner, ChestResult, Command } from './bot.js'
import type { Entity } from './entities.js'
import { EnclosureArea, EnclosureScan, type EnclosureAnchor } from './enclosure.js'
import { STORAGE_IDS, storageKind } from './storage-blocks.js'
import { StorageRouting, type StorageHost } from './storage-routing.js'
import { CHEST_CONTAINER, nextTransfer, playerContainer, shortName, stackSize, type Slot } from './inventory.js'
import { nearestDrop, PICKUP_MS, WOOL } from './item-collection.js'
import type { Navigator } from './navigation.js'
import { EYE_HEIGHT } from './pathfinder.js'
import type { Position, WorldState } from './state.js'
import { dimensionId, WorldError } from './world.js'
import { jobResult, type JobReason, type JobResult, type ModeJob, type SuspendReason } from './jobs.js'

type Send = (name: string, params: unknown) => void
type Host = StorageHost & {
  readonly state: WorldState; readonly reach: number
  readonly navigator: Pick<Navigator, 'lookAt' | 'interactEntity'>
  busy? (): boolean
  now (): number; entityId (): unknown; enqueue (command: Command): boolean; activate (): void; stopNavigation (): void; holdUntil? (): number | null
  useChest (chest: Position, planner: ChestPlanner): Promise<ChestResult>; cancelChest (): void; publish (): void
}
type Wait = { done: () => boolean; until: number; each?: (send: Send) => void; resolve: (ok: boolean) => void; reject: (error: Error) => void }
const SPECIES = ['cow', 'chicken', 'pig', 'sheep'] as const
type Species = typeof SPECIES[number]
type AnimalSettings = Record<Species, { enabled: boolean; minimum: number }>
const defaults = (): AnimalSettings => ({ cow: { enabled: true, minimum: 4 }, chicken: { enabled: false, minimum: 4 }, pig: { enabled: false, minimum: 4 }, sheep: { enabled: false, minimum: 4 } })
const ANIMALS: Record<Species, { label: string; food: string[]; meat: string[]; drops: string[] }> = {
  cow: { label: 'Kühe', food: ['wheat'], meat: ['beef', 'cooked_beef'], drops: ['leather'] },
  chicken: { label: 'Hühner', food: ['wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'pitcher_pod', 'torchflower_seeds'], meat: ['chicken', 'cooked_chicken'], drops: ['feather', 'egg', 'brown_egg', 'blue_egg'] },
  pig: { label: 'Schweine', food: ['carrot', 'beetroot', 'potato'], meat: ['porkchop', 'cooked_porkchop'], drops: [] },
  sheep: { label: 'Schafe', food: ['wheat'], meat: ['mutton', 'cooked_mutton'], drops: ['wool', ...WOOL] }
}
type Selection = { anchor: EnclosureAnchor | null; minimum: number; shape: string | null; animals?: AnimalSettings }
type Preview = { id: string; anchor: EnclosureAnchor; session: number; revision: number; area: EnclosureArea }
class Cancelled extends Error {}
export const protectedAnimal = (e: Entity) => !!e.name.trim() || e.flags.has('leashed') || (e.leashHolder !== undefined && e.leashHolder !== '-1')
export const countableCow = (e: Entity) => e.type === 'cow' && e.flagsKnown === true && (e.health === undefined || e.health > 0) && !protectedAnimal(e)
const aliveAnimal = (e: Entity, species: Species) => e.type === species && e.flagsKnown === true && (e.health === undefined || e.health > 0)
const countableAnimal = (e: Entity) => !protectedAnimal(e)
const count = (slots: (Slot | null)[], name: string) => slots.reduce((n, slot) => n + (slot && shortName(slot.name) === name ? slot.count : 0), 0)
const distance = (a: Position, b: Position) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const isColumnCentre = (p: Position) => Number.isInteger(p.x - .5) && Number.isInteger(p.z - .5)
const shapeOf = (area: EnclosureArea) => createHash('sha256').update(area.points.map(p => `${Math.round(p.x * 4)}:${Math.round(p.y * 16)}:${Math.round(p.z * 4)}`).sort().join(';')).digest('hex')

function validateAnimals (input: unknown): asserts input is AnimalSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== SPECIES.length || SPECIES.some(species => {
    const value = (input as AnimalSettings)[species]
    return !value || typeof value !== 'object' || Object.keys(value).some(key => !['enabled', 'minimum'].includes(key)) ||
      typeof value.enabled !== 'boolean' || !Number.isInteger(value.minimum) || value.minimum < 2 || value.minimum > 10000
  })) throw new WorldError('Ungültige Tierauswahl oder Mindestbestand (2–10000).')
}

function validate (input: unknown): asserts input is Selection {
  const s = input as Selection
  if (s?.animals !== undefined) validateAnimals(s.animals)
  if (!s || typeof s !== 'object' || !Number.isInteger(s.minimum) || s.minimum < 2 || s.minimum > 10000 ||
    (s.anchor === null ? s.shape !== null : typeof s.shape !== 'string' || !/^[a-f0-9]{64}$/.test(s.shape)) ||
    (s.anchor !== null && (!s.anchor || ![s.anchor.x, s.anchor.y, s.anchor.z].every(n => Number.isFinite(n) && Math.abs(n) <= 30000000) ||
    ![0, 1, 2].includes(s.anchor.dimension)))) throw new WorldError('Ungültiges Gehege oder Mindestbestand (2–10000).')
}

/** One confirmed action at a time; attempt breeding before reducing the adult surplus, even without new offspring. */
export class Breeder implements ModeJob {
  onReport: (text: string) => void = text => console.log('[breeder] ' + text)
  private file?: string
  private selection: Selection | null = null
  private animals = defaults()
  private get minimum () { return this.animals.cow.minimum }
  private get drops () { return SPECIES.filter(species => this.animals[species].enabled).flatMap(species => [...ANIMALS[species].meat, ...ANIMALS[species].drops]) }
  private foodCount (species: Species) { return ANIMALS[species].food.reduce((n, name) => n + count(this.host.state.inventory.slotList(), name), 0) }
  private enabled = false
  private activity = 'Aus'
  private summary: string | null = null
  // Rounds are cancelled by every world revision change, so confirmed births and attacked adults are kept until a round reports them.
  private born = 0
  private victims = new Set<Entity>()
  private suspended = new Set<SuspendReason>()
  private token = 0
  private running = false
  private wait: Wait | null = null
  private nextRound = 0
  private navToken = 0
  private navEnd: string | null = null
  private opening = false
  private window: { id: string | number; type: unknown } | null = null
  private closing = false
  private inventoryDeadline = 0
  private inventoryRequested = false
  private chestOpen = false
  private area: EnclosureArea | null = null
  private checkedRevision = -1
  private checkedSession = -1
  private scan: { job: EnclosureScan; session: number; revision: number; deadline: number; preview: boolean; anchor: EnclosureAnchor } | null = null
  private preview: Preview | null = null
  private previewPromise: { resolve: (value: ReturnType<Breeder['previewStatus']>) => void; reject: (error: Error) => void } | null = null
  private cooldown = new Map<string, number>()
  private love = new Map<string, number>()

  constructor (private host: Host) {}
  get inventoryBusy () { return this.opening || this.window !== null }
  get radius () { return Math.max(0, Math.min(24, this.host.reach - 16)) }

  loadSettings (file: string) {
    this.file = file
    try { const saved: unknown = JSON.parse(readFileSync(file, 'utf8')); validate(saved); this.selection = saved; this.animals = saved.animals ?? { ...defaults(), cow: { enabled: true, minimum: saved.minimum } } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  private save (selection: Selection) {
    selection = { ...selection, animals: selection.animals ?? structuredClone(this.animals) }
    validate(selection)
    if (this.file) {
      mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = this.file + '.' + randomUUID() + '.tmp'
      writeFileSync(tmp, JSON.stringify(selection), 'utf8'); renameSync(tmp, this.file)
    }
    this.selection = { anchor: selection.anchor && { ...selection.anchor }, minimum: selection.minimum, shape: selection.shape, animals: structuredClone(selection.animals ?? this.animals) }; this.animals = structuredClone(this.selection.animals!)
  }
  configure (minimum?: unknown, animals?: unknown) {
    if (minimum === undefined && animals === undefined) throw new WorldError('Züchtereinstellungen fehlen.')
    const next = structuredClone(this.animals)
    if (minimum !== undefined) {
      if (!Number.isInteger(minimum) || (minimum as number) < 2 || (minimum as number) > 10000) throw new WorldError('Mindestbestand muss eine ganze Zahl von 2 bis 10000 sein.')
      next.cow.minimum = minimum as number
    }
    if (animals !== undefined) { validateAnimals(animals); Object.assign(next, structuredClone(animals)) }
    this.save({ anchor: this.selection?.anchor ?? null, minimum: next.cow.minimum, shape: this.selection?.shape ?? null, animals: next })
    this.cancel(); this.host.publish()
  }

  inspect () {
    if (this.host.busy?.()) throw new WorldError('Andere Arbeit zuerst beenden.', 409)
    if (this.enabled || this.scan || this.previewPromise) throw new WorldError('Züchter ausschalten und laufende Prüfung abwarten.', 409)
    const state = this.host.state; const p = state.position; const dimension = dimensionId(state.dimension)
    if (state.status !== 'spawned' || !p || dimension === null) throw new WorldError('Bot muss im Gehege stehen.', 409)
    if (['moving', 'planning'].includes(state.navigation.status)) throw new WorldError('Navigation vor Gehegeprüfung stoppen.', 409)
    this.preview = null
    this.beginScan({ x: p.x, y: p.y - EYE_HEIGHT, z: p.z, dimension }, true)
    return new Promise<ReturnType<Breeder['previewStatus']>>((resolve, reject) => { this.previewPromise = { resolve, reject } })
  }
  private previewStatus () {
    const p = this.preview!
    const columns = [...new Set(p.area.points.map(p => `${Math.floor(p.x)}:${Math.floor(p.z)}`))].map(s => s.split(':').map(Number))
    return { id: p.id, anchor: { ...p.anchor }, columns, cows: this.animalsInArea('cow', p.area).length, counted: this.animalsInArea('cow', p.area).filter(([, e]) => countableAnimal(e)).length, animals: Object.fromEntries(SPECIES.map(species => [species, this.animalStatus(species, p.area)])) }
  }
  confirm (id: unknown) {
    const p = this.preview; const state = this.host.state
    if (!p || id !== p.id || p.session !== state.worldSession || p.revision !== state.worldRevision || state.status !== 'spawned' ||
      !state.position || !p.area.contains({ ...state.position, y: state.position.y - EYE_HEIGHT })) throw new WorldError('Vorschau veraltet; Gehege erneut prüfen.', 409)
    this.save({ anchor: p.anchor, minimum: this.minimum, shape: shapeOf(p.area) })
    this.area = p.area; this.checkedRevision = p.revision; this.checkedSession = p.session; this.preview = null; this.host.publish()
  }
  start (): string | null {
    if (!SPECIES.some(species => this.animals[species].enabled)) return 'Zuerst mindestens eine Tierart auswählen.'
    if (this.host.busy?.()) return 'Andere Inventaraktion zuerst beenden.'
    if (!this.selection?.anchor) return 'Zuerst ein Gehege übernehmen und bestätigen.'
    if (this.host.state.status !== 'spawned' || !this.host.state.position) return 'Bot ist nicht verbunden.'
    if (dimensionId(this.host.state.dimension) !== this.selection.anchor.dimension) return 'Gehege liegt in einer anderen Dimension.'
    this.cancel(); this.host.activate(); this.enabled = true; this.nextRound = this.host.now() + 3000; this.born = 0; this.victims.clear()
    this.checkedRevision = -1; this.setActivity('Prüft Gehege'); this.onReport('Züchter an.'); return null
  }
  off (reason?: string | null, code: JobReason = 'manual') {
    if (!this.enabled) return false
    this.enabled = false; this.cancel(); this.setActivity('Aus'); this.onEnded(jobResult(code, 'Züchter aus' + (reason ? ` (${reason})` : '') + '.')); return true
  }
  onEnded: (result: JobResult) => void = result => console.log('[breeder] ' + result.message)
  get on () { return this.enabled }
  interruptible () { return !this.inventoryBusy }
  private get paused () { return this.suspended.size > 0 }
  suspend (reason: SuspendReason) {
    if (this.suspended.has(reason)) return
    this.suspended.add(reason)
    if (this.suspended.size === 1 && (reason === 'sleep' || this.enabled)) { this.cancel(); this.host.publish() }
  }
  resume (reason: SuspendReason) { if (this.suspended.delete(reason) && !this.suspended.size) this.host.publish() }
  disconnected () {
    this.off('Verbindung getrennt', 'disconnected'); this.cancel(); this.area = null; this.checkedRevision = -1; this.scan = null; this.preview = null
    this.previewPromise?.reject(new WorldError('Verbindung getrennt.', 409)); this.previewPromise = null
    this.opening = false; this.inventoryRequested = false; this.window = null; this.closing = false; this.cooldown.clear()
  }
  acceptsNavigation (token: number) { return this.enabled && this.running && this.navToken === token }
  navigationEnded (token: number, status: string) { if (this.acceptsNavigation(token)) this.navEnd = status }
  inventoryOpened (id: string | number, type: unknown) {
    if (this.inventoryRequested && (type === 'inventory' || type === -1)) {
      this.window = { id, type }; this.closing ||= !this.opening || !this.running
      this.opening = false; this.inventoryRequested = false
    }
  }
  inventoryClosed (id: string | number) { if (this.window?.id === id) this.window = null }
  entityEvent (id: string, event: string) {
    if (this.running && ['in_love_particles', 'love_particles', '21', '26'].includes(event)) this.love.set(id, this.host.now())
    if (event === 'death_animation' || event === '3') { const e = this.host.state.entities.get(id); if (e) e.health = 0 }
  }
  status () {
    const cows = this.area ? this.animalsInArea('cow') : []
    const counted = cows.filter(([, e]) => countableAnimal(e))
    return { enabled: this.enabled, minimum: this.minimum, animals: Object.fromEntries(SPECIES.map(species => [species, this.animalStatus(species)])), anchor: this.selection?.anchor ? { ...this.selection.anchor } : null, radius: this.radius,
      activity: !this.enabled ? 'Aus' : this.suspended.has('sleep') ? 'Pausiert (Schlafen)' : this.suspended.has('command') ? 'Pausiert (Chat-Befehl)' : this.activity,
      pausedUntil: this.enabled && this.suspended.has('command') ? this.host.holdUntil?.() ?? null : null,
      counted: counted.length, calves: counted.filter(([, e]) => e.flags.has('baby')).length, protected: cows.filter(([, e]) => protectedAnimal(e)).length,
      enclosure: this.area && this.checkedRevision === this.host.state.worldRevision && this.checkedSession === this.host.state.worldSession ? 'closed' : 'unknown', lastSummary: this.summary }
  }

  /** Called before navigation, so changed boundaries stop movement before the next input tick. */
  prepare () {
    const state = this.host.state
    if (this.scan) {
      const s = this.scan
      if (s.session !== state.worldSession || s.revision !== state.worldRevision || state.status !== 'spawned' || this.host.now() >= s.deadline) {
        this.scan = null; this.previewPromise?.reject(new WorldError('Welt geändert oder Prüflimit erreicht; erneut prüfen.', 409)); this.previewPromise = null
        this.setActivity('Gehegeprüfung wartet auf stabile Weltdaten'); this.nextRound = this.host.now() + 1000; return
      }
      const result = s.job.step()
      if (!result) return
      this.scan = null
      if (result.outcome === 'closed') {
        const area = new EnclosureArea(result.points)
        if (s.preview) {
          this.preview = { id: randomUUID(), anchor: s.anchor, area, session: s.session, revision: s.revision }
          this.previewPromise?.resolve(this.previewStatus()); this.previewPromise = null
        } else if (shapeOf(area) !== this.selection!.shape) {
          this.area = null; this.nextRound = this.host.now() + 10000; this.setActivity('Pausiert: Gehegeform verändert; erneut übernehmen und bestätigen')
        } else { this.area = area; this.checkedRevision = s.revision; this.checkedSession = s.session; this.setActivity('Wartet auf Zuchtrunde') }
      } else {
        this.area = null; this.nextRound = this.host.now() + 10000; this.setActivity('Pausiert: ' + result.message)
        this.previewPromise?.reject(new WorldError(result.message, 409)); this.previewPromise = null
      }
    }
    if (!this.enabled || this.paused || state.status !== 'spawned') return
    if (dimensionId(state.dimension) !== this.selection!.anchor!.dimension) { this.off('Dimension gewechselt', 'world_changed'); return }
    if ((this.checkedRevision !== state.worldRevision || this.checkedSession !== state.worldSession) && !this.scan) {
      this.cancel(); this.area = null
      if (this.host.now() >= this.nextRound) { this.setActivity('Prüft Gehege'); this.beginScan(this.selection!.anchor!, false) }
    }
    const p = state.position
    if (this.area && p && !this.area.contains({ ...p, y: p.y - EYE_HEIGHT })) { this.cancel(); this.setActivity('Pausiert: Bot außerhalb des Geheges'); this.nextRound = this.host.now() + 1000 }
  }

  allows (p: Position) {
    return !!this.area && this.checkedRevision === this.host.state.worldRevision && this.checkedSession === this.host.state.worldSession && this.area.contains(p, 1.3)
  }
  step (send: Send) {
    if (this.closing && this.window) {
      send('container_close', { window_id: this.window.id, window_type: this.window.type, server: false }); this.window = null; this.closing = false
    }
    if (this.opening && this.host.now() >= this.inventoryDeadline) this.opening = false
    if (!this.enabled || this.paused || !this.safe()) return
    const now = this.host.now()
    if (!this.running && now >= this.nextRound && !this.inventoryBusy && !this.host.busy?.() && this.host.state.inventory.known) {
      this.running = true; const token = this.token
      void this.round().catch((error: unknown) => {
        if (error instanceof Cancelled || token !== this.token) return
        this.setActivity('Pausiert: ' + (error instanceof Error ? error.message : String(error)))
      }).finally(() => { if (token === this.token) { this.running = false; this.nextRound = this.host.now() + 10000 } })
    }
    const wait = this.wait
    if (!wait) return
    if (wait.done()) { this.wait = null; wait.resolve(true) }
    else if (now >= wait.until) { this.wait = null; wait.resolve(false) }
    else wait.each?.(send)
  }

  private beginScan (anchor: EnclosureAnchor, preview: boolean) {
    this.scan = { job: new EnclosureScan(this.host.state, anchor, this.radius), anchor: { ...anchor }, session: this.host.state.worldSession,
      revision: this.host.state.worldRevision, deadline: this.host.now() + 60000, preview }
  }
  private safe () {
    const state = this.host.state; const p = state.position
    return this.enabled && !this.paused && state.status === 'spawned' && p && this.area && this.checkedRevision === state.worldRevision && this.checkedSession === state.worldSession &&
      this.selection?.anchor?.dimension === dimensionId(state.dimension) && this.area.contains({ ...p, y: p.y - EYE_HEIGHT })
  }
  private animalsInArea (species: Species, area = this.area!) { return [...this.host.state.entities].filter(([, e]) => aliveAnimal(e, species) && area.contains(e.position)) }
  private animalStatus (species: Species, area = this.area) {
    const animals = area ? this.animalsInArea(species, area) : []
    const counted = animals.filter(([, e]) => countableAnimal(e))
    return { ...this.animals[species], counted: counted.length, babies: counted.filter(([, e]) => e.flags.has('baby')).length, protected: animals.filter(([, e]) => protectedAnimal(e)).length }
  }
  private setActivity (text: string) { if (text !== this.activity) { this.activity = text; this.host.publish() } }
  private cancel () {
    const wasRunning = this.running
    this.token++; this.navToken++; this.running = false; this.love.clear(); this.host.stopNavigation()
    if (wasRunning) this.nextRound = Math.max(this.nextRound, this.host.now() + 100)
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
  private async walk (p: Position, interrupted?: () => boolean) {
    if (!this.running || !this.safe()) throw new Cancelled()
    if (!this.area?.contains(p)) return false
    const token = ++this.navToken; this.navEnd = null
    if (!this.host.enqueue({ type: 'navigate', x: Math.floor(p.x), y: p.y, z: Math.floor(p.z), origin: { player: '', label: 'Züchter', job: { id: 'breed', token }, exactY: true, restrict: q => this.allows(q) } })) return false
    await this.ticks(30000, () => this.navEnd !== null || interrupted?.() === true)
    if (!this.navEnd) this.host.stopNavigation()
    return this.navEnd === 'arrived'
  }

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
  private point (e: Entity) { return { ...e.position, y: e.position.y + .7 } }
  private reachable (e: Entity) { return distance(this.host.state.position!, this.point(e)) <= 3 && this.sight(this.point(e)) }
  private async approach (e: Entity) {
    if (this.reachable(e)) return true
    const candidates = this.area!.points.filter(p => isColumnCentre(p) && distance({ ...p, y: p.y + EYE_HEIGHT }, this.point(e)) <= 2.8 && this.host.state.canStandAt(p.x, p.z, p.y))
      .sort((a, b) => distance(a, this.host.state.position!) - distance(b, this.host.state.position!))
    for (const p of candidates.slice(0, 3)) if (await this.walk(p)) return this.reachable(e)
    return false
  }

  private async hold (kind: 'food' | 'weapon', look: Position, species: Species): Promise<number | null> {
    const token = this.token
    const inventory = this.host.state.inventory; let slots = inventory.slotList()
    let from = kind === 'food' ? slots.findIndex(slot => slot && ANIMALS[species].food.includes(shortName(slot.name))) : -1
    if (kind === 'weapon') {
      const swords = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'copper_sword', 'golden_sword', 'wooden_sword']
      for (const name of swords) { from = slots.findIndex(slot => slot && shortName(slot.name) === name); if (from >= 0) break }
      if (from < 0) from = slots.findIndex(slot => slot === null)
    }
    if (from < 0) return null
    let selected = from
    if (from >= 9) {
      const to = slots.slice(0, 9).findIndex(slot => slot === null); selected = to < 0 ? 0 : to
      const source = slots[from]
      // Move the empty slot into the hotbar by swapping its occupied hotbar slot into the main inventory.
      const a = source ? from : selected; const b = source ? selected : from; const item = slots[a]!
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
    if (kind === 'food' && !ANIMALS[species].food.includes(shortName(slots[selected]?.name ?? ''))) return null
    await this.act(send => send('mob_equipment', { runtime_entity_id: this.host.entityId(), item: inventory.packetItem(selected), slot: selected, selected_slot: selected, window_id: 'inventory' }))
    await this.ticks(250, () => false, send => this.host.navigator.lookAt(send, look))
    return selected
  }

  private async chests (get: boolean, needed = 0, species: Species = 'cow') {
    if (!this.running || !this.safe()) throw new Cancelled()
    const state = this.host.state
    const drops = this.drops
    if (!get && !state.inventory.slotList().some(s => s && drops.includes(shortName(s.name)))) return
    const token = this.token
    const result = await this.external(state.searchBlocks(STORAGE_IDS, 100, state.position!))
    const inside = (c: Position) => this.area!.contains({ x: c.x + .5, y: c.y + .875, z: c.z + .5 }, .25)
    const eligible = (c: Position) => inside(c) && (storageKind(state.blockNameAt(c.x, c.y, c.z)) === 'barrel' || state.storagePairKnownAt(c) ||
      !result.hits.some(other => other.y === c.y && Math.abs(other.x - c.x) + Math.abs(other.z - c.z) === 1 &&
        storageKind(state.blockNameAt(other.x, other.y, other.z)) !== 'barrel' && !inside(other)))
    const routing = await this.external(StorageRouting.load(this.host, result.hits, eligible))
    const candidates = routing.candidates
    const amounts = () => {
      const result = new Map<string, number>()
      for (const slot of state.inventory.slotList()) if (slot && drops.includes(shortName(slot.name))) result.set(slot.name, (result.get(slot.name) ?? 0) + slot.count)
      return result
    }
    let tried = 0
    while (candidates.length && tried++ < 100) {
      const names = get ? ANIMALS[species].food.map(name => 'minecraft:' + name) : [...amounts().keys()]
      if (!names.length) break
      const chest = routing.take(candidates, names, get ? 'get' : 'put', state.position!)!
      const stands = this.area!.points.filter(p => isColumnCentre(p) && distance({ ...p, y: p.y + EYE_HEIGHT }, { x: chest.x + .5, y: chest.y + .5, z: chest.z + .5 }) <= 4 && state.canStandAt(p.x, p.z, p.y))
        .sort((a, b) => distance(a, state.position!) - distance(b, state.position!))
      if (!stands.length || !await this.walk(stands[0])) continue
      const planner: ChestPlanner = (inventory, window) => {
        if (token !== this.token || !this.safe()) return { stop: 'done' }
        const own = inventory.slotList()
        if (get) {
          const left = needed - this.foodCount(species)
          if (left <= 0) return { stop: 'done' }
          const name = window.slots.find(slot => slot && ANIMALS[species].food.includes(shortName(slot.name)))?.name
          return name ? nextTransfer(window.slots, () => CHEST_CONTAINER, own, playerContainer, name, left) : { stop: 'source_empty' }
        }
        return routing.depositStep(chest, own, window.slots, amounts(), candidates, state.position!)
      }
      this.chestOpen = true
      try {
        const visit = await this.external(this.host.useChest(chest, planner))
        if (visit.opened) routing.opened(candidates, chest, visit)
        if (visit.storageError) throw new Error(visit.storageError)
        if (['cancelled', 'closed', 'rejected', 'timeout'].includes(visit.stop)) break
      } finally { this.chestOpen = false }
      if (get ? this.foodCount(species) >= needed : !state.inventory.slotList().some(s => s && drops.includes(shortName(s.name)))) break
    }
    const left = get ? Math.max(0, needed - this.foodCount(species)) : [...amounts().values()].reduce((a, b) => a + b, 0)
    if (left) this.onReport(get ? `${left} Futter fehlt noch.` : `${left} Gegenstände konnten nicht eingelagert werden und bleiben im Inventar.`)
  }

  private async collect () {
    this.setActivity('Sammelt Drops')
    const skipped = new Set<string>()
    const state = this.host.state
    const drops = this.drops
    for (let i = 0; i < 30; i++) {
      const drop = nearestDrop(state, (id, item) => !skipped.has(id) && drops.includes(shortName(item.name)) && this.area!.contains(item.position, 1))
      if (!drop) return
      const [id, original] = drop
      const current = () => {
        const item = state.items.get(id)
        return item?.uniqueId === original.uniqueId && drops.includes(shortName(item.name)) && this.area!.contains(item.position, 1) ? item : null
      }
      const blocked = new Set<string>()
      for (let attempt = 0; attempt < 3; attempt++) {
        const item = current()
        if (!item) break
        const target = { ...item.position }
        const moved = () => {
          const item = current()
          return !!item && (Math.floor(item.position.x) !== Math.floor(target.x) || Math.floor(item.position.z) !== Math.floor(target.z) || distance(item.position, target) > .5)
        }
        const stands = this.area!.points.filter(p => isColumnCentre(p) && distance(p, target) <= 1.25 &&
          !blocked.has(`${p.x}:${p.y}:${p.z}`) && state.canStandAt(p.x, p.z, p.y))
          .sort((a, b) => distance(a, target) - distance(b, target) || distance(a, state.position!) - distance(b, state.position!))
        const stand = stands[0]
        if (!stand) break
        const arrived = await this.walk(stand, () => !current() || moved())
        if (!current()) break
        if (moved()) continue
        if (!arrived) { blocked.add(`${stand.x}:${stand.y}:${stand.z}`); continue }
        // Like Farmer and Collector, keep input ticks flowing while the server processes the pickup.
        await this.ticks(PICKUP_MS, () => !current() || moved(), send => {
          const item = current()
          if (item) this.host.navigator.lookAt(send, item.position)
        })
        if (!current()) break
      }
      if (current()) {
        skipped.add(id)
        console.log('[breeder] pickup-unconfirmed ' + JSON.stringify({ id, item: current(), bot: state.position, server: state.lastServerPosition,
          inventoryCount: count(state.inventory.slotList(), shortName(original.name)), navigation: state.navigation.message }))
      }
    }
  }

  private dropSpace (species: Species, target: Entity) {
    const slots = this.host.state.inventory.slotList()
    const free = slots.filter(s => s === null).length
    const needsSlot = (name: string) => slots.reduce((n, s) => n + (s && shortName(s.name) === name ? stackSize(s.name) - s.count : 0), 0) >= 8 ? 0 : 1
    let extra = species === 'cow' ? ['leather'] : species === 'chicken' ? ['feather'] : []
    if (species === 'sheep' && !target.flags.has('sheared')) {
      extra = Number.isInteger(target.color) && WOOL[target.color!] ? [WOOL[target.color!]] : WOOL
    }
    return free >= Math.max(...ANIMALS[species].meat.map(needsSlot)) + (extra.length ? Math.max(...extra.map(needsSlot)) : 0)
  }

  private async breed (species: Species) {
    const state = this.host.state
    const adults = this.animalsInArea(species).filter(([, e]) => !e.flags.has('baby') && !e.flags.has('inlove') && (this.cooldown.get(e.uniqueId) ?? 0) <= this.host.now())
    if (adults.length < 2) { this.setActivity('Wartet auf erwachsene, zuchtbereite ' + ANIMALS[species].label); return 0 }
    const needed = Math.min(2304, adults.length - adults.length % 2)
    if (this.foodCount(species) < needed) { this.setActivity('Sucht Futter für ' + ANIMALS[species].label + ' in Gehegetruhen'); await this.chests(true, needed, species) }
    if (this.foodCount(species) < 2) { this.setActivity('Zucht pausiert: Kein Futter für ein Paar ' + ANIMALS[species].label); return 0 }
    const before = new Set([...state.entities.values()].filter(e => e.type === species).map(e => e.uniqueId))
    const fed: Entity[] = []
    this.setActivity('Züchtet ' + ANIMALS[species].label)
    // Pair nearby adults first, so distant cows are never fed as unrelated single animals.
    const remaining = [...adults]
    while (remaining.length >= 2 && this.foodCount(species) >= 2) {
      const first = remaining.shift()!
      const partner = remaining.findIndex(([, e]) => distance(e.position, first[1].position) <= 6)
      if (partner < 0) continue
      const second = remaining.splice(partner, 1)[0]
      for (const [id, original] of [first, second]) {
        const current = state.entities.get(id)
        if (current !== original || !aliveAnimal(current, species) || current.flags.has('baby') || !this.area!.contains(current.position) || !await this.approach(current)) continue
        const slot = await this.hold('food', this.point(current), species)
        if (slot === null || !this.reachable(current)) continue
        const amount = this.foodCount(species); const at = this.host.now()
        await this.act(send => {
          if (state.entities.get(id) !== current || current.flags.has('baby') || !this.area!.contains(current.position) || !this.reachable(current)) return
          this.host.navigator.interactEntity(send, id, this.point(current), 'interact', slot)
        })
        const accepted = await this.ticks(2500, () => this.foodCount(species) < amount && (current.flags.has('inlove') || (this.love.get(id) ?? -1) >= at))
        if (accepted) { fed.push(current); this.cooldown.set(current.uniqueId, this.host.now() + 300000) }
      }
    }
    const newborns = () => this.animalsInArea(species).filter(([, e]) => e.flags.has('baby') && !before.has(e.uniqueId) && fed.filter(parent => distance(parent.position, e.position) <= 6).length >= 2)
    if (fed.length >= 2) await this.ticks(15000, () => newborns().length >= Math.floor(fed.length / 2))
    if (fed.length < 2 || newborns().length === 0) {
      this.setActivity('Kein Nachwuchs bestätigt; prüft Bestand'); return 0
    }
    return newborns().length
  }

  private async round () {
    await this.collect()
    this.setActivity('Lagert Drops ein'); await this.chests(false)
    for (const species of SPECIES) {
      if (this.animals[species].enabled) await this.speciesRound(species)
    }
    if (!SPECIES.some(species => this.animals[species].enabled)) this.setActivity('Wartet auf Tierauswahl')
  }

  private async speciesRound (species: Species) {
    const state = this.host.state
    const minimum = this.animals[species].minimum
    const born = await this.breed(species)
    this.born += born
    const stock = this.animalsInArea(species).filter(([, e]) => countableAnimal(e))
    if (born === 0 && (stock.length <= minimum || !stock.some(([, e]) => !e.flags.has('baby')))) {
      if (this.born || this.killed()) this.report()
      return
    }
    this.setActivity('Reduziert erwachsenen Überschuss')
    const skipped = new Set<string>()
    for (let tries = 0; tries < 200; tries++) {
      const cows = this.animalsInArea(species).filter(([, e]) => countableAnimal(e))
      if (cows.length <= minimum) break
      const target = cows.find(([, e]) => !e.flags.has('baby') && !skipped.has(e.uniqueId))
      if (!target) break
      if (!this.dropSpace(species, target[1])) {
        await this.collect(); this.setActivity('Schafft Platz für Drops'); await this.chests(false)
        if (!this.dropSpace(species, target[1])) { this.setActivity('Pausiert: Inventar voll, kein Ablageplatz'); return }
      }
      const [id, e] = target
      if (!await this.approach(e)) { skipped.add(e.uniqueId); continue }
      const deadline = this.host.now() + 45000
      while (this.host.now() < deadline) {
        if (state.entities.get(id) !== e || !aliveAnimal(e, species) || e.flags.has('baby') || protectedAnimal(e) || !this.area!.contains(e.position) || this.animalsInArea(species).filter(([, c]) => countableAnimal(c)).length <= minimum) break
        if (!await this.approach(e)) break
        const slot = await this.hold('weapon', this.point(e), species)
        if (slot === null) break
        await this.act(send => {
          if (state.entities.get(id) !== e || !aliveAnimal(e, species) || e.flags.has('baby') || protectedAnimal(e) || !this.area!.contains(e.position) ||
            this.animalsInArea(species).filter(([, c]) => countableAnimal(c)).length <= minimum || !this.reachable(e)) return
          this.host.navigator.interactEntity(send, id, this.point(e), 'attack', slot)
          this.victims.add(e)
        })
        await this.ticks(600, () => e.health === 0 || state.entities.get(id) !== e)
      }
      skipped.add(e.uniqueId)
      await this.ticks(600); await this.collect(); this.setActivity('Lagert Drops ein'); await this.chests(false)
    }
    this.report()
  }

  private killed () { return [...this.victims].filter(e => e.health === 0).length }

  private report () {
    const killed = this.killed()
    this.summary = this.born ? `${this.born} ${SPECIES.some(species => species !== 'cow' && this.animals[species].enabled) ? 'Jungtiere' : 'Kälber'} bestätigt, ${killed} Erwachsene geschlachtet.` : `${killed} überzählige Erwachsene geschlachtet.`
    this.born = 0; this.victims.clear()
    this.onReport(this.summary); this.setActivity('Wartet auf nächste Zuchtrunde')
  }
}
