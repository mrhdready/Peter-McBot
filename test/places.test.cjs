/* Saved places, navigation history, their HTTP API and the map pins. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { createWebServer } = require('../dist/web.js')
const { PlaceStore, POI_MAX, HISTORY_MAX } = require('../dist/places.js')

const temporaryRoot = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'places-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
const poi = (overrides = {}) => ({ name: 'Basis', icon: 'home', x: 5, z: -3, dimension: 0, ...overrides })

test('navigation history preserves exact heights across reloads and distinguishes floors at the same X/Z', async t => {
  const root = temporaryRoot(t)
  const store = new PlaceStore(root, 'server', 'world', () => 1234)
  await store.recordNavigation(0, 5, 3)
  await store.recordNavigation(0, 5, 3, 64.5)
  await store.recordNavigation(0, 5, 3, 70)
  await store.recordNavigation(0, 5, 3, 64.5)
  const history = (await new PlaceStore(root, 'server', 'world').list(0)).history
  assert.deepEqual(history.map(entry => entry.y), [64.5, 70, undefined])
  for (const y of [NaN, Infinity, null, '64', 30000001]) await assert.rejects(store.recordNavigation(0, 5, 3, y), /Invalid navigation target/)
})

test('place store validates, persists per server/world and separates dimensions', async t => {
  const root = temporaryRoot(t)
  const store = new PlaceStore(root, 'server-a', 'world-1', () => 1234)
  const saved = await store.add(poi({ name: '  Ba   sis  ' }))
  assert.equal(saved.name, 'Ba sis', 'Whitespace is normalised')
  assert.equal(saved.createdAt, 1234)
  assert.match(saved.id, /^[0-9a-f-]{36}$/)
  assert.equal(store.revision, 1)
  assert.deepEqual((await store.list(0)).pois, [saved])
  assert.deepEqual((await store.list(1)).pois, [], 'Other dimensions stay separate')
  assert.deepEqual((await new PlaceStore(root, 'server-a', 'world-1').list(0)).pois, [saved], 'Places survive a restart')
  assert.deepEqual((await new PlaceStore(root, 'server-a', 'world-2').list(0)).pois, [], 'Another world key has its own places')
  for (const input of [poi({ name: '' }), poi({ name: 'x'.repeat(41) }), poi({ icon: 'skull' }), poi({ x: 1.5 }), poi({ z: 30000001 }), poi({ dimension: 3 }), poi({ x: '1' }), poi({y:'71'}), poi({y:NaN}), poi({y:30000001})]) {
    await assert.rejects(store.add(input), error => error.status === 400, JSON.stringify(input))
  }
  assert.equal(store.revision, 1, 'Rejected input changes nothing')
  await assert.rejects(store.remove('00000000-0000-0000-0000-000000000000'), error => error.status === 404)
  await store.remove(saved.id)
  assert.deepEqual((await store.list(0)).pois, [])
  await assert.rejects(store.list(5), error => error.status === 400)
})

test('place store limits places per dimension', async t => {
  const store = new PlaceStore(temporaryRoot(t), 'server', 'world')
  await Promise.all(Array.from({ length: POI_MAX }, (_, i) => store.add(poi({ name: 'P' + i, x: i }))))
  assert.equal((await store.list(0)).pois.length, POI_MAX, 'Concurrent additions are serialised without losing any')
  await assert.rejects(store.add(poi()), error => error.status === 409)
  await store.add(poi({ dimension: 1 }))
})

test('navigation history keeps the newest distinct targets per dimension', async t => {
  let now = 0
  const store = new PlaceStore(temporaryRoot(t), 'server', 'world', () => ++now)
  for (let i = 0; i < HISTORY_MAX + 2; i++) await store.recordNavigation(0, i, 0)
  await store.recordNavigation(1, 99, 99)
  let { history } = await store.list(0)
  assert.equal(history.length, HISTORY_MAX)
  assert.deepEqual(history.map(entry => entry.x), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
  await store.recordNavigation(0, 5, 0)
  history = (await store.list(0)).history
  assert.equal(history.length, HISTORY_MAX)
  assert.deepEqual(history.slice(0, 3).map(entry => entry.x), [5, 11, 10], 'A repeated target moves to the top instead of repeating')
  assert.equal(history.filter(entry => entry.x === 5).length, 1)
  assert.deepEqual((await store.list(1)).history.map(entry => [entry.x, entry.z]), [[99, 99]])
  await assert.rejects(store.recordNavigation(0, 0.5, 0), error => error.status === 400)
})

test('an unreadable places file is reported and never overwritten', async t => {
  const root = temporaryRoot(t)
  const store = new PlaceStore(root, 'server', 'world')
  await store.add(poi())
  const [file] = fs.readdirSync(root)
  fs.writeFileSync(path.join(root, file), '{"pois":[{"id":1}],"history":[]}')
  const broken = new PlaceStore(root, 'server', 'world')
  await assert.rejects(broken.list(0), /Invalid places file/)
  await assert.rejects(broken.add(poi()), /Invalid places file/)
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), '{"pois":[{"id":1}],"history":[]}')
})

test('HTTP places API validates requests, records navigation and announces revisions', async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('unused') })
  const store = new PlaceStore(temporaryRoot(t), 'server', 'world')
  const web = createWebServer(bot, undefined, store)
  const legacy = createWebServer(bot)
  t.after(() => { bot.stop(); web.close(); legacy.close() })
  web.server.listen(0, '127.0.0.1'); legacy.server.listen(0, '127.0.0.1')
  await Promise.all([once(web.server, 'listening'), once(legacy.server, 'listening')])
  const base = `http://127.0.0.1:${web.server.address().port}`
  const legacyBase = `http://127.0.0.1:${legacy.server.address().port}`
  assert.equal((await fetch(base + '/api/features').then(r => r.json())).places, true)
  assert.equal((await fetch(legacyBase + '/api/features').then(r => r.json())).places, false)
  assert.equal((await fetch(legacyBase + '/api/pois?dimension=0')).status, 404)
  const json = { 'Content-Type': 'application/json' }
  const post = (url, body, headers = json) => fetch(base + url, { method: 'POST', headers, body })
  for (const query of ['', '?dimension=', '?dimension=3', '?dimension=x']) assert.equal((await fetch(base + '/api/pois' + query)).status, 400, query)
  const empty = await fetch(base + '/api/pois?dimension=0').then(r => r.json())
  assert.deepEqual(empty.pois, []); assert.deepEqual(empty.history, [])
  assert.deepEqual(empty.icons, ['home', 'mine', 'portal', 'farm', 'storage', 'star'])
  assert.equal((await post('/api/pois', JSON.stringify(poi()), {})).status, 415)
  assert.equal((await post('/api/pois', JSON.stringify(poi()), { ...json, Origin: 'https://foreign.example' })).status, 403)
  assert.equal((await post('/api/pois', JSON.stringify(poi({ name: 'x'.repeat(600) })))).status, 413)
  for (const body of ['bad', 'null', '[]', JSON.stringify(poi({ name: '' }))]) assert.equal((await post('/api/pois', body)).status, 400, body)
  const created = await post('/api/pois', JSON.stringify(poi()))
  assert.equal(created.status, 201)
  const { poi: saved } = await created.json()
  assert.equal(saved.name, 'Basis')
  assert.deepEqual((await fetch(base + '/api/pois?dimension=0').then(r => r.json())).pois, [saved])
  const abort = new AbortController()
  t.after(() => abort.abort())
  const events = await fetch(base + '/api/stream', { signal: abort.signal })
  const reader = events.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /"placesRevision":1/)
  await reader.cancel()
  assert.equal((await post('/api/pois/delete', JSON.stringify({ id: saved.id }))).status, 200)
  assert.equal((await post('/api/pois/delete', JSON.stringify({ id: saved.id }))).status, 404)
  assert.equal((await post('/api/pois/delete', '{}')).status, 400)
  bot.state.status = 'spawned'; bot.state.dimension = 'overworld'
  const revision = store.revision
  assert.equal((await post('/api/navigate', '{"x":3,"z":4}')).status, 202)
  const end = Date.now() + 2000
  while (store.revision === revision && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual((await fetch(base + '/api/pois?dimension=0').then(r => r.json())).history.map(entry => [entry.x, entry.z]), [[3, 4]])
  assert.equal((await post('/api/navigate', '{"x":3.5,"z":4}')).status, 400)
  assert.equal(store.revision, revision + 1, 'Rejected navigation is not recorded')
})


test('saved anchor heights persist while older X/Z-only places remain readable', async t => {
  const root = temporaryRoot(t)
  const store = new PlaceStore(root,'server','world')
  const legacy = await store.add(poi())
  const elevated = await store.add(poi({name:'Oben',y:75.9375}))
  const loaded = await new PlaceStore(root,'server','world').list(0)
  assert.deepEqual(loaded.pois,[legacy,elevated])
  assert.equal(loaded.pois[0].y,undefined)
  assert.equal(loaded.pois[1].y,75.9375)
})
