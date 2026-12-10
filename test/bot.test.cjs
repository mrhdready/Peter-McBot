const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')

const config = readConfig({ BEDROCK_HOST: 'localhost' })
class Client extends EventEmitter {
  entityId = 10n
  sent = []
  closed = false
  queue (name, params) { this.sent.push([name, params]) }
  close () { this.closed = true; this.emit('close') }
}
function setup () {
  let time = 1000
  const clients = []
  const bot = new BotController(config, () => {
    const client = new Client()
    clients.push(client)
    return client
  }, () => {}, () => time)
  return { bot, clients, advance: ms => { time += ms; bot.step() } }
}

test('vitals follow own server packets, emit changes once and forget stale connection data', t => {
  const { bot, clients, advance } = setup()
  t.after(() => bot.stop())
  const changed = []
  bot.events.subscribe(event => { if (event.type === 'vitals_changed') changed.push(event.vitals) })
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  const unknown = bot.state.vitals()
  assert.ok(Object.values(unknown).every(value => value === null))
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('spawn')
  client.emit('update_attributes', { runtime_entity_id: 10n, attributes: [
    { name: 'minecraft:health', current: 35, max: 40 },
    { name: 'minecraft:player.hunger', current: 17, max: 20 },
    { name: 'minecraft:player.level', current: 12 }
  ] })
  client.emit('set_entity_data', { runtime_entity_id: 10n, metadata: [
    { key: 'air', value: 150 }, { key: 'max_airdata_max_air', value: 300 }
  ] })
  client.emit('item_registry', { itemstates: [{ name: 'minecraft:iron_chestplate', runtime_id: 6 }] })
  client.emit('inventory_content', { window_id: 'armor', input: [{ network_id: 0 }, { network_id: 6, count: 1 }, { network_id: 0 }, { network_id: 0 }] })
  const slots = Array(36).fill({ network_id: 0 })
  slots[0] = { network_id: 6, count: 1 }; slots[35] = { network_id: 6, count: 1 }
  client.emit('inventory_content', { window_id: 0, input: slots })
  advance(50)
  const expected = { health: 35, maxHealth: 40, hunger: 17, maxHunger: 20, airSupply: 150, maxAirSupply: 300,
    armor: 6, experienceLevel: 12, inventorySlots: { occupied: 2, free: 34, total: 36 } }
  assert.deepEqual(bot.state.vitals(), expected)
  assert.deepEqual(changed.at(-1), expected)
  const count = changed.length
  client.emit('update_attributes', { runtime_entity_id: 11n, attributes: [{ name: 'minecraft:player.hunger', current: 0 }, { name: 'minecraft:player.level', current: 99 }] })
  client.emit('update_attributes', { runtime_entity_id: 10n, attributes: [{ name: 'minecraft:player.hunger', current: NaN }, { name: 'minecraft:player.level', current: -1 }] })
  client.emit('set_entity_data', { runtime_entity_id: 11n, metadata: [{ key: 'air', value: 0 }] })
  client.emit('set_entity_data', { runtime_entity_id: 10n, metadata: [{ key: 'max_airdata_max_air', value: 0 }] })
  client.emit('mob_armor_equipment', { runtime_entity_id: 11n, helmet: { network_id: 0 }, chestplate: { network_id: 0 }, leggings: { network_id: 0 }, boots: { network_id: 0 } })
  advance(50)
  assert.deepEqual(bot.state.vitals(), expected)
  assert.equal(changed.length, count, 'Unchanged values do not produce duplicate events')
  client.emit('inventory_slot', { window_id: 120, slot: 1, item: { network_id: 0 } })
  client.emit('inventory_slot', { window_id: 'inventory', slot: 35, item: { network_id: 0 } })
  assert.equal(bot.state.snapshot().armor, 0)
  assert.deepEqual(bot.state.snapshot().inventorySlots, { occupied: 1, free: 35, total: 36 })
  client.emit('inventory_transaction', { transaction: { actions: [{ source_type: 'container', window_id: 'armor', slot: 1, new_item: { network_id: 6, count: 1 } }] } })
  assert.equal(bot.state.snapshot().armor, 6)
  client.emit('mob_armor_equipment', { runtime_entity_id: 10n, helmet: { network_id: 0 }, chestplate: { network_id: 0 }, leggings: { network_id: 0 }, boots: { network_id: 0 } })
  assert.equal(bot.state.snapshot().armor, 0)
  bot.enqueue('disconnect'); bot.step()
  assert.deepEqual(bot.state.vitals(), unknown)
  assert.deepEqual(changed.at(-1), unknown)
  client.emit('inventory_slot', { window_id: 120, slot: 1, item: { network_id: 6, count: 1 } })
  client.emit('update_attributes', { runtime_entity_id: 10n, attributes: [{ name: 'minecraft:player.level', current: 20 }] })
  client.emit('set_entity_data', { runtime_entity_id: 10n, metadata: [{ key: 'air', value: 100 }] })
  assert.deepEqual(bot.state.vitals(), unknown)
})

test('commands wait for the tick; duplicate connect does not create another client', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect')
  assert.equal(clients.length, 0)
  bot.step()
  bot.enqueue('connect')
  bot.step()
  assert.equal(clients.length, 1)
  clients[0].emit('start_game', { player_position: { x: -3, y: 64, z: 5 }, dimension: 0 })
  clients[0].emit('spawn')
  assert.equal(bot.state.status, 'spawned')
  assert.equal(bot.state.position.x, -3)
  assert.deepEqual(clients[0].sent, [['request_chunk_radius', { chunk_radius: 4, max_radius: 4 }]])
  const snapshot = bot.state.snapshot()
  snapshot.position.x = 900
  assert.equal(bot.state.position.x, -3)
  clients[0].emit('server_post_move', { position: { x: -3, y: 72, z: 5 } })
  assert.equal(bot.state.position.y, 72)
  bot.stop()
})

test('connection failures log the original reason once and ignore stale client events', t => {
  const log = t.mock.method(console, 'error', () => {})
  const { bot, clients, advance } = setup()
  t.after(() => bot.stop())
  bot.enqueue('connect'); bot.step()
  const message = 'BDS operator key changed; verify the server before replacing its pin'
  clients[0].emit('error', new Error(message))
  assert.equal(bot.state.lastError, message)
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['[connection] ' + message]])
  advance(1000)
  clients[0].emit('error', new Error('stale error'))
  clients[0].emit('close')
  bot.enqueue('disconnect'); bot.step()
  assert.equal(log.mock.calls.length, 1)
})

test('disconnect cancels a scheduled reconnect and clears stale world data', () => {
  const { bot, clients, advance } = setup()
  bot.enqueue('connect'); bot.step()
  bot.state.chunks.set('0:0:0', {})
  clients[0].emit('error', new Error('network lost'))
  assert.equal(bot.state.status, 'reconnecting')
  assert.equal(bot.state.chunks.size, 0)
  advance(999)
  assert.equal(clients.length, 1)
  bot.enqueue('disconnect'); bot.step(); advance(60000)
  assert.equal(clients.length, 1)
  assert.equal(bot.state.status, 'disconnected')
  bot.stop()
})

test('retries are bounded, and a new manual connect resets the retry budget', () => {
  const { bot, clients, advance } = setup()
  bot.enqueue('connect'); bot.step()
  for (let attempt = 0; attempt < 5; attempt++) {
    clients.at(-1).emit('error', new Error('offline'))
    if (attempt < 4) advance(30000)
  }
  assert.equal(bot.state.status, 'error')
  advance(60000)
  assert.equal(clients.length, 5)
  bot.enqueue('connect'); bot.step()
  assert.equal(clients.length, 6)
  bot.stop()
})

test('a stalled login is timed out, and old client events cannot replace new state', () => {
  const { bot, clients, advance } = setup()
  bot.enqueue('connect'); bot.step()
  advance(30000)
  assert.equal(bot.state.status, 'reconnecting')
  advance(1000)
  clients[0].emit('spawn')
  assert.equal(bot.state.status, 'connecting')
  bot.stop()
})

test('death prevents automatic reconnection; other entities do not move the bot', () => {
  const { bot, clients, advance } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('respawn', { state: 0 })
  assert.equal(bot.state.status, 'connecting', 'Respawn search during login is not a death notification')
  client.emit('respawn', { state: 1, position: { x: 0, y: 72.62, z: 0 } })
  assert.equal(bot.state.position.y, 72.62)
  assert.deepEqual(client.sent.at(-1), ['respawn', { position: { x: 0, y: 72.62, z: 0 }, state: 2, runtime_entity_id: 10n }])
  client.emit('respawn', { state: 1, position: { x: 0, y: 100, z: 0 } })
  assert.equal(bot.state.position.y, 72.62, 'Initial spawn is acknowledged only once')
  client.emit('move_player', { runtime_id: 11n, position: { x: 99, y: 1, z: 99 } })
  assert.equal(bot.state.position.x, 0)
  client.emit('entity_event', { runtime_entity_id: 10n, event_id: 'death_animation' })
  assert.equal(bot.state.status, 'dead')
  advance(60000)
  assert.equal(clients.length, 1)
  assert.equal(client.closed, true)
  bot.stop()
})

test('only one heartbeat runs; shutdown stops it and rejects more commands', async () => {
  const { bot } = setup()
  bot.start(); bot.start()
  const timer = bot.timer
  assert.ok(timer)
  bot.start()
  assert.equal(bot.timer, timer)
  bot.stop()
  const tick = bot.state.tick
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(bot.state.tick, tick)
  assert.equal(bot.enqueue('connect'), false)
})

test('zero health stops the bot without an automatic respawn', () => {
  const { bot, clients, advance } = setup()
  bot.enqueue('connect'); bot.step()
  clients[0].emit('set_health', { health: 20 })
  assert.equal(bot.state.status, 'connecting')
  clients[0].emit('set_health', { health: 0 })
  assert.equal(bot.state.status, 'dead')
  advance(60000)
  assert.equal(clients.length, 1)
  assert.equal(clients[0].sent.some(([name]) => name === 'respawn'), false)
  bot.stop()
})

test('configuration rejects invalid input', () => {
  assert.throws(() => readConfig({}), /BEDROCK_HOST/)
  assert.throws(() => readConfig({ BEDROCK_HOST: 'localhost', BEDROCK_PORT: 'NaN' }), /BEDROCK_PORT/)
  assert.throws(() => readConfig({ BEDROCK_HOST: 'localhost', MAP_WORLD_ID: '../world' }), /MAP_WORLD_ID/)
  assert.equal(readConfig({ BEDROCK_HOST: 'localhost', MAP_WORLD_ID: 'farm_2' }).mapWorldId, 'farm_2')
  assert.throws(() => readConfig({ BEDROCK_HOST: 'localhost', CHUNK_RADIUS: '3' }), /CHUNK_RADIUS/)
  assert.throws(() => readConfig({ BEDROCK_HOST: 'localhost', BEDROCK_TRANSPORT: 'http' }), /TRANSPORT/)
  assert.throws(() => readConfig({ BEDROCK_HOST: 'localhost', BEDROCK_ICE_HOST: 'not-an-ip' }), /ICE_HOST/)
  assert.equal(readConfig({ BEDROCK_HOST: 'localhost', BEDROCK_ICE_HOST: '192.0.2.10' }).iceHost, '192.0.2.10')
})

test('protocol events populate the world, apply block batches and clear it on dimension change', { timeout: 10000 }, async t => {
  const { bot, clients } = setup()
  t.after(() => bot.stop())
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 'overworld', block_network_ids_are_hashes: true })
  client.emit('spawn')
  client.emit('level_chunk', { x: 0, z: 0, dimension: 0, cache_enabled: false })
  const waitFor = async predicate => {
    const end = Date.now() + 5000
    while (!predicate()) {
      assert.ok(Date.now() < end, 'World worker timed out')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  await waitFor(() => bot.state.coverage().ready)
  bot.step()
  assert.ok(client.sent.some(([name]) => name === 'subchunk_request'))
  const fixture = require('./fixtures/bedrock-1.26.65-subchunk.json')
  client.emit('subchunk', { dimension: 0, cache_enabled: false, origin: { x: 0, y: 0, z: 0 },
    entries: [{ dx: 0, dy: 0, dz: 0, result: 'success', payload: Buffer.from(fixture.payload, 'base64') }] })
  await waitFor(() => bot.state.coverage().knownSubchunks === 1)
  assert.ok((await bot.searchBlocks('stone', 2)).hits.length > 0)
  const registry = require('prismarine-registry')('bedrock_1.26.60')
  registry.handleStartGame({ itemstates: [], block_network_ids_are_hashes: true })
  const hash = name => Number(Object.entries(registry.blocksByRuntimeId).find(([, block]) => block.stateId === registry.blocksByName[name].defaultState)[0]) >>> 0
  client.emit('update_subchunk_blocks', { x: 0, y: 0, z: 0,
    blocks: [{ position: { x: 1, y: 2, z: 3 }, runtime_id: hash('diamond_ore') }],
    extra: [{ position: { x: 1, y: 2, z: 3 }, runtime_id: hash('water') }] })
  assert.ok((await bot.searchBlocks('diamond_ore', 10)).hits.some(p => p.x === 1 && p.y === 2 && p.z === 3))
  client.emit('change_dimension', { dimension: 1 })
  assert.equal(bot.state.coverage().knownSubchunks, 0)
  assert.equal(bot.state.coverage().ready, false)
})

test('navigation starts on the central tick; stop cancels queued starts and death ends all inputs', () => {
  const { bot, clients, advance } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0 })
  client.emit('spawn')
  const { Terrain } = require('../dist/terrain.js')
  bot.state.terrain = new Terrain((x,y,z) => Math.abs(x) < 10 && Math.abs(z) < 10 ? { boxes: y === 70 ? [[0,0,0,1,1,1]] : [], support: y === 70 } : null)
  bot.state.planningTerrain = bot.state.terrain
  bot.state.chunks.set('0:0', { x:0, z:0, sections:new Map(), attempts:new Map(), requests:new Map() })
  assert.equal(bot.enqueue({ type: 'navigate', x: 3, z: 0 }), true)
  assert.equal(bot.state.navigation.status, 'idle')
  for (let i=0;i<20 && ['idle','planning'].includes(bot.state.navigation.status);i++) advance(50)
  assert.equal(bot.state.navigation.status, 'moving')
  advance(50); advance(50)
  assert.ok(client.sent.some(([name]) => name === 'player_auth_input'))
  bot.enqueue({ type: 'navigate', x: -3, z: 0 })
  bot.enqueue('stop_navigation'); advance(50)
  assert.equal(bot.state.navigation.status, 'stopped')
  assert.equal(client.sent.filter(([name]) => name === 'player_auth_input').at(-1)[1].move_vector.z, 0)
  const count = client.sent.length
  advance(50); advance(50)
  assert.equal(client.sent.length, count)
  bot.enqueue({ type: 'navigate', x: 4, z: 0 }); advance(50); advance(50)
  for (let i = 0; i < 32; i++) assert.equal(bot.enqueue('connect'), true)
  assert.equal(bot.enqueue('stop_navigation'), true, 'Stop has a reserved slot even when the normal queue is full')
  advance(50)
  assert.equal(bot.state.navigation.status, 'stopped')
  bot.enqueue({ type: 'navigate', x: 4, z: 0 }); advance(50); advance(50)
  client.emit('set_health', { health: 0 })
  const deathCount = client.sent.length
  advance(1000)
  assert.equal(client.sent.length, deathCount)
  assert.equal(bot.state.status, 'dead')
  assert.equal(bot.enqueue({ type: 'navigate', x: NaN, z: 0 }), false)
  bot.stop()
})

test('initial loading screen sends both protocol-2225 edges once, regardless of spawn packet order', () => {
  for (const spawnFirst of [false, true]) {
    const { bot, clients } = setup()
    bot.enqueue('connect'); bot.step()
    const client = clients[0]
    client.emit('start_game', { player_position: { x: .5, y: 32769.62, z: .5 }, dimension: 0 })
    if (spawnFirst) client.emit('spawn')
    client.emit('respawn', { state: 1, position: { x: .5, y: 72.62, z: .5 } })
    if (!spawnFirst) client.emit('spawn')
    client.emit('spawn')
    client.emit('respawn', { state: 1, position: { x: .5, y: 100, z: .5 } })
    assert.deepEqual(client.sent.filter(([name]) => name === 'serverbound_loading_screen').map(([, packet]) => packet), [
      { type: 1, loading_screen_id: undefined }, { type: 2, loading_screen_id: undefined }
    ])
    bot.stop()
  }
})

test('other players are tracked from add, move and remove packets and cleared with the world', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('spawn')
  // Movement of an entity that was never announced as a player is ignored.
  client.emit('move_player', { runtime_id: 30n, position: { x: 1, y: 65, z: 1 } })
  assert.deepEqual(bot.state.snapshot().players, [])
  client.emit('add_player', { runtime_id: 20n, unique_id: -4294967291n, uuid: 'uuid-alex', username: 'Alex', position: { x: 5, y: 64, z: -3 } })
  client.emit('add_player', { runtime_id: 10n, username: 'Bot', position: { x: 0, y: 64, z: 0 } })
  assert.deepEqual(bot.state.snapshot().players, [{ id: '20', name: 'Alex', x: 5, y: 65.62, z: -3 }])
  client.emit('move_player', { runtime_id: 20n, position: { x: 6, y: 65.62, z: -4 } })
  // Delta packets omit unchanged coordinates.
  client.emit('move_entity_delta', { runtime_entity_id: 20n, x: 7.5 })
  assert.deepEqual(bot.state.snapshot().players, [{ id: '20', name: 'Alex', x: 7.5, y: 65.62, z: -4 }])
  assert.equal(bot.state.position.x, 0, 'Other players never move the bot')
  client.emit('move_player', { runtime_id: 20n, position: { x: NaN, y: 65, z: 0 } })
  assert.equal(bot.state.snapshot().players[0].x, 7.5)
  // remove_entity names the unique ID, not the runtime ID.
  client.emit('remove_entity', { entity_id_self: 20n })
  assert.equal(bot.state.players.size, 1, 'A runtime ID in remove_entity is another entity')
  client.emit('remove_entity', { entity_id_self: -4294967291n })
  assert.deepEqual(bot.state.snapshot().players, [], 'Leaving the range removes the player')
  // Leaving the server removes the player by UUID even without remove_entity.
  client.emit('add_player', { runtime_id: 22n, unique_id: -4294967290n, uuid: 'uuid-bob', username: 'Bob', position: { x: 2, y: 64, z: 2 } })
  client.emit('player_list', { records: [{ type: 'add', uuid: 'uuid-bob', username: 'Bob' }] })
  assert.equal(bot.state.players.size, 1)
  client.emit('player_list', { records: [{ type: 'remove', uuid: 'uuid-bob' }] })
  assert.equal(bot.state.players.size, 0, 'Disconnecting removes the player')
  client.emit('add_player', { runtime_id: 21n, username: 'Steve', position: { x: 1, y: 64, z: 1 } })
  client.emit('change_dimension', { dimension: 1 })
  assert.equal(bot.state.players.size, 0, 'A dimension change clears the players')
  bot.stop()
})

test('other player spawn feet become eye positions without changing movement heights', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  const feet = { x: 5, y: 64, z: -3 }
  client.emit('add_player', { runtime_id: 20n, username: 'Alex', position: feet })
  const position = () => bot.state.players.get('20').position
  assert.deepEqual(position(), { x: 5, y: 65.62, z: -3 }, 'the viewer receives eye height immediately, before any movement')
  assert.equal(feet.y, 64, 'the packet is not mutated')
  client.emit('move_entity_delta', { runtime_entity_id: 20n, x: 6 })
  assert.equal(position().y, 65.62, 'a horizontal delta keeps the normalised height')
  client.emit('move_entity_delta', { runtime_entity_id: 20n, y: 66.62 })
  assert.equal(position().y, 66.62, 'player movement already carries eye height')
  client.emit('move_entity', { runtime_entity_id: 20n, position: { x: 6, y: 65.62, z: -3 } })
  assert.equal(position().y, 65.62)
  client.emit('move_player', { runtime_id: 20n, position: { x: 7, y: 65.62, z: -3 } })
  assert.equal(position().y, 65.62, 'move_player does not add the eye height again')
  bot.stop()
})

test('other players keep the look direction from add, move and delta packets for the 3D viewer', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('spawn')
  client.emit('add_player', { runtime_id: 20n, unique_id: -5n, uuid: 'u', username: 'Alex', position: { x: 5, y: 64, z: -3 }, yaw: 90, pitch: 10 })
  const alex = () => bot.state.players.get('20')
  assert.equal(alex().yaw, 90); assert.equal(alex().pitch, 10)
  client.emit('move_player', { runtime_id: 20n, position: { x: 6, y: 65.62, z: -3 }, yaw: -45, pitch: -20 })
  assert.equal(alex().yaw, -45); assert.equal(alex().pitch, -20)
  // Delta rotations are raw bytes, 256 per turn (live-verified range 0–255).
  client.emit('move_entity_delta', { runtime_entity_id: 20n, x: 7, rot_y: 64 })
  assert.equal(alex().yaw, 90); assert.equal(alex().pitch, -20, 'A delta without rot_x keeps the pitch')
  client.emit('move_entity_delta', { runtime_entity_id: 20n, rot_x: 255, rot_y: 128 })
  assert.equal(alex().yaw, -180); assert.equal(alex().pitch, -1.40625, 'Bytes past half a turn are negative angles')
  assert.deepEqual(bot.state.snapshot().players, [{ id: '20', name: 'Alex', x: 7, y: 65.62, z: -3 }], 'The map snapshot is unchanged')
  bot.stop()
})

test('mobs are tracked from add_entity, move, metadata and remove packets and cleared with the world', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('spawn')
  // Shape of the live horse from scripts/smoke-entities.cjs (bedrock-protocol decodes the flags by name).
  client.emit('add_entity', { unique_id: -38654655210n, runtime_id: 51246n, entity_type: 'minecraft:horse', position: { x: -52.5, y: 63.9375, z: -174.9 },
    pitch: -1.40625, yaw: -98.4375, head_yaw: -172.96875, body_yaw: -98.4375, attributes: [{ name: 'minecraft:health', value: 22 }],
    metadata: [{ key: 'flags', value: { _value: 844460636241920n, tamed: true, leashed: true, baby: false } }, { key: 'nametag', value: '' },
      { key: 'boundingbox_width', value: 1.4 }, { key: 'boundingbox_height', value: 1.6 }] })
  client.emit('add_entity', { unique_id: -7n, runtime_id: 60n, entity_type: 'minecraft:leash_knot', position: { x: 1, y: 64, z: 1 }, attributes: [], metadata: [] })
  const horse = () => bot.state.entities.get('51246')
  assert.equal(horse().type, 'horse')
  assert.equal(horse().living, true)
  assert.equal(horse().yaw, -98.4375); assert.equal(horse().headYaw, -172.96875); assert.equal(horse().pitch, -1.40625)
  assert.deepEqual([...horse().flags].sort(), ['leashed', 'tamed'])
  assert.equal(horse().width, 1.4); assert.equal(horse().height, 1.6)
  assert.equal(bot.state.entities.get('60').living, false)
  client.emit('move_entity_delta', { runtime_entity_id: 51246n, x: -52, rot_y: 192, rot_z: 64 })
  assert.deepEqual(horse().position, { x: -52, y: 63.9375, z: -174.9 })
  assert.equal(horse().yaw, -90); assert.equal(horse().headYaw, 90); assert.equal(horse().pitch, -1.40625)
  // Absolute moves carry degrees already (bedrock-protocol converts byterot).
  client.emit('move_entity', { runtime_entity_id: 51246n, position: { x: -50, y: 64, z: -170 }, rotation: { yaw: 45, pitch: 0, head_yaw: 30 } })
  assert.deepEqual(horse().position, { x: -50, y: 64, z: -170 })
  assert.equal(horse().yaw, 45); assert.equal(horse().headYaw, 30)
  client.emit('set_entity_data', { runtime_entity_id: 51246n, metadata: [{ key: 'flags', value: { _value: 2048n, baby: true } }, { key: 'nametag', value: '§aFury' }, { key: 'scale', value: 0.5 }] })
  assert.deepEqual([...horse().flags], ['baby'])
  assert.equal(horse().scale, 0.5)
  assert.equal(horse().name, 'Fury')
  assert.deepEqual(bot.state.snapshot().players, [], 'Mobs are not players')
  assert.equal('entities' in bot.state.snapshot(), false, 'Mobs stay out of the SSE snapshot')
  client.emit('remove_entity', { entity_id_self: 51246n })
  assert.equal(bot.state.entities.size, 2, 'A runtime ID in remove_entity is another entity')
  client.emit('remove_entity', { entity_id_self: -38654655210n })
  assert.deepEqual([...bot.state.entities.keys()], ['60'])
  client.emit('change_dimension', { dimension: 1 })
  assert.equal(bot.state.entities.size, 0, 'A dimension change clears the entities')
  bot.stop()
})

test('the server player list excludes the bot, marks players in range and is cleared on disconnect', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { entity_id: -5n, player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('spawn')
  // Bedrock 1.26 player_list: a plain array whose records each carry their own type.
  client.emit('player_list', { records: [
    { type: 'add', uuid: 'uuid-self', entity_unique_id: -5n, username: 'Renamed' },
    { type: 'add', uuid: 'uuid-name', entity_unique_id: -9n, username: config.username },
    { type: 'add', uuid: 'uuid-alex', entity_unique_id: -6n, username: 'Alex' }
  ] })
  assert.deepEqual(bot.state.snapshot().roster, [{ name: 'Alex', position: null }], 'The bot is recognised by unique ID and by name')
  // A player joining later arrives as its own packet.
  client.emit('player_list', { records: [{ type: 'add', uuid: 'uuid-bob', entity_unique_id: -7n, username: 'Bob' }] })
  assert.deepEqual(bot.state.snapshot().roster, [{ name: 'Alex', position: null }, { name: 'Bob', position: null }], 'A joining player is added')
  client.emit('add_player', { runtime_id: 20n, unique_id: -6n, uuid: 'uuid-alex', username: 'Alex', position: { x: 5, y: 65, z: -3 } })
  assert.deepEqual(bot.state.snapshot().roster[0], { name: 'Alex', position: { x: 5, y: 66.62, z: -3 } })
  client.emit('remove_entity', { entity_id_self: -6n })
  assert.deepEqual(bot.state.snapshot().roster[0], { name: 'Alex', position: null }, 'Leaving the range keeps the player listed')
  client.emit('player_list', { records: [{ type: 'remove', uuid: 'uuid-bob' }] })
  assert.deepEqual(bot.state.snapshot().roster, [{ name: 'Alex', position: null }])
  bot.enqueue('disconnect'); bot.step()
  assert.deepEqual(bot.state.snapshot().roster, [], 'Disconnecting clears the list')
  bot.stop()
})

test('status exposes only the own player health and air supply and clears them on disconnect', () => {
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('set_health', { health: 20 })
  client.emit('set_entity_data', { runtime_entity_id: 10n, metadata: [{ key: 'air', value: 300 }] })
  client.emit('update_attributes', { runtime_entity_id: 10n, attributes: [{ name: 'minecraft:health', current: 18 }] })
  client.emit('set_entity_data', { runtime_entity_id: 11n, metadata: [{ key: 'air', value: 0 }] })
  client.emit('update_attributes', { runtime_entity_id: 11n, attributes: [{ name: 'minecraft:health', current: 0 }] })
  assert.equal(bot.state.snapshot().health, 18)
  assert.equal(bot.state.snapshot().airSupply, 300)
  bot.enqueue('disconnect'); bot.step()
  assert.equal(bot.state.snapshot().health, null)
  assert.equal(bot.state.snapshot().airSupply, null)
  bot.stop()
})

test('the bot tracks its held hotbar slot and counts arm swings from its own packets for the viewer hand', () => {
  const { swingPacket } = require('../dist/bot.js')
  const { bot, clients } = setup()
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: 0, y: 64, z: 0 }, dimension: 0 })
  client.emit('spawn')
  client.emit('item_registry', { itemstates: [{ name: 'minecraft:wheat_seeds', runtime_id: 5 }, { name: 'minecraft:iron_axe', runtime_id: 6 }] })
  const items = Array(36).fill({ network_id: 0 })
  items[0] = { network_id: 6, count: 1, has_stack_id: true, stack_id: 1 }
  items[3] = { network_id: 5, count: 12, has_stack_id: true, stack_id: 2 }
  client.emit('inventory_content', { window_id: 'inventory', input: items })
  assert.deepEqual(bot.state.inventory.held(), { name: 'iron_axe', count: 1 }, 'slot 0 is held after spawning')
  client.queue('mob_equipment', { runtime_entity_id: 10n, item: {}, slot: 3, selected_slot: 3, window_id: 'inventory' })
  assert.deepEqual(bot.state.inventory.held(), { name: 'wheat_seeds', count: 12 })
  assert.equal(client.sent.at(-1)[0], 'mob_equipment', 'the hook still sends the packet')
  client.queue('mob_equipment', { selected_slot: 12, window_id: 'inventory' })
  client.queue('mob_equipment', { selected_slot: 1, window_id: 'armor' })
  assert.equal(bot.state.inventory.selected, 3, 'other windows and slots outside the hotbar are ignored')
  client.emit('player_hotbar', { selected_slot: 0, window_id: 'inventory', select_slot: true })
  assert.equal(bot.state.inventory.selected, 0, 'the server can change the held slot')

  assert.equal(bot.swings, 0)
  const breakTick = { block_action: [{ action: 'start_break', position: { x: 1, y: 64, z: 0 }, face: 1 }, { action: 'predict_break' }] }
  client.queue('player_auth_input', breakTick)
  client.queue('player_auth_input', { block_action: [{ action: 'stop_break' }] })
  client.queue('player_auth_input', { block_action: undefined })
  client.queue('inventory_transaction', { transaction: { transaction_type: 'item_use', transaction_data: { action_type: 'click_block' } } })
  client.queue('inventory_transaction', { transaction: { transaction_type: 'item_use_on_entity', transaction_data: { action_type: 'interact' } } })
  client.queue('inventory_transaction', { transaction: { transaction_type: 'normal' } })
  client.queue('item_stack_request', { requests: [{ request_id: -1, actions: [{ type_id: 'drop', count: 1 }] }] })
  client.queue('item_stack_request', { requests: [{ request_id: -3, actions: [{ type_id: 'place', count: 1 }] }] })
  assert.equal(bot.swings, 4, 'break start, block click, entity use and drop swing; the rest does not')
  assert.equal(swingPacket('player_auth_input', breakTick), true)
  assert.equal(swingPacket('text', { message: 'hi' }), false)
  assert.equal(swingPacket('player_auth_input', null), false)

  client.queue('mob_equipment', { selected_slot: 3, window_id: 'inventory' })
  bot.enqueue('disconnect'); bot.step()
  assert.equal(bot.state.inventory.selected, 0, 'a reset selects slot 0 again')
  assert.equal(bot.state.inventory.held(), null)
  bot.stop()
})
