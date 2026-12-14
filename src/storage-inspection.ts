import { isDeepStrictEqual } from 'node:util'
import { CHEST_CONTAINER, playerContainer, slotView, stackSize, type Slot } from './inventory.js'
import { sameStorageItem, storageCapacity, type StorageItem } from './storage-items.js'
import { EYE_HEIGHT } from './pathfinder.js'
import type { BotController } from './bot.js'
import type { Position } from './state.js'
import { dimensionId, WorldError } from './world.js'
import { jobResult, type JobReason, type JobResult } from './jobs.js'
import { blockKey, inspectable, storageKind } from './storage-blocks.js'
import { validStoragePosition } from './storage.js'

type Entry = { position: Position; result: JobResult }
type Fetch = { position: Position; slot: number; count: number; expected: StorageItem; origin: Position; moved: number }
type Run = { fetch?: Fetch; token: number; session: number; dimension: number; cancelled: boolean; entries: Entry[]; visited: Set<string> }

/** Finite inspection and targeted get commands sharing navigation, container ownership and cancellation. */
export class StorageInspection {
  private run: Run | null = null
  private walking: { token: number; resolve: (status: string) => void } | null = null
  private activity = ''
  private lastResult: JobResult | null = null
  constructor (private bot: BotController) {}

  status () { return { busy: this.run !== null, activity: this.activity, result: this.lastResult } }

  start (dimension: unknown, positions: unknown): Promise<JobResult> {
    if (!Array.isArray(positions) || !positions.length || positions.length > 512 || !positions.every(validStoragePosition) || ![0, 1, 2].includes(dimension as number)) throw new WorldError('Dimension und 1–512 gültige Blockpositionen angeben.')
    const run = this.begin(dimension as number, 'inspect', `${positions.length} Lager`)
    return this.work(run, [...new Map((positions as Position[]).map(p => [blockKey(p), { x: p.x, y: p.y, z: p.z }])).values()])
  }

  private begin (dimension: number, action: 'inspect' | 'get', label: string) {
    if (!this.bot.storage) throw new WorldError('Lagerspeicher ist nicht verfügbar.', 503)
    if (this.bot.state.status !== 'spawned' || !this.bot.state.position || dimension !== dimensionId(this.bot.state.dimension)) throw new WorldError('Bot muss in dieser Dimension verbunden sein.', 409)
    if (this.run || this.bot.inventoryActions.status().busy || this.bot.chestBusy) throw new WorldError('Es läuft bereits ein Lager- oder Inventarauftrag.', 409)
    this.bot.sleep.manualWork()
    const token = this.bot.jobs.beginCommand(action, 'Web-UI', label)
    this.bot.stopInventoryNavigation()
    const run: Run = { token, session: this.bot.state.worldSession, dimension: dimension as number, cancelled: false, entries: [], visited: new Set() }
    this.run = run; this.lastResult = null
    return run
  }

  /** Snapshot identity comes from the clicked item; archived and live contents must both still match. */
  fetch (dimension: unknown, position: unknown, slot: unknown, count: unknown, expected: unknown): Promise<JobResult> {
    const item = expected as StorageItem | null
    if (![0, 1, 2].includes(dimension as number) || !validStoragePosition(position as Position) ||
      !Number.isInteger(slot) || (slot as number) < 0 || (slot as number) >= 54 ||
      !Number.isInteger(count) || (count as number) < 1 || (count as number) > 255 ||
      !item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(k => !['name', 'customName', 'details'].includes(k)) ||
      typeof item.name !== 'string' || item.name.length > 128 || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(item.name) ||
      (item.customName !== undefined && (typeof item.customName !== 'string' || item.customName.length > 256)) ||
      (item.details !== undefined && (!Array.isArray(item.details) || item.details.length > 30 || item.details.some(d => typeof d !== 'string' || d.length > 256)))) {
      throw new WorldError('Dimension, Lagerposition, Slot, Menge und erwartetes Item angeben.')
    }
    if (!this.bot.state.inventory.known) throw new WorldError('Mein Inventar ist noch unbekannt.', 409)
    const run = this.begin(dimension as number, 'get', item.customName ?? item.name)
    run.fetch = { position: { ...(position as Position) }, slot: slot as number, count: count as number, expected: structuredClone(item), origin: { ...this.bot.state.position! }, moved: 0 }
    return this.fetchWork(run, run.fetch)
  }

  cancel () {
    if (!this.run) return
    this.run.cancelled = true
    this.walking?.resolve('stopped'); this.walking = null
    this.bot.cancelChest()
  }

  acceptsNavigation (token: number) { return this.run !== null && this.run.token === token && !this.run.cancelled }

  navigationEnded (token: number, status: string) {
    if (this.walking?.token !== token) return
    const walking = this.walking; this.walking = null; walking.resolve(status)
  }

  private stopped (run: Run): JobReason | null {
    if (this.bot.state.status !== 'spawned') return 'disconnected'
    if (this.bot.state.worldSession !== run.session || dimensionId(this.bot.state.dimension) !== run.dimension) return 'world_changed'
    return run.cancelled ? 'stopped' : null
  }

  private walk (run: Run, target: { x: number; z: number; y?: number }) {
    return new Promise<string>(resolve => {
      this.walking = { token: run.token, resolve }
      if (!this.bot.enqueue({ type: 'navigate', ...target, origin: { player: 'Web-UI', label: run.fetch ? 'Item holen' : 'Lager inspizieren',
        ...(target.y === undefined ? {} : { exactY: true }), job: { id: 'inspect', token: run.token } } })) {
        this.walking = null; resolve('error')
      }
    })
  }

  private stand (chest: Position) {
    const from = this.bot.state.position!
    const candidates: Position[] = []
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dz) continue
      for (let y = chest.y - 4; y <= chest.y + 1; y++) {
        const x = chest.x + dx; const z = chest.z + dz
        if (this.bot.state.canStandAt(x + .5, z + .5, y) && Math.hypot(dx, y + 1.62 - chest.y - .5, dz) <= 4.5) candidates.push({ x, y, z })
      }
    }
    return candidates.sort((a, b) => Math.hypot(a.x - from.x, a.y + 1.62 - from.y, a.z - from.z) - Math.hypot(b.x - from.x, b.y + 1.62 - from.y, b.z - from.z))[0]
  }

  private async approach (run: Run, position: Position): Promise<JobResult | null> {
    const state = this.bot.state
    const near = () => state.position && Math.hypot(position.x + .5 - state.position.x, position.y + .5 - state.position.y, position.z + .5 - state.position.z) <= 4.5
    if (!near()) {
      // Distant archived POIs need a coarse approach before a stand position can be read from live chunks.
      const stand = this.stand(position)
      if (await this.walk(run, stand ?? { x: position.x + 1, z: position.z }) !== 'arrived') return jobResult('unreachable', 'Lager nicht erreichbar.')
      if (this.stopped(run)) return jobResult(this.stopped(run)!, 'Inspektion abgebrochen.')
      if (!near()) {
        const stand = this.stand(position)
        if (!stand || await this.walk(run, stand) !== 'arrived' || !near()) return jobResult('unreachable', 'Kein erreichbarer Standplatz am Lager.')
      }
    }
    if (this.stopped(run)) return jobResult(this.stopped(run)!, 'Inspektion abgebrochen.')
    const kind = storageKind(state.blockNameAt(position.x, position.y, position.z))
    if (!inspectable(kind)) return jobResult(kind === null ? 'data_missing' : 'unreachable', kind === 'ender_chest' ? 'Endertruhen sind persönliche Lager und werden nicht inspiziert.' : 'An dieser Position ist kein unterstütztes Lager bekannt.')
    return null
  }

  private async inspect (run: Run, position: Position): Promise<JobResult> {
    const failure = await this.approach(run, position)
    if (failure) return failure
    if (this.stopped(run)) return jobResult(this.stopped(run)!, 'Inspektion abgebrochen.')
    const result = await this.bot.useChest(position, () => ({ stop: 'done' }))
    if (result.blocks) for (const p of result.blocks) run.visited.add(blockKey(p))
    if (result.storageError) return jobResult('storage_error', result.storageError)
    return result.opened && [27, 54].includes(result.size) && result.stop === 'done'
      ? jobResult('finished', 'Lager inspiziert.', { slots: result.size })
      : jobResult(result.stop === 'cancelled' ? 'stopped' : 'inventory_error', 'Lager konnte nicht vollständig inspiziert werden.')
  }

  private async fetchWork (run: Run, fetch: Fetch): Promise<JobResult> {
    let returned = false
    const finish = (reason: JobReason, message: string) => {
      const result = jobResult(reason, `${message} ${fetch.moved} von ${fetch.count} entnommen.${fetch.moved ? ' Items bleiben im Bot-Inventar.' : ''}`,
        { moved: fetch.moved, requested: fetch.count, returned })
      this.lastResult = result; this.activity = result.message
      this.bot.jobs.finishCommand(run.token, result)
      return result
    }
    try {
      this.activity = 'Prüfe Lagerstand und Platz im Inventar …'
      const records = await this.bot.storage!.list(run.dimension, fetch.position.x, fetch.position.z)
      const stopped = this.stopped(run)
      if (stopped) return finish(stopped, 'Holen abgebrochen.')
      const record = records.find(r => r.blocks.some(p => blockKey(p) === blockKey(fetch.position)))
      const expected = record?.slots?.[fetch.slot]
      if (!record || record.invalid || !expected || !sameStorageItem(expected, fetch.expected) || expected.count < fetch.count) {
        return finish('world_changed', 'Gespeicherter Slot hat sich geändert. Bitte Lageransicht aktualisieren.')
      }
      if (storageCapacity(this.bot.state.inventory.slotList().map(s => s && slotView(s)), expected, stackSize(expected.name)) < fetch.count) {
        return finish('inventory_full', 'Nicht genug Platz im Bot-Inventar; nicht losgelaufen.')
      }
      this.activity = 'Gehe zum ausgewählten Lager …'
      const failure = await this.approach(run, fetch.position)
      if (failure) return finish(this.stopped(run) ?? failure.reason ?? 'unreachable', failure.message)
      if (this.stopped(run)) return finish(this.stopped(run)!, 'Holen abgebrochen.')
      let problem: JobResult | null = null
      const result = await this.bot.useChest(fetch.position, (inventory, window, moved) => {
        fetch.moved = moved
        const stop = this.stopped(run)
        if (stop) { problem = jobResult(stop, 'Holen abgebrochen.'); return { stop: 'done' } }
        if (moved >= fetch.count) return { stop: 'done' }
        const pair = this.bot.state.storagePairAt(fetch.position)
        const blocks = pair ? [fetch.position, pair] : [fetch.position]
        const source = window.slots[fetch.slot]
        if (window.slots.length !== record.slots!.length || storageKind(this.bot.state.blockNameAt(fetch.position.x, fetch.position.y, fetch.position.z)) !== record.kind ||
          blocks.length !== record.blocks.length || blocks.some(p => !record.blocks.some(b => blockKey(b) === blockKey(p))) ||
          !source || !sameStorageItem(slotView(source), fetch.expected) || source.count < fetch.count - moved) {
          problem = jobResult('world_changed', 'Lager oder ausgewählter Slot hat sich geändert; keine Ersatzsuche.'); return { stop: 'done' }
        }
        const own = inventory.slotList()
        const max = stackSize(source.name)
        // Unlike identity matching, merging must preserve all live metadata, including damage and hidden NBT.
        const metadata = (slot: Slot) => {
          const { count, stack_id, has_stack_id, ...rest } = (slot.raw ?? {}) as Record<string, unknown>
          return rest
        }
        const compatible = (slot: Slot) => slot.name === source.name && isDeepStrictEqual(metadata(slot), metadata(source))
        const capacity = own.reduce((total, slot) => total + (slot === null ? max : compatible(slot) ? Math.max(0, max - slot.count) : 0), 0)
        if (capacity < fetch.count - moved) { problem = jobResult('inventory_full', 'Nicht genug Platz im Bot-Inventar.'); return { stop: 'done' } }
        let to = own.findIndex(slot => slot !== null && compatible(slot) && slot.count < max)
        if (to < 0) to = own.findIndex(slot => slot === null)
        if (to < 0) return { stop: 'target_full' }
        return { move: { name: source.name, count: Math.min(fetch.count - moved, max - (own[to]?.count ?? 0)),
          from: { container: CHEST_CONTAINER, slot: fetch.slot, stackId: source.stackId },
          to: { container: playerContainer(to), slot: to, stackId: own[to]?.stackId ?? 0 } } }
      })
      fetch.moved = result.moved
      const interrupted = this.stopped(run)
      if (interrupted) return finish(interrupted, 'Holen abgebrochen.')
      // A server can reject or interrupt later stack requests after earlier ones were confirmed.
      if (fetch.moved !== fetch.count) {
        const issue = problem as JobResult | null
        return finish(result.storageError ? 'storage_error' : issue?.reason ?? 'inventory_error',
          result.storageError ?? issue?.message ?? 'Entnahme fehlgeschlagen oder unvollständig.')
      }
      this.activity = 'Items geholt; kehre zum Ausgangspunkt zurück …'
      const origin = { x: Math.floor(fetch.origin.x), y: fetch.origin.y - EYE_HEIGHT, z: Math.floor(fetch.origin.z) }
      const back = await this.walk(run, origin)
      const cancelled = this.stopped(run)
      if (cancelled) return finish(cancelled, 'Rückkehr abgebrochen.')
      if (back !== 'arrived') return finish('navigation_failed', 'Items geholt, Rückkehr gescheitert.')
      returned = true
      return result.storageError ? finish('storage_error', result.storageError) : finish('finished', 'Items geholt und zum Ausgangspunkt zurückgekehrt.')
    } catch (error) {
      return finish(this.stopped(run) ?? 'error', error instanceof Error ? error.message : String(error))
    } finally { if (this.run === run) this.run = null }
  }

  private async work (run: Run, positions: Position[]): Promise<JobResult> {
    try {
      for (const position of positions) {
        if (this.stopped(run)) break
        if (run.visited.has(blockKey(position))) continue
        this.activity = `Inspiziere X: ${position.x}, Y: ${position.y}, Z: ${position.z} …`
        let result: JobResult
        try { result = await this.inspect(run, position) }
        catch (error) { result = jobResult('error', error instanceof Error ? error.message : String(error)) }
        const interrupted = this.stopped(run)
        if (interrupted && result.status !== 'done') result = jobResult(interrupted, 'Inspektion abgebrochen.')
        run.entries.push({ position, result })
        if (result.status !== 'done' && !this.stopped(run) && result.reason !== 'storage_error') {
          try { await this.bot.storage!.failed(run.dimension, position, result.message) }
          catch { run.entries[run.entries.length - 1].result = jobResult('storage_error', 'Fehlerstatus konnte nicht gespeichert werden.') }
        }
      }
      const done = run.entries.filter(e => e.result.status === 'done').length
      const stopped = this.stopped(run)
      const reason = stopped ?? (run.entries.some(e => e.result.reason === 'storage_error') ? 'storage_error' : done === run.entries.length ? 'finished' : 'inventory_error')
      const result = jobResult(reason, `${done} von ${run.entries.length} Lager inspiziert.${stopped ? ' Auftrag abgebrochen.' : ''}`, { entries: run.entries })
      this.lastResult = result; this.activity = result.message
      this.bot.jobs.finishCommand(run.token, result)
      return result
    } finally { if (this.run === run) this.run = null }
  }
}
