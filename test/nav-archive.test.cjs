const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm, readdir, readFile, writeFile, mkdir } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { NavArchive, TrailRecorder } = require('../dist/nav-archive.js')
const { WorldState } = require('../dist/state.js')
const { NAV_WALK, NAV_WATER, NAV_HAZARD } = require('../dist/world.js')
const registry = require('prismarine-registry')('bedrock_1.26.60')

async function directory (t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mc-nav-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const raster = (x = 0, z = 0, dimension = 0, value = [NAV_WALK, 64]) => ({ x, z, dimension, cells: Array.from({ length: 256 }, () => value && [...value]) })
const node = (x, y, z) => ({ x, y, z })

test('trail recorder links neighbouring ground positions only', () => {
  const trail = new TrailRecorder()
  assert.equal(trail.observe(1, 0, node(0, 64, 0)), null, 'First position has no predecessor')
  assert.equal(trail.observe(1, 1, node(0, 64, 0)), null, 'Standing still is no step')
  assert.deepEqual(trail.observe(1, 5, node(1, 64.5, 1)), [node(0, 64, 0), node(1, 64.5, 1)], 'Diagonal half step')
  assert.equal(trail.observe(1, 6, null), null, 'Airborne ticks are skipped')
  assert.deepEqual(trail.observe(1, 8, node(1, 65.5, 0)), [node(1, 64.5, 1), node(1, 65.5, 0)], 'A jump up one block after airborne ticks')
  assert.equal(trail.observe(1, 9, node(3, 65.5, 0)), null, 'Teleport or correction further than one block')
  assert.equal(trail.observe(1, 40, node(4, 65.5, 0)), null, 'Gap of more than a second')
  assert.equal(trail.observe(2, 41, node(5, 65.5, 0)), null, 'New world session')
  assert.equal(trail.observe(2, 42, node(6, 63, 0)), null, 'Drop of more than one block')
})

test('raster survives restart; live replaces, unknown keeps, other worlds stay separate', async t => {
  const root = await directory(t)
  let now = 1000
  const archive = new NavArchive(root, 'server', 'world', () => now)
  archive.observe(raster(), () => null)
  await archive.flush()
  const restarted = new NavArchive(root, 'server', 'world', () => now)
  const stored = await restarted.chunk(0, 0, 0)
  assert.deepEqual(stored.cells[0], [NAV_WALK, 64])
  assert.equal(stored.observedAt, 1000)
  now = 2000
  restarted.observe(raster(0, 0, 0, null), () => null)
  const water = raster(0, 0, 0, null); water.cells[5] = [NAV_WATER, 63]
  restarted.observe(water, () => null)
  await restarted.flush()
  const reread = await new NavArchive(root, 'server', 'world').chunk(0, 0, 0)
  assert.deepEqual(reread.cells[0], [NAV_WALK, 64], 'Unknown observations keep old knowledge')
  assert.deepEqual(reread.cells[5], [NAV_WATER, 63], 'Live knowledge replaces old knowledge')
  assert.equal(reread.observedAt, 2000, 'A changed chunk is written with its latest observation time')
  assert.ok((await new NavArchive(root, 'server', 'other').chunk(0, 0, 0)).cells.every(c => c === null))
  assert.ok((await restarted.chunk(2, 0, 0)).cells.every(c => c === null))
  const folder = (await readdir(root))[0]
  assert.deepEqual(await readdir(path.join(root, folder, '0', 'nav')), ['0,0.json'])
})

test('trail edges are stored in both endpoints across chunk borders and removed when live data contradicts them', async t => {
  const root = await directory(t)
  const archive = new NavArchive(root, 'server', 'world')
  archive.link(0, node(15, 64, 3), node(16, 64.5, 3))
  archive.link(0, node(16, 64.5, 3), node(17, 64.5, 3))
  archive.link(0, node(15, 64, 3), node(16, 64.5, 3))
  await archive.flush()
  const restarted = new NavArchive(root, 'server', 'world')
  assert.deepEqual((await restarted.chunk(0, 0, 0)).trail, [[15, 64, 3, [[1, .5, 0]]]])
  assert.deepEqual((await restarted.chunk(0, 1, 0)).trail, [[16, 64.5, 3, [[-1, -.5, 0], [1, 0, 0]]], [17, 64.5, 3, [[-1, 0, 0]]]])
  // Unknown data keeps every node; a node that is no longer standable goes with its reverse links.
  restarted.observe(raster(1, 0, 0, null), () => null)
  await restarted.flush()
  assert.equal((await restarted.chunk(0, 1, 0)).trail.length, 2)
  restarted.observe(raster(1, 0, 0, null), (x, y, z) => !(x === 16 && y === 64.5 && z === 3))
  await restarted.flush()
  const reread = new NavArchive(root, 'server', 'world')
  assert.deepEqual((await reread.chunk(0, 1, 0)).trail, [], 'Removed node and the neighbour that lost its only link')
  assert.deepEqual((await reread.chunk(0, 0, 0)).trail, [], 'Reverse link in the neighbouring chunk is removed')
})

test('an unreadable navigation file is reported and never overwritten', async t => {
  const root = await directory(t)
  const archive = new NavArchive(root, 'server', 'world')
  archive.observe(raster(), () => null)
  await archive.flush()
  const folder = (await readdir(root))[0]
  const file = path.join(root, folder, '0', 'nav', '1,0.json')
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, '{broken', 'utf8')
  const restarted = new NavArchive(root, 'server', 'world')
  restarted.observe(raster(1, 0), () => null)
  await assert.rejects(restarted.flush(), /JSON/)
  assert.equal(await readFile(file, 'utf8'), '{broken')
  await restarted.flush()
})

const waitFor = async predicate => {
  const end = Date.now() + 10000
  while (!predicate()) {
    if (Date.now() > end) assert.fail('Worker did not finish')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('raster finds the highest standable surface below canopies and flags water, lava and hazards', async t => {
  const world = new WorldState(4)
  t.after(() => world.resetWorld())
  world.beginWorld('overworld', true)
  world.position = { x: .5, y: 70, z: .5 }
  world.setCenter(world.position)
  await waitFor(() => world.coverage().ready)
  const id = name => {
    assert.ok(registry.blocksByName[name], 'Block exists: ' + name)
    return registry.blocksByName[name].defaultState
  }
  const column = { x: 0, z: 0, sections: new Map(), attempts: new Map(), requests: new Map() }
  world.chunks.set('0:0', column)
  for (let sy = -4; sy <= 19; sy++) column.sections.set(sy, { data: new Uint32Array(8192).fill(id('air')) })
  const put = (x, y, z, name) => { column.sections.get(Math.floor(y / 16)).data[(x << 8) | ((y & 15) << 4) | z] = id(name) }
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) put(x, 63, z, 'stone')
  put(1, 70, 1, 'oak_leaves')
  for (let y = 64; y <= 68; y++) put(2, y, 2, 'oak_log')
  put(3, 63, 3, 'water')
  put(4, 63, 4, 'lava')
  put(5, 63, 5, 'magma')
  const cells = world.navCells(column)
  const at = (x, z) => cells[z * 16 + x]
  assert.deepEqual(at(0, 0), [NAV_WALK, 64])
  assert.deepEqual(at(1, 1), [NAV_WALK, 64], 'Ground under leaves')
  assert.deepEqual(at(2, 2), [0, 64], 'Ground under a trunk is known but not passable')
  assert.deepEqual(at(3, 3), [NAV_WATER, 64])
  assert.deepEqual(at(4, 4), [NAV_HAZARD, 64])
  assert.deepEqual(at(5, 5), [NAV_HAZARD, 64], 'Hazard blocks have no collision shape and are classified by name')
  assert.equal(world.standableAt(0, 64, 0), true)
  assert.equal(world.standableAt(0, 63, 0), false)
  assert.equal(world.standableAt(40, 64, 0), null, 'Unknown space')
  // A missing section above the surface leaves the whole column unknown.
  column.sections.delete(19)
  assert.ok(world.navCells(column).every(c => c === null))
  // The Nether has no raster (its top is the bedrock ceiling).
  column.sections.set(19, { data: new Uint32Array(8192).fill(id('air')) })
  world.beginWorld('nether', true)
  await waitFor(() => world.coverage().ready)
  assert.ok(world.navCells(column).every(c => c === null))
})

const { MapArchive } = require('../dist/map-archive.js')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { createWebServer } = require('../dist/web.js')
const { once } = require('node:events')
const surface = (x = 0, z = 0) => ({ x, z, dimension: 0, cells: Array.from({ length: 256 }, () => ['minecraft:stone', 63, true]) })

async function server (t, withNav = true) {
  const root = await directory(t)
  const archive = new MapArchive(root, 'server', 'world')
  const nav = new NavArchive(root, 'server', 'world')
  archive.observe(surface()); await archive.flush()
  nav.observe(raster(), () => null); nav.link(0, node(1, 64, 1), node(2, 64, 1)); await nav.flush()
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw Error('unused') })
  const web = createWebServer(bot, archive, undefined, undefined, undefined, withNav ? nav : undefined)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1'); await once(web.server, 'listening')
  return { base: `http://127.0.0.1:${web.server.address().port}`, nav }
}

test('navigation tiles use fingerprints and conditional requests; the manifest carries them only on request', async t => {
  const { base, nav } = await server(t)
  const plain = await fetch(base + '/api/map/tiles?dimension=0&x=0&z=0&width=1&height=1').then(r => r.json())
  assert.equal(plain.tiles[0].nav, undefined, 'The block map does not pay for navigation fingerprints')
  const manifest = await fetch(base + '/api/map/tiles?dimension=0&x=0&z=0&width=1&height=1&nav=1').then(r => r.json())
  const url = base + '/api/nav/tile?dimension=0&x=0&z=0'
  const first = await fetch(url)
  const data = await first.json()
  assert.equal(data.hash, manifest.tiles[0].nav)
  assert.deepEqual(data.cells[0], [NAV_WALK, 64])
  assert.deepEqual(data.trail, [[1, 64, 1, [[1, 0, 0]]], [2, 64, 1, [[-1, 0, 0]]]])
  assert.equal(typeof data.observedAt, 'number')
  const unchanged = await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag') } })
  assert.equal(unchanged.status, 304)
  nav.link(0, node(2, 64, 1), node(3, 64, 1))
  assert.equal((await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag') } })).status, 200, 'A new trail edge changes the fingerprint')
  for (const query of ['dimension=3&x=0&z=0', 'dimension=0&x=0.5&z=0', 'dimension=0&x=&z=0']) {
    assert.equal((await fetch(base + '/api/nav/tile?' + query)).status, 400)
  }
  assert.match(await fetch(base).then(r => r.text()), /const navEnabled = true;/)
})

test('without a navigation archive the view is hidden and the endpoint is unavailable', async t => {
  const { base } = await server(t, false)
  assert.equal((await fetch(base + '/api/nav/tile?dimension=0&x=0&z=0')).status, 404)
  assert.match(await fetch(base).then(r => r.text()), /const navEnabled = false;/)
})

test('browser "Navigation" view loads navigation tiles, describes cells and reuses unchanged data', async t => {
  const vm = require('node:vm')
  const { base } = await server(t)
  const page = await fetch(base).then(r => r.text())
  const elements = new Map(); const frames = []; const requests = []
  let events; let now = 10000; let navPaints = 0; let strokes = 0
  const navHash = 'n1'
  function element (id) {
    const context = new Proxy({}, { get (target, key) {
      // The walkable colour (green 160) marks a navigation raster.
      if (key === 'createImageData') return (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) })
      if (key === 'putImageData') return image => { if (image.data.some((v, i) => i % 4 === 1 && v > 150 && image.data[i - 1] < 110)) navPaints++ }
      if (key === 'stroke') return () => { strokes++ }
      return target[key] || (() => {})
    } })
    return { style: {}, children: [], value: '', hidden: false, width: 0, height: 0, replaceChildren (...items) { this.children = items }, append (item) { this.children.push(item) },
      getContext: () => context, getBoundingClientRect: () => ({ left: 0, top: 0, width: 224, height: 224 }), setPointerCapture () {} }
  }
  const byId = id => { if (!elements.has(id)) elements.set(id, element(id)); return elements.get(id) }
  class Clock extends Date { static now () { return now } }
  const browser = vm.createContext({ document: { getElementById: byId, createElement: element, querySelector: () => element('query') }, AbortController, URLSearchParams, setTimeout, clearTimeout, Date: Clock,
    requestAnimationFrame: callback => { frames.push(callback); return frames.length },
    EventSource: class { constructor () { events = this } },
    fetch: async (url, options) => {
      requests.push(url)
      const query = new URL('http://local' + url).searchParams
      if (url.startsWith('/api/map/tiles?')) {
        const tiles = []
        for (let z = 0; z < Number(query.get('height')); z++) for (let x = 0; x < Number(query.get('width')); x++) {
          const tx = Number(query.get('x')) + x; const tz = Number(query.get('z')) + z
          tiles.push({ x: tx, z: tz, hash: 'm', empty: false, ...(query.get('nav') === '1' && tx === 0 && tz === 0 ? { nav: navHash } : {}) })
        }
        return { ok: true, json: async () => ({ session: 0, tiles }) }
      }
      if (url.startsWith('/api/map/tile?')) return { ok: true, json: async () => ({ ...surface(Number(query.get('x')), Number(query.get('z'))), live: Array(256).fill(false), hash: 'm', session: 0 }) }
      if (url.startsWith('/api/nav/tile?')) {
        if (options.headers['If-None-Match'] === '"' + navHash + '"') return { status: 304 }
        const cells = Array(256).fill(null); cells[0] = [NAV_WALK, 64]; cells[1] = [NAV_WATER, 63]
        return { ok: true, status: 200, json: async () => ({ dimension: 0, x: 0, z: 0, cells, trail: [[0, 64, 0, [[1, 0, 0]]]], hash: navHash, session: 0 }) }
      }
      return { ok: true, json: async () => ({ blockIds: [] }) }
    } })
  vm.runInContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], browser)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const state = { status: 'disconnected', position: null, dimension: null, coverage: { session: 0, ready: false }, worldRevision: 0 }
  const publish = async () => { events.onmessage({ data: JSON.stringify(state) }); await settle() }
  await publish()
  assert.equal(byId('world-view-nav').hidden, false)
  assert.ok(!requests.some(url => url.startsWith('/api/nav/tile?')), 'The block map does not load navigation tiles')
  byId('world-view').value = 'nav'; await byId('world-view').onchange(); await settle(); await settle()
  assert.equal(byId('legend-nav-walk').hidden, false)
  assert.equal(byId('legend-historic').hidden, true)
  const navRequests = () => requests.filter(url => url.startsWith('/api/nav/tile?')).length
  assert.equal(navRequests(), 1, 'Only tiles with navigation knowledge are fetched')
  assert.ok(requests.some(url => url.startsWith('/api/map/tiles?') && url.includes('nav=1')))
  assert.ok(navPaints > 0, 'Walkable cells are painted in the navigation colour')
  assert.ok(strokes > 0, 'The trail is drawn')
  // The initial view is 112 blocks wide, starting at X/Z -56, drawn on 224 screen pixels.
  const map = byId('map')
  const at = block => (block + 56 + .5) * 2
  map.onpointermove({ clientX: at(0), clientY: at(0) }); frames.shift()()
  assert.match(byId('map-info').textContent, /X: 0, Z: 0: Begehbar, Y: 64\./)
  map.onpointermove({ clientX: at(1), clientY: at(0) }); frames.shift()()
  assert.match(byId('map-info').textContent, /Wasser, Y: 63\./)
  const painted = navPaints; const count = navRequests()
  now += 6000; await publish(); await settle()
  assert.equal(navPaints, painted, 'Unchanged navigation tiles are not rasterized again')
  assert.equal(navRequests(), count, 'Unchanged fingerprints need no request')
  byId('world-view').value = 'map'; await byId('world-view').onchange(); await settle(); await settle()
  assert.equal(byId('legend-nav-walk').hidden, true)
  map.onpointermove({ clientX: at(2), clientY: at(0) }); frames.shift()()
  assert.match(byId('map-info').textContent, /minecraft:stone/, 'Back on the block map')
})
