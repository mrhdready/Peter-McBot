const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Angler } = require('../dist/angler.js')
const { WorldState } = require('../dist/state.js')
const { Navigator } = require('../dist/navigation.js')
const { EMPTY_ITEM, ContainerWindow } = require('../dist/inventory.js')
const { applyMetadata } = require('../dist/entities.js')

const raw = (id = 1, stack = 20) => ({ ...EMPTY_ITEM, network_id: id, count: 1, has_stack_id: true, stack_id: stack })
function setup (t, options = {}) {
  let now = 1000, sequence = 100, current = null, casts = 0, reels = 0
  let available = true
  const state = new WorldState()
  state.canStandAt = (_x, _z, feetY) => feetY === 1
  state.status = 'spawned'; state.dimension = 0; state.position = { x: .5, y: 2.62, z: .5 }
  state.blockNameAt = (x, y, z) => options.unknown ? null : available && x === 2 && y === 0 && z === 0 ? 'minecraft:water' : 'minecraft:air'
  state.collisionAt = (x, y, z) => options.unknown ? null : { boxes: options.wall && x === 1 ? [[0, 0, 0, 1, 2, 1]] : [], support: false }
  state.inventory.setRegistry([{ name: 'minecraft:fishing_rod', runtime_id: 1 }, { name: 'minecraft:dirt', runtime_id: 2 }, { name: 'minecraft:cod', runtime_id: 3 }])
  const content = options.content ?? (options.full ? Array(36).fill(raw(2)) : Array(36).fill(EMPTY_ITEM))
  content[options.slot ?? 0] = raw()
  if (options.spare !== undefined) content[options.spare] = raw(1, 21)
  state.inventory.setContent(content)
  const sent = [], results = [], pending = [], walks = [], visits = []
  state.searchBlocks = options.search ?? (async () => ({ hits: options.chests ?? [], outcome: 'complete' }))
  let angler
  const hook = (id = String(++sequence), owner = '99', position = { x: 2.5, y: .8, z: .5 }) => {
    const entity = { uniqueId: 'unique-' + id, type: 'fishing_hook', position, yaw: 0, headYaw: 0, pitch: 0, living: false, name: '', flags: new Set() }
    applyMetadata(entity, [{ key: 'owner_eid', value: BigInt(owner) }]); state.entities.set(id, entity)
    return id
  }
  const send = (name, packet) => {
    sent.push([name, packet])
    if (name === 'interact' && options.open !== false) pending.push(() => angler.inventoryOpened(0, 'inventory'))
    if (name === 'item_stack_request' && options.respond !== false) for (const request of packet.requests) pending.push(() => {
      const a = request.actions[0], from = a.source.slot, to = a.destination.slot, slots = state.inventory.slotList()
      state.inventory.response([{ request_id: request.request_id, status: options.rejectMove ? 'error' : 'ok', containers: [{ slot_type: { container_id: 'hotbar_and_inventory' }, slots: [
        { slot: from, count: a.type_id === 'swap' ? slots[to]?.count ?? 0 : 0, item_stack_id: 200 + from },
        { slot: to, count: slots[from].count, item_stack_id: 200 + to }
      ] }] }])
    })
    if (name !== 'inventory_transaction') return
    const data = packet.transaction.transaction_data
    assert.equal(data.action_type, 'click_air')
    assert.equal(data.held_item.network_id, 1)
    if (current && state.entities.has(current)) {
      reels++
      if (options.reelAck !== false) pending.push(() => { state.entities.delete(current); current = null })
      if (options.breakRod) state.inventory.setSlot(data.hotbar_slot, EMPTY_ITEM)
    } else {
      casts++
      if (options.spawn !== false) pending.push(() => { current = hook(undefined, '99', options.miss ? { x: 1.5, y: .5, z: .5 } : undefined) })
    }
  }
  const navigator = new Navigator(state)
  angler = new Angler({ state, navigator, reach: 64, get storage () { return options.storage },
    enqueue (command) {
      walks.push(command)
      if (!options.pendingWalk) pending.push(() => {
        const status = options.walkStatus?.(command) ?? 'arrived'
        if (status === 'arrived') state.position = { x: command.x + .5, y: (command.y ?? 1) + 1.62, z: command.z + .5 }
        angler.navigationEnded(command.origin.job.token, status)
      })
      return true
    }, stopNavigation () {},
    async useChest (chest, planner) {
      visits.push(chest)
      if (options.useChest) return options.useChest(chest, planner, state)
      return { opened: false, moved: 0, size: 0, stop: 'not_opened' }
    }, cancelChest () { options.cancelChest?.() }, now: () => now, entityId: () => 10n, ownerId: () => 99n, send, activate () {}, publish () {}, busy: () => false, holdUntil: () => null })
  angler.onEnded = result => results.push(result)
  const tick = async (ms = 50) => {
    now += ms; for (const f of pending.splice(0)) f(); angler.step(send); state.inventory.expire(now)
    await new Promise(resolve => setImmediate(resolve))
  }
  const run = async (done, max = 250) => { for (let i = 0; i < max && !done(); i++) await tick(); assert.ok(done(), JSON.stringify(angler.status())) }
  t.after(() => angler.disconnected())
  return { angler, state, sent, results, hook, tick, run, pending, walks, visits, bite: (event = 'fish_hook_hook', id = current) => angler.entityEvent(id, event), casts: () => casts, reels: () => reels,
    dry: () => { available = false }, current: () => current }
}

test('requires known inventory, a rod, free space and visible loaded water without moving', async t => {
  for (const options of [{ unknown: true }, { wall: true }, { full: true }]) {
    const f = setup(t, options)
    assert.ok(f.angler.start()); assert.equal(f.angler.on, false); assert.equal(f.sent.length, 0)
  }
  const f = setup(t)
  f.state.inventory.known = false; assert.match(f.angler.start(), /Inventardaten/)
  f.state.inventory.known = true; f.state.inventory.setSlot(0, EMPTY_ITEM); assert.match(f.angler.start(), /Angel/)
})

test('waits indefinitely; only a bite on its own hook reels once and recasts without moving', async t => {
  const f = setup(t)
  const position = { ...f.state.position }
  f.state.inventory.selected = 4
  assert.equal(f.angler.start(), null)
  await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  assert.equal(f.casts(), 1)
  const foreign = f.hook('800', '55')
  f.bite('fish_hook_hook', foreign); f.bite('fish_hook_bubble'); f.bite('fish_hook_tease'); f.bite('fish_hook_position')
  await f.tick(300000)
  assert.equal(f.reels(), 0); assert.equal(f.angler.on, true); assert.equal(f.casts(), 1)
  f.bite('13'); f.bite('13')
  await f.run(() => f.casts() === 2)
  assert.equal(f.reels(), 1); assert.equal(f.angler.status().bites, 1)
  assert.deepEqual(f.state.position, position)
  await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.angler.off(); assert.equal(f.reels(), 2)
  f.bite(); await f.tick(); await f.tick()
  assert.equal(f.casts(), 2); assert.equal(f.state.inventory.selected, 4)
  assert.equal(f.results.length, 1); assert.equal(f.results[0].reason, 'manual')
  const serializer = require('bedrock-protocol/src/transforms/serializer').createSerializer('1.26.60')
  for (const [name, params] of f.sent) assert.ok(serializer.createPacketBuffer({ name, params }).length > 0, name)
})

test('equips a main-inventory rod with acknowledged stack IDs and uses every replacement before stopping', async t => {
  const f = setup(t, { slot: 12, spare: 15, breakRod: true })
  assert.equal(f.angler.start(), null)
  await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.bite(); await f.run(() => f.casts() === 2)
  assert.equal(f.angler.on, true)
  await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.bite(); await f.run(() => !f.angler.on)
  assert.equal(f.results.at(-1).reason, 'no_rod')
  assert.equal(f.sent.filter(([name]) => name === 'item_stack_request').length, 2)
})

test('pause reels, ignores stale bite events, restores selection and rechecks water before resuming', async t => {
  const f = setup(t)
  f.state.inventory.selected = 5
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  const old = f.current()
  f.angler.suspend('command'); f.angler.suspend('sleep')
  assert.equal(f.reels(), 1)
  f.bite('13', old); await f.tick(); await f.tick()
  assert.equal(f.state.inventory.selected, 5)
  f.angler.resume('command'); await f.tick(); assert.equal(f.casts(), 1)
  f.dry(); f.angler.resume('sleep'); await f.run(() => !f.angler.on)
  assert.equal(f.results.at(-1).reason, 'no_water'); assert.equal(f.casts(), 1)
})

test('stop while the cast is in flight reels the late hook and never casts again', async t => {
  const f = setup(t)
  f.angler.start(); await f.run(() => f.casts() === 1)
  f.angler.off('Stopp', 'stopped')
  assert.equal(f.reels(), 0)
  await f.tick(); await f.tick(); await f.tick()
  assert.equal(f.reels(), 1); assert.equal(f.casts(), 1); assert.equal(f.angler.interruptible(), true)
})

test('cancelled inventory opening closes its late response and never equips or casts', async t => {
  const f = setup(t, { slot: 12 })
  f.angler.start(); await f.tick()
  f.angler.off(); await f.tick(); await f.tick()
  assert.ok(f.sent.some(([name]) => name === 'container_close'))
  assert.equal(f.casts(), 0); assert.equal(f.angler.interruptible(), true)
})

test('cancelled inventory transfer settles but cannot equip or cast after a stale response', async t => {
  const f = setup(t, { slot: 12 })
  f.angler.start(); await f.tick(); await f.tick()
  assert.ok(f.sent.some(([name]) => name === 'item_stack_request'))
  f.angler.suspend('command'); await f.tick(); await f.tick()
  assert.equal(f.casts(), 0); assert.equal(f.angler.interruptible(), true)
})

for (const options of [{ spawn: false }, { miss: true }]) test('three consecutive failed casts stop; valid waiting has no timeout ' + JSON.stringify(options), async t => {
  const f = setup(t, options)
  f.angler.start(); await f.run(() => !f.angler.on, 400)
  assert.equal(f.results.at(-1).reason, 'cast_failed'); assert.equal(f.casts(), 3)
})

test('a rejected inventory move ends with a structured error', async t => {
  const f = setup(t, { slot: 12, rejectMove: true })
  f.angler.start(); await f.run(() => !f.angler.on)
  assert.equal(f.results.at(-1).reason, 'inventory_error'); assert.equal(f.casts(), 0)
})

test('full inventory reels and waits for storage; water loss and disconnect terminate the mode', async t => {
  const f = setup(t)
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  for (let i = 1; i < 36; i++) f.state.inventory.setSlot(i, raw(2))
  await f.tick(); await f.tick(); assert.equal(f.reels(), 1); assert.equal(f.angler.on, true)
  await f.run(() => f.angler.status().activity.includes('wartet auf Lagerplatz'))
  const g = setup(t); g.angler.start(); await g.run(() => g.angler.status().activity === 'Wartet auf Biss')
  g.dry(); await g.tick(); assert.equal(g.reels(), 1); assert.equal(g.results.at(-1).reason, 'no_water')
  const h = setup(t); h.angler.start(); h.angler.disconnected(); assert.equal(h.results.at(-1).reason, 'disconnected')
})

test('dimension change never sends a fishing use into the new world', async t => {
  const f = setup(t)
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.state.dimension = 1; await f.tick()
  assert.equal(f.reels(), 0); assert.equal(f.results.at(-1).reason, 'world_changed')
})

test('an unconfirmed reel ends instead of toggling another cast', async t => {
  const f = setup(t, { reelAck: false })
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.bite(); await f.run(() => !f.angler.on)
  assert.equal(f.results.at(-1).reason, 'reel_failed'); assert.equal(f.reels(), 1); assert.equal(f.casts(), 1)
})


test('water must remain within four horizontal blocks after external displacement', async t => {
  const f = setup(t)
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.state.position = { ...f.state.position, x: -3 }
  await f.tick()
  assert.equal(f.results.at(-1).reason, 'no_water'); assert.equal(f.reels(), 1)
})

test('a full hotbar swaps the rod with an existing slot without discarding either item', async t => {
  const f = setup(t, { slot: 12 })
  for (let i = 0; i < 9; i++) f.state.inventory.setSlot(i, raw(2, 30 + i))
  f.state.inventory.selected = 3
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  const request = f.sent.find(([name]) => name === 'item_stack_request')[1].requests[0]
  assert.equal(request.actions[0].type_id, 'swap')
  assert.equal(f.state.inventory.slotList()[12].name, 'minecraft:dirt')
  assert.equal(f.state.inventory.slotList()[3].name, 'minecraft:fishing_rod')
})


function almostFull () {
  const content = Array(36).fill(raw(2)); content[35] = EMPTY_ITEM
  content[1] = { ...raw(3), count: 7 }
  return content
}
async function fillWithCatch (f) {
  f.angler.start(); await f.run(() => f.angler.status().activity === 'Wartet auf Biss')
  f.bite(); await f.tick()
  f.angler.itemSpawned('own-drop', raw(3), { x: 2.5, y: .8, z: .5 }, true)
  f.state.inventory.setSlot(35, raw(3)); f.angler.itemPickedUp('own-drop')
}
function depositInto (chestSlots, observed = []) {
  return async (chest, planner, state) => {
    const window = new ContainerWindow(4, 'container', chestSlots)
    let moved = 0
    for (let i = 0; i < 80; i++) {
      const step = planner(state.inventory, window)
      if ('stop' in step) return { opened: true, moved, size: 27, stop: step.stop }
      const { move } = step; observed.push(move)
      const source = state.inventory.slotList()[move.from.slot]
      assert.equal(source.stackId, move.from.stackId)
      assert.equal(chestSlots[move.to.slot]?.stackId ?? 0, move.to.stackId)
      state.inventory.setSlot(move.from.slot, source.count === move.count ? EMPTY_ITEM : { ...source.raw, count: source.count - move.count })
      const target = chestSlots[move.to.slot]
      chestSlots[move.to.slot] = { ...(target ?? source), count: (target?.count ?? 0) + move.count, stackId: 300 + move.to.slot }
      moved += move.count
    }
    throw new Error('transfer did not finish')
  }
}

test('full inventory deposits only caught stock in nearby storage, returns to its anchor and resumes fishing', async t => {
  const chest = { x: 8, y: 1, z: 0 }, chestSlots = Array(27).fill(null), moves = []
  const f = setup(t, { content: almostFull(), chests: [chest], useChest: depositInto(chestSlots, moves) })
  await fillWithCatch(f)
  await f.run(() => f.casts() === 2)
  assert.equal(f.angler.status().stored, 1); assert.equal(moves.length, 1)
  assert.equal(moves[0].name, 'minecraft:cod'); assert.equal(moves[0].count, 1)
  assert.equal(f.state.inventory.items().find(i => i.name === 'minecraft:cod').count, 7)
  assert.equal(f.state.inventory.slotCounts().free, 1)
  assert.equal(f.state.inventory.slotList()[0].name, 'minecraft:fishing_rod')
  assert.deepEqual(f.state.position, { x: .5, y: 2.62, z: .5 })
  assert.ok(f.walks.length >= 2); assert.equal(f.walks.at(-1).y, 1)
  assert.equal(chestSlots[0].count, 1)
})

test('without storage it waits at the fishing spot and retries after 30 seconds; newly available storage resumes the job', async t => {
  let available = false, searches = 0
  const chestSlots = Array(27).fill(null)
  const f = setup(t, { content: almostFull(), search: async () => { searches++; return { hits: available ? [{ x: 1, y: 1, z: 0 }] : [] } }, useChest: depositInto(chestSlots) })
  await fillWithCatch(f); await f.run(() => f.angler.status().activity.includes('wartet auf Lagerplatz'))
  const before = searches
  await f.tick(29000); assert.equal(searches, before); assert.equal(f.casts(), 1)
  available = true; await f.tick(1001); await f.run(() => f.casts() === 2)
  assert.equal(searches, before + 1); assert.equal(f.angler.status().stored, 1)
})

test('a blocked return path fails clearly instead of choosing another fishing location', async t => {
  const f = setup(t, { content: almostFull(), chests: [{ x: 8, y: 1, z: 0 }], useChest: depositInto(Array(27).fill(null)),
    walkStatus: command => command.x === 0 && command.z === 0 ? 'error' : 'arrived' })
  await fillWithCatch(f); await f.run(() => !f.angler.on)
  assert.equal(f.results.at(-1).reason, 'navigation_failed'); assert.equal(f.casts(), 1)
})

test('stop and command pause cancel a storage walk; a stale arrival cannot resume fishing', async t => {
  for (const stop of [true, false]) {
    const f = setup(t, { content: almostFull(), chests: [{ x: 8, y: 1, z: 0 }], pendingWalk: true })
    await fillWithCatch(f); await f.run(() => f.walks.length === 1)
    const stale = f.walks[0].origin.job.token
    if (stop) f.angler.off(); else f.angler.suspend('command')
    assert.equal(f.angler.acceptsNavigation(stale), false)
    f.angler.navigationEnded(stale, 'arrived'); await f.tick(); await f.tick()
    assert.equal(f.visits.length, 0); assert.equal(f.casts(), 1)
  }
})

test('an interrupted chest visit cancels and ignores late planner calls and late completion', async t => {
  let resolveVisit, planner, cancelled = 0
  const f = setup(t, { content: almostFull(), chests: [{ x: 1, y: 1, z: 0 }],
    useChest: (_, next) => { planner = next; return new Promise(resolve => { resolveVisit = resolve }) }, cancelChest: () => cancelled++ })
  await fillWithCatch(f); await f.run(() => !!planner)
  f.angler.suspend('command'); await f.tick()
  assert.equal(cancelled, 1)
  assert.deepEqual(planner(f.state.inventory, new ContainerWindow(4, 'container', Array(27).fill(null))), { stop: 'done' })
  resolveVisit({ opened: true, moved: 0, size: 27, stop: 'cancelled' }); await f.tick()
  assert.equal(f.casts(), 1)
})


test('storage searches stay anchored and bounded to three opened containers per attempt', async t => {
  const chests = [{ x: 1, y: 1, z: 0 }, { x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: -1 }, { x: 0, y: 1, z: 2 }, { x: 40, y: 1, z: 0 }]
  let searches = 0
  const full = Array(27).fill({ name: 'minecraft:dirt', count: 64, stackId: 40, raw: raw(2) })
  const f = setup(t, { content: almostFull(), search: async (_ids, limit, origin) => {
    searches++; assert.equal(limit, 20); assert.equal(origin.x, .5); assert.equal(origin.z, .5)
    return { hits: chests }
  }, useChest: depositInto(full) })
  await fillWithCatch(f); await f.run(() => f.angler.status().activity.includes('wartet auf Lagerplatz'))
  assert.equal(searches, 1); assert.equal(f.visits.length, 3)
  assert.ok(f.visits.every(chest => chest.x !== 40)); assert.equal(f.angler.status().stored, 0)
})
