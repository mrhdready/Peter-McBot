import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { POI_KINDS, RESOURCE_GROUPS, type NavCell, type NavTile, type Poi, type Resources } from './world.js'

export type TrailNode = { x: number; y: number; z: number }
// Offset to a neighbouring trail node: dx/dz in -1..1, dy in -1..1 (1/16 steps).
export type TrailLink = [number, number, number]
// A trail node in its chunk file: block x, feet y, block z and its links.
export type TrailEntry = [number, number, number, TrailLink[]]
export type NavChunk = {
  dimension: number; x: number; z: number; observedAt: number | null; cells: NavCell[]; trail: TrailEntry[];
  // Block counts per resource group from the last complete live observation; null before that.
  resources: Resources | null
}
type Entry = { chunk: NavChunk; dirty: boolean }
// Detected places of one dimension, by chunk "x,z"; a complete live observation replaces the chunk's list.
type PoiIndex = { dimension: number; chunks: Record<string, Poi[]> }

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sameCell = (a: NavCell, b: NavCell) => a === b || Boolean(a && b && a[0] === b[0] && a[1] === b[1])
const chunkOf = (n: TrailNode) => ({ x: Math.floor(n.x / 16), z: Math.floor(n.z / 16) })
const isFeet = (y: unknown) => typeof y === 'number' && Number.isFinite(y) && y >= -64 && y <= 321
// A rewritten observedAt alone is persisted at most once a minute.
const OBSERVED_PRECISION = 60000
const isPoi = (p: unknown, x: number, z: number) => Array.isArray(p) && (p.length === 4 || (p.length === 5 && p[0] === 'storage' && typeof p[4] === 'string' && /^minecraft:[a-z0-9_]+$/.test(p[4]))) && POI_KINDS.some(([kind]) => kind === p[0]) &&
  [p[1], p[2], p[3]].every(Number.isInteger) && Math.floor(p[1] / 16) === x && Math.floor(p[3] / 16) === z
const isResources = (r: unknown) => r === null || (typeof r === 'object' && !Array.isArray(r) &&
  RESOURCE_GROUPS.every(([group]) => Number.isInteger((r as Resources)[group]) && (r as Resources)[group] >= 0))

/**
 * Follows the bot's standable positions and reports each step between two neighbouring nodes as a trail edge.
 * A gap of more than a second, a world change or a jump further than one block yields no edge.
 */
export class TrailRecorder {
  private last: { node: TrailNode; tick: number; session: number } | null = null

  observe (session: number, tick: number, node: TrailNode | null): [TrailNode, TrailNode] | null {
    if (!node) return null
    const previous = this.last
    this.last = { node, tick, session }
    if (!previous || previous.session !== session || tick - previous.tick > 20) return null
    const a = previous.node
    if (a.x === node.x && a.y === node.y && a.z === node.z) return null
    if (Math.abs(a.x - node.x) > 1 || Math.abs(a.z - node.z) > 1 || Math.abs(a.y - node.y) > 1) return null
    return [a, node]
  }
}

/**
 * Persistent navigation knowledge per chunk (raster, trail, observation time) next to the map tiles, under
 * `<dimension>/nav/<x>,<z>.json`. Operations run one after another; an unreadable file is reported and never overwritten.
 * Live observations always replace older knowledge; unknown observations change nothing.
 */
export class NavArchive {
  private cache = new Map<string, Entry>()
  private poiIndex = new Map<number, { index: PoiIndex; dirty: boolean }>()
  private queue: Promise<void> = Promise.resolve()
  private queued = 0
  private directory: string
  error: string | null = null

  constructor (root: string, server: string, worldId: string, private now: () => number = Date.now) {
    this.directory = path.join(root, fingerprint([server, worldId]))
  }

  private key (dimension: number, x: number, z: number) { return `${dimension}/nav/${x},${z}` }
  private filename (key: string) { return path.join(this.directory, key + '.json') }

  private run (operation: () => Promise<void>) {
    if (this.queued >= 1024) { this.error = 'Navigation persistence backlog is full; observations were dropped'; return }
    this.queued++
    this.queue = this.queue.then(operation).catch(error => { this.error = String(error) }).finally(() => { this.queued-- })
  }

  /**
   * Stores a live raster and drops trail nodes in this chunk that `standable` now reports as not standable.
   * `standable` reads the live world when the operation runs; null (unknown, for example after eviction) keeps the node.
   */
  observe (tile: NavTile, standable: (x: number, y: number, z: number) => boolean | null) {
    this.run(async () => {
      const entry = await this.load(tile.dimension, tile.x, tile.z)
      const chunk = entry.chunk
      let changed = false
      tile.cells.forEach((cell, i) => {
        if (cell && !sameCell(chunk.cells[i], cell)) { chunk.cells[i] = [cell[0], cell[1]]; changed = true }
      })
      if (tile.cells.some(Boolean) || tile.resources) {
        const now = this.now()
        if (chunk.observedAt === null || now - chunk.observedAt >= OBSERVED_PRECISION) changed = true
        chunk.observedAt = now
      }
      if (tile.resources && JSON.stringify(chunk.resources) !== JSON.stringify(tile.resources)) { chunk.resources = { ...tile.resources }; changed = true }
      if (tile.pois) {
        const pois = await this.loadPois(tile.dimension)
        const key = tile.x + ',' + tile.z
        if (JSON.stringify(pois.index.chunks[key] ?? []) !== JSON.stringify(tile.pois)) {
          if (tile.pois.length) pois.index.chunks[key] = tile.pois.map(p => [...p] as Poi)
          else delete pois.index.chunks[key]
          pois.dirty = true
        }
      }
      const removed = chunk.trail.filter(([x, y, z]) => standable(x, y, z) === false)
      if (removed.length) {
        changed = true
        chunk.trail = chunk.trail.filter(node => !removed.includes(node))
        for (const [x, y, z, links] of removed) {
          for (const [dx, dy, dz] of links) await this.unlink(tile.dimension, { x: x + dx, y: y + dy, z: z + dz }, { x, y, z })
        }
      }
      if (changed) entry.dirty = true
    })
  }

  /** Records a walked step as an edge stored in both endpoints. */
  link (dimension: number, a: TrailNode, b: TrailNode) {
    if (![a, b].every(n => Number.isInteger(n.x) && Number.isInteger(n.z) && isFeet(n.y))) return
    this.run(async () => {
      await this.addLink(dimension, a, b)
      await this.addLink(dimension, b, a)
    })
  }

  private async addLink (dimension: number, from: TrailNode, to: TrailNode) {
    const { x, z } = chunkOf(from)
    const entry = await this.load(dimension, x, z)
    let node = entry.chunk.trail.find(n => n[0] === from.x && n[1] === from.y && n[2] === from.z)
    if (!node) { node = [from.x, from.y, from.z, []]; entry.chunk.trail.push(node) }
    const offset: TrailLink = [to.x - from.x, to.y - from.y, to.z - from.z]
    if (node[3].some(l => l[0] === offset[0] && l[1] === offset[1] && l[2] === offset[2])) return
    node[3].push(offset); entry.dirty = true
  }

  // Removes the link from `from` to `to`; `from` itself goes when it has no links left.
  private async unlink (dimension: number, from: TrailNode, to: TrailNode) {
    const { x, z } = chunkOf(from)
    const entry = await this.load(dimension, x, z)
    const node = entry.chunk.trail.find(n => n[0] === from.x && n[1] === from.y && n[2] === from.z)
    if (!node) return
    node[3] = node[3].filter(([dx, dy, dz]) => from.x + dx !== to.x || from.y + dy !== to.y || from.z + dz !== to.z)
    if (!node[3].length) entry.chunk.trail = entry.chunk.trail.filter(n => n !== node)
    entry.dirty = true
  }

  private async load (dimension: number, x: number, z: number): Promise<Entry> {
    const key = this.key(dimension, x, z)
    let entry = this.cache.get(key)
    if (!entry) {
      let chunk: NavChunk = { dimension, x, z, observedAt: null, cells: Array(256).fill(null), trail: [], resources: null }
      try {
        const data = JSON.parse(await readFile(this.filename(key), 'utf8')) as NavChunk
        // Files from before resources were recorded have none.
        data.resources ??= null
        if (data.dimension !== dimension || data.x !== x || data.z !== z ||
          !(data.observedAt === null || Number.isFinite(data.observedAt)) ||
          !Array.isArray(data.cells) || data.cells.length !== 256 ||
          !data.cells.every(c => c === null || (Array.isArray(c) && c.length === 2 && Number.isInteger(c[0]) && c[0] >= 0 && c[0] <= 7 && isFeet(c[1]))) ||
          !Array.isArray(data.trail) ||
          !data.trail.every(n => Array.isArray(n) && n.length === 4 && Number.isInteger(n[0]) && isFeet(n[1]) && Number.isInteger(n[2]) &&
            Math.floor(n[0] / 16) === x && Math.floor(n[2] / 16) === z && Array.isArray(n[3]) &&
            n[3].every(l => Array.isArray(l) && l.length === 3 && Number.isInteger(l[0]) && Math.abs(l[0]) <= 1 && Number.isInteger(l[2]) && Math.abs(l[2]) <= 1 &&
              typeof l[1] === 'number' && Math.abs(l[1]) <= 1)) || !isResources(data.resources)) throw new Error('Invalid navigation chunk: ' + key)
        chunk = data
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      entry = { chunk, dirty: false }
    }
    this.cache.delete(key); this.cache.set(key, entry)
    return entry
  }

  private async loadPois (dimension: number) {
    let entry = this.poiIndex.get(dimension)
    if (entry) return entry
    const key = `${dimension}/nav/pois`
    let index: PoiIndex = { dimension, chunks: {} }
    try {
      const data = JSON.parse(await readFile(this.filename(key), 'utf8')) as PoiIndex
      if (data.dimension !== dimension || typeof data.chunks !== 'object' || data.chunks === null || Array.isArray(data.chunks) ||
        !Object.entries(data.chunks).every(([chunk, list]) => {
          const match = /^(-?\d+),(-?\d+)$/.exec(chunk)
          return match && Array.isArray(list) && list.every(p => isPoi(p, Number(match[1]), Number(match[2])))
        })) throw new Error('Invalid places index: ' + key)
      index = data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    entry = { index, dirty: false }
    this.poiIndex.set(dimension, entry)
    return entry
  }

  private async save (key: string, entry: { dirty: boolean }, data: unknown) {
    if (!entry.dirty) return
    const filename = this.filename(key)
    await mkdir(path.dirname(filename), { recursive: true })
    const temporary = filename + '.' + randomUUID() + '.tmp'
    await writeFile(temporary, JSON.stringify(data), 'utf8')
    await rename(temporary, filename)
    entry.dirty = false
  }

  /** Writes all changed chunks and keeps at most 128 in memory. Throws when an operation or write failed. */
  async flush (): Promise<void> {
    this.run(async () => {
      for (const [key, entry] of this.cache) await this.save(key, entry, entry.chunk)
      for (const [dimension, entry] of this.poiIndex) await this.save(`${dimension}/nav/pois`, entry, entry.index)
      for (const [key, entry] of this.cache) {
        if (this.cache.size <= 128) break
        if (!entry.dirty) this.cache.delete(key)
      }
    })
    await this.queue
    // Each failure is reported once; the affected files stay untouched.
    if (this.error) { const error = this.error; this.error = null; throw new Error(error) }
  }

  /** A chunk for display with a fingerprint of raster and trail; observedAt is left out so it does not churn the hash. */
  async tile (dimension: number, x: number, z: number): Promise<NavChunk & { hash: string }> {
    const chunk = await this.chunk(dimension, x, z)
    return { ...chunk, hash: fingerprint([chunk.cells, chunk.trail]) }
  }

  /** All detected places of a dimension, sorted by chunk, with a fingerprint for ETags. */
  async pois (dimension: number): Promise<{ pois: Poi[]; hash: string }> {
    let result = null as Poi[] | null
    this.run(async () => {
      const chunks = (await this.loadPois(dimension)).index.chunks
      result = Object.keys(chunks).sort().flatMap(key => structuredClone(chunks[key]))
    })
    await this.queue
    if (!result) throw new Error(this.error ?? 'Places index unavailable')
    return { pois: result, hash: fingerprint(result) }
  }

  /** Resource counts of the chunks in a rectangle (chunk coordinates, inclusive) that have been observed completely. */
  async resources (dimension: number, minX: number, minZ: number, maxX: number, maxZ: number) {
    let result = null as Array<{ x: number; z: number; observedAt: number | null; resources: Resources }> | null
    this.run(async () => {
      const list: NonNullable<typeof result> = []
      for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) {
        const chunk = (await this.load(dimension, x, z)).chunk
        if (chunk.resources) list.push({ x, z, observedAt: chunk.observedAt, resources: { ...chunk.resources } })
      }
      result = list
    })
    await this.queue
    if (!result) throw new Error(this.error ?? 'Navigation chunks unavailable')
    return result
  }

  /** The stored knowledge of one chunk (a copy), empty when nothing is known. */
  async chunk (dimension: number, x: number, z: number): Promise<NavChunk> {
    let result = null as NavChunk | null
    this.run(async () => { result = structuredClone((await this.load(dimension, x, z)).chunk) })
    await this.queue
    if (!result) throw new Error(this.error ?? 'Navigation chunk unavailable')
    return result
  }
}
