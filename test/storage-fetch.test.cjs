const { test } = require('node:test')
const assert = require('node:assert/strict')
const { StorageInspection } = require('../dist/storage-inspection.js')
const { slotView } = require('../dist/inventory.js')
const { sameStorageItem, storageCapacity } = require('../dist/storage-items.js')

const tick = () => new Promise(resolve => setImmediate(resolve))
const position = { x: 12, y: 64, z: 1 }
const raw = (customName, damage = 0) => ({ network_id: 1, metadata: 0, count: 10, stack_id: 10,
  nbt: { Damage: damage, display: { Name: customName, Lore: ['Werkzeug'] }, ench: [{ id: 15, lvl: 3 }] } })
const item = (name = 'minecraft:stone', count = 10, data = undefined) => ({ name, count, stackId: 10, raw: data ?? { network_id: 1, metadata: 0 } })

function setup (source = item()) {
  const own = Array(36).fill(null)
  const chest = Array(27).fill(null); chest[0] = item(source.name, 64, source.raw); chest[5] = source
  const record = { blocks: [position], kind: 'chest', slots: chest.map(s => s && slotView(s)), invalid: false }
  const commands = []; const finished = []; const moves = []
  const inventory = { known: true, slotList: () => own }
  let token = 0; let opens = 0
  const bot = {
    state: { status: 'spawned', worldSession: 1, dimension: 0, position: { x: .5, y: 65.62, z: .5 }, inventory,
      canStandAt: (x, z, y) => y === 64, blockNameAt: () => 'minecraft:chest', storagePairAt: () => null },
    storage: { list: async () => [record] }, inventoryActions: { status: () => ({ busy: false }) }, chestBusy: false,
    sleep: { manualWork () {} }, stopInventoryNavigation () {}, cancelChest () {},
    enqueue: command => { commands.push(command); return true },
    jobs: { beginCommand: (id) => { assert.equal(id, 'get'); return ++token }, finishCommand: (token, result) => finished.push(result) },
    useChest: async (p, planner) => {
      opens++
      assert.deepEqual(p, position)
      let moved = 0
      for (let i = 0; i < 40; i++) {
        const step = planner(inventory, { slots: chest }, moved)
        if ('stop' in step) return { opened: true, size: chest.length, moved, stop: step.stop }
        const move = step.move; moves.push(move)
        const source = chest[move.from.slot]
        const target = own[move.to.slot]
        own[move.to.slot] = { ...source, count: (target?.count ?? 0) + move.count }
        source.count -= move.count
        if (!source.count) chest[move.from.slot] = null
        moved += move.count
      }
      throw new Error('transfer did not finish')
    }
  }
  const job = new StorageInspection(bot)
  const expected = { name: record.slots[5].name, ...Object.fromEntries(['customName', 'details'].filter(k => record.slots[5][k] !== undefined).map(k => [k, record.slots[5][k]])) }
  const start = (count = 6) => job.fetch(0, position, 5, count, expected)
  const arrive = (status = 'arrived') => {
    const command = commands.shift(); assert.ok(command, 'expected navigation')
    if (status === 'arrived') bot.state.position = { x: command.x + .5, y: command.y + 1.62, z: command.z + .5 }
    job.navigationEnded(command.origin.job.token, status)
    return command
  }
  return { own, chest, record, bot, job, expected, start, commands, finished, moves, arrive, opens: () => opens }
}

test('fetches only the selected source slot and returns to the original height', async () => {
  const f = setup(); const origin = { ...f.bot.state.position }
  const work = f.start(); await tick()
  assert.equal(f.commands.length, 1)
  f.arrive(); await tick()
  assert.equal(f.chest[0].count, 64)
  assert.equal(f.chest[5].count, 4)
  assert.deepEqual(f.moves.map(m => [m.from.slot, m.count]), [[5, 6]])
  assert.equal(f.job.status().busy, true)
  const back = f.arrive(); assert.equal(back.x, 0); assert.ok(Math.abs(back.y - (origin.y - 1.62)) < .001)
  const result = await work
  assert.equal(result.status, 'done'); assert.deepEqual(result.data, { moved: 6, requested: 6, returned: true })
  assert.equal(f.finished.length, 1); assert.equal(f.job.status().busy, false)
})

test('full inventory aborts before any movement or container access', async () => {
  const f = setup(); f.own.fill(item('minecraft:dirt', 64))
  const result = await f.start()
  assert.equal(result.reason, 'inventory_full'); assert.equal(result.data.moved, 0)
  assert.equal(f.commands.length, 0); assert.equal(f.opens(), 0)
})

test('capacity includes compatible partial stacks and splits the selected amount across destinations', async () => {
  const f = setup(); f.own.fill(item('minecraft:dirt', 64)); f.own[3] = item('minecraft:stone', 60); f.own[4] = item('minecraft:stone', 62)
  const work = f.start(); await tick(); f.arrive(); await tick(); f.arrive()
  assert.equal((await work).status, 'done')
  assert.deepEqual(f.moves.map(m => [m.from.slot, m.to.slot, m.count]), [[5, 3, 4], [5, 4, 2]])
})

for (const change of ['name', 'customName', 'details', 'count', 'empty', 'size', 'pair']) {
  test(`live ${change} change aborts without replacement slots or return navigation`, async () => {
    const f = setup(item('minecraft:iron_pickaxe', 1, raw('Bergwerk')))
    const work = f.start(1); await tick()
    if (change === 'name') f.chest[5].name = 'minecraft:diamond_pickaxe'
    if (change === 'customName') f.chest[5].raw = raw('Anderes Werkzeug')
    if (change === 'details') { f.chest[5].raw = raw('Bergwerk'); f.chest[5].raw.nbt.ench[0].lvl = 2 }
    if (change === 'count') f.chest[5].count = 0
    if (change === 'empty') f.chest[5] = null
    if (change === 'size') f.chest.push(...Array(27).fill(null))
    if (change === 'pair') f.bot.state.storagePairAt = () => ({ ...position, x: 13 })
    f.arrive()
    const result = await work
    assert.equal(result.reason, 'world_changed'); assert.equal(result.data.moved, 0)
    assert.equal(f.moves.length, 0); assert.equal(f.commands.length, 0)
  })
}

test('durability and sufficient count changes do not reject the selected item', async () => {
  const f = setup(item('minecraft:iron_pickaxe', 1, raw('Bergwerk', 10)))
  const work = f.start(1); await tick(); f.chest[5].raw = raw('Bergwerk', 30); f.arrive(); await tick(); f.arrive()
  assert.equal((await work).status, 'done')
  const g = setup(); const second = g.start(4); await tick(); g.chest[5].count = 8; g.arrive(); await tick(); g.arrive()
  assert.equal((await second).data.moved, 4)
})

test('capacity is checked again on arrival and hidden metadata is never merged', async () => {
  const f = setup(); const work = f.start(); await tick(); f.own.fill(item('minecraft:dirt', 64)); f.arrive()
  assert.equal((await work).reason, 'inventory_full'); assert.equal(f.moves.length, 0)
  const g = setup(); g.own.fill(item('minecraft:dirt', 64)); g.own[0] = item('minecraft:stone', 1, { network_id: 1, metadata: 1 })
  const second = g.start(); await tick(); g.arrive()
  assert.equal((await second).reason, 'inventory_full'); assert.equal(g.moves.length, 0)
})

for (const phase of ['before approach', 'approach', 'return']) {
  test(`stop during ${phase} cancels the entire job and never starts another walk`, async () => {
    const f = setup(); const work = f.start()
    if (phase !== 'before approach') await tick()
    if (phase === 'return') { f.arrive(); await tick() }
    const last = f.commands.at(-1)
    f.job.cancel()
    const result = await work
    assert.equal(result.reason, 'stopped'); assert.equal(result.data.moved, phase === 'return' ? 6 : 0)
    assert.equal(f.job.acceptsNavigation(last?.origin.job.token), false)
    if (last) f.job.navigationEnded(last.origin.job.token, 'arrived')
    assert.equal(f.opens(), phase === 'return' ? 1 : 0)
  })
}

test('failed return reports the confirmed items and keeps them', async () => {
  const f = setup(); const work = f.start(); await tick(); f.arrive(); await tick(); f.arrive('error')
  const result = await work
  assert.equal(result.reason, 'navigation_failed'); assert.equal(result.data.moved, 6); assert.equal(result.data.returned, false)
  assert.equal(f.own[0].count, 6)
})

test('archived identity changes and invalid records fail before navigation; world changes also stop the job', async () => {
  for (const change of ['invalid', 'identity', 'session', 'dimension']) {
    const f = setup(); const work = f.start()
    if (change === 'invalid') f.record.invalid = true
    if (change === 'identity') f.record.slots[5].name = 'minecraft:dirt'
    if (change === 'session') f.bot.state.worldSession++
    if (change === 'dimension') f.bot.state.dimension = 1
    assert.equal((await work).reason, 'world_changed'); assert.equal(f.commands.length, 0)
  }
})

test('visible capacity matches names/details and wear; identity alone ignores wear', () => {
  const base = { name: 'minecraft:stone', count: 10, customName: 'Stein', details: ['Text'] }
  assert.equal(sameStorageItem(base, { ...base, count: 1, damage: 20 }), true)
  assert.equal(storageCapacity([{ ...base, count: 60 }, { ...base, customName: 'Anders' }, null], base, 64), 68)
})

test('double chest retrieval validates both halves and uses combined slot indices', async () => {
  const f = setup(); const pair = { ...position, z: 2 }
  f.record.blocks.push(pair); f.record.slots.push(...Array(27).fill(null)); f.chest.push(...Array(27).fill(null))
  f.record.slots[32] = f.record.slots[5]; f.record.slots[5] = null
  f.chest[32] = f.chest[5]; f.chest[5] = null
  f.bot.state.storagePairAt = () => pair
  const work = f.job.fetch(0, position, 32, 6, f.expected); await tick(); f.arrive(); await tick(); f.arrive()
  assert.equal((await work).status, 'done'); assert.equal(f.moves[0].from.slot, 32)
})

test('stopping an open chest awaits confirmed movement and never starts the return', async () => {
  const f = setup(); let release
  f.bot.useChest = () => new Promise(resolve => { release = resolve })
  const work = f.start(); await tick(); f.arrive(); await tick(); f.job.cancel()
  assert.equal(f.job.status().busy, true)
  release({ opened: true, size: 27, moved: 3, stop: 'cancelled' })
  const result = await work
  assert.equal(result.reason, 'stopped'); assert.equal(result.data.moved, 3); assert.equal(f.commands.length, 0)
})

test('partial server failure reports confirmed amount and does not claim successful retrieval', async () => {
  const f = setup()
  f.bot.useChest = async () => ({ opened: true, size: 27, moved: 3, stop: 'rejected' })
  const work = f.start(); await tick(); f.arrive()
  const result = await work
  assert.equal(result.reason, 'inventory_error'); assert.equal(result.data.moved, 3); assert.equal(result.data.returned, false)
  assert.equal(f.commands.length, 0)
})

test('a storage write failure after full retrieval still returns the items and reports the failure', async () => {
  const f = setup()
  f.bot.useChest = async () => ({ opened: true, size: 27, moved: 6, stop: 'done', storageError: 'Speichern fehlgeschlagen.' })
  const work = f.start(); await tick(); f.arrive(); await tick(); f.arrive()
  const result = await work
  assert.equal(result.reason, 'storage_error'); assert.deepEqual(result.data, { moved: 6, requested: 6, returned: true })
})
