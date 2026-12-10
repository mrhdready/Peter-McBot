const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventBus, EVENT_BUFFER, EVENT_MAX_LIMIT } = require('../dist/events.js')

function setup (size) {
  let now = 1000
  const bus = new EventBus(() => now, size)
  return { bus, advance (ms) { now += ms } }
}

test('emit numbers events from 1, stamps the time and keeps the body flat', () => {
  const { bus, advance } = setup()
  assert.equal(bus.latest, 0)
  bus.emit({ type: 'died' })
  advance(50)
  const event = bus.emit({ type: 'chat', kind: 'chat', name: 'Alex', text: 'hi' })
  assert.deepEqual(event, { type: 'chat', kind: 'chat', name: 'Alex', text: 'hi', seq: 2, time: 1050 })
  assert.equal(bus.latest, 2)
  assert.match(bus.bootId, /^[0-9a-f-]{36}$/)
})

test('read returns events after the cursor, oldest first, with the next cursor', () => {
  const { bus } = setup()
  for (let i = 0; i < 5; i++) bus.emit({ type: 'player_joined', name: 'P' + i })
  const first = bus.read(0, 2)
  assert.deepEqual(first.events.map(event => event.seq), [1, 2])
  assert.equal(first.next, 2); assert.equal(first.dropped, 0)
  const second = bus.read(first.next)
  assert.deepEqual(second.events.map(event => event.name), ['P2', 'P3', 'P4'])
  assert.equal(second.next, 5)
  const empty = bus.read(5)
  assert.deepEqual(empty, { events: [], next: 5, dropped: 0 })
  // A cursor ahead of the bus (e.g. from an older process) is clamped to the newest event.
  assert.deepEqual(bus.read(99), { events: [], next: 5, dropped: 0 })
})

test('the ring keeps the newest events and reports how many after the cursor fell out', () => {
  const { bus } = setup(3)
  for (let i = 1; i <= 7; i++) bus.emit({ type: 'player_joined', name: 'P' + i })
  const result = bus.read(1)
  assert.deepEqual(result.events.map(event => event.seq), [5, 6, 7])
  assert.equal(result.dropped, 3, 'events 2-4 are gone')
  assert.equal(result.next, 7)
  assert.equal(bus.read(4).dropped, 0)
  assert.equal(new EventBus().read(0).dropped, 0)
  assert.equal(EVENT_BUFFER, 500)
})

test('the limit is at least 1 and at most EVENT_MAX_LIMIT', () => {
  const { bus } = setup(1000)
  for (let i = 0; i < 600; i++) bus.emit({ type: 'died' })
  assert.equal(bus.read(0, 0).events.length, 1)
  assert.equal(bus.read(0, 10000).events.length, EVENT_MAX_LIMIT)
})

test('subscribers get every event synchronously, in order, also nested emits; a failing one does not stop the others', () => {
  const { bus } = setup()
  const seen = []
  bus.subscribe(() => { throw new Error('kaputt') })
  const stop = bus.subscribe(event => {
    seen.push(event.seq)
    if (event.type === 'chat' && event.kind === 'chat') bus.emit({ type: 'chat', kind: 'bot', name: 'Bot', text: 'Antwort' })
  })
  bus.emit({ type: 'chat', kind: 'chat', name: 'Alex', text: 'hallo' })
  assert.deepEqual(seen, [1, 2])
  assert.deepEqual(bus.read(0).events.map(event => event.kind), ['chat', 'bot'])
  stop()
  bus.emit({ type: 'died' })
  assert.deepEqual(seen, [1, 2])
})

test('wait resolves at once when newer events exist, on the next emit, on timeout or on abort', async () => {
  const { bus } = setup()
  bus.emit({ type: 'died' })
  assert.equal(await bus.wait(0, 1000), true)
  assert.equal(await bus.wait(1, 0), false)
  const waiting = bus.wait(1, 5000)
  assert.equal(bus.waiting, 1)
  setTimeout(() => bus.emit({ type: 'died' }), 10)
  assert.equal(await waiting, true)
  assert.equal(bus.waiting, 0)
  assert.equal(await bus.wait(2, 20), false)
  const abort = new AbortController()
  const aborted = bus.wait(2, 5000, abort.signal)
  abort.abort()
  assert.equal(await aborted, false)
  assert.equal(bus.waiting, 0)
})

// --- Events of the bot (fake client, controllable clock) ---
const { once, EventEmitter } = require('node:events')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { Terrain } = require('../dist/terrain.js')
const { createWebServer } = require('../dist/web.js')

class Client extends EventEmitter {
  entityId = 10n
  queue () {}
  close () { this.emit('close') }
}

function botSetup (t) {
  let time = 1000
  const clients = []
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost', BOT_NAME: 'Peter Bot' }), () => { const client = new Client(); clients.push(client); return client }, () => {}, () => time)
  t.after(() => bot.stop())
  const seen = []
  bot.events.subscribe(event => seen.push(event))
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  const advance = (ms = 50) => { time += ms; bot.step() }
  // Strips the envelope and keeps only the given types, so each assertion reads like the event body.
  // Vitals have their own regression; keep these existing body/job event assertions focused.
  const take = (...types) => seen.splice(0).filter(event => types.length ? types.includes(event.type) : event.type !== 'vitals_changed').map(({ seq, time, ...body }) => body)
  return { bot, client, advance, take }
}

test('connection, roster, players, nearness, health, chat, weather, day phase and death become events', t => {
  const { bot, client, advance, take } = botSetup(t)
  client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0 })
  client.emit('player_list', { records: [{ type: 'add', uuid: 'u-bea', username: 'Bea' }, { type: 'add', uuid: 'u-self', username: 'Peter Bot' }] })
  client.emit('set_health', { health: 20 })
  client.emit('set_time', { time: 1000 })
  assert.deepEqual(take(), [], 'nothing before the spawn')
  client.emit('spawn')
  assert.deepEqual(take(), [{ type: 'spawned', dimension: 0, position: { x: .5, y: 72.62, z: .5 }, roster: ['Bea'] }])
  client.emit('add_player', { runtime_id: '7', unique_id: '7', uuid: 'u-alex', username: 'Alex', position: { x: 20.5, y: 72.62, z: .5 } })
  client.emit('player_list', { records: [{ type: 'add', uuid: 'u-alex', username: 'Alex' }, { type: 'add', uuid: 'u-bea', username: 'Bea' }] })
  advance()
  assert.deepEqual(take(), [{ type: 'player_seen', name: 'Alex' }, { type: 'player_joined', name: 'Alex' }], 'day and dry weather are the silent start state')
  client.emit('move_player', { runtime_id: '7', position: { x: 3.5, y: 72.62, z: .5 } }); advance()
  client.emit('move_player', { runtime_id: '7', position: { x: 10.5, y: 72.62, z: .5 } }); advance()
  client.emit('move_player', { runtime_id: '7', position: { x: 13.5, y: 72.62, z: .5 } }); advance()
  assert.deepEqual(take(), [{ type: 'player_near', name: 'Alex', distance: 3 }, { type: 'player_far', name: 'Alex', distance: 13 }])
  client.emit('set_health', { health: 15 })
  client.emit('update_attributes', { runtime_entity_id: 10n, attributes: [{ name: 'minecraft:health', current: 15.2 }] })
  client.emit('text', { type: 'chat', source_name: '§aAlex', message: '§lhallo' })
  bot.say('Moin')
  assert.deepEqual(take(), [{ type: 'health_changed', health: 15, previous: 20 },
    { type: 'chat', kind: 'chat', name: 'Alex', text: 'hallo' }, { type: 'chat', kind: 'bot', name: 'Peter Bot', text: 'Moin' }])
  client.emit('level_event', { event: 'start_rain' })
  client.emit('set_time', { time: 13000 })
  advance()
  assert.deepEqual(take(), [{ type: 'time_phase', phase: 'night' }, { type: 'weather_changed', rain: true, thunder: false }])
  client.emit('remove_entity', { entity_id_self: '7' })
  client.emit('player_list', { records: [{ type: 'remove', uuid: 'u-bea' }] })
  assert.deepEqual(take(), [{ type: 'player_lost', name: 'Alex' }, { type: 'player_left', name: 'Bea' }])
  client.emit('set_health', { health: 0 })
  assert.deepEqual(take(), [{ type: 'health_changed', health: 0, previous: 15 }, { type: 'died' },
    { type: 'disconnected', reason: 'Bot died; intervene manually' }])
  assert.equal(bot.state.status, 'dead')
})

test('a chat navigation reports job_started and a job_ended with status, reason and label', t => {
  const { bot, client, advance, take } = botSetup(t)
  client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0 })
  client.emit('spawn')
  bot.state.terrain = new Terrain((x, y, z) => Math.abs(x) < 10 && Math.abs(z) < 10 ? { boxes: y === 70 ? [[0, 0, 0, 1, 1, 1]] : [], support: y === 70 } : null)
  bot.state.planningTerrain = bot.state.terrain
  bot.state.chunks.set('0:0', { x: 0, z: 0, sections: new Map(), attempts: new Map(), requests: new Map() })
  take()
  bot.enqueue({ type: 'navigate', x: 3, z: 0, origin: { player: 'Alex', label: 'Haus' } }); advance()
  assert.deepEqual(take('job_started', 'job_ended'), [{ type: 'job_started', job: 'navigate', player: 'Alex', label: 'Haus' }])
  bot.enqueue('stop_navigation'); advance()
  assert.deepEqual(take('job_ended'), [{ type: 'job_ended', job: 'navigate', player: 'Alex', label: 'Haus', status: 'cancelled', reason: 'stopped', message: 'Gestoppt.' }])
  bot.enqueue({ type: 'navigate', x: 3, z: 0 }); advance()
  for (let i = 0; i < 400 && bot.state.navigation.status !== 'arrived'; i++) advance()
  assert.deepEqual(take('job_ended'), [{ type: 'job_ended', job: 'navigate', player: 'Web-UI', status: 'done', reason: 'finished', message: 'Angekommen bei Ziel.' }])
})

test('GET /api/events serves the ring with cursor, limit, bootId reset and long-poll; the SSE snapshot moved to /api/stream', async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('test factory') })
  const web = createWebServer(bot)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1')
  await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const get = path => fetch(base + path).then(async response => ({ status: response.status, body: await response.json() }))
  const bus = bot.events
  bus.emit({ type: 'player_joined', name: 'Alex' })
  assert.deepEqual((await get('/api/events')).body, { events: [], next: 1, dropped: 0, bootId: bus.bootId })
  bus.emit({ type: 'player_joined', name: 'Bea' }); bus.emit({ type: 'player_left', name: 'Alex' })
  const read = await get('/api/events?since=1&limit=1&bootId=' + bus.bootId)
  assert.equal(read.status, 200)
  assert.deepEqual(read.body.events.map(({ seq, type, name }) => [seq, type, name]), [[2, 'player_joined', 'Bea']])
  assert.equal(read.body.next, 2)
  assert.equal(read.body.reset, undefined)
  const other = await get('/api/events?since=3&bootId=00000000-0000-0000-0000-000000000000')
  assert.equal(other.body.reset, true)
  assert.deepEqual(other.body.events.map(event => event.seq), [1, 2, 3])
  for (const query of ['since=-1', 'since=x', 'since=0&limit=0', 'since=0&limit=501', 'since=0&wait=26', 'since=0&bootId=nope']) {
    assert.equal((await get('/api/events?' + query)).status, 400, query)
  }
  assert.deepEqual((await get('/api/events?since=3&wait=0')).body.events, [])
  const waiting = get('/api/events?since=3&wait=5')
  setTimeout(() => bus.emit({ type: 'died' }), 50)
  const woken = await waiting
  assert.deepEqual(woken.body.events.map(event => [event.seq, event.type]), [[4, 'died']])
  assert.equal(woken.body.next, 4)
  const timedOut = await get('/api/events?since=4&wait=1')
  assert.deepEqual(timedOut.body.events, [])
  assert.equal(timedOut.body.next, 4)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = await fetch(base + '/api/stream', { signal: abort.signal })
  assert.match(stream.headers.get('content-type'), /text\/event-stream/)
  await stream.body.cancel()
})
