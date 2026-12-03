import type { WorldState, Position } from './state.js'
import { STEP_HEIGHT, type Feet } from './terrain.js'

export const EYE_HEIGHT = 1.62
// Route costs favour safe handling over shortest distance: a one-block hole (drop + jump) costs about 9, walking around it 3-5.
export const COST_FLAT = 1
export const COST_STEP = 1.5
export const COST_DROP = 4
export const COST_JUMP = 5
export const COST_EDGE = 2
// Passing a closed door or fence gate means stopping to open it; an open detour of up to three extra blocks is preferred.
export const COST_DOOR = 3
export const COST_SWIM = 4
// A climb edge (ladder or vine on a wall) costs this plus COST_CLIMB_BLOCK per block of height.
export const COST_CLIMB = 3
export const COST_CLIMB_BLOCK = 2
// Highest climb edge in blocks.
export const MAX_CLIMB = 32
export const MAX_SEARCH_NODES = 16384
const NEIGHBOURS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const
export type Target = { x: number; z: number; y?: number; exactY?: boolean }
export type PreviewRoute = { target: Target; origin: Position; path: Feet[]; session: number; revision: number }
type Node = Feet & { g: number; f: number }
const key = (p: Feet) => p.x + ':' + p.y + ':' + p.z

class OpenSet {
  private nodes: Node[] = []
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

export class RoutePlanner {
  private open = new OpenSet()
  private costs = new Map<string, number>()
  private parents = new Map<string, Feet>()
  private closed = new Set<string>()

  constructor (private world: WorldState, position: Position, private target: Target, private allowed?: (p: Feet) => boolean) {
    if (![target.x, target.z].every(n => Number.isInteger(n) && Math.abs(n) <= 30000000)) throw new Error('X und Z müssen ganzzahlige Blockkoordinaten sein.')
    if (target.y !== undefined && (!Number.isFinite(target.y) || Math.abs(target.y) > 30000000)) throw new Error('Ungültige Zielhöhe.')
    const feetY = world.terrain.canFloatAt(position.x, position.z, position.y - EYE_HEIGHT)
      ? world.terrain.swimFeetAt(position.x, position.z, position.y - EYE_HEIGHT)
      : world.terrain.surfaceAt(position.x, position.z, position.y - EYE_HEIGHT + .08, position.y - EYE_HEIGHT - .08)
    if (feetY === null) throw new Error('Startposition hat keine bekannte, sichere Standfläche mit ausreichend Freiraum.')
    if (!world.chunks.has(Math.floor(target.x / 16) + ':' + Math.floor(target.z / 16))) throw new Error('Ziel liegt außerhalb der geladenen Chunks.')
    // The bot's own block first; standing on an edge with the centre over a shaft or drop (e.g. after climbing out), the
    // neighbouring block it stands on.
    const feet = { x: position.x, y: feetY, z: position.z }
    let start: Feet | null = null
    for (const [dx, dz] of [[0, 0], ...NEIGHBOURS]) {
      const x = Math.floor(position.x) + dx; const z = Math.floor(position.z) + dz
      if (Math.abs(position.x - x - .5) >= .8 || Math.abs(position.z - z - .5) >= .8) continue
      const centre = world.terrain.transition(feet, x + .5, z + .5)
      if (centre) { start = { x, y: Math.round(centre.y * 16) / 16, z }; break }
    }
    if (!start) throw new Error('Die Mitte des aktuellen Blocks ist ohne Sprung nicht erreichbar.')
    this.open.push({...start,g:0,f:Math.abs(start.x-target.x)+Math.abs(start.z-target.z)})
    this.costs.set(key(start),0)
  }

  step (): Feet[] | null {
    const target = this.target
    const began = performance.now()
    for (let budget = 0; budget < 128 && performance.now() - began < 4; budget++) {
      const node = this.open.pop()
      if (!node) throw new Error('Kein Weg durch bekannte, sichere Blöcke gefunden.')
      const id = key(node)
      if (this.closed.has(id)) continue
      this.closed.add(id)
      if (this.closed.size > MAX_SEARCH_NODES) throw new Error(`Suchlimit erreicht (${MAX_SEARCH_NODES} Wegpunkte).`)
      const surface = this.world.planningTerrain.swimFeetAt(node.x + .5, node.z + .5, node.y)
      const targetHeight = target.y === undefined || (surface === null ? Math.abs(node.y - target.y) <= (target.exactY ? .08 : 1)
        : this.world.planningTerrain.canFloatAt(node.x + .5, node.z + .5, target.y) || (!target.exactY && Math.abs(surface + .5 - target.y) <= .5))
      if (node.x === target.x && node.z === target.z && targetHeight) {
        let cursor: Feet = node
        const path: Feet[] = [{ x: cursor.x + .5, y: cursor.y, z: cursor.z + .5 }]
        while (this.parents.has(key(cursor))) {
          cursor = this.parents.get(key(cursor))!
          path.push({ x: cursor.x + .5, y: cursor.y, z: cursor.z + .5 })
        }
        return path.reverse()
      }
      for (const [dx, dz] of NEIGHBOURS) {
        const x = node.x + dx; const z = node.z + dz
        const from = { x: node.x + .5, y: node.y, z: node.z + .5 }
        const terrain = this.allowed ? this.world.terrain : this.world.planningTerrain
        const walked = terrain.transition(from, x + .5, z + .5)
        const endpoint = walked ?? terrain.jumpTransition(from, x + .5, z + .5)
        if (!endpoint) continue
        if (this.allowed && Array.from({ length: 11 }, (_, i) => ({ x: from.x + (endpoint.x - from.x) * i / 10,
          y: from.y + (endpoint.y - from.y) * i / 10, z: from.z + (endpoint.z - from.z) * i / 10 })).some(p => !this.allowed!(p))) continue
        const next = { x, y: Math.round(endpoint.y * 16) / 16, z }; const nextId = key(next)
        const cost = node.g + this.stepCost(node.y, next, walked === null)
        if (this.closed.has(nextId) || (this.costs.get(nextId) ?? Infinity) <= cost) continue
        this.costs.set(nextId, cost); this.parents.set(nextId, node)
        this.open.push({ ...next, g: cost, f: cost + Math.abs(next.x - target.x) + Math.abs(next.z - target.z) })
      }
      // Restricted navigation (farming enclosures) never climbs.
      if (!this.allowed) for (const next of this.climbs(node)) {
        const nextId = key(next)
        const cost = node.g + COST_CLIMB + COST_CLIMB_BLOCK * Math.abs(next.y - node.y)
        if (this.closed.has(nextId) || (this.costs.get(nextId) ?? Infinity) <= cost) continue
        this.costs.set(nextId, cost); this.parents.set(nextId, node)
        this.open.push({ ...next, g: cost, f: cost + Math.abs(next.x - target.x) + Math.abs(next.z - target.z) })
      }
    }
    return null
  }

  // Climb edges: up from a node standing in a ladder or vine column to a neighbouring column at the height above the column's
  // top block, and down that way from a node next to the top. Only rises of more than one block (lower ones are walked or
  // jumped), each confirmed by simulating the climbing controller, so free-hanging vines and dead ends get no edge.
  private climbs (node: Node): Feet[] {
    const terrain = this.world.planningTerrain
    const at = (x: number, y: number, z: number) => terrain.climbableAt({ x: x + .5, y, z: z + .5 })
    const level = Math.floor(node.y + 1e-4)
    const centre = { x: node.x + .5, y: node.y, z: node.z + .5 }
    const result: Feet[] = []
    if (at(node.x, level, node.z)) {
      let top = level
      while (top - level < MAX_CLIMB && at(node.x, top + 1, node.z)) top++
      for (const [dx, dz] of NEIGHBOURS) {
        const exit = { x: node.x + dx, y: top + 1, z: node.z + dz }
        if (exit.y - node.y > 1 + 1e-4 && terrain.canStandAt(exit.x + .5, exit.z + .5, exit.y) &&
          terrain.climb(centre, { x: exit.x + .5, y: exit.y, z: exit.z + .5 })) result.push(exit)
      }
    }
    for (const [dx, dz] of NEIGHBOURS) {
      const x = node.x + dx; const z = node.z + dz
      if (!at(x, level - 1, z) || at(x, level, z)) continue
      let bottom = level - 1
      while (level - bottom < MAX_CLIMB && at(x, bottom - 1, z)) bottom--
      if (node.y - bottom > 1 + 1e-4 && terrain.canStandAt(x + .5, z + .5, bottom) &&
        terrain.climb(centre, { x: x + .5, y: bottom, z: z + .5 })) result.push({ x, y: bottom, z })
    }
    return result
  }

  // Every step costs at least 1, so the Manhattan heuristic stays admissible.
  private stepCost (fromY: number, next: Feet, jumped: boolean) {
    if (this.world.planningTerrain.canFloatAt(next.x + .5, next.z + .5, next.y)) return COST_SWIM
    const rise = next.y - fromY
    let cost = jumped ? COST_JUMP : rise < -STEP_HEIGHT ? COST_DROP : Math.abs(rise) > 1e-4 ? COST_STEP : COST_FLAT
    if (NEIGHBOURS.some(([dx, dz]) => this.world.planningTerrain.dropHazard(next.x + dx, next.z + dz, next.y))) cost += COST_EDGE
    if (this.world.closedDoorAt(next.x + .5, next.z + .5, next.y)) cost += COST_DOOR
    return cost
  }
}
