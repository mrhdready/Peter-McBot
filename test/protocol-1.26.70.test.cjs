const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer')
const palette = require('./fixtures/bedrock-1.26.70-palette.json')
const wire = require('./fixtures/bedrock-1.26.70-wire.json')
const capturedWire = require('./fixtures/bedrock-1.26.70-captured-wire.json')
const registry = require('prismarine-registry')('bedrock_1.26.70')
const Block = require('prismarine-block')(registry)
const serializer = createSerializer('1.26.70')
const parser = createDeserializer('1.26.70')

for (const fixture of [...wire.packets, ...capturedWire.packets]) test(`protocol 2259 reads ${capturedWire.packets.includes(fixture) ? 'captured' : 'independently encoded'} ${fixture.name} layout`, () => {
  const buffer = Buffer.from(fixture.hex, 'hex')
  const decoded = parser.parsePacketBuffer(buffer)
  assert.equal(decoded.data.name, fixture.name)
  assert.equal(decoded.metadata.size, buffer.length, 'Every new field must be consumed')
  assert.deepEqual(serializer.createPacketBuffer(decoded.data), buffer)
  if (fixture.name === 'text') assert.equal(decoded.data.params.queue, true)
  if (fixture.name === 'network_settings') assert.equal(decoded.data.params.sctp_recovery_profile, capturedWire.packets.includes(fixture) ? 0 : 2)
  if (fixture.name === 'play_sound') assert.equal(decoded.data.params.attach_options.entity_runtime_id, 42n)
})

test('protocol 2259 decodes all blocks in the captured BDS subchunk', async () => {
  const registry = require('prismarine-registry')('bedrock_1.26.70')
  const fixture = require('./fixtures/bedrock-1.26.70-subchunk.json')
  registry.handleStartGame({ itemstates: [], block_network_ids_are_hashes: fixture.hashed })
  const Chunk = require('prismarine-chunk')(registry)
  const chunk = new Chunk({ x: 0, z: 0 })
  await chunk.networkDecodeSubChunkNoCache(fixture.y, Buffer.from(fixture.payload, 'base64'))
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) {
    const block = chunk.getBlock({ x, y: fixture.y * 16 + y, z })
    assert.ok(block.name)
    assert.notEqual(block.name, 'unknown')
  }
})

test('protocol 2259 has the complete reference palette in runtime order with matching hashes', () => {
  assert.equal(registry.version.version, 2259)
  assert.equal(registry.blocksArray.length, palette.blockCount)
  assert.equal(new Set(registry.blocksArray.map(block => block.id)).size, palette.blockCount)
  assert.equal(registry.blockStates.length, palette.stateCount)
  const hashes = Buffer.alloc(palette.stateCount * 4)
  registry.blockStates.forEach((state, index) => {
    // Bedrock reserves 0xfffffffe for the unknown sentinel instead of hashing its name.
    const hash = state.name === 'unknown' ? palette.unknownRuntimeId : Block.getHash(state.name, state.states) >>> 0
    hashes.writeUInt32LE(hash, index * 4)
    assert.equal(registry.blocksByStateId[index].name, state.name)
  })
  assert.equal(createHash('sha256').update(hashes).digest('hex'), palette.runtimeHashDigest)
  assert.equal(new Set(registry.itemsArray.map(item => item.id)).size, registry.itemsArray.length)
  assert.equal(registry.itemsByName.ice_ball.stackSize, 16)
})

test('protocol 2259 preserves old defaults without mutating protocol 2225 data', () => {
  const old = require('prismarine-registry')('bedrock_1.26.60')
  assert.equal(old.version.version, 2225)
  assert.equal(old.blockStates.length, 23960)
  assert.equal(old.blocksByName.scaffolding.maxStateId - old.blocksByName.scaffolding.minStateId + 1, 16)
  const repeater = Block.fromProperties('unpowered_repeater', { locked: 1, repeater_delay: 3, 'minecraft:cardinal_direction': 'north' }, 0)
  assert.equal(repeater.getProperties().locked.value ?? repeater.getProperties().locked, 1)
  assert.equal(registry.blockStates[registry.blocksByName.scaffolding.defaultState].states.bottom.value, 0)
  assert.equal(require('bedrock-protocol/src/options').Versions['1.26.60'], 2225)
})

test('protocol 2259 chunks resolve new and changed block hashes and their collision shapes', async () => {
  const registry = require('prismarine-registry')('bedrock_1.26.70')
  registry.handleStartGame({ itemstates: [], block_network_ids_are_hashes: true })
  const Chunk = require('prismarine-chunk')(registry)
  const original = new Chunk({ x: 0, z: 0 })
  const names = ['brittle_ice', 'calcite_stairs', 'snow_brick_wall', 'packed_ice_bricks', 'scaffolding', 'unpowered_repeater']
  for (const [x, name] of names.entries()) {
    const block = registry.blocksByName[name]
    const stateId = block.maxStateId
    original.setBlockStateId({ x, y: 64, z: 0 }, stateId)
    const state = registry.blockStates[stateId]
    assert.equal(registry.blocksByRuntimeId[Block.getHash(name, state.states)].stateId, stateId)
    const ids = registry.blockCollisionShapes.blocks[name]
    assert.ok(registry.blockCollisionShapes.shapes[Array.isArray(ids) ? ids[stateId - block.minStateId] : ids])
    let value = ((Block.getHash(name, state.states) << 1) ^ (Block.getHash(name, state.states) >> 31)) >>> 0
    const bytes = []
    while (value > 127) { bytes.push((value & 127) | 128); value >>>= 7 }
    bytes.push(value)
    const uniform = new Chunk({ x: 0, z: 0 })
    await uniform.networkDecodeSubChunkNoCache(4, Buffer.from([9, 1, 4, 1, ...bytes]))
    assert.equal(uniform.getBlockStateId({ x: 0, y: 64, z: 0 }), stateId)
  }
  // Upstream's encoder writes sequential IDs; hashed wire IDs are checked independently above.
  registry.handleStartGame({ itemstates: [], block_network_ids_are_hashes: false })
  const decoded = new Chunk({ x: 0, z: 0 })
  await decoded.networkDecodeSubChunkNoCache(4, await original.networkEncodeSubChunkNoCache(4))
  for (const [x, name] of names.entries()) assert.equal(decoded.getBlock({ x, y: 64, z: 0 }).name, name)
})

test('protocol 2259 reads managed chat join data and rejects truncated network settings', () => {
  const buffer = Buffer.from([0, 0, 0, 1, 1])
  const result = parser.proto.read(buffer, 0, 'ServerJoinInformation')
  assert.equal(result.size, buffer.length)
  assert.equal(result.value.managed_chat.enabled, true)
  const network = Buffer.from(wire.packets[0].hex, 'hex')
  assert.throws(() => parser.parsePacketBuffer(network.subarray(0, -1)))
  const passenger = Buffer.alloc(48)
  passenger.writeBigUInt64LE(4294967301n, 24)
  const attached = parser.proto.read(passenger, 0, 'PassengerOfBlockData')
  assert.equal(attached.size, passenger.length)
  assert.deepEqual(Array.from(attached.value.block_type), [1, 5])
})

test('normal bot configuration uses 1.26.70 and retains explicit older-version selection', () => {
  const { readConfig } = require('../dist/config.js')
  assert.equal(readConfig({ BEDROCK_HOST: 'localhost' }).version, '1.26.70')
  assert.equal(readConfig({ BEDROCK_HOST: 'localhost', BEDROCK_VERSION: '1.26.60' }).version, '1.26.60')
  assert.equal(require('../dist/inventory.js').stackSize('ice_ball'), 16)
})
