import { COST_DROP, COST_EDGE, COST_FLAT, COST_JUMP, COST_STEP, COST_SWIM, type Target } from './pathfinder.js'
import type { NavChunk, TrailNode } from './nav-archive.js'
import { NAV_HAZARD, NAV_WALK, NAV_WATER, type NavCell } from './world.js'
import { STEP_HEIGHT } from './terrain.js'

/** Reads the persistent navigation knowledge of one chunk (NavArchive implements it). */
export type CoarseSource = { chunk (dimension: number, x: number, z: number): Promise<NavChunk> }

export const COARSE_MAX_NODES = 250000
export const COARSE_TIME_LIMIT_MS = 10000
// Walked trail edges are proven, so they are preferred over raster edges.
export const TRAIL_FACTOR = .7
const NODE_BUDGET = 2048
const TIME_BUDGET_MS = 4
const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const
type Node = TrailNode & { g: number; f: number }
export const coarseKey = (p: TrailNode) => p.x + ':' + p.y + ':' + p.z
const chunkKey = (x: number, z: number) => Math.floor(x / 16) + ':' + Math.floor(z / 16)
const passable = (cell: NavCell) => Boolean(cell && cell[0] & (NAV_WALK | NAV_WATER) && !(cell[0] & NAV_HAZARD))

class OpenSet {
  private nodes: Node[] = []
  get size () { return this.nodes.length }
  push (node: Node) {
    let i = this.nodes.length
    this.nodes.push(node)
    while (i > 0) {
      const parent = (i - 1) >>> 1
      if (this.nodes[parent].f <= node.f) break
      this.nodes[i] = this.nodes[parent]; i = parent
    }
    this.nodes[i] = node
  }
  pop () {
    const first = this.nodes[0]; const last = this.nodes.pop()
    if (this.nodes.length && last) {
      let i = 0
      while (i * 2 + 1 < this.nodes.length) {
        let child = i * 2 + 1
        if (child + 1 < this.nodes.length && this.nodes[child + 1].f < this.nodes[child].f) child++
        if (last.f <= this.nodes[child].f) break
        this.nodes[i] = this.nodes[child]; i = child
      }
      this.nodes[i] = last
    }
    return first
  }
}

type LoadedChunk = { chunk: NavChunk; trail: Map<string, TrailNode[]> }

/**
 * A* over the persistent navigation knowledge: raster columns (4 directions, |Δy| ≤ 1) and walked trail edges.
 * Chunks are loaded on demand between ticks; `step` returns null while searching or loading, the path (start first) when
 * done, and throws when the target is unknown, no path exists or a limit is reached. Only intermediate goals come from
 * this plan; every walked segment is planned live.
 */
export class CoarsePlanner {
  private open = new OpenSet()
  private costs = new Map<string, number>()
  private parents = new Map<string, TrailNode>()
  private closed = new Set<string>()
  private chunks = new Map<string, LoadedChunk>()
  private loading: Promise<void> | null = null
  private failure: unknown = null
  private targetChecked = false
  private readonly started: number
  // Summed step costs of the found path (same units as the live planner's COST_*), set when `step` returns it.
  cost: number | null = null

  constructor (private source: CoarseSource, private dimension: number, private start: TrailNode, private target: Target,
    private blocked: ReadonlySet<string>, now: number) {
    this.started = now
    this.open.push({ ...start, g: 0, f: this.heuristic(start) })
    this.costs.set(coarseKey(start), 0)
  }

  private heuristic (p: TrailNode) { return Math.max(Math.abs(p.x - this.target.x), Math.abs(p.z - this.target.z)) }

  private cell (x: number, z: number): NavCell {
    const loaded = this.chunks.get(chunkKey(x, z))
    return loaded ? loaded.chunk.cells[(z - Math.floor(z / 16) * 16) * 16 + (x - Math.floor(x / 16) * 16)] : null
  }

  private trailAt (p: TrailNode) { return this.chunks.get(chunkKey(p.x, p.z))?.trail.get(coarseKey(p)) ?? null }

  // Chunks needed to expand p: its own and those of its eight neighbour columns.
  private missing (p: TrailNode) {
    const keys = new Set<string>()
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      const key = chunkKey(p.x + dx, p.z + dz)
      if (!this.chunks.has(key)) keys.add(key)
    }
    return [...keys]
  }

  private load (keys: string[]) {
    this.loading = Promise.all(keys.map(async key => {
      const [x, z] = key.split(':').map(Number)
      const chunk = await this.source.chunk(this.dimension, x, z)
      const trail = new Map<string, TrailNode[]>()
      for (const [nx, ny, nz, links] of chunk.trail) trail.set(nx + ':' + ny + ':' + nz, links.map(([dx, dy, dz]) => ({ x: nx + dx, y: ny + dy, z: nz + dz })))
      this.chunks.set(key, { chunk, trail })
    })).then(() => { this.loading = null }, error => { this.failure = error; this.loading = null })
  }

  /** Raster neighbours (from raster nodes and the start) and trail neighbours with their costs. */
  private neighbours (node: TrailNode): Array<[TrailNode, number]> {
    const result: Array<[TrailNode, number]> = []
    const own = this.cell(node.x, node.z)
    const isStart = node.x === this.start.x && node.y === this.start.y && node.z === this.start.z
    if (isStart || (passable(own) && own![1] === node.y)) {
      for (const [dx, dz] of NEIGHBOURS) {
        const x = node.x + dx; const z = node.z + dz; const cell = this.cell(x, z)
        if (!passable(cell) || Math.abs(cell![1] - node.y) > 1) continue
        result.push([{ x, y: cell![1], z }, this.stepCost(node.y, x, z, cell!)])
      }
    }
    for (const next of this.trailAt(node) ?? []) {
      // A trail edge needs both endpoints; a dangling link is ignored.
      if (!this.trailAt(next)) continue
      const cell = this.cell(next.x, next.z)
      const water = cell !== null && cell[1] === next.y && Boolean(cell[0] & NAV_WATER)
      result.push([next, this.rise(node.y, next.y, water) * TRAIL_FACTOR])
    }
    return result
  }

  private rise (fromY: number, toY: number, water: boolean) {
    if (water) return COST_SWIM
    const rise = toY - fromY
    return rise > STEP_HEIGHT ? COST_JUMP : rise < -STEP_HEIGHT ? COST_DROP : Math.abs(rise) > 1e-4 ? COST_STEP : COST_FLAT
  }

  private stepCost (fromY: number, x: number, z: number, cell: [number, number]) {
    let cost = this.rise(fromY, cell[1], Boolean(cell[0] & NAV_WATER))
    // Next to unknown columns or a drop of more than a block, like the live planner's edge cost.
    if (NEIGHBOURS.some(([dx, dz]) => { const other = this.cell(x + dx, z + dz); return !other || other[1] < cell[1] - 1 })) cost += COST_EDGE
    return cost
  }

  private reachedTarget (p: TrailNode) {
    return p.x === this.target.x && p.z === this.target.z && (this.target.y === undefined || Math.abs(p.y - this.target.y) <= 1)
  }

  step (now: number): TrailNode[] | null {
    if (this.failure) throw this.failure
    if (this.loading) return null
    if (now - this.started > COARSE_TIME_LIMIT_MS) throw new Error(`Zeitlimit der Grobplanung erreicht (${COARSE_TIME_LIMIT_MS / 1000} Sekunden).`)
    if (!this.targetChecked) {
      const key = chunkKey(this.target.x, this.target.z)
      if (!this.chunks.has(key)) { this.load([key]); return null }
      const cell = this.cell(this.target.x, this.target.z)
      const trail = [...this.chunks.get(key)!.trail.keys()].some(k => { const [x, , z] = k.split(':').map(Number); return x === this.target.x && z === this.target.z })
      if (!passable(cell) && !trail) throw new Error('Ziel ist im Weltwissen unbekannt oder nicht begehbar.')
      this.targetChecked = true
    }
    const began = performance.now()
    for (let budget = 0; budget < NODE_BUDGET && performance.now() - began < TIME_BUDGET_MS; budget++) {
      if (!this.open.size) throw new Error('Kein Grobpfad durch bekanntes Gelände gefunden.')
      const node = this.open.pop()
      const id = coarseKey(node)
      if (this.closed.has(id)) continue
      const missing = this.missing(node)
      if (missing.length) { this.open.push(node); this.load(missing); return null }
      this.closed.add(id)
      if (this.closed.size > COARSE_MAX_NODES) throw new Error(`Suchlimit der Grobplanung erreicht (${COARSE_MAX_NODES} Knoten).`)
      if (this.reachedTarget(node)) {
        this.cost = node.g
        const path: TrailNode[] = [{ x: node.x, y: node.y, z: node.z }]
        let cursor: TrailNode = node
        while (this.parents.has(coarseKey(cursor))) { cursor = this.parents.get(coarseKey(cursor))!; path.push({ x: cursor.x, y: cursor.y, z: cursor.z }) }
        return path.reverse()
      }
      for (const [next, stepCost] of this.neighbours(node)) {
        const nextId = coarseKey(next)
        if (this.blocked.has(nextId) || this.closed.has(nextId)) continue
        const cost = node.g + stepCost
        if ((this.costs.get(nextId) ?? Infinity) <= cost) continue
        this.costs.set(nextId, cost); this.parents.set(nextId, node)
        this.open.push({ ...next, g: cost, f: cost + this.heuristic(next) })
      }
    }
    return null
  }
}
