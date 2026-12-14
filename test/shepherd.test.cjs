const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Shepherd } = require('../dist/shepherd.js')
const { WorldState } = require('../dist/state.js')
const { Terrain } = require('../dist/terrain.js')
const { Navigator } = require('../dist/navigation.js')
const { EMPTY_ITEM } = require('../dist/inventory.js')

const names = ['shears', 'white_wool', 'black_wool', 'dirt', 'wheat', 'wool']
const raw = (name, count = 1) => ({ ...EMPTY_ITEM, network_id: names.indexOf(name) + 1, count, metadata: 0, has_stack_id: true, stack_id: names.indexOf(name) + 21 })
function setup (t, options = {}) {
  let now = 1000
  const state = new WorldState()
  state.status = 'spawned'; state.dimension = 0; state.position = { x: .5, y: 2.62, z: .5 }
  const collision = options.collision ?? ((x, y, z) => options.wall && x === 1 && y === 1 ? { boxes: [[0, 0, 0, 1, 2, 1]], support: false } : { boxes: y === 0 ? [[0, 0, 0, 1, 1, 1]] : [], support: y === 0 })
  state.collisionAt = collision; state.terrain = new Terrain(collision); state.planningTerrain = state.terrain
  state.inventory.setRegistry(names.map((name, i) => ({ name: 'minecraft:' + name, runtime_id: i + 1 })))
  const content = options.content ?? Array(36).fill(EMPTY_ITEM)
  if (!options.content) content[0] = raw('shears')
  state.inventory.setContent(content)
  const pending = [], sent = [], cuts = [], walks = [], visits = [], results = [], reports = [], pickups = []
  let stopped = 0, cancelledChests = 0, shepherd
  state.searchBlocks = options.search ?? (async () => ({ hits: options.chests ?? [], outcome: 'complete' }))
  const navigator = new Navigator(state)
  const send = (name, packet) => {
    sent.push([name, packet])
    if (name === 'interact' && !options.ignoreOpen) pending.push(() => shepherd.inventoryOpened(0, 'inventory'))
    if (name === 'item_stack_request') for (const request of packet.requests) pending.push(() => {
      const action = request.actions[0], a = action.source.slot, b = action.destination.slot, slots = state.inventory.slotList()
      state.inventory.response([{ request_id: request.request_id, status: options.rejectMove ? 'error' : 'ok', containers: [{ slot_type: { container_id: 'hotbar_and_inventory' }, slots: [
        { slot: a, count: action.type_id === 'swap' ? slots[b]?.count ?? 0 : 0, item_stack_id: 100 + a },
        { slot: b, count: slots[a].count, item_stack_id: 100 + b }
      ] }] }])
    })
    if (name === 'inventory_transaction') {
      const data = packet.transaction.transaction_data
      assert.equal(data.action_type, 'interact')
      assert.equal(state.inventory.slotList()[data.hotbar_slot].name, 'minecraft:shears')
      const id = String(data.entity_runtime_id), e = state.entities.get(id)
      assert.equal(e.type, 'sheep'); assert.ok(!e.flags.has('baby') && !e.flags.has('sheared'))
      cuts.push(id)
      if (!options.rejectCut) {
        e.flags.add('sheared')
        if (options.drops) drop('drop-' + cuts.length, e.position.x, e.color === 15 ? 'black_wool' : 'white_wool')
      }
      if (options.breakShears) state.inventory.setSlot(data.hotbar_slot, EMPTY_ITEM)
    }
    if (name === 'player_auth_input' && options.pickup !== false && walks.length >= (options.pickupAfterWalks ?? 0)) for (const [id, item] of state.items) {
      if (Math.hypot(packet.position.x - item.position.x, packet.position.y - 1.62 - item.position.y, packet.position.z - item.position.z) > 1) continue
      const slots = state.inventory.slotList(), existing = slots.findIndex(s => s?.name === item.name && s.count + item.count <= 64)
      const slot = existing < 0 ? slots.findIndex(s => s === null) : existing
      if (slot < 0) continue
      state.inventory.setSlot(slot, raw(item.name.replace('minecraft:', ''), (slots[slot]?.count ?? 0) + item.count))
      state.items.delete(id); pickups.push(id)
    }
  }
  shepherd = new Shepherd({ state, get storage () { return options.storage }, reach: 64, navigator, now: () => now, entityId: () => 10n, publish () {}, activate () {},
    stopNavigation () { stopped++ }, cancelChest () { cancelledChests++ },
    enqueue (command) {
      walks.push(command)
      if (!options.pendingWalk) pending.push(() => {
        options.onWalk?.(command, state)
        const status = typeof options.walkStatus === 'function' ? options.walkStatus(command, state) : options.walkStatus ?? 'arrived'
        if (status === 'arrived') state.position = { x: command.x + .5, y: (command.y === undefined ? 1 : command.y) + 1.62, z: command.z + .5 }
        shepherd.navigationEnded(command.origin.job.token, status)
      })
      return true
    },
    async useChest (chest, planner) {
      visits.push(chest)
      return options.useChest ? options.useChest(state, planner, visits.length) : { opened: true, moved: 0, stop: 'target_full', size: 27 }
    }
  })
  shepherd.onEnded = result => results.push(result); shepherd.onReport = report => reports.push(report)
  function sheep (id, opts = {}) {
    const e = { uniqueId: 'sheep-' + id, type: 'sheep', position: { x: 1.5, y: 1, z: .5 }, yaw: 0, headYaw: 0, pitch: 0, living: true, name: '', flagsKnown: true, health: 8, color: 0, ...opts, flags: new Set(opts.flags ?? []) }
    state.entities.set(String(id), e); return e
  }
  function drop (id, x = 1.5, name = 'white_wool') { state.items.set(id, { uniqueId: 'unique-' + id, name: 'minecraft:' + name, count: 3, position: { x, y: 1.125, z: .5 } }) }
  const tick = async (ms = 50) => { now += ms; for (const f of pending.splice(0)) f(); shepherd.step(send); state.inventory.expire(now); await new Promise(resolve => setImmediate(resolve)) }
  const run = async (done, max = 1800) => { for (let i = 0; i < max && !done(); i++) await tick(); assert.ok(done(), JSON.stringify(shepherd.status())) }
  const start = () => shepherd.start({ x: .5, z: .5, label: 'Basis' })
  t.after(() => shepherd.disconnected())
  return { shepherd, state, sent, cuts, walks, visits, results, reports, pickups, sheep, drop, tick, run, start, stopped: () => stopped, cancelledChests: () => cancelledChests }
}

test('requires known inventory and shears, rejects invalid anchors without starting', t => {
  const f = setup(t)
  f.state.inventory.known = false; assert.match(f.start(), /Inventardaten/)
  f.state.inventory.known = true; f.state.inventory.setSlot(0, EMPTY_ITEM); assert.match(f.start(), /Schere/)
  assert.match(f.shepherd.start({ x: NaN, z: 0, label: 'x' }), /Anker/)
  assert.equal(f.shepherd.on, false)
})

test('only shears known adult wool-bearing sheep in radius, including named and leashed animals; repeats after regrowth', async t => {
  const f = setup(t)
  const adult = f.sheep('1', { name: 'Dolly', flags: ['leashed'] })
  f.sheep('2', { flags: ['baby'] }); f.sheep('3', { flags: ['sheared'] }); f.sheep('4', { flagsKnown: false })
  f.sheep('5', { health: 0 }); f.sheep('6', { position: { x: 25.5, y: 1, z: .5 } }); f.sheep('7', { type: 'cow' })
  assert.equal(f.start(), null)
  await f.run(() => f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  assert.deepEqual(f.cuts, ['1']); assert.equal(f.shepherd.on, true); assert.equal(f.shepherd.status().sheared, 1)
  adult.flags.delete('sheared')
  await f.run(() => f.shepherd.status().sheared === 2)
  assert.deepEqual(f.cuts, ['1', '1'])
})

test('unconfirmed cuts are not counted and are retried after a cooldown', async t => {
  const f = setup(t, { rejectCut: true }); f.sheep('1'); f.start()
  await f.run(() => f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  assert.equal(f.shepherd.status().sheared, 0); assert.equal(f.cuts.length, 1)
  await f.tick(31000); await f.run(() => f.cuts.length === 2)
})

test('collects wool drops before producing more, deposits only wool, preserves shears and other items', async t => {
  const deposited = []
  const f = setup(t, { drops: true, chests: [{ x: 0, y: 1, z: 2 }, { x: 30, y: 1, z: 0 }],
    useChest: (state, planner) => {
      const window = { slots: Array(27).fill(null) }; let moved = 0
      for (let i = 0; i < 36; i++) {
        const step = planner(state.inventory, window, moved)
        if (!('move' in step)) break
        const move = step.move; deposited.push(move.name); moved += move.count
        state.inventory.setSlot(move.from.slot, EMPTY_ITEM)
      }
      return { opened: true, moved, stop: 'done', size: 27 }
    }
  })
  f.state.inventory.setSlot(2, raw('wheat', 12)); f.sheep('1', { color: 15 }); f.drop('existing', 3.5)
  f.start(); await f.run(() => f.shepherd.status().sheared === 1 && f.pickups.length === 2 && f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  assert.deepEqual(new Set(deposited), new Set(['minecraft:white_wool', 'minecraft:black_wool']))
  assert.ok(f.state.inventory.slotList().some(s => s?.name === 'minecraft:shears'))
  assert.equal(f.state.inventory.slotList()[2].count, 12)
  assert.ok(f.visits.every(c => c.x < 26)); assert.equal(Math.floor(f.state.position.x), 0)
})

test('uses replacement shears from main inventory and ends with no_shears after the last breaks', async t => {
  const f = setup(t, { breakShears: true })
  f.state.inventory.setSlot(12, raw('shears')); f.sheep('1'); f.sheep('2'); f.start()
  await f.run(() => !f.shepherd.on)
  assert.deepEqual(f.cuts, ['1', '2'])
  assert.equal(f.results.at(-1).reason, 'no_shears'); assert.equal(f.results.at(-1).status, 'failed')
  assert.equal(f.results.at(-1).data.sheared, 2)
  assert.ok(f.sent.some(([name]) => name === 'item_stack_request'))
})

test('swaps shears into a full hotbar and waits for accepted inventory movement', async t => {
  const content = Array(36).fill(EMPTY_ITEM); for (let i = 0; i < 9; i++) content[i] = raw('dirt', 64); content[12] = raw('shears')
  const f = setup(t, { content }); f.sheep('1'); f.start()
  await f.run(() => f.shepherd.status().sheared === 1)
  assert.equal(f.state.inventory.slotList()[0].name, 'minecraft:shears')
  assert.equal(f.state.inventory.slotList()[12].name, 'minecraft:dirt')
  const request = f.sent.find(([name]) => name === 'item_stack_request')[1]
  assert.equal(request.requests[0].actions[0].type_id, 'swap')
})

test('rejected hotbar movement never shears with another item', async t => {
  const content = Array(36).fill(EMPTY_ITEM); content[12] = raw('shears')
  const f = setup(t, { content, rejectMove: true }); f.sheep('1'); f.start()
  await f.run(() => f.shepherd.status().activity.includes('konnte nicht ausgerüstet'))
  assert.deepEqual(f.cuts, []); assert.equal(f.shepherd.on, true)
})

test('full inventory pauses production and resumes when space is freed', async t => {
  const content = Array(36).fill(raw('dirt', 64)); content[0] = raw('shears')
  const f = setup(t, { content }); f.sheep('1'); f.start()
  await f.run(() => f.shepherd.status().activity.includes('Inventar voll'))
  assert.deepEqual(f.cuts, []); assert.equal(f.shepherd.on, true)
  f.state.inventory.setSlot(5, EMPTY_ITEM)
  await f.run(() => f.shepherd.status().sheared === 1)
})

test('stack space for three matching wool items allows shearing without an empty slot', async t => {
  const content = Array(36).fill(raw('dirt', 64)); content[0] = raw('shears'); content[1] = raw('white_wool', 61)
  const f = setup(t, { content }); f.sheep('1'); f.start()
  await f.run(() => f.shepherd.status().sheared === 1)
})

test('full chests fall through to the next chest and never receive tools', async t => {
  const f = setup(t, { chests: [{ x: 0, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }],
    useChest: (state, planner, visit) => {
      const slots = Array(27).fill(visit === 1 ? { name: 'minecraft:dirt', count: 64, stackId: 55 } : null)
      const step = planner(state.inventory, { slots }, 0)
      if (visit === 1) { assert.deepEqual(step, { stop: 'target_full' }); return { opened: true, moved: 0, stop: 'target_full' } }
      assert.equal(step.move.name, 'minecraft:black_wool'); state.inventory.setSlot(step.move.from.slot, EMPTY_ITEM)
      return { opened: true, moved: step.move.count, stop: 'done' }
    }
  })
  f.state.inventory.setSlot(1, raw('black_wool', 20)); f.start()
  await f.run(() => f.visits.length === 2 && f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  assert.equal(f.state.inventory.slotList()[0].name, 'minecraft:shears')
})

test('cancelled navigation and replaced sheep identities cannot trigger stale interactions', async t => {
  const f = setup(t, { pendingWalk: true }); f.sheep('1', { position: { x: 8.5, y: 1, z: .5 } }); f.start()
  await f.run(() => f.walks.length > 0)
  const token = f.walks[0].origin.job.token
  f.shepherd.off(); const stopped = f.stopped()
  f.shepherd.navigationEnded(token, 'arrived'); await f.tick()
  assert.deepEqual(f.cuts, []); assert.equal(f.shepherd.acceptsNavigation(token), false); assert.ok(stopped > 0)
  f.start(); await f.tick(); f.state.entities.set('1', { ...f.state.entities.get('1'), uniqueId: 'new-sheep', flags: new Set(['baby']) })
  for (let i = 0; i < 30; i++) await f.tick()
  assert.deepEqual(f.cuts, [])
})

test('sleep and commands cancel equip work; late inventory windows close without interacting', async t => {
  const content = Array(36).fill(EMPTY_ITEM); content[12] = raw('shears')
  const f = setup(t, { content, ignoreOpen: true }); f.sheep('1'); f.start()
  await f.run(() => f.sent.some(([name]) => name === 'interact'))
  f.shepherd.suspend('sleep'); f.shepherd.inventoryOpened(0, 'inventory'); await f.tick()
  assert.ok(f.sent.some(([name]) => name === 'container_close')); assert.deepEqual(f.cuts, [])
  f.shepherd.suspend('command'); f.shepherd.resume('sleep')
  assert.match(f.shepherd.status().activity, /Chat-Befehl/)
  f.shepherd.resume('command'); assert.equal(f.shepherd.on, true)
})

test('late chest search results after stop do not open a chest', async t => {
  let resolve
  const f = setup(t, { search: () => new Promise(r => { resolve = r }) }); f.state.inventory.setSlot(1, raw('white_wool', 3)); f.start()
  await f.run(() => !!resolve); f.shepherd.off(); resolve({ hits: [{ x: 0, y: 1, z: 1 }] })
  for (let i = 0; i < 20; i++) await f.tick()
  assert.deepEqual(f.visits, []); assert.deepEqual(f.cuts, [])
})

test('unreachable wool stays tracked, is skipped temporarily, and other drops are ignored', async t => {
  const f = setup(t, { walkStatus: 'error', pickup: false }); f.drop('wool', 5.5); f.drop('dirt', 3.5, 'dirt'); f.drop('far', 25.5)
  f.start(); await f.run(() => f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  const walks = f.walks.length
  assert.ok(walks > 0); assert.equal(f.state.items.size, 3)
  for (let i = 0; i < 30; i++) await f.tick()
  assert.equal(f.walks.length, walks)
  await f.tick(31000); await f.run(() => f.walks.length > walks)
})

test('unknown collision data blocks shearing and dimension changes terminate the job', async t => {
  const f = setup(t); f.sheep('1'); f.state.collisionAt = () => null; f.state.canStandAt = () => false; f.start()
  await f.run(() => f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  assert.deepEqual(f.cuts, [])
  f.state.dimension = 1; await f.tick()
  assert.equal(f.results.at(-1).reason, 'world_changed')
})

test('sheep moving out of range or replaced during equipping never receive a stale cut', async t => {
  for (const replace of [false, true]) {
    const f = setup(t); const e = f.sheep('1'); f.start()
    await f.run(() => f.sent.some(([name]) => name === 'mob_equipment'))
    if (replace) f.sheep('1', { flags: ['baby'] })
    else e.position.x = 25.5
    await f.run(() => f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
    assert.deepEqual(f.cuts, [])
  }
})

test('losing the final shears during a command pause ends immediately instead of waiting for resume', async t => {
  const f = setup(t); f.start(); f.shepherd.suspend('command')
  f.state.inventory.setSlot(0, EMPTY_ITEM); await f.tick()
  assert.equal(f.shepherd.on, false); assert.equal(f.results.at(-1).reason, 'no_shears')
  f.shepherd.resume('command'); assert.equal(f.shepherd.on, false)
})

test('collects wool inside a fence from a standable neighbour on either side of zero', async t => {
  for (const sign of [1, -1]) {
    const fenceX = sign === 1 ? 5 : -6
    const f = setup(t, {
      collision: (x, y) => ({ boxes: y === 0 ? [[0, 0, 0, 1, 1, 1]] : y === 1 && x === fenceX ? [[.375, 0, 0, .625, 1.5, 1]] : [], support: y === 0 }),
      walkStatus: (command, state) => state.canStandAt(command.x + .5, command.z + .5, command.y ?? 1) && sign * (command.x + .5) < 5 ? 'arrived' : 'error'
    })
    f.drop('fence-wool', sign * 5.375)
    assert.equal(f.state.canStandAt(fenceX + .5, .5, 1), false, 'the drop column contains a fence')
    f.start()
    await f.run(() => f.pickups.includes('fence-wool'), 300)
    assert.ok(f.walks.every(command => command.x !== fenceX), 'never targets the blocked drop column')
    assert.ok(f.walks.every(command => f.state.canStandAt(command.x + .5, command.z + .5, command.y ?? 1)))
  }
})

test('tries a different pickup stand when the nearest stand is unreachable or pickup stays unconfirmed', async t => {
  for (const failWalk of [true, false]) {
    const f = setup(t, {
      pickupAfterWalks: 2,
      walkStatus: command => failWalk && command.x === 4 ? 'error' : 'arrived'
    })
    f.drop('wool', 4.9); f.start()
    await f.run(() => f.pickups.includes('wool'), 300)
    assert.deepEqual(f.walks.slice(0, 2).map(command => command.x), [4, 5])
  }
})

test('fence pickups use the actual farmland height and follow moving wool', async t => {
  const f = setup(t, {
    collision: (x, y) => ({ boxes: y === 0 ? [[0, 0, 0, 1, .9375, 1]] : [], support: y === 0 }),
    onWalk: (command, state) => { if (command.x === 4 && state.items.has('wool')) state.items.get('wool').position.x = 7.9 }
  })
  f.state.position.y = .9375 + 1.62
  f.drop('wool', 4.9); f.state.items.get('wool').position.y = 1.0625
  f.start(); await f.run(() => f.pickups.includes('wool'), 300)
  assert.deepEqual(f.walks.slice(0, 2).map(command => [command.x, command.y, command.origin.exactY]), [[4, .9375, true], [7, .9375, true]])
})

test('wool is routed by colour to matching barrels and chests without storing the shears', async t => {
  const chests = [{ x: 1, y: 1, z: 0 }, { x: 2, y: 1, z: 0 }]
  const wool = name => [{ name: 'minecraft:' + name, count: 1, stackId: 50 }, ...Array(26).fill(null)]
  const contents = [wool('white_wool'), wool('black_wool')]
  const records = chests.map((p, i) => ({ blocks: [p], slots: contents[i], kind: i ? 'barrel' : 'chest', invalid: false }))
  const f = setup(t, { chests, storage: { list: async () => records }, useChest: (state, planner, visit) => {
    const slots = contents[visit - 1]
    const step = planner(state.inventory, { slots }, 0)
    assert.equal(step.move.name, visit === 1 ? 'minecraft:white_wool' : 'minecraft:black_wool')
    state.inventory.setSlot(step.move.from.slot, EMPTY_ITEM)
    assert.deepEqual(planner(state.inventory, { slots }, step.move.count), { stop: visit === 1 ? 'target_full' : 'source_empty' })
    return { opened: true, moved: step.move.count, stop: visit === 1 ? 'target_full' : 'source_empty', size: 27 }
  } })
  f.state.blockNameAt = x => x === 1 ? 'minecraft:chest' : x === 2 ? 'minecraft:barrel' : null
  f.state.inventory.setSlot(1, raw('white_wool', 20)); f.state.inventory.setSlot(2, raw('black_wool', 10))
  f.start()
  await f.run(() => f.visits.length === 2 && f.shepherd.status().activity.startsWith('Wartet auf scherbare'))
  assert.equal(f.state.inventory.slotList()[0].name, 'minecraft:shears')
  assert.ok(!f.state.inventory.items().some(i => i.name.endsWith('_wool')))
})
