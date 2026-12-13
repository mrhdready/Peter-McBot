import type { BotController } from './bot.js'
import type { Position } from './state.js'
import { dimensionId, WorldError } from './world.js'
import { jobResult, type JobReason, type JobResult } from './jobs.js'
import { blockKey, inspectable, storageKind } from './storage-blocks.js'
import { validStoragePosition } from './storage.js'

type Entry = { position: Position; result: JobResult }
type Run = { token: number; session: number; dimension: number; cancelled: boolean; entries: Entry[]; visited: Set<string> }

/** A finite scheduler command. Navigation and container access use the same paths as put/get. */
export class StorageInspection {
  private run: Run | null = null
  private walking: { token: number; resolve: (status: string) => void } | null = null
  private activity = ''
  private lastResult: JobResult | null = null
  constructor (private bot: BotController) {}

  status () { return { busy: this.run !== null, activity: this.activity, result: this.lastResult } }

  start (dimension: unknown, positions: unknown): Promise<JobResult> {
    if (!Array.isArray(positions) || !positions.length || positions.length > 512 || !positions.every(validStoragePosition) || ![0, 1, 2].includes(dimension as number)) throw new WorldError('Dimension und 1–512 gültige Blockpositionen angeben.')
    if (!this.bot.storage) throw new WorldError('Lagerspeicher ist nicht verfügbar.', 503)
    if (this.bot.state.status !== 'spawned' || !this.bot.state.position || dimension !== dimensionId(this.bot.state.dimension)) throw new WorldError('Bot muss in dieser Dimension verbunden sein.', 409)
    if (this.run || this.bot.inventoryActions.status().busy || this.bot.chestBusy) throw new WorldError('Es läuft bereits ein Lager- oder Inventarauftrag.', 409)
    this.bot.sleep.manualWork()
    const token = this.bot.jobs.beginCommand('inspect', 'Web-UI', `${positions.length} Lager`)
    this.bot.stopInventoryNavigation()
    const run: Run = { token, session: this.bot.state.worldSession, dimension: dimension as number, cancelled: false, entries: [], visited: new Set() }
    this.run = run; this.lastResult = null
    return this.work(run, [...new Map((positions as Position[]).map(p => [blockKey(p), { x: p.x, y: p.y, z: p.z }])).values()])
  }

  cancel () {
    if (!this.run) return
    this.run.cancelled = true
    this.walking?.resolve('stopped'); this.walking = null
    this.bot.cancelChest()
  }

  acceptsNavigation (token: number) { return this.run?.token === token && !this.run.cancelled }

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
      if (!this.bot.enqueue({ type: 'navigate', ...target, origin: { player: 'Web-UI', label: 'Lager inspizieren',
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

  private async inspect (run: Run, position: Position): Promise<JobResult> {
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
    const result = await this.bot.useChest(position, () => ({ stop: 'done' }))
    if (result.blocks) for (const p of result.blocks) run.visited.add(blockKey(p))
    if (result.storageError) return jobResult('storage_error', result.storageError)
    return result.opened && [27, 54].includes(result.size) && result.stop === 'done'
      ? jobResult('finished', 'Lager inspiziert.', { slots: result.size })
      : jobResult(result.stop === 'cancelled' ? 'stopped' : 'inventory_error', 'Lager konnte nicht vollständig inspiziert werden.')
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
