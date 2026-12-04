const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { Terrain } = require('../dist/terrain.js')
const { campfireOccupancy } = require('../dist/campfire.js')
const { inventoryPickups } = require('../dist/item-collection.js')

const tag = (type, value) => ({ type, value })
const fireNbt = (occupied = 0) => tag('compound', {
  id: tag('string', 'Campfire'), x: tag('int', 3), y: tag('int', 71), z: tag('int', 0),
  ...Object.fromEntries(Array.from({ length: occupied }, (_, i) => ['Item' + (i + 1), tag('compound', { Name: tag('string', 'minecraft:beef'), Count: tag('byte', 1) })]))
})
const item = (id, count = 1, stackId = 10 + id) => ({ network_id: id, count, metadata: 0, has_stack_id: true, stack_id: stackId })

function setup (t, { count = 6, occupied = 0, main = false, fullHotbar = false, confirm = true } = {}) {
  let now = 1000
  let bot
  const clients = []; const reports = []; const clicks = []; const fires = new Map()
  const at = { x: 3, y: 71, z: 0 }
  const fire = { lit: true, occupied, revision: 1 }
  fires.set('3:71:0', fire)
  const key = p => [p.x, p.y, p.z].join(':')
  let slots = Array.from({ length: 36 }, () => ({ network_id: 0 }))
  if (fullHotbar) for (let i = 0; i < 9; i++) slots[i] = item(3, 1, 40 + i)
  if (count) slots[main ? 35 : 0] = item(1, count)
  class Client extends EventEmitter {
    entityId = 10n
    sent = []
    queue (name, params) {
      this.sent.push([name, params])
      if (name === 'interact') this.emit('container_open', { window_id: 0, window_type: 'inventory' })
      if (name === 'item_stack_request') queueMicrotask(() => {
        const request = params.requests[0]; const action = request.actions[0]
        const from = action.source.slot; const to = action.destination.slot
        assert.equal(action.source.stack_id, slots[from].stack_id)
        if (action.type_id === 'swap') [slots[from], slots[to]] = [slots[to], slots[from]]
        else { slots[to] = slots[from]; slots[from] = { network_id: 0 } }
        this.emit('item_stack_response', { responses: [{ status: 'ok', request_id: request.request_id, containers: [{
          slot_type: { container_id: 'hotbar_and_inventory' }, slots: [from, to].map(slot => ({ slot, count: slots[slot].count ?? 0, item_stack_id: slots[slot].stack_id ?? 0 }))
        }] }] })
      })
      if (name === 'inventory_transaction' && params.transaction.transaction_data.action_type === 'click_block') {
        const data = params.transaction.transaction_data
        assert.ok(fire.occupied < 4, 'Never place onto a full fire')
        assert.equal(data.held_item.network_id, 1)
        clicks.push(data)
        if (confirm) {
          fire.occupied++; fire.revision++
          const slot = data.hotbar_slot
          slots[slot] = slots[slot].count > 1 ? { ...slots[slot], count: slots[slot].count - 1 } : { network_id: 0 }
          this.emit('inventory_slot', { window_id: 0, slot, item: slots[slot] })
        }
      }
      if (name === 'player_auth_input') {
        for (const [id, drop] of bot.state.items) {
          if (Math.hypot(params.position.x - drop.position.x, params.position.y - 1.62 - drop.position.y, params.position.z - drop.position.z) < 1.5) this.emit('take_item_entity', { runtime_entity_id: id, target: 10n })
        }
      }
    }
    close () {}
  }
  bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { const c = new Client(); clients.push(c); return c }, () => {}, () => now)
  t.after(() => bot.stop())
  const spawn = () => {
    const client = clients.at(-1)
    client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0 })
    client.emit('spawn')
    client.emit('item_registry', { itemstates: [{ name: 'minecraft:beef', runtime_id: 1 }, { name: 'minecraft:cooked_beef', runtime_id: 2 }, { name: 'minecraft:dirt', runtime_id: 3 }] })
    client.emit('inventory_content', { window_id: 0, input: slots })
    bot.state.terrain = new Terrain((x, y, z) => Math.abs(x) < 30 && Math.abs(z) < 30 ? { boxes: y === 70 ? [[0, 0, 0, 1, 1, 1]] : [], support: y === 70 } : null)
    bot.state.planningTerrain = bot.state.terrain
    for (const x of [-1, 0, 1]) for (const z of [-1, 0, 1]) bot.state.chunks.set(x + ':' + z, { x, z, sections: new Map(), requests: new Map(), attempts: new Map() })
    bot.state.campfireAt = p => fires.get(key(p)) ?? null
    bot.state.blockRuntimeIdAt = () => 1
    bot.state.canSeeBlock = () => true
    bot.state.coverage = () => ({ ready: true })
    bot.state.searchBlocks = async () => ({ hits: [...fires.keys()].map(k => { const [x, y, z] = k.split(':').map(Number); return { x, y, z } }) })
  }
  bot.enqueue('connect'); bot.step(); spawn()
  bot.events.subscribe(event => { if (event.type === 'job_report' && event.job === 'cook') reports.push(event.text) })
  bot.events.subscribe(event => { if (event.type === 'job_ended' && event.job === 'cook') reports.push(event.message) })
  const tick = async (ms = 50) => { now += ms; bot.step(); await new Promise(resolve => setImmediate(resolve)) }
  const run = async (done, limit = 1800) => {
    for (let i = 0; i < limit && !done(); i++) await tick()
    assert.ok(done(), JSON.stringify(bot.cook.status()))
  }
  const drop = (id, name = 2, p = { x: 2.5, y: 71.2, z: .5 }) => clients.at(-1).emit('add_item_entity', { runtime_entity_id: id, entity_id_self: 'unique-' + id, item: item(name), position: p })
  const finish = () => { const n = fire.occupied; fire.occupied = 0; fire.revision++; drop('food-' + now); bot.state.items.get('food-' + now).count = n }
  const start = () => bot.cook.start({ x: .5, z: .5, label: 'Basis' })
  return { bot, clients, tick, run, start, fire, fires, clicks, reports, finish, spawn, drop, slots: () => slots }
}

test('Bedrock campfire occupancy distinguishes empty, partial, full and malformed NBT', () => {
  for (let n = 0; n <= 4; n++) assert.equal(campfireOccupancy(fireNbt(n)), n)
  assert.equal(campfireOccupancy(null), null)
  assert.equal(campfireOccupancy(tag('compound', {})), null)
  for (const itemTag of [tag('string', 'beef'), tag('compound', {}), tag('compound', { Count: tag('byte', -1) }), tag('compound', { Count: tag('byte', 2) })]) {
    const nbt = fireNbt(); nbt.value.Item1 = itemTag
    assert.equal(campfireOccupancy(nbt), null)
  }
})

test('cook fills four slots, waits, collects finished food, refills and finishes with tools still in inventory', async t => {
  const s = setup(t)
  s.bot.state.inventory.setSlot(8, item(3))
  assert.equal(s.start(), null)
  await s.run(() => s.clicks.length === 4)
  for (let i = 0; i < 20; i++) await s.tick()
  assert.equal(s.clicks.length, 4)
  s.finish()
  await s.run(() => s.clicks.length === 6)
  assert.equal(s.fire.occupied, 2)
  assert.equal(s.bot.cook.status().enabled, true)
  s.finish()
  await s.run(() => !s.bot.cook.status().enabled)
  assert.match(s.bot.cook.status().lastSummary, /Fertig.*6 aufgelegt, 6 eingesammelt/)
  assert.equal(s.reports.filter(text => text.startsWith('Koch beendet')).length, 1)
})

test('cook respects foreign occupancy and collects only cooked food near its fire', async t => {
  const s = setup(t, { count: 1, occupied: 3 })
  s.drop('dirt', 3, { x: 4.5, y: 71.2, z: 1.5 }); s.drop('far', 2, { x: 9.5, y: 71.2, z: .5 })
  s.start(); await s.run(() => s.clicks.length === 1)
  assert.equal(s.fire.occupied, 4)
  s.finish(); await s.run(() => !s.bot.cook.status().enabled)
  assert.equal(s.bot.cook.status().collected, 4)
  assert.ok(s.bot.state.items.has('dirt')); assert.ok(s.bot.state.items.has('far'))
})

test('cook moves ingredients from main inventory into a full hotbar without losing displaced tools', async t => {
  const s = setup(t, { count: 1, main: true, fullHotbar: true })
  s.start(); await s.run(() => s.clicks.length === 1)
  const action = s.clients[0].sent.find(([name]) => name === 'item_stack_request')[1].requests[0].actions[0]
  assert.equal(action.type_id, 'swap'); assert.equal(action.source.slot, 35)
  assert.equal(s.bot.state.inventory.slotList()[35].name, 'minecraft:dirt')
  assert.ok(s.clients[0].sent.some(([name]) => name === 'container_close'))
})

test('unknown occupancy waits then fails without clicks or a false success', async t => {
  const s = setup(t, { count: 0, occupied: null })
  s.start(); await s.run(() => s.bot.cook.status().activity.includes('belegung unbekannt'))
  await s.tick(10001)
  assert.equal(s.bot.cook.status().enabled, false)
  assert.match(s.bot.cook.status().lastSummary, /belegung unbekannt.*Zeitüberschreitung/)
  assert.equal(s.clicks.length, 0)
})

test('empty inventory does not finish while the fire is occupied; late drops are collected before completion', async t => {
  const s = setup(t, { count: 0, occupied: 1 })
  s.start(); await s.run(() => s.bot.cook.status().activity.startsWith('Wartet auf Grillgut'))
  await s.tick(2000); assert.equal(s.bot.cook.status().enabled, true)
  s.fire.occupied = 0; s.fire.revision++
  await s.tick(); await s.tick(500); s.drop('late')
  await s.run(() => !s.bot.cook.status().enabled)
  assert.equal(s.bot.cook.status().collected, 1)
})

test('missing, extinguished and out-of-radius fires stop with a reason', async t => {
  for (const kind of ['missing', 'unlit', 'outside']) {
    const s = setup(t)
    if (kind === 'missing') s.fires.clear()
    if (kind === 'unlit') s.fire.lit = false
    if (kind === 'outside') { s.fires.clear(); s.fires.set('25:71:0', s.fire) }
    s.start(); await s.run(() => !s.bot.cook.status().enabled)
    assert.match(s.bot.cook.status().lastSummary, /Kein erreichbares brennendes Lagerfeuer/)
    assert.equal(s.clicks.length, 0)
  }
})

test('full inventory and missing click acknowledgements stop without repeated placements', async t => {
  const full = setup(t)
  full.bot.state.inventory.setContent(Array(36).fill(item(3, 64)))
  full.start(); await full.run(() => !full.bot.cook.status().enabled)
  assert.match(full.bot.cook.status().lastSummary, /Inventar voll/)
  const rejected = setup(t, { confirm: false })
  rejected.start(); await rejected.run(() => !rejected.bot.cook.status().enabled)
  assert.equal(rejected.clicks.length, 1)
  assert.match(rejected.bot.cook.status().lastSummary, /Auflegen nicht.*bestätigt/)
})

test('pause, sleep and reconnect retain the managed fire and resume by collecting food first', async t => {
  const s = setup(t, { count: 1 })
  s.start(); await s.run(() => s.clicks.length === 1)
  s.bot.cook.suspend('command'); s.finish()
  await s.tick(59000); assert.equal(s.bot.cook.status().collected, 0)
  s.bot.cook.resume('command'); s.bot.cook.suspend('sleep'); await s.tick(2000)
  assert.equal(s.bot.cook.status().collected, 0)
  s.bot.cook.resume('sleep')
  s.clients[0].emit('close'); assert.equal(s.bot.cook.status().enabled, true)
  await s.tick(1000); s.spawn(); s.drop('after-reconnect')
  await s.run(() => !s.bot.cook.status().enabled)
  assert.equal(s.bot.cook.status().collected, 1)
  assert.equal(s.clicks.length, 1)
})

test('starting another job, UI navigation and stop invalidate queued cook navigation', async t => {
  const s = setup(t)
  s.start(); await s.tick()
  assert.equal(s.bot.commands[0].origin.job?.id === 'cook', true)
  s.bot.collector.start({ x: .5, z: .5, label: 'Basis' })
  assert.equal(s.bot.cook.status().enabled, false)
  assert.ok(s.bot.commands.every(command => command.origin?.job?.id !== 'cook'))
  s.start(); assert.equal(s.bot.collector.status().enabled, false)
  s.bot.farm.start({ x: .5, z: .5, label: 'Feld' })
  assert.equal(s.bot.cook.status().enabled, false)
  s.start(); assert.equal(s.bot.farm.status().enabled, false)
  s.bot.enqueue({ type: 'navigate', x: 1, z: 0 }); await s.tick()
  assert.equal(s.bot.cook.status().enabled, false)
  s.start(); s.bot.enqueue('stop_navigation'); await s.tick()
  assert.equal(s.bot.cook.status().enabled, false)
})

test('stopping a pending inventory open closes a late acknowledgement without moving items', async t => {
  const s = setup(t, { main:true })
  const client = s.clients[0]; const queue = client.queue.bind(client)
  client.queue = (name, params) => { if (name !== 'interact') queue(name, params) }
  s.start(); await s.run(() => s.bot.cook.inventoryBusy)
  s.bot.cook.off('Stopp')
  client.emit('container_open', {window_id:0,window_type:'inventory'})
  await s.tick()
  assert.equal(s.bot.cook.inventoryBusy, false)
  assert.ok(client.sent.some(([name]) => name === 'container_close'))
  assert.equal(client.sent.some(([name]) => name === 'item_stack_request'), false)
})

test('cancelled campfire searches cannot enqueue stale navigation', async t => {
  const s = setup(t)
  let resolve
  s.bot.state.searchBlocks = () => new Promise(done => { resolve = done })
  s.start(); await s.tick()
  s.bot.cook.off('Stopp')
  resolve({hits:[{x:3,y:71,z:0}]}); await s.tick()
  assert.equal(s.bot.commands.length, 0)
  assert.equal(s.clicks.length, 0)
})

test('unreachable first fire yields to the next candidate and lack of progress eventually stops', async t => {
  const s = setup(t, { count:0, occupied:4 })
  s.fires.set('6:71:0', {lit:true,occupied:4,revision:1})
  s.bot.state.searchBlocks = async () => ({hits:[{x:20,y:71,z:0},{x:6,y:71,z:0}]})
  s.fires.set('20:71:0', {lit:true,occupied:4,revision:1})
  s.bot.state.chunks.delete('1:0')
  s.start(); await s.run(() => s.bot.cook.status().fire?.x === 6)
  await s.run(() => s.bot.cook.status().activity.startsWith('Wartet auf Grillgut'))
  await s.tick(90001)
  assert.equal(s.bot.cook.status().enabled, false)
  assert.match(s.bot.cook.status().lastSummary, /Kein Garfortschritt/)
})

test('food over the far edge of a hazardous campfire is collected from the side nearest the item', async t => {
  const s = setup(t, { count:0 })
  s.bot.state.terrain = new Terrain((x, y, z) => x === 3 && y === 71 && z === 0 ? null :
    { boxes: y === 70 ? [[0, 0, 0, 1, 1, 1]] : [], support: y === 70 })
  s.bot.state.planningTerrain = s.bot.state.terrain
  s.drop('edge', 2, {x:3.95,y:71.5,z:.95})
  s.start(); await s.run(() => !s.bot.cook.status().enabled)
  assert.equal(s.bot.cook.status().collected, 1)
  assert.match(s.bot.cook.status().lastSummary, /Fertig:/)
})

test('cook follows an item that changes columns after the pickup navigation starts', async t => {
  const s = setup(t, {count:0})
  s.drop('moving', 2, {x:5.5,y:71.2,z:.5})
  s.start(); await s.run(() => s.bot.cook.phase === 'walkDrop')
  s.clients[0].emit('move_entity', {runtime_entity_id:'moving',position:{x:3.5,y:71.2,z:2.5}})
  await s.run(() => !s.bot.cook.status().enabled)
  assert.equal(s.bot.cook.status().collected, 1)
  assert.match(s.bot.cook.status().lastSummary, /Fertig:/)
})

test('cook retries delayed pickup acknowledgements, but stops after three unconfirmed attempts', async t => {
  for (const permanent of [false, true]) {
    const s = setup(t, {count:0})
    const client = s.clients[0]; const queue = client.queue.bind(client)
    let attempts = 0
    const enqueue = s.bot.enqueue.bind(s.bot)
    s.bot.enqueue = command => {
      if (command.origin?.label === 'Fertiges Essen') attempts++
      return enqueue(command)
    }
    client.queue = (name, params) => {
      if (name === 'player_auth_input' && (permanent || attempts < 2)) {
        client.sent.push([name, params]); return
      }
      queue(name, params)
    }
    s.drop('delayed', 2, {x:5.5,y:71.2,z:.5})
    s.start(); await s.run(() => !s.bot.cook.status().enabled)
    if (permanent) {
      assert.equal(attempts, 3)
      assert.equal(s.bot.cook.status().collected, 0)
      assert.match(s.bot.cook.status().lastSummary, /konnten nicht eingesammelt/)
    } else {
      assert.equal(s.bot.cook.status().collected, 1)
      assert.ok(attempts >= 2)
    }
  }
})

const pickupActions = (count, oldCount = 0) => [
  {source_type:'container',window_id:0,slot:1,old_item:oldCount ? item(2,oldCount) : {network_id:0},new_item:item(2,oldCount + count)},
  {source_type:'world_interaction',slot:1,old_item:item(2,count),new_item:{network_id:0}}
]

test('inventory pickups require matching world removal and inventory gain, excluding transfers and drops', () => {
  assert.deepEqual(inventoryPickups(pickupActions(3, 5)), [{id:2,count:3}])
  assert.deepEqual(inventoryPickups(pickupActions(3).slice(0, 1)), [])
  const drop = pickupActions(3).map(action => ({...action,old_item:action.new_item,new_item:action.old_item}))
  assert.deepEqual(inventoryPickups(drop), [])
  assert.deepEqual(inventoryPickups([{...pickupActions(3)[0],window_id:12}, pickupActions(3)[1]]), [])
  assert.deepEqual(inventoryPickups(pickupActions(3).map(action => ({...action,source_type:'creative'}))), [])
})

test('cook counts credited inventory quantities once regardless of pickup packet order or stale entity counts', async t => {
  for (const packetFirst of [true, false]) {
    const s = setup(t, {count:0,occupied:1})
    s.start(); await s.run(() => s.bot.cook.status().activity.startsWith('Wartet auf Grillgut'))
    const client = s.clients[0]
    const pickupPacket = () => {
      s.drop('merged', 2)
      client.emit('take_item_entity', {runtime_entity_id:'merged',target:10n})
    }
    const inventory = () => client.emit('inventory_transaction', {transaction:{actions:pickupActions(4)}})
    if (packetFirst) { pickupPacket(); inventory() } else { inventory(); pickupPacket() }
    assert.equal(s.bot.cook.status().collected, 4)
    client.emit('inventory_transaction', {transaction:{actions:pickupActions(4,4)}})
    assert.equal(s.bot.cook.status().collected, 8)
    s.fire.occupied = 0; s.fire.revision++
    // An emptied merged actor must not remain a navigation target after its contents were credited.
    s.drop('emptied', 2)
    client.emit('entity_event', {runtime_entity_id:'emptied',event_id:'item_entity_merge',data:0})
    await s.run(() => !s.bot.cook.status().enabled)
    assert.match(s.bot.cook.status().lastSummary, /Fertig:.*8 eingesammelt/)
    assert.equal(s.bot.state.items.size, 0)
  }
})

test('world-to-inventory transfers while paused do not count as cook pickups', async t => {
  const s = setup(t, {count:0,occupied:1})
  s.start(); await s.run(() => s.bot.cook.status().activity.startsWith('Wartet auf Grillgut'))
  s.bot.cook.suspend('command')
  s.clients[0].emit('inventory_transaction', {transaction:{actions:pickupActions(3)}})
  assert.equal(s.bot.cook.status().collected, 0)
})
