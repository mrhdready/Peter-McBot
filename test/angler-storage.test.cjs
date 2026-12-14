const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { EMPTY_ITEM } = require('../dist/inventory.js')

const raw = (id, count = 1, stack = 20) => ({ ...EMPTY_ITEM, network_id: id, count, has_stack_id: true, stack_id: stack })

test('real packet handlers attribute a caught item and chest stack responses confirm its deposit before recasting', async t => {
  let now = 1000, bot, uses = 0
  const deposited = []
  const client = Object.assign(new EventEmitter(), { entityId: 10n, close () {}, queue (name, packet) {
    if (name === 'inventory_transaction' && packet.transaction?.transaction_data?.action_type === 'click_air') uses++
    if (name !== 'item_stack_request') return
    for (const request of packet.requests) setImmediate(() => {
      const action = request.actions[0], from = action.source.slot, to = action.destination.slot
      const source = bot.state.inventory.slotList()[from], target = bot.state.inventory.window.slots[to]
      assert.equal(source.name, 'minecraft:cod'); assert.equal(action.count, 1)
      assert.equal(source.stackId, action.source.stack_id)
      deposited.push(source.name)
      client.emit('item_stack_response', { responses: [{ request_id: request.request_id, status: 'ok', containers: [
        { slot_type: { container_id: 'hotbar_and_inventory' }, slots: [{ slot: from, count: source.count - action.count, item_stack_id: 500 + from }] },
        { slot_type: { container_id: 'container' }, slots: [{ slot: to, count: (target?.count ?? 0) + action.count, item_stack_id: 700 + to }] }
      ] }] })
    })
  } })
  bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => client, () => {}, () => now)
  t.after(() => bot.stop())
  bot.enqueue('connect'); bot.step()
  client.emit('start_game', { entity_id: 99n, player_position: { x: .5, y: 2.62, z: .5 }, dimension: 0 }); client.emit('spawn')
  bot.navigator.step = () => {}
  bot.state.blockNameAt = (x, y, z) => x === 2 && y === 0 && z === 0 ? 'minecraft:water' : 'minecraft:air'
  bot.state.collisionAt = () => ({ boxes: [], support: false })
  bot.state.searchBlocks = async () => ({ hits: [{ x: 1, y: 1, z: 0 }] })
  bot.useChest = async (_, planner) => {
    const window = bot.state.inventory.openWindow(4, 'container', Array(27).fill(EMPTY_ITEM))
    let moved = 0
    for (let i = 0; i < 10; i++) {
      const step = planner(bot.state.inventory, window)
      if ('stop' in step) {
        assert.equal(window.slots[0].name, 'minecraft:cod')
        bot.state.inventory.window = null
        return { opened: true, moved, size: 27, stop: step.stop }
      }
      const response = await bot.state.inventory.place((name, packet) => client.queue(name, packet), step.move, now)
      assert.equal(response.status, 'ok'); moved += step.move.count
    }
    throw new Error('transfer did not finish')
  }
  client.emit('item_registry', { itemstates: ['fishing_rod', 'cod', 'dirt'].map((name, i) => ({ name: 'minecraft:' + name, runtime_id: i + 1 })) })
  const content = Array(36).fill(raw(3)); content[0] = raw(1); content[1] = raw(2, 7); content[35] = EMPTY_ITEM
  client.emit('inventory_content', { window_id: 'inventory', input: content })
  assert.equal(bot.angler.start(), null)
  const tick = async () => { now += 50; bot.step(); await new Promise(resolve => setImmediate(resolve)) }
  const until = async done => { for (let i = 0; i < 200 && !done(); i++) await tick(); assert.ok(done(), JSON.stringify(bot.angler.status())) }
  await until(() => uses === 1)
  client.emit('add_entity', { unique_id: 100n, runtime_id: 100n, entity_type: 'minecraft:fishing_hook', position: { x: 2.5, y: .8, z: .5 }, metadata: [{ key: 'owner_eid', value: 99n }] })
  client.emit('entity_event', { runtime_entity_id: 100n, event_id: 'fish_hook_hook' }); await tick()
  assert.equal(uses, 2)
  client.emit('add_item_entity', { entity_id_self: 200n, runtime_entity_id: 200n, item: raw(2), is_from_fishing: true, position: { x: 2.5, y: .8, z: .5 } })
  client.emit('remove_entity', { entity_id_self: 100n })
  client.emit('inventory_transaction', { transaction: { actions: [
    { source_type: 'container', window_id: 'inventory', slot: 35, old_item: EMPTY_ITEM, new_item: raw(2) },
    { source_type: 'world_interaction', slot: 1, old_item: raw(2), new_item: EMPTY_ITEM }
  ] } })
  client.emit('remove_entity', { entity_id_self: 200n })
  client.emit('take_item_entity', { runtime_entity_id: 200n, target: 10n })
  await until(() => uses === 3)
  assert.deepEqual(deposited, ['minecraft:cod'])
  assert.equal(bot.state.inventory.items().find(item => item.name === 'minecraft:cod').count, 7)
  assert.equal(bot.state.inventory.slotList()[0].name, 'minecraft:fishing_rod')
  assert.equal(bot.angler.status().stored, 1); assert.equal(bot.state.inventory.slotCounts().free, 1)
  assert.ok(bot.events.read(0, 500).events.some(e => e.type === 'fishing_state' && e.stored === 1))
})
