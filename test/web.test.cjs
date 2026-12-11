const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { createWebServer } = require('../dist/web.js')

test('HTTP queues commands, validates requests, and streams state using SSE', async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('test factory') })
  const web = createWebServer(bot)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1')
  await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const page = await fetch(base).then(r => r.text())
  new (require('node:vm').Script)(page.match(/<script>([\s\S]*?)<\/script>/)[1])
  // The page is assembled from dist/ui with inline style and exactly one inline script.
  assert.equal(page.match(/<script>/g).length, 1)
  assert.match(page, /<style>[\s\S]*--sidebar[\s\S]*<\/style>/)
  assert.doesNotMatch(page, /<!-- ui:/)
  const version = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/ui/version.txt'), 'utf8').trim()
  assert.ok(page.includes(`title="Version">@${version}</small></h1>`))
  assert.match(page, /const archiveEnabled = false;/)
  assert.match(page, /id="sidebar"/)
  assert.match(page, /id="connection-toggle"/)
  assert.match(page, /list="block-ids"/)
  assert.match(page, /<datalist id="block-ids">/)
  assert.match(page, /<canvas id="map"/)
  assert.doesNotMatch(page, /id="measure-map"/)
  const measurementPage = await fetch(base + '/?measure=1').then(r => r.text())
  for (const script of measurementPage.matchAll(/<script>([\s\S]*?)<\/script>/g)) new (require('node:vm').Script)(script[1])
  assert.match(measurementPage, /id="measure-map"/)
  assert.match(measurementPage, /byId\('sidebar'\)\.append\(panel\)/, 'Measurement panel joins the sidebar, not the map overlay')
  const archived = createWebServer(bot, {})
  t.after(() => archived.close())
  archived.server.listen(0, '127.0.0.1')
  await once(archived.server, 'listening')
  assert.match(await fetch(`http://127.0.0.1:${archived.server.address().port}`).then(r => r.text()), /const archiveEnabled = true;/)
  const metrics = await fetch(base + '/api/map-performance').then(r => r.json())
  assert.ok(metrics.process.memory.rss > 0)
  assert.ok(metrics.process.cpu.user >= 0 && metrics.process.cpu.system >= 0)
  assert.ok(metrics.monotonicMs > 0)
  assert.ok(metrics.container.cpuUsageUsec === null || metrics.container.cpuUsageUsec >= 0)
  assert.equal((await fetch(base + '/api/map')).status, 409)
  assert.deepEqual(await fetch(base + '/api/block-ids').then(r => r.json()), { blockIds: [] })
  assert.equal((await fetch(base + '/api/status').then(r => r.json())).status, 'disconnected')
  assert.deepEqual(await fetch(base + '/api/chat').then(r => r.json()), { revision: 0, lines: [] })
  assert.deepEqual(await fetch(base + '/api/inventory').then(r => r.json()), { revision: 0, known: false, items: [], selected: 0, slots: Array(36).fill(null) })
  assert.equal((await fetch(base + '/api/blocks?block=stone')).status, 409)
  assert.equal((await fetch(base + '/api/blocks?block=%3Cbad%3E')).status, 400)
  assert.equal((await fetch(base + '/api/blocks?block=stone&limit=101')).status, 400)
  assert.equal((await fetch(base + '/api/connect', { method: 'POST' })).status, 415)
  assert.equal((await fetch(base + '/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://foreign.example' } })).status, 403)
  assert.equal((await fetch(base + '/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 400)
  assert.equal((await fetch(base + '/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' } })).status, 202)
  assert.equal(bot.state.status, 'disconnected')
  bot.step()
  assert.equal(bot.state.status, 'reconnecting')
  const abort = new AbortController()
  t.after(() => abort.abort())
  const events = await fetch(base + '/api/stream', { signal: abort.signal })
  assert.match(events.headers.get('content-type'), /text\/event-stream/)
  const reader = events.body.getReader()
  const data = new TextDecoder().decode((await reader.read()).value)
  assert.match(data, /"status":"reconnecting"/)
  assert.match(data, /"chatRevision":0/)
  await reader.cancel()
  assert.equal((await fetch(base + '/missing')).status, 404)
})

test('POST /api/farm validates the request, switches farming and the snapshot carries the farm status', async t => {
  const { EventEmitter } = require('node:events')
  let time = 1000
  const client = Object.assign(new EventEmitter(), { entityId: 10n, queue () {}, close () {} })
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => client, () => {}, () => time)
  const web = createWebServer(bot)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1')
  await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = (body, headers = { 'Content-Type': 'application/json' }) => fetch(base + '/api/farm', { method: 'POST', headers, body })
  assert.equal((await post('{"action":"on"}', {})).status, 415)
  assert.equal((await post('{"action":"on"}', { 'Content-Type': 'application/json', Origin: 'https://foreign.example' })).status, 403)
  assert.equal((await post('{"action":"maybe"}')).status, 400)
  assert.equal((await post('{"action":"on","place":5}')).status, 400)
  assert.equal((await post('[]')).status, 400)
  assert.equal((await post(JSON.stringify({ action: 'on', place: 'x'.repeat(300) }))).status, 413)
  assert.equal((await post('{"action":"on"}')).status, 409, 'Farming needs a spawned bot')
  assert.equal((await post(JSON.stringify({action:'settings', groups:{field:true}}))).status,400)
  const groups = {field:true,blocks:true,cane:false,cocoa:true,berries:false}
  const settings = await post(JSON.stringify({action:'settings',groups}))
  assert.equal(settings.status,202,'Selection can be saved while disconnected')
  assert.deepEqual((await settings.json()).farm.groups,groups)

  bot.enqueue('connect'); bot.step()
  client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0 })
  client.emit('spawn')
  // Without the place store a place id cannot be resolved.
  assert.equal((await post('{"action":"on","place":"0f0f0f0f-0000-0000-0000-000000000000"}')).status, 409)
  const on = await post('{"action":"on","place":null}')
  assert.equal(on.status, 202)
  assert.equal((await on.json()).farm.enabled, true)
  assert.deepEqual(bot.farm.status().anchor, { x: .5, z: .5, y: 71, label: 'Bot-Position' })
  assert.equal((await fetch(base + '/api/status').then(r => r.json())).status, 'spawned')
  const abort = new AbortController()
  t.after(() => abort.abort())
  const reader = (await fetch(base + '/api/stream', { signal: abort.signal })).body.getReader()
  const snapshot = JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /, ''))
  await reader.cancel()
  assert.equal(snapshot.farm.enabled, true)
  assert.equal(snapshot.farm.radius, 24)
  assert.deepEqual(snapshot.farm.groups, groups)
  const off = await post('{"action":"off"}')
  assert.equal(off.status, 202)
  assert.equal((await off.json()).farm.enabled, false)
})

test('lumberjack API validates saved wood switches, starts around the bot, publishes status and stops', async t => {
  const {EventEmitter} = require('node:events')
  const client = Object.assign(new EventEmitter(), {entityId:10n,queue () {},close () {}})
  const bot = new BotController(readConfig({BEDROCK_HOST:'localhost'}), () => client)
  const web = createWebServer(bot)
  t.after(() => {bot.stop();web.close()})
  web.server.listen(0,'127.0.0.1')
  await once(web.server,'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = (body, headers = {'Content-Type':'application/json'}) => fetch(base+'/api/lumberjack',{method:'POST',headers,body:JSON.stringify(body)})
  assert.equal((await post({action:'on'},{})).status,415)
  assert.equal((await post({action:'on'},{'Content-Type':'application/json',Origin:'https://foreign.example'})).status,403)
  for (const body of [null, [], {action:'once'}, {action:'settings',woods:{bamboo:'yes',birch:false, spruce:false}}, {action:'settings',woods:{bamboo:true}}, {action:'settings',woods:{bamboo:true,birch:false}}, {action:'settings',woods:{bamboo:true,birch:false,spruce:'yes'}}, {action:'settings',woods:{bamboo:true,birch:false, spruce:false,oak:false}}]) assert.equal((await post(body)).status,400)
  assert.equal((await post({action:'on'})).status,409)
  const selected = await post({action:'settings',woods:{bamboo:false,birch:true, spruce:true}})
  assert.equal(selected.status,202)
  assert.deepEqual((await selected.json()).lumberjack.woods,{bamboo:false,birch:true, spruce:true})
  bot.enqueue('connect');bot.step()
  client.emit('start_game',{player_position:{x:.5,y:72.62,z:.5},dimension:0})
  client.emit('spawn')
  assert.equal((await post({action:'on',place:'missing'})).status,409)
  bot.farm.start({x:.5,z:.5,label:'Farm'})
  const started = (await (await post({action:'on'})).json()).lumberjack
  assert.equal(started.enabled,true)
  assert.equal(started.radius,24)
  assert.deepEqual(started.anchor,{x:.5,z:.5,y:71,label:'Bot-Position'})
  assert.equal(bot.farm.status().enabled,false)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const reader = (await fetch(base+'/api/stream',{signal:abort.signal})).body.getReader()
  const state = JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /,''))
  await reader.cancel()
  assert.equal(state.lumberjack.enabled,true)
  assert.deepEqual(state.lumberjack.woods,{bamboo:false,birch:true, spruce:true})
  assert.equal((await (await post({action:'off'})).json()).lumberjack.enabled,false)
})

test('HTTP block search returns bounded nearest world coordinates from known data', { timeout: 10000 }, async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('unused') })
  const web = createWebServer(bot)
  t.after(() => { bot.stop(); web.close() })
  bot.state.beginWorld('overworld', true)
  bot.state.position = { x: -1, y: 0, z: -1 }
  bot.state.setCenter(bot.state.position)
  const end = Date.now() + 5000
  while (!bot.state.coverage().ready && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(bot.state.coverage().ready, true)
  bot.state.receiveColumn({ x: -1, z: -1, dimension: 0, cache_enabled: false })
  bot.state.requestSubchunks(() => {})
  bot.state.receiveSubchunks({ dimension: 0, cache_enabled: false, origin: { x: -1, y: 0, z: -1 }, entries: [{ dx: 0, dy: 0, dz: 0, result: 'success_all_air' }] })
  web.server.listen(0, '127.0.0.1')
  await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const idsResponse = await fetch(base + '/api/block-ids')
  assert.equal(idsResponse.status, 200)
  const { blockIds } = await idsResponse.json()
  const registry = require('prismarine-registry')('bedrock_' + bot.state.blockVersion)
  const expected = Object.keys(registry.blocksByName).map(name => 'minecraft:' + name).sort()
  assert.deepEqual(blockIds, expected)
  assert.ok(blockIds.includes('minecraft:diamond_ore'))
  assert.ok(blockIds.includes('minecraft:deepslate_diamond_ore'))
  const mapResponse = await fetch(base + '/api/map')
  assert.equal(mapResponse.status, 200)
  const map = await mapResponse.json()
  assert.equal(map.width, 144)
  assert.equal(map.cells.length, 144 * 144)
  assert.ok(map.cells.every(cell => cell === null), 'Air below unknown sections is not a surface')
  const response = await fetch(base + '/api/blocks?block=minecraft:air&limit=2')
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.hits.length, 2)
  assert.deepEqual(result.hits[0], { x: -1, y: 0, z: -1, distance: 0 })
  assert.equal(result.coverage.complete, false)
  assert.equal((await fetch(base + '/api/blocks?block=not_a_block')).status, 400)
  bot.state.clearChunks()
  assert.deepEqual(await fetch(base + '/api/block-ids').then(r => r.json()), { blockIds: [] })
  assert.equal((await fetch(base + '/api/map')).status, 409)
})

test('map markers select underground hits, survive map refresh and discard obsolete searches', async t => {
  const vm = require('node:vm')
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('unused') })
  const web = createWebServer(bot)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1')
  await once(web.server, 'listening')
  const page = await fetch(`http://127.0.0.1:${web.server.address().port}`).then(r => r.text())
  const elements = new Map()
  const rectangles = []
  const strokes = []; let points = []
  const context = new Proxy({}, { get (target,key) {
    if(key==='createImageData')return (width,height)=>({width,height,data:new Uint8ClampedArray(width*height*4)})
    if(key==='strokeRect')return (...args)=>rectangles.push({args,color:context.strokeStyle})
    if(key==='beginPath')return ()=>{points=[]}
    if(key==='moveTo'||key==='lineTo')return (...args)=>points.push(args)
    // A rounded corner records its waypoint (the curve's control point).
    if(key==='quadraticCurveTo')return (cx,cz)=>points.push([cx,cz])
    // Records the line width and dash pattern of the route.
    if(key==='stroke')return ()=>strokes.push({color:context.strokeStyle,width:context.lineWidth,dash:target.dash||[],points:points.map(p=>[...p])})
    if(key==='setLineDash')return dash=>{target.dash=dash}
    return target[key]||(()=>{})
  } })
  // Elements expose `style` for the DOM pins.
  const element = () => ({
    children: [], textContent: '', value: '', hidden: false, disabled: false, style: {},
    replaceChildren (...children) { this.children = children },
    append (...children) { this.children.push(...children) },
    setAttribute (key, value) { this[key] = value },
    focus () {},
    reportValidity: () => true,
    getContext: () => context,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 32, height: 32 })
  })
  const byId = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id) }
  const coverage = { session: 1, ready: true, knownSubchunks: 24, totalSubchunks: 1176, completeChunks: 1, expectedChunks: 49, radius: 4 }
  const map = { x: -16, z: -16, width: 32, height: 32, palette: ['minecraft:stone'], cells: Array(1024).fill(null), coverage }
  const state = { status: 'spawned', position: { x: 0, y: 70, z: 0 }, loadedChunks: 1, coverage }
  state.positionSource = 'predicted'
  state.navigation = { status: 'moving', target: { x: -2, z: 3 }, feetY: 68, remaining: 3, message: null,
    path:[{x:.5,y:68,z:.5},{x:-1.5,y:68,z:.5},{x:-1.5,y:68,z:3.5}] }
  let result = { blockId: 'minecraft:diamond_ore', hits: [
    { x: -1, y: 5, z: -1, distance: 65 }, { x: -1, y: -6, z: -1, distance: 76 }, { x: 4, y: 7, z: 5, distance: 64 }
  ], coverage, outcome: 'found' }
  let events, pendingSearch, pendingPreview
  let chat = { revision: 0, lines: [] }
  let inventory = { revision: 0, known: false, items: [] }
  const requests = []
  let now = 10000
  class Clock extends Date { static now () { return now } }
  const browser = vm.createContext({
    document: { getElementById: byId, createElement: element, createElementNS: element },
    Date: Clock, AbortController, URLSearchParams, setTimeout, clearTimeout,
    requestAnimationFrame: callback => { callback(); return null },
    EventSource: class { constructor () { events = this } },
    fetch: async (url, options) => {
      requests.push({ url, options })
      if (url.startsWith('/api/blocks?') && pendingSearch) return pendingSearch
      if (url === '/api/preview') {
        if(pendingPreview)return pendingPreview
        const target=JSON.parse(options.body)
        return {ok:true,json:async()=>({target,origin:{...state.position},session:state.coverage.session,revision:state.worldRevision??0,
          path:[{x:state.position.x,y:68,z:state.position.z},{x:target.x+.5,y:68,z:target.z+.5}]})}
      }
      if (url === '/api/farm' && JSON.parse(options.body).action === 'settings') return {ok:true,json:async()=>({farm:{...state.farm,groups:JSON.parse(options.body).groups}})}
      if (url === '/api/lumberjack') {
        const body = JSON.parse(options.body)
        return {ok:true,json:async()=>({lumberjack:{...state.lumberjack,...(body.action === 'settings' ? {woods:body.woods} : {enabled:body.action === 'on'})}})}
      }
      if (url === '/api/breeder') {
        const body=JSON.parse(options.body)
        if(body.action==='inspect')return {ok:true,json:async()=>({preview:{id:'pen-preview',anchor:{x:.5,y:68,z:.5,dimension:0},columns:[[0,0],[1,0]],animals:{...state.breeder.animals,cow:{...state.breeder.animals.cow,counted:4,protected:2}}}})}
        state.breeder={...state.breeder,...(body.action==='settings'?{animals:Object.fromEntries(Object.entries(body.animals).map(([species,value])=>[species,{...state.breeder.animals[species],...value}]))}:body.action==='on'?{enabled:true}:body.action==='off'?{enabled:false}:{anchor:{x:.5,y:68,z:.5,dimension:0}})}
        return {ok:true,json:async()=>({breeder:state.breeder})}
      }
      if (url === '/api/inventory' && options?.method === 'POST') {
        const body = JSON.parse(options.body)
        state.inventoryAction = {busy:true,action:body.action,item:body.item,requested:body.count,moved:0,activity:'Suche nahe Kisten …',lastSummary:''}
        return {ok:true,json:async()=>({inventoryAction:state.inventoryAction})}
      }
      if (url === '/api/item-ids') return {ok:true,json:async()=>({itemIds:['minecraft:dirt','minecraft:torch']})}
      const body = url === '/api/map' ? map : url === '/api/chat' ? chat : url === '/api/inventory' ? inventory : url === '/api/block-ids' ? { blockIds: ['minecraft:diamond_ore'] } : result
      return { ok: true, json: async () => body }
    }
  })
  vm.runInContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], browser)
  const publish = async () => { events.onmessage({ data: JSON.stringify(state) }); await new Promise(resolve => setImmediate(resolve)) }
  const submit = () => byId('search').onsubmit({ preventDefault () {} })
  await publish()
  assert.deepEqual(strokes.filter(s=>s.color==='#111111').at(-1).points,[[16,16],[16.5,16.5],[14.5,16.5],[14.5,19.5]],'Route projects actual world positions into the map')
  // 2 screen pixels at 1 pixel per block; active navigation is solid.
  assert.equal(strokes.filter(s=>s.color==='#111111').at(-1).width,2)
  // The dash array comes from the vm realm, so compare its length instead of its prototype.
  assert.equal(strokes.filter(s=>s.color==='#111111').at(-1).dash.length,0)
  const botPin = byId('map-pins').children.find(pin => pin.textContent === '🤖')
  assert.ok(botPin, 'The bot is a pin')
  assert.equal(botPin.style.left, '50%')
  assert.equal(botPin.style.top, '50%')
  // Other players get an animal chip chosen by name; hovering shows name, position and distance.
  state.players = [{ id: '20', name: 'Alex', x: 8, y: 65.62, z: 0 }]
  await publish()
  const playerPin = byId('map-pins').children.find(pin => pin.className.includes('pin-player'))
  assert.ok(playerPin, 'A nearby player is a pin')
  assert.notEqual(playerPin.textContent, '🤖')
  assert.equal(playerPin.style.left, '75%')
  assert.equal(playerPin.style.top, '50%')
  state.players = [{ id: '20', name: 'Alex', x: 8, y: 65.62, z: -8 }]
  await publish()
  assert.equal(byId('map-pins').children.find(pin => pin.className.includes('pin-player')).textContent, playerPin.textContent, 'A player keeps the same animal')
  byId('map').onpointermove({ clientX: 24, clientY: 8 })
  assert.equal(byId('map-pin-overlay').hidden, false)
  assert.equal(byId('map-pin-overlay').textContent, playerPin.textContent + ' Alex\nX: 8.0, Y: 65.6, Z: -8.0\n11 Blöcke vom Bot entfernt')
  // The player list shows everyone online: players in range by distance first, then the rest alphabetically.
  assert.equal(byId('players-heading').textContent, 'Spieler (0)')
  assert.equal(byId('player-empty').hidden, false)
  state.roster = [{ name: 'zoe', position: null }, { name: 'Alex', position: { x: 8, y: 65.62, z: -8 } }, { name: 'Bob', position: null }, { name: 'Cleo', position: { x: 3, y: 64, z: 4 } }]
  await publish()
  assert.equal(byId('players-heading').textContent, 'Spieler (4)')
  assert.equal(byId('player-empty').hidden, true)
  const playerRows = byId('player-list').children
  assert.deepEqual(playerRows.map(row => row.children[0].textContent.split(' ').slice(1).join(' ')), [
    'Cleo – 5 Blöcke entfernt', 'Alex – 11 Blöcke entfernt', 'Bob – nicht in Reichweite', 'zoe – nicht in Reichweite'
  ])
  assert.equal(playerRows[1].children[0].textContent.split(' ')[0], playerPin.textContent, 'The list uses the same animal as the map')
  assert.equal(playerRows[2].className, 'player-far')
  // A new chat revision refetches the read-only log: animal per player, whisper marker, the bot's replies, grey connection marks.
  assert.equal(byId('chat-empty').hidden, false)
  chat = { revision: 4, lines: [
    { at: 0, kind: 'event', name: '', text: 'Verbunden' },
    { at: 0, kind: 'chat', name: 'Alex', text: 'hi' },
    { at: 0, kind: 'whisper', name: 'Bea', text: 'psst' },
    { at: 0, kind: 'bot', name: 'Peter Bot', text: 'Hallo Alex!' }
  ] }
  state.chatRevision = 4
  await publish()
  const chatRows = byId('chat-log').children
  assert.deepEqual(chatRows.map(row => row.className), ['chat-line chat-event', 'chat-line chat-chat', 'chat-line chat-whisper', 'chat-line chat-bot'])
  assert.match(chatRows[0].textContent, / · Verbunden$/)
  assert.equal(chatRows[1].children[1].textContent, playerPin.textContent + ' Alex: ')
  assert.equal(chatRows[1].children[2].textContent, 'hi')
  assert.match(chatRows[2].children[1].textContent, / Bea flüstert: $/)
  assert.equal(chatRows[3].children[1].textContent, '🤖 Peter Bot: ')
  assert.equal(byId('chat-empty').hidden, true)
  const chatFetches = requests.filter(request => request.url === '/api/chat').length
  await publish()
  assert.equal(requests.filter(request => request.url === '/api/chat').length, chatFetches, 'An unchanged revision does not refetch')
  // A new inventory revision refetches the item totals and their actions.
  assert.equal(byId('inventory-empty').textContent, 'Inventar unbekannt (nicht verbunden).')
  inventory = { revision: 3, known: true, items: [{ name: 'minecraft:dirt', count: 12 }, { name: 'minecraft:torch', count: 3 }] }
  state.inventoryRevision = 3
  await publish()
  assert.equal(byId('inventory-heading').textContent, 'Inventar (15)')
  assert.deepEqual(byId('inventory-list').children.map(row => row.children[0].textContent), ['dirt ×12', 'torch ×3'])
  assert.equal(byId('inventory-empty').hidden, true)
  assert.deepEqual(byId('item-ids').children.map(option => option.value), ['minecraft:dirt','minecraft:torch'])
  const dirtRow = byId('inventory-list').children[0]
  assert.deepEqual(dirtRow.children.slice(1).map(button => button.textContent), ['Weglegen','Abwerfen'])
  dirtRow.children[1].onclick()
  assert.equal(byId('inventory-action').hidden,false)
  assert.equal(byId('inventory-item').value,'minecraft:dirt')
  assert.equal(byId('inventory-item').readOnly,true)
  assert.equal(byId('inventory-count').value,'1')
  await byId('inventory-action').onsubmit({preventDefault(){}})
  assert.deepEqual(JSON.parse(requests.filter(r=>r.url==='/api/inventory'&&r.options.method==='POST').at(-1).options.body),{action:'put',item:'minecraft:dirt',count:1})
  assert.equal(dirtRow.children[1].disabled,true)
  assert.equal(byId('inventory-get').disabled,true)
  assert.match(byId('inventory-status').textContent,/Suche nahe Kisten/)
  state.inventoryAction = {...state.inventoryAction,busy:false,moved:1,lastSummary:'1 dirt abgelegt.'}
  await publish()
  assert.match(byId('inventory-status').textContent,/1 dirt abgelegt/)
  byId('inventory-get').onclick()
  assert.equal(byId('inventory-item').readOnly,false)
  byId('inventory-item').value='minecraft:torch'
  byId('inventory-all').checked=true
  byId('inventory-all').onchange()
  assert.equal(byId('inventory-count').disabled,true)
  await byId('inventory-action').onsubmit({preventDefault(){}})
  assert.deepEqual(JSON.parse(requests.filter(r=>r.url==='/api/inventory'&&r.options.method==='POST').at(-1).options.body),{action:'get',item:'minecraft:torch',count:null})
  await byId('inventory-stop').onclick()
  assert.match(byId('inventory-status').textContent,/Stopp eingereiht/)
  state.inventoryAction = {...state.inventoryAction,busy:false,lastSummary:'Abgebrochen.'}
  await publish()
  assert.equal(byId('inventory-status').textContent,'Abgebrochen.')
  dirtRow.children[2].onclick()
  assert.equal(byId('inventory-action-label').textContent,'Abwerfen')
  assert.equal(byId('inventory-count').value,'1')
  assert.equal(byId('inventory-all').checked,false)
  byId('inventory-cancel').onclick()
  assert.equal(byId('inventory-action').hidden,true)

  // The farm panel mirrors the farming status; the switch posts on (with the chosen anchor) or off.
  state.farm = { enabled: true, once: false, anchor: { x: 0, z: 0, label: 'Bot-Position' }, radius: 24, activity: 'Erntet', pausedUntil: null, lastSummary: '2 Weizen geerntet, 2 neu gepflanzt.' }
  await publish()
  assert.equal(byId('farm-toggle').textContent, 'Farming beenden')
  assert.equal(byId('farm-status').textContent, 'Erntet – Anker: Bot-Position, Radius 24. Zuletzt: 2 Weizen geerntet, 2 neu gepflanzt.')
  assert.equal(byId('farm-anchor').disabled, true)
  assert.equal(byId('farm-field').checked,true)
  assert.equal(byId('farm-blocks').checked,false)
  state.farm.groups = {field:true,blocks:true,cane:false,cocoa:false,berries:false}
  await publish()
  assert.equal(byId('farm-blocks').checked,true,'SSE synchronizes shared group settings')
  byId('farm-cocoa').checked = true
  await byId('farm-cocoa').onchange({target:byId('farm-cocoa')})
  assert.deepEqual(JSON.parse(requests.at(-1).options.body),{action:'settings',groups:{...state.farm.groups,cocoa:true}})
  await publish()

  await byId('farm-toggle').onclick()
  assert.equal(requests.at(-1).url, '/api/farm')
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: 'off' })
  state.farm = { ...state.farm, enabled: false, anchor: null }
  await publish()
  assert.equal(byId('farm-toggle').textContent, 'Farming starten')
  assert.equal(byId('farm-status').textContent, 'Farming ist aus. Zuletzt: 2 Weizen geerntet, 2 neu gepflanzt.')
  assert.equal(byId('farm-anchor').disabled, false)
  await byId('farm-toggle').onclick()
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: 'on', place: null })
  delete state.farm

  state.lumberjack = {enabled:true,anchor:{x:0,z:0,label:'Bambus'},radius:24,activity:'Erntet',woods:{bamboo:true,birch:false, spruce:false}};
  events.onmessage({data:JSON.stringify(state)})
  assert.equal(byId('lumberjack-toggle').textContent,'Holzfäller beenden')
  assert.equal(byId('lumberjack-bamboo').checked,true)
  assert.equal(byId('lumberjack-birch').checked,false)
  assert.equal(byId('lumberjack-birch').disabled,false)
  assert.equal(byId('lumberjack-spruce').checked,false)
  assert.equal(byId('lumberjack-spruce').disabled,false)
  assert.equal(byId('lumberjack-anchor').disabled,true)
  byId('lumberjack-bamboo').checked = false
  await byId('lumberjack-bamboo').onchange({target:byId('lumberjack-bamboo')})
  assert.deepEqual(JSON.parse(requests.at(-1).options.body),{action:'settings',woods:{bamboo:false,birch:false, spruce:false}})
  byId('lumberjack-birch').checked = true
  await byId('lumberjack-birch').onchange({target:byId('lumberjack-birch')})
  assert.deepEqual(JSON.parse(requests.at(-1).options.body),{action:'settings',woods:{bamboo:false,birch:true, spruce:false}})
  byId('lumberjack-spruce').checked = true
  await byId('lumberjack-spruce').onchange({target:byId('lumberjack-spruce')})
  assert.deepEqual(JSON.parse(requests.at(-1).options.body),{action:'settings',woods:{bamboo:false,birch:true,spruce:true}})
  await byId('lumberjack-toggle').onclick()
  assert.deepEqual(JSON.parse(requests.at(-1).options.body),{action:'off'})
  byId('lumberjack-anchor').value = 'bamboo-place'
  await byId('lumberjack-toggle').onclick()
  assert.deepEqual(JSON.parse(requests.at(-1).options.body),{action:'on',place:'bamboo-place'})
  delete state.lumberjack
  state.roster = []
  state.players = []
  await publish()
  assert.equal(byId('player-empty').textContent, 'Keine anderen Spieler online.')
  assert.ok(!byId('map-pins').children.some(pin => pin.className.includes('pin-player')), 'A player out of range disappears')
  assert.equal(byId('map-pin-overlay').hidden, true, 'Its overlay disappears with it')
  state.position={x:-.5,y:69.62,z:.5}
  state.navigation.path=state.navigation.path.slice(1);state.navigation.remaining=2
  await publish()
  assert.deepEqual(strokes.filter(s=>s.color==='#111111').at(-1).points,[[15.5,16.5],[14.5,16.5],[14.5,19.5]],'Status updates move the origin and remove completed waypoints')
  for(const status of ['planning','stopped','arrived','error']){
    state.navigation.status=status;strokes.length=0;await publish()
    assert.ok(!strokes.some(s=>s.color==='#111111'),'No obsolete route for '+status)
  }
  state.navigation.status='moving';await publish()
  strokes.length=0;events.onerror()
  assert.ok(!strokes.some(s=>s.color==='#111111'),'Connection loss hides a potentially stale route')
  await publish()
  // One toggle sends the command that matches the connection state.
  assert.equal(byId('connection-toggle').textContent, 'Trennen')
  assert.equal(byId('status').textContent, 'Verbunden')
  await byId('connection-toggle').onclick()
  assert.equal(requests.at(-1).url, '/api/disconnect')
  state.status = 'disconnected'; await publish()
  assert.equal(byId('connection-toggle').textContent, 'Verbinden')
  await byId('connection-toggle').onclick()
  assert.equal(requests.at(-1).url, '/api/connect')
  state.status = 'spawned'; await publish()
  assert.match(byId('position').textContent, /Client-Prognose/)
  assert.match(byId('nav-status').textContent, /Unterwegs.*X: -2, Z: 3/)
  assert.equal(byId('nav-start').disabled, true)
  byId('target-x').value = '-2'; byId('target-z').value = '3'
  await byId('navigate').onsubmit({ preventDefault () {} })
  const navigationRequest = requests.find(r => r.url === '/api/navigate')
  assert.deepEqual(JSON.parse(navigationRequest.options.body), { x: -2, z: 3 })
  await byId('nav-stop').onclick()
  assert.ok(requests.some(r => r.url === '/api/stop_navigation' && r.options.method === 'POST'))
  byId('block').value = 'diamond_ore'; byId('limit').value = '3'
  await submit()
  assert.match(byId('map-hit-info').textContent, /3 Treffer/)
  assert.equal(byId('hits').children.length, 3)
  // The hit list sets the target without starting movement.
  const navigateRequests = requests.filter(r => r.url === '/api/navigate').length
  byId('hits').children[2].children[4].children[0].onclick()
  assert.equal(byId('target-x').value, '4')
  assert.equal(byId('target-z').value, '5')
  assert.match(byId('nav-feedback').textContent, /Ziel gewählt.*X: 4, Z: 5/)
  assert.match(byId('map-hit-info').textContent, /X: 4, Y: 7, Z: 5/)
  assert.equal(requests.filter(r => r.url === '/api/navigate').length, navigateRequests, 'Choosing a hit must not start movement')
  const canvas = byId('map')
  const navigationCount = () => requests.filter(r => r.url === '/api/navigate').length
  const beforeClick = navigationCount()
  canvas.onclick({ clientX: 15.5, clientY: 15.5 })
  assert.equal(byId('target-x').value, '-1')
  assert.equal(byId('target-z').value, '-1')
  assert.equal(navigationCount(), beforeClick, 'Selecting a target must not start movement')
  assert.match(byId('nav-feedback').textContent, /Ziel gewählt.*X: -1, Z: -1/)
  const targetPin = byId('map-pins').children.find(pin => pin.textContent === '📌')
  assert.ok(targetPin, 'Chosen target has a pin')
  assert.equal(targetPin.style.left, (15.5 / 32 * 100) + '%')
  assert.equal(targetPin.style.top, (15.5 / 32 * 100) + '%')
  assert.match(byId('map-hit-info').textContent, /minecraft:diamond_ore – X: -1, Y: 5, Z: -1/)
  const choices = byId('map-hit-options').children
  assert.equal(choices.length, 2, 'Both vertical hits at one X/Z remain selectable')
  choices[1].onclick()
  assert.match(byId('map-hit-info').textContent, /Y: -6/)
  const hitPins = () => byId('map-pins').children.filter(pin => pin.textContent === '⛏️')
  assert.equal(hitPins().length, 2, 'One hit pin per X/Z column')
  const columnPin = hitPins().find(pin => pin.style.left === (15.5 / 32 * 100) + '%')
  assert.equal(columnPin.style.top, (15.5 / 32 * 100) + '%', 'Hit pin uses world X/Z at the centre of the cell')
  assert.equal(columnPin.className, 'pin pin-center pin-hit selected')
  assert.equal(hitPins().filter(pin => pin.className.includes('selected')).length, 1)
  canvas.onpointermove({ clientX: 15.5, clientY: 15.5 })
  assert.match(byId('map-pin-overlay').textContent, /^⛏️ minecraft:diamond_ore \(2 Treffer\)\nX: -1, Z: -1\nY: -6, 5\n1 Blöcke vom Bot entfernt\n/)
  now += 6000
  await publish()
  assert.match(byId('map-hit-info').textContent, /Y: -6/, 'Map polling preserves the selection')
  assert.equal(byId('target-x').value, '-1', 'Map polling preserves the pending navigation target')
  canvas.onpointermove({ clientX: 20.5, clientY: 21.5 })
  canvas.onkeydown({ key: 'Enter', preventDefault () {} })
  assert.equal(byId('target-x').value, '4')
  assert.equal(byId('target-z').value, '5')
  assert.equal(navigationCount(), beforeClick)
  canvas.onkeydown({ key: ' ', preventDefault () {} })
  assert.equal(byId('target-z').value, '5')
  assert.match(byId('map-hit-info').textContent, /X: 4, Y: 7, Z: 5/)
  canvas.onclick({ clientX: 0, clientY: 0 })
  assert.equal(byId('target-x').value, '-16')
  assert.equal(byId('target-z').value, '-16', 'Unknown map cells can be selected; navigation validates their safety')
  assert.match(byId('map-hit-info').textContent, /Kein Suchtreffer/)
  canvas.getBoundingClientRect = () => ({ left: 100, top: 200, width: 320, height: 320 })
  canvas.onclick({ clientX: 255, clientY: 355 })
  assert.equal(byId('target-x').value, '-1', 'Scaled map with an offset resolves negative world coordinates')
  assert.equal(byId('target-z').value, '-1')
  canvas.onclick({ clientX: 420, clientY: 520 })
  assert.equal(byId('target-x').value, '-1', 'Outside clicks do not select a cell beyond the map')
  assert.equal(navigationCount(), beforeClick)
  state.navigation.status = 'idle'
  await publish()
  assert.equal(byId('nav-start').disabled, false)
  const beforePreview=JSON.stringify(state.position)
  await new Promise(resolve=>setTimeout(resolve,300))
  assert.match(byId('preview-status').textContent,/Wegvorschau: 2 Wegpunkte/)
  assert.equal(JSON.stringify(state.position),beforePreview)
  assert.equal(navigationCount(),beforeClick,'A completed preview still does not submit navigation')
  assert.deepEqual(strokes.filter(s=>s.color==='#111111').at(-1).points.at(-1),[15.5,15.5])
  const mapCount=()=>requests.filter(r=>r.url==='/api/map').length
  const beforeMap=mapCount()
  state.navigation.status='arrived';await publish()
  assert.ok(mapCount()>beforeMap,'Arrival refreshes the map immediately, even inside the five-second interval')
  const afterArrival=mapCount()
  state.coverage={...state.coverage,knownSubchunks:25};await publish()
  assert.ok(mapCount()>afterArrival,'New chunk data refreshes the map without waiting five seconds')
  let finishPreview
  pendingPreview=new Promise(resolve=>{finishPreview=resolve})
  byId('target-x').value='-2';byId('target-x').oninput()
  await new Promise(resolve=>setTimeout(resolve,300))
  pendingPreview=null
  byId('target-x').value='-3';byId('target-x').oninput()
  await new Promise(resolve=>setTimeout(resolve,300))
  finishPreview({ok:true,json:async()=>({session:1,origin:{...state.position},path:[{x:999,y:0,z:999}]})})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(strokes.filter(s=>s.color==='#111111').at(-1).points.at(-1),[13.5,15.5],'Late preview cannot overwrite the latest target')
  byId('target-x').value='-1';byId('target-x').oninput()
  await byId('navigate').onsubmit({ preventDefault () {} })
  assert.deepEqual(JSON.parse(requests.filter(r => r.url === '/api/navigate').at(-1).options.body), { x: -1, z: -1 })
  assert.equal(byId('preview-status').textContent,'','Starting navigation removes the obsolete preview caption')
  assert.equal(byId('search-reset').disabled, false, 'A finished search can be reset')
  byId('search-reset').onclick()
  assert.equal(byId('hits').children.length, 0)
  assert.equal(hitPins().length, 0, 'Reset removes the hit pins')
  assert.equal(byId('result').textContent, '')
  assert.equal(byId('search-reset').disabled, true)
  assert.equal(byId('target-x').value, '-1', 'Reset keeps the navigation target')
  assert.equal(byId('block').value, 'diamond_ore', 'Reset keeps the search input')
  result = { ...result, hits: [], outcome: 'unknown' }
  await submit()
  assert.equal(byId('map-hit-options').children.length, 0)
  assert.equal(byId('hits').children.length, 0)
  pendingSearch = new Promise(() => {})
  void submit()
  assert.equal(byId('find').disabled, true)
  assert.equal(byId('search-reset').disabled, false, 'A running search can be cancelled')
  byId('search-reset').onclick()
  assert.equal(byId('find').disabled, false)
  assert.equal(byId('search-reset').disabled, true)
  // Item tab uses live entities without a block scan or movement request.
  state.items = [
    {id:'drop1', name:'minecraft:wheat', count:3, x:2.5, y:76.2, z:1.5},
    {id:'drop2', name:'minecraft:dirt', count:64, x:5.5, y:71.2, z:1.5}
  ]
  state.collector = { enabled:true, item:'wheat', anchor:{x:.5,z:.5,label:'Basis'}, radius:24, activity:'Wartet auf Drops', pausedUntil:null, lastSummary:'Collector-Runde: 3 wheat gesammelt.' }
  await publish()
  assert.match(byId('collector-status').textContent, /Basis.*wheat/ )
  assert.match(byId('collector-status').textContent, /Zuletzt: Collector-Runde: 3 wheat gesammelt\./)
  state.breeder={enabled:false,animals:Object.fromEntries(['cow','chicken','pig','sheep'].map(species=>[species,{enabled:species==='cow',minimum:4,counted:0,babies:0,protected:0}])),anchor:null,activity:'Aus',lastSummary:null}
  await publish()
  assert.equal(byId('breeder-toggle').disabled,true)
  const navBeforeBreeder=requests.filter(r=>r.url==='/api/navigate').length
  await byId('breeder-inspect').onclick()
  assert.equal(byId('breeder-preview').hidden,false)
  assert.match(byId('breeder-preview-text').textContent,/6 Kühe, davon 4 ungeschützt/)
  assert.equal(byId('breeder-footprint').children.length,3)
  await byId('breeder-confirm').onclick()
  assert.equal(byId('breeder-preview').hidden,true)
  assert.equal(byId('breeder-cows').disabled,false)
  byId('breeder-minimum').value='6'
  await byId('breeder-minimum').onchange({target:byId('breeder-minimum')})
  assert.equal(state.breeder.animals.cow.minimum,6)
  byId('breeder-cows').checked=true
  await byId('breeder-cows').onchange({target:byId('breeder-cows')})
  assert.equal(state.breeder.enabled,false,'species switches select animals without starting the job')
  for(const id of ['chickens','pigs','sheep']){
    byId('breeder-'+id).checked=true
    await byId('breeder-'+id).onchange()
    byId('breeder-'+id+'-minimum').value='8'
    await byId('breeder-'+id+'-minimum').onchange()
  }
  for(const species of ['chicken','pig','sheep']){
    assert.equal(state.breeder.animals[species].enabled,true)
    assert.equal(state.breeder.animals[species].minimum,8)
  }
  await byId('breeder-toggle').onclick()
  assert.equal(state.breeder.enabled,true)
  await byId('breeder-toggle').onclick()
  assert.equal(state.breeder.enabled,false)
  assert.equal(state.breeder.animals.chicken.enabled,true,'stopping preserves species selection')
  assert.equal(requests.filter(r=>r.url==='/api/navigate').length,navBeforeBreeder,'enclosure preview never sends navigation')
  const navBeforeItems = requests.filter(r => r.url === '/api/navigate').length
  byId('items-tab').onclick()
  assert.equal(byId('blocks-panel').hidden, true)
  assert.equal(byId('items-panel').hidden, false)
  const itemPins = () => byId('map-pins').children.filter(pin => pin.textContent === '📦')
  assert.equal(itemPins().length, 2)
  assert.ok(byId('item-hits').children.some(row => /wheat ×3.*Y: 76.2/.test(row.children[0].textContent)))
  byId('item-filter').value = 'minecraft:wheat'; byId('item-filter').oninput()
  assert.equal(byId('item-hits').children.length, 1)
  assert.equal(itemPins().length, 1)
  itemPins()[0].onclick()
  assert.equal(byId('target-x').value, '2')
  assert.equal(byId('target-z').value, '1')
  assert.equal(requests.filter(r => r.url === '/api/navigate').length, navBeforeItems, 'Selecting a drop never starts movement')
  state.items[0].x = 3.5; await publish()
  assert.equal(itemPins()[0].style.left, '60.9375%')
  state.items = []; await publish()
  assert.equal(byId('item-hits').children.length, 0)
  assert.equal(itemPins().length, 0, 'Removed drops disappear on the next SSE snapshot')
  byId('blocks-tab').onclick()
  let finish
  pendingSearch = new Promise(resolve => { finish = resolve })
  const obsolete = submit()
  state.coverage = { ...coverage, session: 2, ready: false }
  state.position = null
  await publish()
  finish({ ok: true, json: async () => ({ ...result, hits: [{ x: 0, y: 0, z: 0 }] }) })
  await obsolete
  assert.equal(byId('hits').children.length, 0, 'Late response cannot restore hits from an old session')
  assert.equal(byId('find').disabled, false)
  assert.equal(canvas.hidden, true)
  assert.ok(!strokes.slice(-1).some(s=>s.color==='#111111'))
})

test('navigation API bounds JSON and accepts X/Z only; start and stop use the tick queue', async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('unused') })
  const web = createWebServer(bot)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1'); await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = body => fetch(base + '/api/navigate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
  const previewPost=body=>fetch(base+'/api/preview',{method:'POST',headers:{'Content-Type':'application/json'},body})
  assert.equal((await previewPost('{"x":0,"z":0}')).status,409)
  for(const body of ['bad','{"x":1.5,"z":0}','{"x":0,"z":0,"y":70}'])assert.equal((await previewPost(body)).status,400)
  assert.equal((await previewPost(' '.repeat(129))).status,413)
  assert.equal((await post('{"x":0,"z":0}')).status, 409)
  for (const body of ['bad', 'null', '[]', '{"x":0.5,"z":0}', '{"x":0,"z":0,"y":70}', '{"x":"1","z":0}', '{"x":30000001,"z":0}', '{}']) assert.equal((await post(body)).status, 400)
  assert.equal((await post(' '.repeat(129))).status, 413)
  bot.state.status = 'spawned'
  assert.equal((await post('{"x":-3,"z":2}')).status, 202)
  assert.equal(bot.state.navigation.status, 'idle')
  bot.step()
  assert.equal(bot.state.navigation.status, 'error', 'Missing world data must fail rather than move')
  assert.deepEqual(bot.state.navigation.target, { x: -3, z: 2 })
  assert.equal((await post('{"x":5,"z":5}')).status, 202)
  assert.equal((await fetch(base + '/api/stop_navigation', { method: 'POST', headers: { 'Content-Type': 'application/json' } })).status, 202)
  bot.step()
  assert.deepEqual(bot.state.navigation.target, { x: -3, z: 2 }, 'Stop discards the pending start')
})


test('collector HTTP validates filters, resolves anchors and publishes live items and job status', async t => {
  const { EventEmitter } = require('node:events')
  const client = Object.assign(new EventEmitter(), { entityId: 10n, queue () {}, close () {} })
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => client)
  const places = { revision:0, list:async dimension => ({pois:dimension === 0 ? [{id:'base',name:'Basis',x:4,z:2}] : [],history:[]}) }
  const web = createWebServer(bot, undefined, places)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1'); await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = (body, headers = {'Content-Type':'application/json'}) => fetch(base + '/api/collector', {method:'POST',headers,body:JSON.stringify(body)})
  assert.equal((await post({action:'on'}, {})).status, 415)
  assert.equal((await post({action:'on'}, {'Content-Type':'application/json',Origin:'https://foreign.example'})).status, 403)
  for (const body of [{action:'wrong'},{action:'on',item:2},{action:'on',item:'<bad>'},{action:'on',place:3}]) assert.equal((await post(body)).status, 400)
  assert.equal((await post({action:'on',item:'x'.repeat(300)})).status, 413)
  assert.equal((await post({action:'on'})).status, 409)
  bot.enqueue('connect'); bot.step()
  client.emit('start_game', { player_position:{x:.5,y:72.62,z:.5},dimension:0 })
  client.emit('spawn')
  assert.equal((await post({action:'on',place:'missing'})).status, 404)
  const response = await post({action:'on',place:'base',item:'minecraft:wheat'})
  assert.equal(response.status, 202)
  const status = (await response.json()).collector
  assert.equal(status.item, 'wheat')
  assert.deepEqual(status.anchor, {x:4.5,z:2.5,label:'Basis'})
  client.emit('item_registry', {itemstates:[{name:'minecraft:wheat',runtime_id:1}]})
  client.emit('add_item_entity', {runtime_entity_id:50n,entity_id_self:51n,item:{network_id:1,count:3},position:{x:1.5,y:71.2,z:.5}})
  const snapshot = await fetch(base + '/api/status').then(r => r.json())
  assert.equal(snapshot.collector.enabled, true)
  assert.deepEqual(snapshot.items, [{id:'50',name:'minecraft:wheat',count:3,x:1.5,y:71.2,z:.5}])
  const abort = new AbortController(); t.after(() => abort.abort())
  const events = await fetch(base + '/api/stream', {signal:abort.signal})
  const reader = events.body.getReader()
  const event = new TextDecoder().decode((await reader.read()).value)
  assert.match(event, /"collector":\{"enabled":true/)
  assert.match(event, /"items":\[\{"id":"50"/)
  await reader.cancel()
  bot.farm.start({x:.5,z:.5,label:'Feld'})
  assert.equal(bot.collector.status().enabled, false)
  await post({action:'on'})
  assert.equal(bot.farm.status().enabled, false)
  assert.equal((await post({action:'off'})).status, 202)
  assert.equal(bot.collector.status().enabled, false)
})


test('inventory HTTP validates actions, exposes server item IDs and rejects overlapping requests', async t => {
  const bot = new BotController(readConfig({BEDROCK_HOST:'localhost',CHAT_COMMANDS:'off'}),()=>{throw new Error('unused')})
  const web = createWebServer(bot)
  t.after(()=>{bot.stop();web.close()})
  web.server.listen(0,'127.0.0.1'); await once(web.server,'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = (body,headers={})=>fetch(base+'/api/inventory',{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)})
  const action = {action:'get',item:'minecraft:dirt',count:1}
  assert.equal((await post(action)).status,409)
  for (const body of [null,[],{}, {...action,action:'give'}, {...action,count:0}, {...action,count:2305}, {...action,count:1.5}, {...action,count:'1'}, {...action,item:'all'}, {...action,item:'dirt 1'}, {...action,extra:true}]) {
    assert.equal((await post(body)).status,400)
  }
  assert.equal((await post(action,{'Origin':'https://foreign.example'})).status,403)
  assert.equal((await post(action,{'Content-Type':'text/plain'})).status,415)
  assert.equal((await post({...action,item:'x'.repeat(300)})).status,413)
  bot.state.inventory.setRegistry([{name:'minecraft:torch',runtime_id:50},{name:'minecraft:dirt',runtime_id:3}])
  assert.deepEqual(await fetch(base+'/api/item-ids').then(r=>r.json()),{itemIds:['minecraft:dirt','minecraft:torch']})
  bot.state.status='spawned'; bot.state.position={x:.5,y:72.62,z:.5}; bot.state.inventory.setContent([])
  let resolveSearch
  bot.state.searchBlocks = ()=>new Promise(resolve=>{resolveSearch=resolve})
  const accepted = await post(action)
  assert.equal(accepted.status,202)
  assert.equal((await accepted.json()).inventoryAction.busy,true)
  assert.equal((await post(action)).status,409)
  const status = await fetch(base+'/api/status').then(r=>r.json())
  assert.equal(status.inventoryAction.action,'get')
  await fetch(base+'/api/stop_navigation',{method:'POST',headers:{'Content-Type':'application/json'}})
  bot.step()
  assert.equal(bot.inventoryActions.status().busy,false)
  resolveSearch({hits:[{x:1,y:71,z:0}],outcome:'found'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(bot.chestBusy,false,'A stopped search cannot open a chest later')
  bot.state.resetWorld()
  assert.deepEqual(await fetch(base+'/api/item-ids').then(r=>r.json()),{itemIds:[]})
})


test('cook HTTP validates requests, resolves anchors, excludes other jobs and exposes SSE status', async t => {
  const { EventEmitter } = require('node:events')
  const client = Object.assign(new EventEmitter(), { entityId:10n, queue () {}, close () {} })
  const bot = new BotController(readConfig({ BEDROCK_HOST:'localhost' }), () => client)
  const places = {revision:0,list:async () => ({pois:[{id:'base',name:'Basis',x:4,z:2}],history:[]})}
  const web = createWebServer(bot, undefined, places)
  t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1'); await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  const post = (body, headers = {'Content-Type':'application/json'}) => fetch(base + '/api/cook', {method:'POST',headers,body:JSON.stringify(body)})
  assert.equal((await post({action:'on'}, {})).status, 415)
  assert.equal((await post({action:'on'}, {'Content-Type':'application/json',Origin:'https://foreign.example'})).status, 403)
  for (const body of [null, [], {action:'settings'}, {action:'maybe'}, {action:'on',place:3}]) assert.equal((await post(body)).status, 400)
  assert.equal((await post({action:'on',place:'x'.repeat(300)})).status, 413)
  assert.equal((await post({action:'on'})).status, 409)
  bot.enqueue('connect'); bot.step()
  client.emit('start_game', {player_position:{x:.5,y:72.62,z:.5},dimension:0}); client.emit('spawn')
  bot.collector.start({x:.5,z:.5,label:'Basis'})
  assert.equal((await post({action:'on',place:'missing'})).status, 404)
  const response = await post({action:'on',place:'base'})
  assert.equal(response.status, 202)
  assert.deepEqual((await response.json()).cook.anchor, {x:4.5,z:2.5,label:'Basis'})
  assert.equal(bot.collector.status().enabled, false)
  assert.equal((await fetch(base + '/api/status').then(r => r.json())).cook.enabled, true)
  const events = await fetch(base + '/api/stream')
  const reader = events.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /"cook":\{"enabled":true/)
  await reader.cancel()
  assert.equal((await post({action:'off'})).status, 202)
  assert.equal(bot.cook.status().enabled, false)
})


test('breeder HTTP validates and exposes independent animal settings',async t=>{
  const bot=new BotController(readConfig({BEDROCK_HOST:'localhost'}),()=>{throw new Error('test factory')})
  const web=createWebServer(bot);t.after(()=>{bot.stop();web.close()})
  web.server.listen(0,'127.0.0.1');await once(web.server,'listening')
  const post=body=>fetch(`http://127.0.0.1:${web.server.address().port}/api/breeder`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const animals={cow:{enabled:false,minimum:4},chicken:{enabled:true,minimum:2},pig:{enabled:true,minimum:6},sheep:{enabled:false,minimum:8}}
  const response=await post({action:'settings',animals});assert.equal(response.status,202)
  const status=(await response.json()).breeder
  assert.equal(status.animals.chicken.minimum,2);assert.equal(status.animals.pig.enabled,true);assert.equal(status.enabled,false)
  for(const body of [{action:'settings',animals:{}},{action:'settings',animals:{...animals,pig:{enabled:true,minimum:1}}},{action:'settings',animals,extra:true},{action:'on',animals},{action:'settings'}]){
    assert.equal((await post(body)).status,400)
  }
  assert.equal(bot.breeder.status().animals.pig.minimum,6)
})

test('serves the new UI from dist/ui-neu under /neu with cache and CSP headers', async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('test factory') })
  const web = createWebServer(bot); t.after(() => { bot.stop(); web.close() })
  web.server.listen(0, '127.0.0.1'); await once(web.server, 'listening')
  const base = `http://127.0.0.1:${web.server.address().port}`
  for (const route of ['/neu', '/neu/']) {
    const page = await fetch(base + route)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type'), /^text\/html/)
    assert.equal(page.headers.get('cache-control'), 'no-cache')
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/)
    const html = await page.text()
    const script = html.match(/<script type="module"[^>]*src="(\/neu\/assets\/[^"]+\.js)"/)[1]
    const asset = await fetch(base + script)
    assert.equal(asset.status, 200)
    assert.equal(asset.headers.get('content-type'), 'text/javascript')
    assert.match(asset.headers.get('cache-control'), /immutable/)
  }
  for (const route of ['/neu/index.html', '/neu/assets/missing.js', '/neu/../package.json', '/neu/%2e%2e/web.js', '/neue']) {
    assert.equal((await fetch(base + route)).status, 404, route)
  }
})

test('GET /api/features reports the optional stores the server was started with', async t => {
  const bot = new BotController(readConfig({ BEDROCK_HOST: 'localhost' }), () => { throw new Error('test factory') })
  const plain = createWebServer(bot)
  const full = createWebServer(bot, {}, {}, {}, undefined, {})
  t.after(() => { bot.stop(); plain.close(); full.close() })
  for (const web of [plain, full]) { web.server.listen(0, '127.0.0.1'); await once(web.server, 'listening') }
  const features = web => fetch(`http://127.0.0.1:${web.server.address().port}/api/features`).then(r => r.json())
  assert.deepEqual(await features(plain), { archive: false, nav: false, places: false, skin: false })
  assert.deepEqual(await features(full), { archive: true, nav: true, places: true, skin: true })
})
