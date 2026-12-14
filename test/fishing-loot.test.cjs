const { test } = require('node:test')
const assert = require('node:assert/strict')
const { FishingLoot } = require('../dist/fishing-loot.js')
const { WorldState } = require('../dist/state.js')
const { EMPTY_ITEM, inventoryItemKey, nextTransfer } = require('../dist/inventory.js')
const raw = (id = 1, count = 1, tag = '') => ({ ...EMPTY_ITEM, network_id: id, count, has_stack_id: true, stack_id: 20 + id,
  extra: { ...EMPTY_ITEM.extra, has_nbt: !!tag, ...(tag ? { nbt: { type: 'compound', value: { enchantment: { type: 'string', value: tag } } } } : {}) } })
const point = { x: 2.5, y: .8, z: .5 }
function setup () {
  let now = 1000
  const state = new WorldState()
  state.inventory.setRegistry(['cod', 'enchanted_book', 'fishing_rod'].map((name, i) => ({ name: 'minecraft:' + name, runtime_id: i + 1 })))
  state.inventory.setContent(Array(36).fill(EMPTY_ITEM))
  const loot = new FishingLoot({ state, now: () => now })
  loot.reset()
  const sum = () => loot.slots().reduce((n, slot) => n + (slot?.count ?? 0), 0)
  const catchItem = (id, item, slot, before = false) => {
    loot.reel(point, 'own'); loot.spawned(id, item, point, true)
    if (before) { state.inventory.setSlot(slot, item); loot.step() }
    loot.picked(id)
    if (!before) state.inventory.setSlot(slot, item)
    loot.step()
  }
  return { loot, state, sum, catchItem, advance: ms => { now += ms; loot.step() } }
}

test('only confirmed own fishing pickups are depositable; same-name brought quantities stay protected', () => {
  const f = setup()
  f.state.inventory.setSlot(0, raw(1, 10)); f.loot.reset()
  f.loot.reel(point, 'own'); f.loot.spawned('catch', raw(), point, true)
  f.state.inventory.setSlot(0, raw(1, 11)); f.loot.step()
  assert.equal(f.sum(), 0)
  f.loot.picked('catch'); assert.equal(f.sum(), 1)
  f.state.inventory.setSlot(0, raw(1, 10)); assert.equal(f.sum(), 0)
  f.state.inventory.setSlot(0, raw(1, 12)); assert.equal(f.sum(), 0, 'later unrelated growth is protected')
})

test('pickup and inventory packets may arrive in either order without double credits', () => {
  for (const before of [true, false]) {
    const f = setup(); f.catchItem('a', raw(), 0, before)
    assert.equal(f.sum(), 1)
    f.loot.picked('a'); f.loot.step(); assert.equal(f.sum(), 1)
  }
})

test('different enchantments and every rod remain separate, including caught replacement rods', () => {
  const f = setup()
  f.state.inventory.setSlot(0, raw(2, 1, 'brought')); f.loot.reset()
  f.catchItem('book', raw(2, 1, 'caught'), 1)
  f.catchItem('rod', raw(3), 2)
  const slots = f.loot.slots()
  assert.equal(slots[0], null); assert.equal(slots[2], null); assert.equal(slots[1].count, 1)
  assert.equal(f.sum(), 1)
})

test('non-fishing drops, distant drops, contested hooks and ambiguous multiple drops remain protected', () => {
  for (const mode of ['ordinary', 'distant', 'contested', 'multiple']) {
    const f = setup()
    if (mode === 'contested') f.state.entities.set('other', { type: 'fishing_hook', position: point })
    f.loot.reel(point, 'own')
    f.loot.spawned('a', raw(), mode === 'distant' ? { ...point, x: 9 } : point, mode !== 'ordinary')
    if (mode === 'multiple') f.loot.spawned('b', raw(), point, true)
    f.loot.picked('a'); f.state.inventory.setSlot(0, raw()); assert.equal(f.sum(), 0, mode)
  }
})

test('expired, unconfirmed and preexisting gains cannot turn into caught stock', () => {
  const f = setup()
  f.state.inventory.setSlot(0, raw()); f.loot.step(); f.advance(50)
  f.loot.reel(point, 'own'); f.loot.spawned('a', raw(), point, true); f.loot.picked('a')
  assert.equal(f.sum(), 0)
  f.advance(11000); f.state.inventory.setSlot(1, raw()); assert.equal(f.sum(), 0)
})

test('manual removal consumes caught budget conservatively; start reset protects previous catches', () => {
  const f = setup(); f.catchItem('a', raw(1, 2), 0)
  assert.equal(f.sum(), 2)
  f.state.inventory.setSlot(0, raw(1, 1)); assert.equal(f.sum(), 1)
  f.loot.reset(); assert.equal(f.sum(), 0)
})

test('metadata-aware transfer never merges differently enchanted or named stacks', () => {
  const own = [{ name: 'minecraft:cod', count: 1, stackId: 20, raw: raw(1, 1, 'own') }]
  const chest = [{ name: 'minecraft:cod', count: 2, stackId: 21, raw: raw(1, 2, 'other') }, null]
  assert.equal(nextTransfer(own, () => 'inventory', chest, () => 'container', null, 1).move.to.slot, 1)
  assert.notEqual(inventoryItemKey('minecraft:cod', own[0].raw), inventoryItemKey('minecraft:cod', chest[0].raw))
  assert.equal(inventoryItemKey('minecraft:cod', raw()), inventoryItemKey('minecraft:cod', null), 'plain stacks keep the existing empty metadata default')
  const reordered = { ...raw(), extra: { can_destroy: [], can_place_on: [], has_nbt: false } }
  assert.equal(inventoryItemKey('minecraft:cod', raw()), inventoryItemKey('minecraft:cod', reordered))
})
