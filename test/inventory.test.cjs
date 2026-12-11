const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Inventory, itemDamage, playerContainer, slotView } = require('../dist/inventory.js')

test('slot counts count partial stacks once, preserve unknown state and follow confirmed transfers', async () => {
  const inventory = new Inventory()
  inventory.setSlot(0, { network_id: 1, count: 1 })
  assert.equal(inventory.slotCounts(), null)
  const { inventory: known, seed, send, respond } = setup()
  assert.deepEqual(known.slotCounts(), { occupied: 2, free: 34, total: 36 })
  const dropped = known.drop(send, 'minecraft:wheat_seeds', seed.count, 0)
  assert.equal(known.slotCounts().occupied, 2, 'Pending requests do not change counts')
  respond('ok', [[35, 0, 0]])
  await dropped
  assert.deepEqual(known.slotCounts(), { occupied: 1, free: 35, total: 36 })
  known.setContent(Array(36).fill({ network_id: 302, count: 1 }))
  assert.deepEqual(known.slotCounts(), { occupied: 36, free: 0, total: 36 })
  known.setContent([])
  assert.deepEqual(known.slotCounts(), { occupied: 0, free: 36, total: 36 })
  known.reset()
  assert.equal(known.slotCounts(), null)
})

test('armor points use all four equipment slots and leave incomplete or custom gear unknown', () => {
  const inventory = new Inventory()
  const empty = { network_id: 0 }
  assert.equal(inventory.armorPoints(), null)
  inventory.setArmorSlot(1, empty)
  assert.equal(inventory.armorPoints(), null)
  inventory.setArmorContent([empty, empty, empty, empty])
  assert.equal(inventory.armorPoints(), 0)
  const materials = { leather: 7, copper: 10, golden: 11, chainmail: 12, iron: 15, diamond: 20, netherite: 20 }
  for (const [material, points] of Object.entries(materials)) {
    inventory.setRegistry(['helmet', 'chestplate', 'leggings', 'boots'].map((part, i) => ({ name: `minecraft:${material}_${part}`, runtime_id: i + 1 })))
    inventory.setArmorContent([1, 2, 3, 4].map(network_id => ({ network_id, count: 1 })))
    assert.equal(inventory.armorPoints(), points, material)
  }
  inventory.setRegistry([{ name: 'minecraft:turtle_helmet', runtime_id: 5 }, { name: 'minecraft:elytra', runtime_id: 6 }])
  inventory.setArmorContent([{ network_id: 5, count: 1 }, { network_id: 6, count: 1 }, empty, empty])
  assert.equal(inventory.armorPoints(), 2)
  inventory.setArmorSlot(0, { network_id: 99, count: 1 })
  assert.equal(inventory.armorPoints(), null, 'Unresolved or custom armor must not appear as zero')
  inventory.setArmorSlot(0, empty)
  assert.equal(inventory.armorPoints(), 0)
  inventory.setArmorSlot(-1, { network_id: 1, count: 1 })
  inventory.setArmorContent([])
  assert.equal(inventory.armorPoints(), 0, 'Invalid slots and partial content packets are ignored')
  inventory.reset()
  assert.equal(inventory.armorPoints(), null)
})

function setup () {
  const inventory = new Inventory()
  inventory.setRegistry([{ name: 'minecraft:wheat_seeds', runtime_id: 300 }, { name: 'minecraft:dirt', runtime_id: 302 }])
  const seed = { network_id: 300, count: 5, has_stack_id: true, stack_id: 10, metadata: 2, extra: { nbt: { value: 42n } } }
  const dirt = { network_id: 302, count: 64, has_stack_id: true, stack_id: 20, metadata: 0 }
  const slots = Array(36).fill(null)
  slots[35] = seed; slots[0] = dirt
  inventory.setContent(slots)
  const move = { name: 'minecraft:wheat_seeds', count: 5,
    from: { container: playerContainer(35), slot: 35, stackId: 10 }, to: { container: playerContainer(0), slot: 0, stackId: 20 } }
  let request
  const send = (name, packet) => { assert.equal(name, 'item_stack_request'); request = packet.requests[0] }
  const respond = (status, entries = []) => inventory.response([{ status, request_id: request.request_id,
    containers: [{ slot_type: { container_id: 12 }, slots: entries.map(([slot, count, item_stack_id]) => ({ slot, count, item_stack_id })) }] }])
  return { inventory, move, seed, dirt, send, respond, request: () => request }
}

test('swap applies both confirmed items with their metadata and accepts combined numeric container IDs', async () => {
  const { inventory, move, seed, dirt, send, respond, request } = setup()
  const pending = inventory.swap(send, move, 0)
  assert.deepEqual(request().actions[0], { type_id: 'swap', legacy_type_id: 2,
    source: { slot_type: { container_id: 'hotbar_and_inventory', dynamic_container_id: undefined }, slot: 35, stack_id: 10 },
    destination: { slot_type: { container_id: 'hotbar', dynamic_container_id: undefined }, slot: 0, stack_id: 20 } })
  assert.equal(inventory.packetItem(0).network_id, 302, 'No optimistic mutation')
  respond('ok', [[35, 64, 21], [0, 5, 11]])
  await pending
  assert.deepEqual(inventory.packetItem(0), { ...seed, stack_id: 11 })
  assert.deepEqual(inventory.packetItem(35), { ...dirt, stack_id: 21 })
})

test('a full stack moved into an empty slot retains raw metadata after the source is cleared', async () => {
  const { inventory, move, seed, send, respond } = setup()
  inventory.setSlot(0, null)
  move.to.stackId = 0
  const pending = inventory.place(send, move, 0)
  respond(0, [[35, 0, 0], [0, 5, 31]])
  await pending
  assert.deepEqual(inventory.packetItem(0), { ...seed, stack_id: 31 })
  assert.equal(inventory.slotList()[35], null)
})

test('rejected, expired and disconnected swaps preserve inventory until the server confirms', async () => {
  const { inventory, move, send, respond } = setup()
  const before = inventory.slotList()
  const rejected = inventory.swap(send, move, 0)
  respond('error')
  assert.equal((await rejected).status, 'error')
  assert.deepEqual(inventory.slotList(), before)
  const expired = inventory.swap(send, move, 0)
  inventory.expire(3000)
  await assert.rejects(expired, /nicht geantwortet/)
  assert.deepEqual(inventory.slotList(), before)
  const lost = inventory.swap(send, move, 3000)
  inventory.reset()
  await assert.rejects(lost, /getrennt/)
})

test('slot views carry damage and maximum durability only for items that wear', () => {
  const nbt = { has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', name: '', value: { Damage: { type: 'int', value: 37 } } } } }
  assert.equal(itemDamage({ network_id: 5, extra: nbt }), 37)
  assert.equal(itemDamage({ network_id: 5, extra: { has_nbt: false } }), null)
  assert.deepEqual(slotView({ name: 'minecraft:iron_pickaxe', count: 1, stackId: 3, raw: { extra: nbt } }), { name: 'minecraft:iron_pickaxe', count: 1, damage: 37, maxDurability: 250 })
  assert.deepEqual(slotView({ name: 'minecraft:iron_pickaxe', count: 1, stackId: 3, raw: { extra: { has_nbt: false } } }), { name: 'minecraft:iron_pickaxe', count: 1, damage: 0, maxDurability: 250 })
  assert.deepEqual(slotView({ name: 'minecraft:dirt', count: 12, stackId: 4, raw: {} }), { name: 'minecraft:dirt', count: 12 })
})
