import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Position, WorldState } from './state.js'
import type { NavTile } from './world.js'
import type { SlotView } from './inventory.js'
import { blockKey, inspectable, storageKind } from './storage-blocks.js'

export type StorageRecord = {
  dimension: number; blocks: Position[]; kind: string; slots: (SlotView | null)[] | null
  observedAt: number | null; invalid: boolean; lastAttempt: { at: number; error: string | null } | null
}
const coordinate = (n: unknown) => Number.isInteger(n) && Math.abs(n as number) <= 30000000
export const validStoragePosition = (p: Position) => p && [p.x, p.y, p.z].every(coordinate)
const same = (a: Position, b: Position) => blockKey(a) === blockKey(b)
function valid (r: StorageRecord) {
  return r && [0, 1, 2].includes(r.dimension) && Array.isArray(r.blocks) && r.blocks.length >= 1 && r.blocks.length <= 2 && r.blocks.every(validStoragePosition) &&
    typeof r.kind === 'string' && typeof r.invalid === 'boolean' && (r.observedAt === null || Number.isFinite(r.observedAt)) &&
    (r.lastAttempt === null || (Number.isFinite(r.lastAttempt.at) && (r.lastAttempt.error === null || typeof r.lastAttempt.error === 'string'))) &&
    (r.slots === null || (Array.isArray(r.slots) && [27, 54].includes(r.slots.length) && r.slots.every(s => s === null ||
      (typeof s.name === 'string' && Number.isInteger(s.count) && s.count > 0 && s.count <= 255 &&
        (s.customName === undefined || typeof s.customName === 'string') &&
        (s.details === undefined || (Array.isArray(s.details) && s.details.every(d => typeof d === 'string'))) &&
        (s.damage === undefined || Number.isFinite(s.damage)) && (s.maxDurability === undefined || Number.isFinite(s.maxDurability))))))
}

/** Last server observation, scoped like the map archive. Commit memory only after an atomic disk write. */
export class StorageStore {
  private file: string
  private records: StorageRecord[] | null = null
  private lock: Promise<unknown> = Promise.resolve()
  revision = 0
  error: string | null = null
  onChanged: (record: StorageRecord) => void = () => {}

  constructor (root: string, server: string, worldId: string, private now = Date.now) {
    this.file = path.join(root, createHash('sha256').update(JSON.stringify([server, worldId])).digest('hex') + '.json')
  }

  private exclusive<T> (work: () => Promise<T>) {
    const result = this.lock.then(work)
    this.lock = result.catch(() => {})
    return result
  }

  private async load () {
    if (this.records) return this.records
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'))
      if (!Array.isArray(data) || !data.every(valid)) throw new Error('Ungültige Lagerdatei: ' + this.file)
      this.records = data as StorageRecord[]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.records = []
    }
    return this.records
  }

  private async commit (next: StorageRecord[], changed: StorageRecord[]) {
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      await mkdir(path.dirname(this.file), { recursive: true })
      await writeFile(temporary, JSON.stringify(next), 'utf8')
      await rename(temporary, this.file)
    } catch (error) {
      await unlink(temporary).catch(() => {})
      this.error = 'Lagerinhalt konnte nicht gespeichert werden.'
      this.revision++
      throw new Error(this.error, { cause: error })
    }
    this.records = next
    this.error = null
    this.revision++
    for (const record of changed) this.onChanged(record)
  }

  list (dimension: number, x?: number, z?: number) {
    return this.exclusive(async () => structuredClone((await this.load()).filter(r => r.dimension === dimension &&
      (x === undefined || r.blocks.some(p => p.x === x && p.z === z)))))
  }

  observe (dimension: number, blocks: Position[], kind: string, slots: (SlotView | null)[], at = this.now()) {
    return this.exclusive(async () => {
      const records = await this.load()
      const record: StorageRecord = { dimension, blocks: blocks.map(p => ({ ...p })), kind, slots: structuredClone(slots), observedAt: at,
        invalid: false, lastAttempt: { at, error: null } }
      if (!valid(record)) throw new Error('Ungültige Lagerbeobachtung.')
      // Replaced/split pairs lose their old snapshot instead of assigning combined contents to one half.
      const next = records.flatMap(old => {
        if (old.dimension !== dimension || !old.blocks.some(p => blocks.some(b => same(p, b)))) return [old]
        const remaining = old.blocks.filter(p => !blocks.some(b => same(p, b)))
        return remaining.length ? [{ ...old, blocks: remaining, invalid: true }] : []
      })
      await this.commit([...next, record], [record])
      return record
    })
  }

  failed (dimension: number, position: Position, error: string) {
    return this.exclusive(async () => {
      const records = await this.load()
      const old = records.find(r => r.dimension === dimension && r.blocks.some(p => same(p, position)))
      const record: StorageRecord = { ...(old ?? { dimension, blocks: [{ ...position }], kind: 'storage', slots: null, observedAt: null, invalid: false }),
        lastAttempt: { at: this.now(), error } }
      await this.commit([...records.filter(r => r !== old), record], [record])
    })
  }

  invalidate (dimension: number, position: Position) {
    return this.exclusive(async () => {
      const records = await this.load(); const changed: StorageRecord[] = []
      const next = records.map(record => {
        if (record.dimension !== dimension || record.invalid || !record.blocks.some(p => same(p, position))) return record
        const invalid = { ...record, invalid: true }; changed.push(invalid); return invalid
      })
      if (changed.length) await this.commit(next, changed)
    })
  }

  /** Only complete live columns can contradict an archived observation; unloaded chunks never invalidate it. */
  reconcile (tile: NavTile, world: WorldState) {
    if (tile.pois === null) return Promise.resolve()
    // Capture live evidence before the asynchronous file load can outlive a world/session change.
    const evidence = new Map<string, { kind: string | null; pair: Position | null; pairKnown: boolean }>()
    for (const [kind, x, y, z, block] of tile.pois) if (kind === 'storage') {
      const p = { x, y, z }
      evidence.set(blockKey(p), { kind: storageKind(world.blockNameAt(x, y, z) ?? block),
        pair: world.storagePairAt(p), pairKnown: world.storagePairKnownAt?.(p) ?? false })
    }
    return this.exclusive(async () => {
      const records = await this.load(); const changed: StorageRecord[] = []
      const next = records.map(r => {
        if (r.dimension !== tile.dimension || r.invalid) return r
        const invalid = r.blocks.some(p => {
          if (Math.floor(p.x / 16) !== tile.x || Math.floor(p.z / 16) !== tile.z) return false
          const live = evidence.get(blockKey(p)) ?? { kind: 'air', pair: null, pairKnown: false }
          return live.kind !== null && (!inspectable(live.kind) || (r.kind !== 'storage' && live.kind !== r.kind) ||
            (live.pair !== null && !r.blocks.some(b => same(b, live.pair!))) || (live.pairKnown && live.pair === null && r.blocks.length === 2))
        })
        if (!invalid) return r
        const record = { ...r, invalid: true }; changed.push(record); return record
      })
      if (changed.length) await this.commit(next, changed)
    })
  }
}
