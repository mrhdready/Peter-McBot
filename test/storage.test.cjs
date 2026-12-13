const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm, readdir, readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { StorageStore } = require('../dist/storage.js')
const { chestPair } = require('../dist/storage-blocks.js')
const { Inventory, slotView } = require('../dist/inventory.js')
const a = { x: 1, y: 64, z: 2 }; const b = { x: 2, y: 64, z: 2 }
const slots = (count = 7, size = 27) => Array.from({ length: size }, (_, i) => i ? null : { name: 'minecraft:dirt', count })
async function setup (t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-storage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, store: new StorageStore(root, 'server', 'world', () => 1000) }
}

test('storage survives restart, scopes world/dimension, preserves slots and last good observation after failure', async t => {
  const { root, store } = await setup(t)
  await Promise.all([store.observe(0, [a], 'chest', slots()), store.observe(1, [a], 'barrel', Array(27).fill(null))])
  await store.failed(0, a, 'Nicht erreichbar.')
  const restarted = new StorageStore(root, 'server', 'world')
  const [record] = await restarted.list(0, a.x, a.z)
  assert.equal(record.slots[0].count, 7)
  assert.equal(record.observedAt, 1000)
  assert.equal(record.lastAttempt.error, 'Nicht erreichbar.')
  assert.equal((await restarted.list(1))[0].slots.every(s => s === null), true)
  assert.deepEqual(await new StorageStore(root, 'server', 'other-world').list(0), [])
  const file = (await readdir(root))[0]
  assert.equal((await readFile(path.join(root, file), 'utf8')).includes('stackId'), false)
})

test('double chest aliases share one snapshot; splitting invalidates the other half without copying new contents', async t => {
  const { store } = await setup(t)
  await store.observe(0, [a, b], 'chest', slots(7, 54))
  assert.deepEqual(await store.list(0, a.x, a.z), await store.list(0, b.x, b.z))
  await store.observe(0, [b], 'chest', slots(2))
  const [old] = await store.list(0, a.x, a.z)
  assert.equal(old.invalid, true)
  assert.equal(old.slots[0].count, 7)
  const [fresh] = await store.list(0, b.x, b.z)
  assert.equal(fresh.invalid, false)
  assert.equal(fresh.slots[0].count, 2)
})

test('unknown columns preserve memory; known removal and a new pair invalidate it', async t => {
  const { store } = await setup(t)
  await store.observe(0, [a], 'chest', slots())
  const world = { blockNameAt: () => 'minecraft:air', storagePairAt: () => null }
  await store.reconcile({ dimension: 0, x: 0, z: 0, pois: null }, world)
  assert.equal((await store.list(0))[0].invalid, false)
  await store.reconcile({ dimension: 0, x: 0, z: 0, pois: [['storage', a.x, a.y, a.z]] }, { ...world, blockNameAt: () => null })
  assert.equal((await store.list(0))[0].invalid, false)
  await store.reconcile({ dimension: 0, x: 0, z: 0, pois: [] }, world)
  assert.equal((await store.list(0))[0].invalid, true)
  await store.observe(0, [a], 'chest', slots())
  await store.reconcile({ dimension: 0, x: 0, z: 0, pois: [['storage', a.x, a.y, a.z]] }, { blockNameAt: () => 'minecraft:chest', storagePairAt: () => b })
  assert.equal((await store.list(0))[0].invalid, true)
})

test('invalid files and failed writes never destroy the saved observation', async t => {
  const { root, store } = await setup(t)
  await store.observe(0, [a], 'chest', slots())
  const file = path.join(root, (await readdir(root))[0])
  await writeFile(file, '{broken')
  await assert.rejects(new StorageStore(root, 'server', 'world').observe(0, [a], 'chest', slots(3)))
  assert.equal(await readFile(file, 'utf8'), '{broken')
  const blocked = new StorageStore(file, 'server', 'world')
  await assert.rejects(blocked.observe(0, [a], 'chest', slots()))
  assert.equal(await readFile(file, 'utf8'), '{broken')
})

test('container packets update only the matching window and keep item display metadata', () => {
  const inv = new Inventory()
  inv.setRegistry([{ runtime_id: 1, name: 'minecraft:iron_pickaxe' }])
  const raw = { network_id: 1, count: 1, extra: { nbt: { value: {
    display: { type: 'compound', value: { Name: { type: 'string', value: 'Meine Spitzhacke' }, Lore: { value: { value: ['Werkzeug'] } } } },
    ench: { value: { value: [{ id: { value: 15 }, lvl: { value: 3 } }] } }
  } } } }
  inv.openWindow(2, 'container', Array(27).fill(null))
  inv.updateWindowSlot(3, 0, raw)
  assert.equal(inv.window.slots[0], null)
  inv.updateWindowSlot(2, 0, raw)
  const view = slotView(inv.window.slots[0])
  assert.equal(view.customName, 'Meine Spitzhacke')
  assert.deepEqual(view.details, ['Werkzeug', 'Verzauberung 15, Stufe 3'])
  inv.updateWindow(3, Array(27).fill(null))
  assert.equal(inv.window.slots[0].count, 1)
  inv.updateWindow(2, Array(27).fill(null))
  assert.equal(inv.window.slots[0], null)
})

test('double-chest identity uses explicit block entity pairing, not nearby blocks', () => {
  const nbt = { value: Object.fromEntries(Object.entries({ ...a, pairx: b.x, pairz: b.z }).map(([key, value]) => [key, { type: 'int', value }])) }
  assert.deepEqual(chestPair(nbt), { position: a, pair: b })
  assert.equal(chestPair({ value: { ...nbt.value, pairx: { value: 10 } } }), null)
  assert.equal(chestPair({ value: { x: { value: 1 }, y: { value: 64 }, z: { value: 2 } } }), null)
})

test('world pairing distinguishes explicit splits from an unloaded neighbour and emits invalidation on a changed pair', () => {
  const { ChunkWorld } = require('../dist/world.js')
  const world = new ChunkWorld()
  world.worldDimension = 0
  world.chunks.set('0:0', { requests: new Map(), sections: new Map() })
  let neighbourKnown = true
  world.blockNameAt = (x) => x === b.x && !neighbourKnown ? null : 'minecraft:chest'
  const changed = []
  world.onStorageInvalidated = (dimension, position) => changed.push({ dimension, position })
  const entity = pair => ({ type: 'compound', value: Object.fromEntries(Object.entries({ id: 'Chest', ...a, ...pair }).map(([key, value]) => [key, { value }])) })
  world.receiveBlockEntity({ position: a, nbt: entity({ pairx: b.x, pairz: b.z }) })
  assert.deepEqual(world.storagePairAt(a), b)
  assert.equal(world.storagePairKnownAt(a), true)
  neighbourKnown = false
  assert.equal(world.storagePairAt(a), null)
  assert.equal(world.storagePairKnownAt(a), false)
  neighbourKnown = true
  world.receiveBlockEntity({ position: a, nbt: entity({}) })
  assert.equal(world.storagePairAt(a), null)
  assert.equal(world.storagePairKnownAt(a), true)
  assert.deepEqual(changed, [{ dimension: 0, position: a }])
})

test('inspection navigates to a stand height and rejects stale navigation after cancellation', async () => {
  const { StorageInspection } = require('../dist/storage-inspection.js')
  const commands = []; const finished = []; let opened = 0
  const state = { status: 'spawned', worldSession: 1, dimension: 0, position: { x: .5, y: 65.62, z: .5 },
    canStandAt: (x, z, y) => y === 64, blockNameAt: () => 'minecraft:barrel' }
  const bot = { state, storage: { failed: async () => {} }, inventoryActions: { status: () => ({ busy: false }) }, chestBusy: false,
    sleep: { manualWork () {} }, stopInventoryNavigation () {}, cancelChest () {}, enqueue: command => { commands.push(command); return true },
    jobs: { beginCommand: () => commands.length + 1, finishCommand: (token, result) => finished.push({ token, result }) },
    useChest: async (p, planner) => { opened++; assert.deepEqual(planner(), { stop: 'done' }); return { opened: true, size: 27, moved: 0, stop: 'done' } } }
  const inspector = new StorageInspection(bot)
  const target = { x: 12, y: 66, z: 1 }
  const work = inspector.start(0, [target])
  const command = commands[0]
  assert.equal(command.type, 'navigate')
  assert.equal(command.y, 64)
  assert.equal(command.origin.exactY, true)
  state.position = { x: command.x + .5, y: command.y + 1.62, z: command.z + .5 }
  inspector.navigationEnded(command.origin.job.token, 'arrived')
  assert.equal((await work).status, 'done')
  assert.equal(opened, 1)
  state.position = { x: .5, y: 65.62, z: .5 }
  const cancelled = inspector.start(0, [target])
  const token = commands[1].origin.job.token
  inspector.cancel()
  assert.equal(inspector.acceptsNavigation(token), false)
  inspector.navigationEnded(token, 'arrived')
  const result = await cancelled
  assert.equal(result.reason, 'stopped')
  assert.equal(result.data.entries[0].result.status, 'cancelled')
  assert.equal(opened, 1)
  assert.equal(finished.length, 2)
})
