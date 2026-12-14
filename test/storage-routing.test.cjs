const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { StorageRouting } = require('../dist/storage-routing.js')
const { StorageStore } = require('../dist/storage.js')
const { WorldState } = require('../dist/state.js')
const { blockKey } = require('../dist/storage-blocks.js')

const wheat = 'minecraft:wheat'; const potato = 'minecraft:potato'
const pos = x => ({ x, y: 1, z: 0 })
const item = (name, count = 1) => ({ name, count, stackId: 1, raw: null })
const slots = (...items) => Array.from({ length: 27 }, (_, i) => items[i] ?? null)
async function setup (t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-storage-routing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const storage = new StorageStore(root, 'server', 'world')
  const state = new WorldState(); state.dimension = 0; state.position = { x: .5, y: 2.62, z: .5 }
  const blocks = new Map(); const pairs = new Map()
  state.blockNameAt = (x, y, z) => blocks.get(blockKey({ x, y, z })) ?? null
  state.storagePairAt = p => pairs.get(blockKey(p)) ?? null
  state.storagePairKnownAt = () => true
  const observe = async (x, contents, kind = 'chest', dimension = 0) => {
    blocks.set(blockKey(pos(x)), 'minecraft:' + kind)
    await storage.observe(dimension, [pos(x)], kind, contents, 1)
  }
  const load = (hits = [], allowed = () => true) => StorageRouting.load({ state, storage }, hits, allowed)
  return { state, storage, blocks, pairs, observe, load }
}

test('deposit ranks same-item space, empty, unknown, mixed and full, regardless of observation age', async t => {
  const f = await setup(t)
  await f.observe(5, slots(item(wheat, 64))) // A free slot still accepts another stack.
  await f.observe(4, slots(), 'barrel')
  await f.observe(2, slots(item(potato)))
  await f.observe(1, Array(27).fill(item(wheat, 64)))
  const route = await f.load([pos(3)])
  const order = []
  while (route.candidates.length) order.push(route.take(route.candidates, [wheat], 'put', f.state.position).x)
  assert.deepEqual(order, [5, 4, 3, 2, 1])
})

test('get ranks known stock before unknown and known non-matches; nearest breaks equal priorities', async t => {
  const f = await setup(t)
  await f.observe(5, slots(item(wheat)))
  await f.observe(4, slots(item(wheat)), 'barrel')
  await f.observe(1, slots())
  const route = await f.load([pos(2)])
  const order = []
  while (route.candidates.length) order.push(route.take(route.candidates, [wheat], 'get', f.state.position).x)
  assert.deepEqual(order, [4, 5, 2, 1])
})

test('loaded known targets beyond the block-search limit participate; unloaded, other-dimension and out-of-area records do not', async t => {
  const f = await setup(t)
  await f.observe(30, slots(item(wheat)))
  await f.observe(31, slots(item(wheat)))
  await f.observe(32, slots(item(wheat)), 'barrel', 1)
  await f.observe(33, slots(item(wheat)))
  f.blocks.delete(blockKey(pos(31)))
  const route = await f.load([pos(1)], p => p.x <= 32)
  assert.equal(route.take(route.candidates, [wheat], 'get', f.state.position).x, 30)
  assert.deepEqual(route.candidates.map(p => p.x), [1])
})

test('invalid observations and replaced block kinds provide no content preference', async t => {
  const f = await setup(t)
  await f.observe(5, slots(item(wheat)))
  await f.storage.invalidate(0, pos(5))
  await f.observe(6, slots(item(wheat)))
  f.blocks.set(blockKey(pos(6)), 'minecraft:barrel')
  const route = await f.load([pos(1)])
  assert.equal(route.take(route.candidates, [wheat], 'get', f.state.position).x, 1)
})

test('a live window overrides stale contents and each item waits for its own better target', async t => {
  const f = await setup(t)
  await f.observe(1, slots(item(wheat)))
  await f.observe(2, slots(item(potato)), 'barrel')
  const route = await f.load()
  const chest = route.take(route.candidates, [wheat, potato], 'put', f.state.position)
  const own = [item(wheat, 10), item(potato, 20)]
  const amounts = new Map([[wheat, 10], [potato, 20]])
  const live = slots(item(wheat))
  assert.equal(route.depositStep(chest, own, live, amounts, route.candidates, f.state.position).move.name, wheat)
  own[0] = null; amounts.delete(wheat)
  assert.deepEqual(route.depositStep(chest, own, live, amounts, route.candidates, f.state.position), { stop: 'target_full' })
  const target = route.take(route.candidates, [potato], 'put', f.state.position)
  assert.equal(target.x, 2)
  assert.equal(route.depositStep(target, own, slots(item(potato)), amounts, route.candidates, f.state.position).move.name, potato)
})

test('an emptied container loses its purpose and accepts a different item', async t => {
  const f = await setup(t)
  await f.observe(1, slots(item(wheat)))
  const route = await f.load()
  const chest = route.take(route.candidates, [potato], 'put', f.state.position)
  assert.equal(route.depositStep(chest, [item(potato)], slots(), new Map([[potato, 1]]), [], f.state.position).move.name, potato)
})

test('a stale matching target remains a fallback when the apparently better destination turns out full', async t => {
  const f = await setup(t)
  await f.observe(1, slots(item(wheat)))
  await f.observe(2, slots())
  const route = await f.load()
  const own = [item(wheat)]; const amounts = new Map([[wheat, 1]])
  const first = route.take(route.candidates, [wheat], 'put', f.state.position)
  assert.deepEqual(route.depositStep(first, own, slots(item(potato)), amounts, route.candidates, f.state.position), { stop: 'target_full' })
  route.opened(route.candidates, first, { opened: true, stop: 'target_full' })
  const second = route.take(route.candidates, [wheat], 'put', f.state.position)
  assert.equal(second.x, 2)
  route.depositStep(second, own, Array(27).fill(item(potato, 64)), amounts, route.candidates, f.state.position)
  route.opened(route.candidates, second, { opened: true, stop: 'target_full' })
  assert.equal(route.take(route.candidates, [wheat], 'put', f.state.position).x, 1)
  assert.equal(route.depositStep(first, own, slots(item(potato)), amounts, route.candidates, f.state.position).move.name, wheat)
})

test('actual double chests count once and cannot cross the allowed boundary; adjacent barrels stay independent', async t => {
  const f = await setup(t)
  f.pairs.set(blockKey(pos(1)), pos(2)); f.pairs.set(blockKey(pos(2)), pos(1))
  const route = await f.load([pos(1), pos(2), pos(3), pos(4)])
  const chest = route.take(route.candidates, [wheat], 'put', f.state.position)
  route.opened(route.candidates, chest, { opened: true, size: 54, stop: 'source_empty' })
  assert.deepEqual(route.candidates.map(p => p.x), [3, 4])
  assert.deepEqual((await f.load([pos(1), pos(2), pos(3)], p => p.x !== 2)).candidates.map(p => p.x), [3])
})

test('observed double-chest pairing still protects boundaries when live pair data is not available', async t => {
  const f = await setup(t)
  f.blocks.set(blockKey(pos(1)), 'minecraft:chest')
  f.state.storagePairKnownAt = () => false
  await f.storage.observe(0, [pos(1), pos(2)], 'chest', Array(54).fill(null), 1)
  assert.deepEqual((await f.load([pos(1)], p => p.x < 2)).candidates, [])
  // An explicit live split supersedes the old pair and its combined snapshot.
  f.state.storagePairKnownAt = () => true
  assert.deepEqual((await f.load([pos(1)], p => p.x < 2)).candidates, [pos(1)])
})

test('a failed approach to one double-chest half leaves its other half available', async t => {
  const f = await setup(t)
  f.pairs.set(blockKey(pos(1)), pos(2)); f.pairs.set(blockKey(pos(2)), pos(1))
  const route = await f.load([pos(1), pos(2)])
  assert.equal(route.take(route.candidates, [wheat], 'put', f.state.position).x, 1)
  const second = route.take(route.candidates, [wheat], 'put', f.state.position)
  assert.equal(second.x, 2)
  route.opened(route.candidates, second, { opened: true, size: 54, stop: 'source_empty' })
  assert.deepEqual(route.candidates, [])
})

test('a chest split after planning leaves the other former half available', async t => {
  const f = await setup(t)
  f.pairs.set(blockKey(pos(1)), pos(2)); f.pairs.set(blockKey(pos(2)), pos(1))
  const route = await f.load([pos(1), pos(2)])
  const first = route.take(route.candidates, [wheat], 'get', f.state.position)
  route.opened(route.candidates, first, { opened: true, size: 27, stop: 'source_empty' })
  assert.deepEqual(route.candidates, [pos(2)])
})
