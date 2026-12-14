const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { io } = require('socket.io-client')
const { WebLock } = require('../dist/web-lock.js')
const { createWebServer } = require('../dist/web.js')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')

const request = token => ({ headers: token ? { authorization: 'Bearer ' + token } : {}, url: '/' })
const directory = t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mc-web-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('PIN persists as a salted hash, page tokens do not survive restart, disable clears both', async t => {
  const file = path.join(directory(t), 'web-lock.json')
  const lock = new WebLock(file)
  assert.equal(lock.authorized(request()), true)
  await assert.rejects(lock.enable('12345', '12345'), { status: 400 })
  await assert.rejects(lock.enable('012345', '123456'), { status: 400 })
  await lock.enable('012345', '012345')
  const saved = readFileSync(file, 'utf8')
  assert.equal(saved.includes('012345'), false)
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['hash', 'salt'])
  assert.equal(lock.authorized(request()), false)
  const token = await lock.unlock('012345', 'local')
  assert.equal(lock.authorized(request(token)), true)
  const restarted = new WebLock(file)
  assert.equal(restarted.enabled, true)
  assert.equal(restarted.authorized(request(token)), false)
  await assert.rejects(restarted.disable('999999', 'local'), { status: 401 })
  assert.equal(restarted.enabled, true)
  await restarted.disable('012345', 'local')
  assert.equal(restarted.enabled, false)
  assert.equal(readFileSync(file, 'utf8'), 'null')
  assert.equal(new WebLock(file).enabled, false)
  await restarted.enable('012345', '012345')
  assert.notEqual(readFileSync(file, 'utf8'), saved, 'each activation creates a fresh salt')
})

test('five failed PIN attempts throttle an IP for 30 seconds, including concurrent attempts', async () => {
  let now = 1000
  const lock = new WebLock(undefined, () => now)
  await lock.enable('123456', '123456')
  const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => lock.unlock('999999', 'one')))
  assert.ok(attempts.every(result => result.status === 'rejected' && result.reason.status === 401))
  await assert.rejects(lock.unlock('123456', 'one'), { status: 429 })
  assert.ok(await lock.unlock('123456', 'two'), 'a different IP remains usable')
  now += 29999
  await assert.rejects(lock.unlock('123456', 'one'), { status: 429 })
  now++
  assert.ok(await lock.unlock('123456', 'one'))
})

test('broken configuration fails closed; failed writes keep the previous state and credentials', async t => {
  const root = directory(t)
  const file = path.join(root, 'web-lock.json')
  writeFileSync(file, '{broken')
  const broken = new WebLock(file)
  assert.equal(broken.enabled, true)
  assert.equal(broken.authorized(request()), false)
  await assert.rejects(broken.unlock('123456', 'local'), { status: 401 })
  await assert.rejects(broken.enable('123456', '123456'), { status: 409 })
  rmSync(file)
  const lock = new WebLock(file)
  await lock.enable('123456', '123456')
  const token = await lock.unlock('123456', 'local')
  rmSync(file); mkdirSync(file)
  await assert.rejects(lock.disable('123456', 'local'), { status: 500 })
  assert.equal(lock.enabled, true)
  assert.equal(lock.authorized(request(token)), true)
  const empty = new WebLock(path.join(file, 'missing', 'lock.json'))
  rmSync(file, { recursive: true }); writeFileSync(file, 'not a directory')
  await assert.rejects(empty.enable('123456', '123456'), { status: 500 })
  assert.equal(empty.enabled, false)
})

async function server (t, archive) {
  const lock = new WebLock()
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('test factory') })
  const web = createWebServer(bot, archive, undefined, undefined, undefined, undefined, lock)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1')
  await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = (route, body, token, headers = {}) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers }, body: JSON.stringify(body) })
  return { lock, bot, web, base, post }
}

const viewer = (base, token) => io(base, { path: '/api/viewer/socket', transports: ['websocket'], reconnection: false, timeout: 1000, ...(token ? { query: { access: token } } : {}) })

test('global lock revokes open streams and viewer, gates every private API and unlocks only with a page token', async t => {
  const { base, post } = await server(t)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const reader = (await fetch(base + '/api/stream', { signal: abort.signal })).body.getReader()
  await reader.read()
  const socket = viewer(base)
  t.after(() => socket.close())
  await once(socket, 'connect')
  const disconnected = once(socket, 'disconnect')
  assert.equal((await post('/api/lock/enable', { pin: '012345', confirmation: '012345' }, undefined, { Origin: 'https://foreign.example' })).status, 403)
  assert.equal((await post('/api/lock/enable', { pin: '012345', confirmation: '012345' })).status, 200)
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: lock/)
  await disconnected
  for (const route of ['/api/status', '/api/chat', '/api/features', '/api/inventory', '/api/stream', '/api/events', '/api/map/tile?x=0&z=0&dimension=0', '/api/world/pois?dimension=0', '/api/nav/tile', '/viewer/skin.png']) {
    assert.equal((await fetch(base + route)).status, 401, route)
  }
  assert.equal((await post('/api/connect', {})).status, 401)
  assert.equal((await post('/api/lock/enable', { pin: '111111', confirmation: '111111' })).status, 401)
  const denied = viewer(base)
  t.after(() => denied.close())
  await once(denied, 'connect_error')
  const { token } = await (await post('/api/lock/unlock', { pin: '012345' })).json()
  assert.equal((await fetch(base + '/api/status', { headers: { Authorization: 'Bearer ' + token } })).status, 200)
  assert.equal((await fetch(base + '/api/status')).status, 401, 'another tab has no token')
  const unlocked = viewer(base, token)
  t.after(() => unlocked.close())
  await once(unlocked, 'connect')
  const unlockedReader = (await fetch(base + '/api/stream?access=' + token, { signal: abort.signal })).body.getReader()
  assert.match(new TextDecoder().decode((await unlockedReader.read()).value), /"status":"disconnected"/)
  await unlockedReader.cancel()
  assert.equal((await post('/api/lock/disable', { pin: '999999' }, token)).status, 401)
  assert.equal((await fetch(base + '/api/status')).status, 401)
  assert.equal((await post('/api/lock/disable', { pin: '012345' }, token)).status, 200)
  assert.equal((await fetch(base + '/api/status')).status, 200)
  await post('/api/lock/enable', { pin: '123456', confirmation: '123456' })
  assert.equal((await fetch(base + '/api/status', { headers: { Authorization: 'Bearer ' + token } })).status, 401, 'old tokens stay invalid after reactivation')
})

test('public map is empty without a spawned position and otherwise clips terrain around the bot', async t => {
  const seen = []
  const archive = { tile: async (dimension, x, z) => { seen.push([dimension, x, z]); return { cells: Array(256).fill(['minecraft:stone', 64, true]) } } }
  const { bot, base, lock } = await server(t, archive)
  await lock.enable('123456', '123456')
  assert.deepEqual(await fetch(base + '/api/lock/map').then(r => r.json()), { map: null })
  bot.state.status = 'spawned'; bot.state.position = { x: 10.25, y: 65.62, z: -30.75 }; bot.state.dimension = 0
  const { map } = await fetch(base + '/api/lock/map?aspect=1').then(r => r.json())
  assert.equal(map.width, 112); assert.equal(map.height, 112)
  assert.equal(map.originX + map.width / 2, 10.25)
  assert.equal(map.originZ + map.height / 2, -30.75)
  assert.equal(map.cells.length, 113 * 113)
  assert.ok(map.cells.every(cell => cell[0] === 'minecraft:stone'))
  assert.equal(map.players, undefined); assert.equal(map.navigation, undefined)
  assert.ok(seen.every(([dimension, x, z]) => dimension === 0 && x >= Math.floor(map.x / 16) && x <= Math.floor((map.x + map.width) / 16) && z >= Math.floor(map.z / 16) && z <= Math.floor((map.z + map.height) / 16)))
  assert.equal((await fetch(base + '/api/lock/map?x=10000')).status, 400)
  assert.equal((await fetch(base + '/api/lock/map?aspect=0')).status, 400)
  const wide = (await fetch(base + '/api/lock/map?aspect=20').then(r => r.json())).map
  assert.equal(wide.width, 448)
  bot.state.position = null
  assert.deepEqual(await fetch(base + '/api/lock/map').then(r => r.json()), { map: null })
  bot.state.position = { x: 1, y: 64, z: 1 }; bot.state.status = 'disconnected'
  assert.deepEqual(await fetch(base + '/api/lock/map').then(r => r.json()), { map: null })
})

test('public map discards an archived response from a previous world session', async t => {
  let bot
  const archive = { tile: async () => { bot.state.clearChunks(); return { cells: Array(256).fill(null) } } }
  const context = await server(t, archive)
  bot = context.bot
  bot.state.status = 'spawned'; bot.state.position = { x: 0, y: 64, z: 0 }; bot.state.dimension = 0
  assert.equal((await fetch(context.base + '/api/lock/map').then(r => r.json())).map, null)
})
