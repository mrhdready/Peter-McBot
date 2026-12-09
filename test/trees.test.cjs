const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { SPECIES, scanTree, canPlantSpruce, sight, planTree, treeBases, trunkBase, PillarLog, MAX_LOGS, TREE_LOG_TILTED, TREE_LEAVES_PERSISTENT } = require('../dist/trees.js')

const birch = SPECIES.birch
const LOG = 'minecraft:birch_log'
const LEAVES = 'minecraft:birch_leaves'
const k = (x, y, z) => `${x},${y},${z}`

// A flat world: grass at y=70, air above; `blocks` overrides single blocks, `unknown` returns null, `flags` sets tree flags.
function world (blocks = new Map(), { unknown = new Set(), flags = new Map() } = {}) {
  const nameAt = (x, y, z) => unknown.has(k(x, y, z)) ? null : blocks.get(k(x, y, z)) ?? (y === 70 ? 'minecraft:grass_block' : 'minecraft:air')
  const solid = (x, y, z) => { const name = nameAt(x, y, z); return name !== null && !/air$/.test(name) }
  return {
    blocks,
    blockNameAt: nameAt,
    treeFlagsAt: (x, y, z) => nameAt(x, y, z) === null ? null : flags.get(k(x, y, z)) ?? 0,
    collisionAt: (x, y, z) => nameAt(x, y, z) === null ? null : { boxes: solid(x, y, z) ? [[0, 0, 0, 1, 1, 1]] : [] },
    canStandAt: (x, z, feetY) => feetY === 71 && solid(Math.floor(x), 70, Math.floor(z)) && !solid(Math.floor(x), 71, Math.floor(z)) && !solid(Math.floor(x), 72, Math.floor(z))
  }
}

// A birch at (3, 71, 0) with `height` logs and natural leaves around its top.
function birchTree (height = 8, blocks = new Map()) {
  for (let y = 71; y < 71 + height; y++) blocks.set(k(3, y, 0), LOG)
  const top = 70 + height
  for (const [x, y, z] of [[2, top, 0], [4, top, 0], [3, top, 1], [3, top, -1], [3, top + 1, 0]]) blocks.set(k(x, y, z), LEAVES)
  return blocks
}

test('scanTree finds all connected logs sorted by height, including diagonal branches upwards but never downwards', () => {
  const blocks = birchTree(6)
  blocks.set(k(4, 75, 1), LOG)   // diagonal branch upwards
  blocks.set(k(2, 70, 0), LOG)   // below the base level: not part of the tree
  const result = scanTree(world(blocks), { x: 3, y: 71, z: 0 }, birch)
  assert.ok('tree' in result)
  assert.deepEqual(result.tree.base, { x: 3, y: 71, z: 0 })
  assert.equal(result.tree.logs.length, 7)
  assert.deepEqual(result.tree.logs.map(l => l.y), [71, 72, 73, 74, 75, 75, 76])
  assert.ok(!result.tree.logs.some(l => l.y === 70))
  assert.deepEqual(trunkBase(world(blocks), { x: 3, y: 74, z: 0 }, birch), { x: 3, y: 71, z: 0 })
})

test('scanTree rejects built logs: no soil, tilted logs or only placed leaves', () => {
  const planks = birchTree(5); planks.set(k(3, 70, 0), 'minecraft:oak_planks')
  assert.deepEqual(scanTree(world(planks), { x: 3, y: 71, z: 0 }, birch), { rejected: 'not_natural' })
  const tilted = birchTree(5)
  assert.deepEqual(scanTree(world(tilted, { flags: new Map([[k(3, 73, 0), TREE_LOG_TILTED]]) }), { x: 3, y: 71, z: 0 }, birch), { rejected: 'not_natural' })
  const placed = birchTree(5)
  const flags = new Map([...placed].filter(([, name]) => name === LEAVES).map(([at]) => [at, TREE_LEAVES_PERSISTENT]))
  assert.deepEqual(scanTree(world(placed, { flags }), { x: 3, y: 71, z: 0 }, birch), { rejected: 'not_natural' })
  const bare = new Map([[k(3, 71, 0), LOG], [k(3, 72, 0), LOG]])
  assert.deepEqual(scanTree(world(bare), { x: 3, y: 71, z: 0 }, birch), { rejected: 'not_natural' })
})

test('scanTree skips trees next to unknown blocks and stops at the log limit', () => {
  assert.deepEqual(scanTree(world(birchTree(5), { unknown: new Set([k(4, 73, 0)]) }), { x: 3, y: 71, z: 0 }, birch), { rejected: 'unknown' })
  assert.deepEqual(scanTree(world(birchTree(MAX_LOGS + 1)), { x: 3, y: 71, z: 0 }, birch), { rejected: 'too_large' })
  assert.deepEqual(scanTree(world(), { x: 3, y: 71, z: 0 }, birch), { rejected: 'no_log' })
})

const spruceTree = (height = 8) => new Map([...birchTree(height)].map(([at, name]) => [at, name.replace('birch', 'spruce')]))
const base = { x: 3, y: 71, z: 0 }

test('spruce scanning accepts natural single columns, including tall trees, and preserves natural-tree checks', () => {
  for (const height of [5, 8, 24]) {
    const w = world(spruceTree(height))
    const result = scanTree(w, base, SPECIES.spruce)
    assert.ok('tree' in result)
    assert.equal(result.tree.logs.length, height)
    assert.ok('plan' in planTree(w, result.tree, { x: .5, y: 72.62, z: .5 }))
  }
  const blocks = spruceTree()
  assert.deepEqual(scanTree(world(blocks, { unknown: new Set([k(4, 72, 0)]) }), base, SPECIES.spruce), { rejected: 'unknown' })
  assert.deepEqual(scanTree(world(blocks, { flags: new Map([[k(3, 73, 0), TREE_LOG_TILTED]]) }), base, SPECIES.spruce), { rejected: 'not_natural' })
  const flags = new Map([...blocks].filter(([, name]) => name === SPECIES.spruce.leaves).map(([at]) => [at, TREE_LEAVES_PERSISTENT]))
  assert.deepEqual(scanTree(world(blocks, { flags }), base, SPECIES.spruce), { rejected: 'not_natural' })
  blocks.set(k(3, 70, 0), 'minecraft:oak_planks')
  assert.deepEqual(scanTree(world(blocks), base, SPECIES.spruce), { rejected: 'not_natural' })
})

test('spruce scanning rejects every corner of a giant trunk and touching or diagonally connected columns', () => {
  const blocks = spruceTree()
  for (const x of [3, 4]) for (const z of [0, 1]) for (let y = 71; y <= 78; y++) blocks.set(k(x, y, z), SPECIES.spruce.log)
  for (const x of [3, 4]) for (const z of [0, 1]) assert.deepEqual(scanTree(world(blocks), { x, y: 71, z }, SPECIES.spruce), { rejected: 'not_single_trunk' })
  for (const [x, y, z] of [[4, 71, 0], [4, 75, 1], [3, 79, 1]]) {
    const touching = spruceTree()
    touching.set(k(x, y, z), SPECIES.spruce.log)
    assert.deepEqual(scanTree(world(touching), base, SPECIES.spruce), { rejected: 'not_single_trunk' })
  }
})

test('spruce replanting checks all four squares, allows incomplete groups and waits for unknown neighbours', () => {
  assert.equal(canPlantSpruce(world(), base), true)
  for (const dx of [-1, 1]) for (const dz of [-1, 1]) {
    const blocks = new Map([[k(3 + dx, 71, 0), 'minecraft:spruce_sapling'], [k(3, 71, dz), 'minecraft:spruce_sapling']])
    assert.equal(canPlantSpruce(world(blocks), base), true)
    blocks.set(k(3 + dx, 71, dz), 'minecraft:spruce_sapling')
    assert.equal(canPlantSpruce(world(blocks), base), false)
    blocks.set(k(3 + dx, 71, dz), 'minecraft:birch_sapling')
    assert.equal(canPlantSpruce(world(blocks), base), true)
  }
  assert.equal(canPlantSpruce(world(new Map(), { unknown: new Set([k(2, 71, -1)]) }), base), false)
})

test('sight aims at a face when the ray to the centre passes the log above, lists leaves and stops at solids', () => {
  const w = world(birchTree(6))
  const eye = { x: 2.5, y: 72.62, z: .5 }
  const view = sight(w, eye, { x: 3, y: 71, z: 0 })
  assert.equal(view.blocked, null)
  assert.equal(view.aim.face, 4, 'West face of the bottom log')
  assert.ok(Math.abs(view.aim.point.x - 3.001) < 1e-9)
  const far = { x: .5, y: 72.62, z: .5 }
  const blocks = new Map([[k(1, 72, 0), LEAVES], [k(2, 72, 0), LEAVES], [k(3, 72, 0), LOG]])
  const leafy = sight(world(blocks), far, { x: 3, y: 72, z: 0 })
  assert.equal(leafy.blocked, null)
  assert.deepEqual(leafy.leaves, [{ x: 1, y: 72, z: 0 }, { x: 2, y: 72, z: 0 }])
  blocks.set(k(2, 72, 0), 'minecraft:stone')
  assert.equal(sight(world(blocks), far, { x: 3, y: 72, z: 0 }).blocked.name, 'minecraft:stone')
  assert.equal(sight(world(blocks), far, { x: 3, y: 72, z: 0 }, new Set([k(2, 72, 0)])).blocked, null, 'Ignored blocks count as free')
})

test('planTree picks the nearest neighbour column, breaks six logs from the ground and pillars two blocks for eight', () => {
  const w = world(birchTree(8))
  const tree = scanTree(w, { x: 3, y: 71, z: 0 }, birch).tree
  const result = planTree(w, tree, { x: .5, y: 72.62, z: .5 })
  assert.ok('plan' in result)
  assert.deepEqual(result.plan.stand, { x: 2, z: 0, feetY: 71 })
  assert.deepEqual(result.plan.ground.map(l => l.y), [71, 72, 73, 74, 75, 76])
  assert.equal(result.plan.pillar, 2)
  assert.deepEqual(result.plan.pillarLogs.map(l => l.y), [77, 78])
  const short = world(birchTree(5))
  assert.equal(planTree(short, scanTree(short, { x: 3, y: 71, z: 0 }, birch).tree, { x: .5, y: 72.62, z: .5 }).plan.pillar, 0)
})

test('planTree reaches a spruce from outside its two-block-wide leaf ring at head height', () => {
  const blocks = spruceTree()
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (dx || dz) blocks.set(k(base.x + dx, base.y + 1, base.z + dz), SPECIES.spruce.leaves)
  }
  const w = world(blocks)
  const tree = scanTree(w, base, SPECIES.spruce).tree
  const result = planTree(w, tree, { x: .5, y: 72.62, z: .5 })
  assert.ok('plan' in result)
  assert.deepEqual(result.plan.stand, { x: 0, z: 0, feetY: 71 })
  assert.ok(result.plan.ground.some(log => log.y === 71))
  assert.ok(result.plan.ground.some(log => log.y === 72))
  assert.equal(result.plan.ground.length + result.plan.pillarLogs.length, 8)
  assert.ok(sight(w, { x: .5, y: 72.62, z: .5 }, { ...base, y: 72 }).leaves.length >= 2)
})

test('planTree plans the rest of an unfinished tree from the empty trunk column', () => {
  const blocks = birchTree(8)
  for (let y = 71; y <= 75; y++) blocks.delete(k(3, y, 0))
  const w = world(blocks)
  const rest = { species: birch, base: { x: 3, y: 71, z: 0 }, logs: [76, 77, 78].map(y => ({ x: 3, y, z: 0 })) }
  const result = planTree(w, rest, { x: .5, y: 72.62, z: .5 })
  assert.ok('plan' in result)
  assert.deepEqual(result.plan.ground.map(l => l.y), [76])
  assert.equal(result.plan.pillar, 2)
  blocks.delete(k(3, 76, 0)); blocks.delete(k(3, 77, 0))
  const top = planTree(w, { ...rest, logs: [{ x: 3, y: 78, z: 0 }] }, { x: .5, y: 72.62, z: .5 })
  assert.deepEqual(top.plan.ground, [], 'Nothing in reach from the ground')
  assert.equal(top.plan.pillar, 2)
})

test('planTree rejects blocked trunks or missing standing places and plans the pillar up to the top log of a tall tree', () => {
  const walled = birchTree(6)
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz) walled.set(k(3 + dx, 71, dz), 'minecraft:stone')
  const w = world(walled)
  const tree = scanTree(w, { x: 3, y: 71, z: 0 }, birch).tree
  assert.deepEqual(planTree(w, tree, { x: .5, y: 72.62, z: .5 }), { rejected: 'trunk_blocked' })
  assert.deepEqual(planTree({ ...w, canStandAt: () => false }, tree, { x: .5, y: 72.62, z: .5 }), { rejected: 'no_stand' })
  const tall = world(birchTree(16))
  const plan = planTree(tall, scanTree(tall, { x: 3, y: 71, z: 0 }, birch).tree, { x: .5, y: 72.62, z: .5 }).plan
  assert.equal(plan.pillar, 10, 'No fixed limit: sixteen logs need ten dirt blocks')
  assert.deepEqual(plan.pillarLogs.map(l => l.y), [77, 78, 79, 80, 81, 82, 83, 84, 85, 86])
})

test('treeBases merges logs of one trunk and sorts the bases by distance', () => {
  const blocks = birchTree(5)
  for (let y = 71; y < 74; y++) blocks.set(k(-2, y, 0), LOG)
  const hits = [{ x: 3, y: 74, z: 0 }, { x: 3, y: 72, z: 0 }, { x: -2, y: 73, z: 0 }]
  assert.deepEqual(treeBases(world(blocks), hits, birch, { x: -1.5, y: 72, z: .5 }), [{ x: -2, y: 71, z: 0 }, { x: 3, y: 71, z: 0 }])
})

test('PillarLog keeps the stack in a file, pops top-down and ignores invalid content', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pillar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'lumberjack.pillar.json')
  const log = new PillarLog(file)
  log.push({ x: 3, y: 71, z: 0 }); log.push({ x: 3, y: 72, z: 0 })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [{ x: 3, y: 71, z: 0 }, { x: 3, y: 72, z: 0 }])
  const reloaded = new PillarLog(file)
  assert.equal(reloaded.size, 2)
  assert.deepEqual(reloaded.top(), { x: 3, y: 72, z: 0 })
  assert.deepEqual(reloaded.pop(), { x: 3, y: 72, z: 0 })
  reloaded.remove({ x: 3, y: 71, z: 0 })
  assert.equal(new PillarLog(file).size, 0)
  writeFileSync(file, JSON.stringify([{ x: 'a', y: 1, z: 2 }]))
  assert.equal(new PillarLog(file).size, 0)
  assert.equal(new PillarLog(path.join(dir, 'missing.json')).size, 0)
  assert.equal(new PillarLog().pop(), null)
})
