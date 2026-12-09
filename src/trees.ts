import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Position } from './state.js'
import { EYE_HEIGHT } from './pathfinder.js'

/*
 * Tree felling for the lumberjack: finding natural trees, line of sight, standing places, pillar height and the persisted
 * pillar stack. Everything here is free of side effects except PillarLog; the farmer drives the actions.
 * Protocol facts (scripts/smoke-pillar.cjs, BDS 1.26.65): the server enforces the break time but not the line of sight;
 * a ray to the block centre can pass through the log above, so the face centres turned towards the eye are tried too.
 */

export type TreeSpecies = { id: 'birch' | 'spruce'; label: string; log: string; leaves: string; sapling: string; drops: readonly string[] }

export const SPECIES: Record<TreeSpecies['id'], TreeSpecies> = {
  birch: { id: 'birch', label: 'Birke', log: 'minecraft:birch_log', leaves: 'minecraft:birch_leaves', sapling: 'birch_sapling', drops: ['birch_log', 'birch_sapling', 'stick'] },
  spruce: { id: 'spruce', label: 'Fichte', log: 'minecraft:spruce_log', leaves: 'minecraft:spruce_leaves', sapling: 'spruce_sapling', drops: ['spruce_log', 'spruce_sapling', 'stick'] }
}

/** Ground a natural tree grows on. */
export const TREE_SOIL = /^minecraft:(?:dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mycelium|moss_block|mud|muddy_mangrove_roots|dirt_with_roots)$/
/** Pillar material: only dirt, which breaks quickly by hand. */
export const PILLAR_BLOCK = 'dirt'
/** A placed pillar block: dirt next to grass turns into grass_block within seconds (live), and it is still ours. */
export const isPillarBlock = (name: string | null) => name === 'minecraft:dirt' || name === 'minecraft:grass_block'
export const REACH = 4.5
/** Planning reach: the bot may stand anywhere in its block, not only at the centre the plan assumes. */
export const PLAN_REACH = REACH - .3
export const MAX_LOGS = 64
export const MAX_SPREAD = 6
/** Hand break times from the live smoke test plus a margin (dirt also covers grass_block, 0.9 s); the server breaks the block itself once they have passed. */
export const BREAK_MS = { log: 3100, leaves: 400, dirt: 1000 } as const

export const TREE_LOG_TILTED = 1
export const TREE_LEAVES_PERSISTENT = 2

/** What the planning needs from the world; `WorldState` provides it. */
export interface TreeWorld {
  blockNameAt (x: number, y: number, z: number): string | null
  treeFlagsAt (x: number, y: number, z: number): number | null
  collisionAt (x: number, y: number, z: number): { boxes: readonly unknown[] } | null
  canStandAt (x: number, z: number, feetY: number): boolean
}

export type Block = { x: number; y: number; z: number }
export type Tree = { species: TreeSpecies; base: Block; logs: Block[] }
export type ScanResult = { tree: Tree } | { rejected: 'unknown' | 'too_large' | 'not_natural' | 'no_log' | 'not_single_trunk' }
export type Aim = { point: Position; face: number }
export type Sight = { blocked: (Block & { name: string }) | null; leaves: Block[]; aim: Aim }
export type Stand = { x: number; z: number; feetY: number }
export type TreePlan = { stand: Stand; ground: Block[]; pillar: number; pillarLogs: Block[] }
export type PlanResult = { plan: TreePlan } | { rejected: 'no_stand' | 'trunk_blocked' | 'unreachable' }

export const key = (b: Block) => `${b.x},${b.y},${b.z}`
const centre = (b: Block): Position => ({ x: b.x + .5, y: b.y + .5, z: b.z + .5 })
export const isAir = (name: string) => /^minecraft:(?:air|cave_air|void_air)$/.test(name)

/** The lowest log of the trunk that contains `log`. */
export function trunkBase (world: TreeWorld, log: Block, species: TreeSpecies): Block {
  let y = log.y
  while (y > log.y - 32 && world.blockNameAt(log.x, y - 1, log.z) === species.log) y--
  return { x: log.x, y, z: log.z }
}

/**
 * All logs connected to `base` sideways, upwards and diagonally upwards (never downwards, so neighbouring trees or buildings
 * below are not pulled in), sorted by height. Only natural trees count: the base stands on soil, every log is upright and at
 * least one log touches leaves that no player placed.
 */
export function scanTree (world: TreeWorld, base: Block, species: TreeSpecies): ScanResult {
  if (world.blockNameAt(base.x, base.y, base.z) !== species.log) return { rejected: 'no_log' }
  const logs = new Map<string, Block>([[key(base), base]])
  const open = [base]
  while (open.length) {
    const b = open.pop()!
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 0; dy <= 1; dy++) {
      if (!dx && !dy && !dz) continue
      const n = { x: b.x + dx, y: b.y + dy, z: b.z + dz }
      if (logs.has(key(n)) || Math.max(Math.abs(n.x - base.x), Math.abs(n.z - base.z)) > MAX_SPREAD) continue
      const name = world.blockNameAt(n.x, n.y, n.z)
      if (name === null) return { rejected: 'unknown' }
      if (name !== species.log) continue
      // Spruce is limited to one column; touching trunks and giant trees must stay intact.
      if (species.id === 'spruce' && (n.x !== base.x || n.z !== base.z)) return { rejected: 'not_single_trunk' }
      if (logs.size >= MAX_LOGS) return { rejected: 'too_large' }
      logs.set(key(n), n); open.push(n)
    }
  }
  const list = [...logs.values()].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z)
  const soil = world.blockNameAt(base.x, base.y - 1, base.z)
  if (soil === null) return { rejected: 'unknown' }
  if (!TREE_SOIL.test(soil)) return { rejected: 'not_natural' }
  if (list.some(b => ((world.treeFlagsAt(b.x, b.y, b.z) ?? 0) & TREE_LOG_TILTED) !== 0)) return { rejected: 'not_natural' }
  const natural = list.some(b => {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const x = b.x + dx; const y = b.y + dy; const z = b.z + dz
      if (world.blockNameAt(x, y, z) === species.leaves && ((world.treeFlagsAt(x, y, z) ?? 0) & TREE_LEAVES_PERSISTENT) === 0) return true
    }
    return false
  })
  if (!natural) return { rejected: 'not_natural' }
  return { tree: { species, base, logs: list } }
}

/** A spruce sapling must not complete any of the four 2×2 squares touching its spot. Unknown neighbours are unsafe too. */
export function canPlantSpruce (world: TreeWorld, spot: Block): boolean {
  for (const dx of [-1, 1]) for (const dz of [-1, 1]) {
    const neighbours = [[dx, 0], [0, dz], [dx, dz]].map(([x, z]) => world.blockNameAt(spot.x + x, spot.y, spot.z + z))
    if (neighbours.some(name => name === null) || neighbours.every(name => name === 'minecraft:spruce_sapling')) return false
  }
  return true
}

/** The block centre and the centres of the faces turned towards `eye` (faces: 0 down, 1 up, 2 north, 3 south, 4 west, 5 east). */
export function aimPoints (eye: Position, target: Block): Aim[] {
  const c = centre(target)
  const points: Aim[] = [{ point: c, face: 1 }]
  if (eye.y > target.y + 1) points.push({ point: { ...c, y: target.y + .999 }, face: 1 })
  if (eye.y < target.y) points.push({ point: { ...c, y: target.y + .001 }, face: 0 })
  if (eye.x < target.x) points.push({ point: { ...c, x: target.x + .001 }, face: 4 })
  if (eye.x > target.x + 1) points.push({ point: { ...c, x: target.x + .999 }, face: 5 })
  if (eye.z < target.z) points.push({ point: { ...c, z: target.z + .001 }, face: 2 })
  if (eye.z > target.z + 1) points.push({ point: { ...c, z: target.z + .999 }, face: 3 })
  return points
}

/** Cells a ray from `from` to `to` (a point inside `target`) passes through, without the start and the target cell (voxel traversal). */
export function rayCells (from: Position, target: Block, to: Position): Block[] {
  const d = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z }
  const cell = { x: Math.floor(from.x), y: Math.floor(from.y), z: Math.floor(from.z) }
  const axes = ['x', 'y', 'z'] as const
  const step = { x: Math.sign(d.x), y: Math.sign(d.y), z: Math.sign(d.z) }
  const tMax = { x: Infinity, y: Infinity, z: Infinity }; const tDelta = { x: Infinity, y: Infinity, z: Infinity }
  for (const a of axes) {
    if (!step[a]) continue
    tDelta[a] = Math.abs(1 / d[a])
    tMax[a] = (step[a] > 0 ? cell[a] + 1 - from[a] : from[a] - cell[a]) * tDelta[a]
  }
  const cells: Block[] = []
  for (let i = 0; i < 32; i++) {
    const a = tMax.x <= tMax.y && tMax.x <= tMax.z ? 'x' : tMax.y <= tMax.z ? 'y' : 'z'
    if (tMax[a] > 1) break
    cell[a] += step[a]; tMax[a] += tDelta[a]
    if (cell.x === target.x && cell.y === target.y && cell.z === target.z) break
    cells.push({ ...cell })
  }
  return cells
}

/**
 * The best ray from `eye` to `target`: leaves on it are broken first, any other solid or unknown block blocks it. Blocks in
 * `ignore` (logs broken before) count as free. Prefers a free ray, then the one with the fewest leaves.
 */
export function sight (world: TreeWorld, eye: Position, target: Block, ignore: ReadonlySet<string> = new Set()): Sight {
  let best: Sight | null = null
  for (const aim of aimPoints(eye, target)) {
    const leaves: Block[] = []
    let blocked: Sight['blocked'] = null
    for (const c of rayCells(eye, target, aim.point)) {
      const name = world.blockNameAt(c.x, c.y, c.z)
      if (name === null) { blocked = { ...c, name: 'unknown' }; break }
      if (isAir(name) || ignore.has(key(c))) continue
      if (/_leaves$/.test(name)) { leaves.push(c); continue }
      if (!world.collisionAt(c.x, c.y, c.z)?.boxes.length) continue
      blocked = { ...c, name }; break
    }
    const view = { blocked, leaves, aim }
    if (!best || (best.blocked && !blocked) || (!best.blocked && !blocked && leaves.length < best.leaves.length)) best = view
    if (!blocked && !leaves.length) break
  }
  return best!
}

/** Whether `target` can be broken from `eye`: in reach and a ray without anything but leaves. */
export function reachable (world: TreeWorld, eye: Position, target: Block, ignore: ReadonlySet<string> = new Set(), reach = REACH) {
  const c = centre(target)
  return Math.hypot(c.x - eye.x, c.y - eye.y, c.z - eye.z) <= reach &&!sight(world, eye, target, ignore).blocked
}

/** The logs reachable one after another from `eye`, bottom up, each with the logs broken before counting as free. */
function reachableInOrder (world: TreeWorld, eye: Position, logs: Block[], gone: Set<string>) {
  const found: Block[] = []
  for (const log of logs) {
    if (gone.has(key(log)) || !reachable(world, eye, log, gone, PLAN_REACH)) continue
    found.push(log); gone.add(key(log))
  }
  return found
}

/**
 * Where to stand and what to break: the nearby column of the trunk that reaches most logs from the ground (then the one
 * nearer to `from`), and the pillar height in the trunk column for the rest (0 if none). The trunk column needs its two lowest
 * blocks free of logs to be entered; above it every level is checked for reach. Also plans the rest of a tree left unfinished,
 * whose lower trunk is already gone.
 * Includes columns outside a two-block-wide low crown; the felling clears leaves on the rays to the lower logs first.
 */
export function planTree (world: TreeWorld, tree: Tree, from: Position): PlanResult {
  const { base, logs } = tree
  let best: { stand: Stand; ground: Block[]; distance: number } | null = null
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    if (!dx && !dz) continue
    const x = base.x + dx; const z = base.z + dz
    const feetY = [base.y, base.y + .5, base.y - .5, base.y + 1, base.y - 1].find(y => world.canStandAt(x + .5, z + .5, y))
    if (feetY === undefined) continue
    const ground = reachableInOrder(world, { x: x + .5, y: feetY + EYE_HEIGHT, z: z + .5 }, logs, new Set())
    const distance = Math.hypot(x + .5 - from.x, z + .5 - from.z)
    if (!best || ground.length > best.ground.length || (ground.length === best.ground.length && distance < best.distance)) best = { stand: { x, z, feetY }, ground, distance }
  }
  if (!best) return { rejected: 'no_stand' }
  const gone = new Set(best.ground.map(key))
  if (gone.size === logs.length) return { plan: { stand: best.stand, ground: best.ground, pillar: 0, pillarLogs: [] } }
  // Entering the trunk column needs its two lowest blocks free.
  const inTrunk = (y: number) => logs.some(l => l.x === base.x && l.z === base.z && l.y === y) && !gone.has(key({ ...base, y }))
  if (inTrunk(base.y) || inTrunk(base.y + 1)) return { rejected: best.ground.length ? 'trunk_blocked' : 'no_stand' }
  const pillarLogs: Block[] = []
  // No fixed limit: the pillar may rise to the top log; the dirt the bot carries limits it.
  const top = Math.max(...logs.map(l => l.y))
  for (let level = 0; level <= top - base.y; level++) {
    const eye = { x: base.x + .5, y: base.y + level + EYE_HEIGHT, z: base.z + .5 }
    // Before each jump the two blocks above the head are broken, so logs there are always reached.
    for (const log of logs) {
      if (gone.has(key(log))) continue
      const inHeadroom = log.x === base.x && log.z === base.z && log.y >= base.y + level && log.y <= base.y + level + 3
      if (inHeadroom || reachable(world, eye, log, gone, PLAN_REACH)) { pillarLogs.push(log); gone.add(key(log)) }
    }
    if (gone.size === logs.length) return { plan: { stand: best.stand, ground: best.ground, pillar: level, pillarLogs } }
  }
  return { rejected: 'unreachable' }
}

/** Distinct trunk bases of the given log hits, nearest to `from` first. */
export function treeBases (world: TreeWorld, hits: Block[], species: TreeSpecies, from: Position): Block[] {
  const bases = new Map<string, Block>()
  for (const hit of hits) {
    const base = trunkBase(world, hit, species)
    bases.set(key(base), base)
  }
  return [...bases.values()].sort((a, b) => Math.hypot(a.x + .5 - from.x, a.z + .5 - from.z) - Math.hypot(b.x + .5 - from.x, b.z + .5 - from.z))
}

function validBlocks (input: unknown): input is Block[] {
  return Array.isArray(input) && input.every(b => b && typeof b === 'object' && [b.x, b.y, b.z].every(n => Number.isInteger(n) && Math.abs(n) <= 30000000))
}

/**
 * The dirt blocks the bot placed under itself, bottom first. Kept in a file next to the lumberjack settings, so a pillar
 * left by a disconnect or restart is removed later. Without a file it lives in memory only (tests).
 */
export class PillarLog {
  private blocks: Block[] = []

  constructor (private file?: string) {
    if (!file) return
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (validBlocks(saved)) this.blocks = saved.map(b => ({ x: b.x, y: b.y, z: b.z }))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  get size () { return this.blocks.length }
  list (): Block[] { return this.blocks.map(b => ({ ...b })) }
  top (): Block | null { return this.blocks.at(-1) ?? null }

  push (block: Block) { this.blocks.push({ x: block.x, y: block.y, z: block.z }); this.save() }

  pop () { const block = this.blocks.pop() ?? null; this.save(); return block }

  /** Forgets a block that is gone without the bot (broken by someone else). */
  remove (block: Block) {
    this.blocks = this.blocks.filter(b => b.x !== block.x || b.y !== block.y || b.z !== block.z)
    this.save()
  }

  private save () {
    if (!this.file) return
    mkdirSync(path.dirname(this.file), { recursive: true })
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    writeFileSync(temporary, JSON.stringify(this.blocks), 'utf8')
    renameSync(temporary, this.file)
  }
}
