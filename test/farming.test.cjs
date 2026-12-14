const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { Terrain } = require('../dist/terrain.js')
const { HOLD_MS } = require('../dist/jobs.js')

const config = readConfig({ BEDROCK_HOST: 'localhost', BOT_NAME: 'Peter Bot' })
const key = (x, y, z) => x + ':' + y + ':' + z
const flush = () => new Promise(resolve => setImmediate(resolve))
const item = (networkId, count, stackId) => ({ network_id: networkId, count, metadata: 0, has_stack_id: true, stack_id: stackId, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })

// A bot on a flat floor (y=70, feet at 71) with stubbed crops. The fake server breaks a ripe crop on stop_break (and drops
// the queued items), hands drops to the bot when an input packet stands on their column, and plants the held seed after a top-face click.
function setup (t, { inventory = [item(300, 5, 11)], openInventory = true, moveStatus = 'ok' } = {}) {
  let time = 1000
  const serverSlots = Array.from({ length: 36 }, (_, i) => inventory[i] ?? { network_id: 0 })
  const crops = new Map()
  const blocks = new Map()
  const drops = []
  const pickups = []
  let bot
  let inventoryOpen = false
  class FarmClient extends EventEmitter {
    entityId = 10n
    sent = []
    acknowledgeInventory (windowType = 'inventory') {
      inventoryOpen = true
      this.emit('container_open', { window_id: 0, window_type: windowType })
    }
    queue (name, params) {
      this.sent.push([name, params])
      if (name === 'interact' && params.action_id === 'open_inventory' && openInventory) queueMicrotask(() => {
        this.acknowledgeInventory()
      })
      if (name === 'container_close') {
        inventoryOpen = false
        this.emit('container_close', { window_id: params.window_id })
      }
      if (name === 'item_stack_request') queueMicrotask(() => {
        const request = params.requests[0]
        const action = request.actions[0]
        assert.ok(inventoryOpen, 'BDS requires an acknowledged inventory screen before moving stacks')
        if (moveStatus !== 'ok') {
          this.emit('item_stack_response', { responses: [{ status: moveStatus, request_id: request.request_id }] })
          return
        }
        for (const ref of [action.source, action.destination]) {
          assert.equal(ref.slot_type.container_id, ref.slot < 9 ? 'hotbar' : 'hotbar_and_inventory')
          assert.equal(ref.stack_id, serverSlots[ref.slot].stack_id ?? 0)
        }
        const from = action.source.slot; const to = action.destination.slot
        if (action.type_id === 'swap') [serverSlots[from], serverSlots[to]] = [serverSlots[to], serverSlots[from]]
        else {
          assert.equal(action.type_id, 'place')
          assert.equal(action.count, serverSlots[from].count)
          serverSlots[to] = { ...serverSlots[from], count: (serverSlots[to].count ?? 0) + action.count, stack_id: 1000 + to }
          serverSlots[from] = { network_id: 0 }
        }
        this.emit('item_stack_response', { responses: [{ status: 'ok', request_id: request.request_id, containers: [{
          slot_type: { container_id: 'hotbar_and_inventory' },
          slots: [from, to].map(slot => ({ slot, count: serverSlots[slot].count ?? 0, item_stack_id: serverSlots[slot].stack_id ?? 0 }))
        }] }] })
      })
      if (name === 'player_auth_input') {
        for (const action of params.block_action ?? []) {
          const p = action.position
          if (action.action === 'stop_break' && crops.has(key(p.x, p.y, p.z))) {
            if (crops.get(key(p.x, p.y, p.z)).kind === 'bamboo') {
              for (let y = p.y + 1; crops.get(key(p.x, y, p.z))?.kind === 'bamboo'; y++) crops.delete(key(p.x, y, p.z))
            }
            crops.delete(key(p.x, p.y, p.z))
            for (const drop of drops.splice(0)) this.emit('add_item_entity', drop)
            this.emit('harvest', p)
          }
        }
        for (const [id, entity] of bot.state.items) {
          const bamboo = entity.name === 'minecraft:bamboo'
          if (bamboo ? Math.abs(entity.position.x - params.position.x) > 1.1 || Math.abs(entity.position.z - params.position.z) > 1.1
            : Math.floor(entity.position.x) !== Math.floor(params.position.x) || Math.floor(entity.position.z) !== Math.floor(params.position.z)) continue
          pickups.push(id)
          this.emit('take_item_entity', { runtime_entity_id: BigInt(id), target: 10n })
        }
      }
      const data = name === 'inventory_transaction' ? params.transaction.transaction_data : null
      if (data?.action_type === 'click_block') {
        const at = data.block_position
        const bush = crops.get(key(at.x, at.y, at.z))
        if (bush?.kind === 'sweet_berry_bush') bush.growth = 1
        if (data.held_item.network_id === 305 && data.face !== 1) {
          const [dx, dz, direction] = {2:[0,-1,0], 3:[0,1,2], 4:[-1,0,3], 5:[1,0,1]}[data.face]
          crops.set(key(at.x + dx, at.y, at.z + dz), {kind:'cocoa', growth:0, direction})
        }
      }
      if (data?.action_type === 'click_block' && data.face === 1) crops.set(key(data.block_position.x, data.block_position.y + 1, data.block_position.z), { kind: data.held_item.network_id === 303 ? 'beetroot' : 'wheat', growth: 0 })
    }
    close () { this.emit('close') }
  }
  const clients = []
  bot = new BotController(config, () => { const client = new FarmClient(); clients.push(client); return client }, () => {}, () => time)
  t.after(() => bot.stop())
  bot.enqueue('connect'); bot.step()
  const client = clients[0]
  client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0, level_id:'test-world' })
  client.emit('spawn')
  client.emit('item_registry', { itemstates: [{ name: 'minecraft:wheat_seeds', runtime_id: 300 }, { name: 'minecraft:wheat', runtime_id: 301 }, { name: 'minecraft:dirt', runtime_id: 302 }, { name: 'minecraft:beetroot_seeds', runtime_id: 303 }, { name: 'minecraft:beetroot', runtime_id: 304 }, { name: 'minecraft:cocoa_beans', runtime_id: 305 }, { name: 'minecraft:bamboo', runtime_id: 306 }] })
  client.emit('inventory_content', { window_id: 'inventory', input: Array.from({ length: 36 }, (_, i) => inventory[i] ?? { network_id: 0 }) })
  bot.state.terrain = new Terrain((x, y, z) => Math.abs(x) < 10 && Math.abs(z) < 10 ? { boxes: y === 70 ? [[0, 0, 0, 1, 1, 1]] : [], support: y === 70 } : null)
  bot.state.planningTerrain = bot.state.terrain
  bot.state.chunks.set('0:0', { x: 0, z: 0, sections: new Map(), attempts: new Map(), requests: new Map() })
  bot.state.cropAt = (x, y, z) => crops.get(key(x, y, z)) ?? null
  bot.state.blockNameAt = (x, y, z) => blocks.get(key(x, y, z)) ?? (crops.has(key(x, y, z)) ? 'minecraft:' + crops.get(key(x, y, z)).kind : y === 70 ? 'minecraft:farmland' : 'minecraft:air')
  bot.state.blockRuntimeIdAt = () => 1
  let scans = 0
  bot.state.ripeCrops = async (anchor, radius, signal, kinds) => {
    scans++
    return [...crops].filter(([at, crop]) => (!kinds || kinds.includes(crop.kind)) && bot.state.harvestable(...at.split(':').map(Number), crop)).map(([at, crop]) => { const [x, y, z] = at.split(':').map(Number); return { x, y, z, kind: crop.kind, ...(crop.direction === undefined ? {} : {direction:crop.direction}) } })
  }
  const reports = []
  bot.events.subscribe(event => { if (event.type === 'job_report' && event.job === 'farm') reports.push(event.text) })
  bot.events.subscribe(event => { if (event.type === 'job_ended' && event.job === 'farm') reports.push(event.message) })
  // Runs ticks until `done` holds (or `limit` ticks passed); each tick lets the farm loop's promises settle.
  const run = async (done = () => false, limit = 2000) => {
    for (let i = 0; i < limit && !done(); i++) { time += 50; bot.step(); await flush() }
    return done()
  }
  const blockActions = () => client.sent.filter(([name, params]) => name === 'player_auth_input' && params.block_action).map(([, params]) => params.block_action.map(action => action.action))
  return { bot, client, clients, crops, blocks, drops, pickups, reports, run, blockActions, scans: () => scans, now: () => time }
}

test('one round harvests a 3×3 cluster with block actions, collects the drop, replants after abort_break and reports once', async t => {
  const { bot, client, crops, drops, pickups, reports, run, blockActions } = setup(t)
  crops.set(key(0, 71, 1), { kind: 'wheat', growth: 7 })
  crops.set(key(1, 71, 1), { kind: 'wheat', growth: 7 })
  crops.set(key(5, 71, 5), { kind: 'wheat', growth: 3 })
  drops.push({ runtime_entity_id: 50n, entity_id_self: 51n, item: { network_id: 300, count: 1 }, position: { x: 1.4, y: 71.2, z: 1.6 } })
  assert.equal(bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true), null)
  assert.ok(await run(() => !bot.farm.status().enabled), 'The single round ends')
  assert.deepEqual(reports, ['Farming einmal: Bot, Radius 24.', '2 Weizen geerntet, 2 neu gepflanzt.', 'Farming aus (ein Durchgang erledigt).'])
  // Both crops are broken from the bot's own column (it reaches both), then replanted, each after abort_break.
  assert.deepEqual(blockActions(), [['start_break', 'predict_break'], ['stop_break'], ['start_break', 'predict_break'], ['stop_break'], ['abort_break'], ['abort_break']])
  const breakInput = client.sent.find(([name, params]) => name === 'player_auth_input' && params.block_action)[1]
  assert.ok(breakInput.input_data.includes('block_action'))
  assert.ok(breakInput.pitch > 0, 'The bot looks down at the crop')
  assert.deepEqual(pickups, ['50'], 'The drop is picked up by walking onto its column')
  assert.equal(bot.state.items.size, 0)
  const clicks = client.sent.filter(([name]) => name === 'inventory_transaction').map(([, params]) => params.transaction.transaction_data)
  assert.deepEqual(clicks.map(click => [click.block_position, click.face, click.hotbar_slot, click.click_pos]), [
    [{ x: 0, y: 70, z: 1 }, 1, 0, { x: .5, y: 1, z: .5 }], [{ x: 1, y: 70, z: 1 }, 1, 0, { x: .5, y: 1, z: .5 }]])
  assert.equal(clicks[0].held_item.stack_id, 11)
  const equipment = client.sent.filter(([name]) => name === 'mob_equipment').map(([, params]) => params)
  assert.equal(equipment.length, 1, 'The seed is selected once')
  assert.equal(equipment[0].selected_slot, 0)
  const names = client.sent.map(([name, params]) => name === 'player_auth_input' && params.block_action ? params.block_action[0].action : name)
  assert.ok(names.indexOf('mob_equipment') < names.indexOf('abort_break') && names.indexOf('abort_break') < names.indexOf('inventory_transaction'))
  assert.deepEqual(crops.get(key(0, 71, 1)), { kind: 'wheat', growth: 0 })
  assert.deepEqual(crops.get(key(1, 71, 1)), { kind: 'wheat', growth: 0 })
  assert.deepEqual(crops.get(key(5, 71, 5)), { kind: 'wheat', growth: 3 }, 'Unripe crops stay')
  assert.equal(bot.farm.status().lastSummary, '2 Weizen geerntet, 2 neu gepflanzt.')
})

test('without seed a harvested spot stays empty and is reported once; the summary counts it', async t => {
  const { bot, client, crops, reports, run } = setup(t, { inventory: [item(302, 3, 12)] })
  crops.set(key(1, 71, 1), { kind: 'wheat', growth: 7 })
  bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.deepEqual(reports, ['Farming einmal: Bot, Radius 24.', 'Kein wheat_seeds zum Nachpflanzen; die Stellen bleiben leer.',
    '1 Weizen geerntet, 0 neu gepflanzt, 1 Stelle(n) ohne Saatgut.', 'Farming aus (ein Durchgang erledigt).'])
  assert.equal(crops.has(key(1, 71, 1)), false)
  assert.equal(client.sent.filter(([name]) => name === 'inventory_transaction').length, 0)
})

test('rounds repeat every 30 s; a chat command holds the next one until 30 s after it; UI navigation and stop switch farming off, chat targets do not', async t => {
  const { bot, reports, run, scans, now } = setup(t)
  bot.farm.start({ x: .5, z: .5, label: 'Bot' })
  assert.ok(await run(() => scans() === 1 && bot.farm.status().activity === 'Wartet auf reife Pflanzen', 20))
  const first = now()
  await run(() => now() - first >= 29000)
  assert.equal(scans(), 1)
  assert.ok(await run(() => scans() === 2, 60))
  // A short chat target: farming waits while the bot walks, and the hold time starts on arrival.
  bot.enqueue({ type: 'navigate', x: 2, z: 0, origin: { player: 'Alex', label: 'Alex' } })
  await run(undefined, 1)
  assert.equal(bot.farm.status().activity, 'Pausiert (Chat-Befehl)')
  assert.ok(await run(() => bot.state.navigation.status === 'arrived', 100))
  assert.ok(await run(() => bot.farm.status().pausedUntil !== null, 5))
  const paused = now()
  await run(() => now() - paused >= HOLD_MS - 1000)
  assert.equal(scans(), 2, 'No round during the hold time')
  assert.ok(await run(() => scans() === 3, 60))
  bot.enqueue({ type: 'navigate', x: 3, z: 3, origin: { player: 'Alex', label: 'Alex' } })
  await run(undefined, 1)
  assert.equal(bot.farm.status().enabled, true, 'A chat target does not end farming')
  bot.enqueue({ type: 'navigate', x: 3, z: 3 })
  await run(undefined, 1)
  assert.equal(bot.farm.status().enabled, false)
  assert.equal(reports.at(-1), 'Farming aus (UI-Navigation).')
  bot.farm.start({ x: .5, z: .5, label: 'Bot' })
  bot.enqueue('stop_navigation')
  await run(undefined, 1)
  assert.equal(reports.at(-1), 'Farming aus (Stopp).')
})

test('a disconnect ends the running action but keeps farming on; it continues after the next spawn', async t => {
  const { bot, clients, crops, run, scans } = setup(t)
  bot.farm.start({ x: .5, z: .5, label: 'Bot' })
  assert.ok(await run(() => scans() === 1, 20))
  clients[0].emit('close')
  assert.equal(bot.farm.status().enabled, true)
  assert.equal(bot.farm.status().activity, 'Wartet auf Verbindung')
  assert.equal(bot.state.items.size, 0)
  // Reconnect: the retry creates a new client; the round starts again once the inventory is known.
  assert.ok(await run(() => clients.length === 2, 100))
  const client = clients[1]
  client.emit('start_game', { player_position: { x: .5, y: 72.62, z: .5 }, dimension: 0, level_id:'test-world' })
  client.emit('spawn')
  client.emit('item_registry', { itemstates: [{ name: 'minecraft:wheat_seeds', runtime_id: 300 }] })
  client.emit('inventory_content', { window_id: 'inventory', input: Array.from({ length: 36 }, (_, i) => i === 0 ? item(300, 5, 11) : { network_id: 0 }) })
  crops.clear()
  assert.ok(await run(() => scans() === 2, 20), 'Farming resumes after the spawn without waiting for the scan interval')
})

test('beetroot is replanted with its seeds and counts only seeds above 64 plus all fruit as surplus', async t => {
  const { bot, client, crops, reports, run } = setup(t, { inventory: [item(303, 64, 11), item(303, 1, 12), item(304, 8, 13)] })
  crops.set(key(1, 71, 1), { kind: 'beetroot', growth: 7 })
  crops.set(key(2, 71, 1), { kind: 'beetroot', growth: 3 })
  bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.deepEqual(crops.get(key(1, 71, 1)), { kind: 'beetroot', growth: 0 })
  assert.deepEqual(crops.get(key(2, 71, 1)), { kind: 'beetroot', growth: 3 })
  assert.ok(reports.includes('1 Rote Bete geerntet, 1 neu gepflanzt.'))
  const click = client.sent.find(([name]) => name === 'inventory_transaction')[1].transaction.transaction_data
  assert.equal(click.held_item.network_id, 303)
  const { RESERVE, DEPOSIT } = require('../dist/farming.js')
  assert.equal(RESERVE.beetroot_seeds, 64)
  assert.equal(RESERVE.beetroot, undefined)
  assert.ok(DEPOSIT.includes('beetroot_seeds'))
  assert.ok(DEPOSIT.includes('beetroot'))
  assert.equal(bot.farm.surplus(), 9, 'Eight fruit and one seed above the reserve may be stored')
})


test('sugar cane harvesting preserves the base and returns to the anchor after the round', async t => {
  const {bot, crops, run} = setup(t)
  for (const y of [71, 72, 73]) crops.set(key(3, y, 0), {kind:'reeds', growth:0})
  bot.farm.configure({field:false, blocks:false, cane:true, cocoa:false, berries:false})
  bot.farm.start({x:.5, z:.5, label:'Basis'}, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.deepEqual(crops.get(key(3, 71, 0)), {kind:'reeds', growth:0})
  assert.equal(crops.has(key(3, 72, 0)), false)
  assert.equal(crops.has(key(3, 73, 0)), false)
  assert.equal(Math.floor(bot.state.position.x), 0)
  assert.equal(Math.floor(bot.state.position.z), 0)
  assert.ok(Math.abs(bot.state.position.y - 72.62) < .08)
  assert.equal(bot.farm.status().lastSummary, '2 Zuckerrohr geerntet, 0 neu gepflanzt.')
})

test('only enabled groups are harvested; disabling a group completes the started harvest and replant', async t => {
  const {bot, client, crops, run} = setup(t)
  crops.set(key(0,71,1), {kind:'wheat', growth:7})
  crops.set(key(1,71,1), {kind:'wheat', growth:7})
  crops.set(key(2,72,1), {kind:'reeds', growth:0})
  crops.set(key(2,71,1), {kind:'reeds', growth:0})
  client.once('harvest', () => bot.farm.configure({field:false, blocks:false, cane:false, cocoa:false, berries:false}))
  bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(crops.get(key(0,71,1)).growth, 0, 'The started harvest is replanted')
  assert.equal(crops.get(key(1,71,1)).growth, 7, 'The next target is left alone')
  assert.ok(crops.has(key(2,72,1)), 'Disabled cane is untouched')
})

test('ripe berries are picked by interaction without breaking or planting the bush', async t => {
  const {bot, crops, client, run, blockActions} = setup(t)
  crops.set(key(1,71,0), {kind:'sweet_berry_bush', growth:3})
  crops.set(key(2,71,0), {kind:'sweet_berry_bush', growth:2})
  bot.farm.configure({field:false, blocks:false, cane:false, cocoa:false, berries:true})
  bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(crops.get(key(1,71,0)).growth, 1)
  assert.equal(crops.get(key(2,71,0)).growth, 2)
  assert.deepEqual(blockActions(), [])
  const clicks = client.sent.filter(([name]) => name === 'inventory_transaction')
  assert.equal(clicks.length, 1)
  assert.equal(clicks[0][1].transaction.transaction_data.held_item.network_id, 0)
})

test('cocoa uses a reachable floor below the pod and replants on the original log face in all orientations', async t => {
  const offsets = [[0,1],[-1,0],[0,-1],[1,0]]
  for (let direction = 0; direction < 4; direction++) {
    const {bot, crops, blocks, client, run} = setup(t, {inventory:[item(305,64,19)]})
    const [dx,dz] = offsets[direction]
    crops.set(key(2,74,2), {kind:'cocoa', growth:2, direction})
    blocks.set(key(2+dx,74,2+dz), 'minecraft:jungle_log')
    crops.set(key(5,79,5), {kind:'cocoa', growth:2, direction})
    blocks.set(key(5+dx,79,5+dz), 'minecraft:jungle_log')
    bot.farm.configure({field:false, blocks:false, cane:false, cocoa:true, berries:false})
    bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
    assert.ok(await run(() => !bot.farm.status().enabled))
    assert.deepEqual(crops.get(key(2,74,2)), {kind:'cocoa',growth:0,direction})
    assert.equal(crops.get(key(5,79,5)).growth, 2, 'Too high above the floor remains untouched')
    const click = client.sent.find(([name]) => name === 'inventory_transaction')[1].transaction.transaction_data
    assert.deepEqual(click.block_position, {x:2+dx,y:74,z:2+dz})
    assert.equal(click.face, [2,5,3,4][direction])
    const inputs = client.sent.filter(([name, p]) => name === 'player_auth_input' && p.block_action?.some(a => a.action === 'start_break'))
    assert.ok(inputs.every(([,p]) => Math.abs(p.position.y - 72.62) < .08), 'Harvest from floor level')
  }
})

test('cocoa at head height is replanted from beside the pod after collecting its drops', async t => {
  const { bot, crops, blocks, drops, pickups, client, run } = setup(t, { inventory: [item(305, 64, 19)] })
  crops.set(key(1, 72, 0), { kind: 'cocoa', growth: 2, direction: 0 })
  blocks.set(key(1, 72, 1), 'minecraft:jungle_log')
  drops.push({ runtime_entity_id: 50n, entity_id_self: 51n, item: { network_id: 305, count: 1 }, position: { x: 1.5, y: 71.2, z: .5 } })
  bot.farm.configure({ field: false, blocks: false, cane: false, cocoa: true, berries: false })
  bot.farm.start({ x: .5, z: .5, label: 'Basis' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.deepEqual(pickups, ['50'])
  assert.equal(crops.get(key(1, 72, 0)).growth, 0)
  const click = client.sent.find(([name]) => name === 'inventory_transaction')[1].transaction.transaction_data
  assert.ok(Math.floor(click.player_pos.x) !== 1 || Math.floor(click.player_pos.z) !== 0,
    'Leave the drop column before planting cocoa into the head space')
})

test('cocoa on different trunk faces requires walking around the tree before harvesting and replanting', async t => {
  const { bot, crops, blocks, client, run } = setup(t, { inventory: [item(305, 64, 19)] })
  const pods = [[2, 1, 0], [1, 2, 3], [2, 3, 2], [3, 2, 1]]
  for (const [x, z, direction] of pods) crops.set(key(x, 72, z), { kind: 'cocoa', growth: 2, direction })
  for (let y = 71; y <= 75; y++) blocks.set(key(2, y, 2), 'minecraft:jungle_log')
  bot.state.terrain = new Terrain((x, y, z) => Math.abs(x) < 10 && Math.abs(z) < 10
    ? { boxes: y === 70 || (x === 2 && z === 2 && y >= 71 && y <= 75) ? [[0, 0, 0, 1, 1, 1]] : [], support: y === 70 || (x === 2 && z === 2 && y >= 71 && y <= 75) } : null)
  bot.state.planningTerrain = bot.state.terrain
  bot.farm.configure({ field: false, blocks: false, cane: false, cocoa: true, berries: false })
  bot.farm.start({ x: .5, z: .5, label: 'Basis' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  for (const [x, z, direction] of pods) assert.deepEqual(crops.get(key(x, 72, z)), { kind: 'cocoa', growth: 0, direction })
  const actions = client.sent.filter(([name, p]) => name === 'player_auth_input' && p.block_action?.some(a => a.action === 'start_break'))
  assert.equal(actions.length, 4)
  for (const [, packet] of actions) {
    const pod = packet.block_action[0].position
    const direction = pods.find(([x, z]) => x === pod.x && z === pod.z)[2]
    const [dx, dz] = [[0, 1], [-1, 0], [0, -1], [1, 0]][direction]
    assert.ok((packet.position.x - pod.x - .5) * dx + (packet.position.z - pod.z - .5) * dz <= .08,
      'Harvest from the exposed side of each pod, without reaching through the trunk')
  }
})

test('blocked anchor return stays visible and retries; manual navigation cancels farming', async t => {
  const {bot, run, now} = setup(t)
  bot.farm.start({x:.5,y:75,z:.5,label:'Oben'})
  assert.ok(await run(() => bot.farm.status().activity === 'Anker nicht erreichbar; wartet'))
  const first = now()
  await run(() => now() - first >= 31000)
  assert.equal(bot.farm.status().enabled, true)
  assert.equal(bot.farm.status().activity, 'Anker nicht erreichbar; wartet')
  bot.enqueue({type:'navigate', x:2, z:0}); bot.step()
  assert.equal(bot.farm.status().enabled, false)
  await run(() => bot.state.navigation.status === 'arrived')
  assert.equal(bot.state.navigation.target.x, 2)
})


test('block fruit uses sustained breaking; stems, decoration and unripe crops stay untouched', async t => {
  const {bot,client,crops,run} = setup(t)
  crops.set(key(1,71,0),{kind:'melon_block',growth:-1})
  crops.set(key(2,71,0),{kind:'pumpkin',growth:-1})
  crops.set(key(3,71,0),{kind:'pumpkin',growth:-1})
  crops.set(key(0,71,0),{kind:'melon_stem',growth:7})
  const original = bot.state.harvestable.bind(bot.state)
  bot.state.harvestable = (x,y,z,crop = bot.state.cropAt(x,y,z)) => crop?.kind === 'melon_block' ? x===1 : crop?.kind === 'pumpkin' ? x===2 : original(x,y,z,crop)
  bot.farm.configure({field:false,blocks:true,cane:false,cocoa:false,berries:false})
  bot.farm.start({x:.5,z:.5,label:'Basis'},true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(crops.has(key(1,71,0)),false)
  assert.equal(crops.has(key(2,71,0)),false)
  assert.ok(crops.has(key(3,71,0)))
  assert.ok(crops.has(key(0,71,0)))
  const actions = client.sent.flatMap(([name,p]) => name === 'player_auth_input' ? p.block_action ?? [] : [])
  assert.equal(actions.filter(a=>a.action==='start_break').length,2)
  assert.ok(actions.filter(a=>a.action==='continue_break').length>=60)
  assert.equal(client.sent.filter(([name])=>name==='inventory_transaction').length,0)
  const serializer = require('bedrock-protocol/src/transforms/serializer').createSerializer('1.26.60')
  for (const [name,params] of client.sent.filter(([name])=>name==='player_auth_input' || name==='mob_equipment')) {
    assert.ok(serializer.createPacketBuffer({name,params}).length>0,'Sustained break packets serialize')
  }
})


test('farming swaps seeds from slot 35 into a full hotbar and preserves both items', async t => {
  const inventory = Array.from({ length: 9 }, (_, i) => item(302, 64, i + 1))
  inventory[35] = item(300, 5, 99)
  const { bot, client, crops, reports, run } = setup(t, { inventory })
  crops.set(key(1, 71, 1), { kind: 'wheat', growth: 7 })
  bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.ok(reports.includes('1 Weizen geerntet, 1 neu gepflanzt.'))
  const swap = client.sent.find(([name]) => name === 'item_stack_request')[1].requests[0].actions[0]
  assert.equal(swap.type_id, 'swap')
  assert.equal(swap.source.slot, 35)
  assert.equal(bot.state.inventory.packetItem(0).network_id, 300)
  assert.equal(bot.state.inventory.packetItem(35).network_id, 302)
  assert.deepEqual(bot.state.inventory.items(), [{ name: 'minecraft:dirt', count: 576 }, { name: 'minecraft:wheat_seeds', count: 5 }])
})

test('empty hand moves a full hotbar stack into main inventory before harvesting berries', async t => {
  const inventory = Array.from({ length: 9 }, (_, i) => item(302, 64, i + 1))
  const { bot, client, crops, run } = setup(t, { inventory })
  crops.set(key(1, 71, 1), { kind: 'sweet_berry_bush', growth: 3 })
  bot.farm.configure({field:false, blocks:false, cane:false, cocoa:false, berries:true})
  bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(crops.get(key(1, 71, 1)).growth, 1)
  assert.equal(bot.state.inventory.slotList()[0], null)
  assert.equal(bot.state.inventory.packetItem(9).network_id, 302)
  const equipment = client.sent.find(([name]) => name === 'mob_equipment')[1]
  assert.equal(equipment.item.network_id, 0)
  assert.equal(equipment.selected_slot, 0)
})

test('empty hand can merge matching stacks when all inventory slots are occupied', async t => {
  const inventory = Array.from({ length: 36 }, (_, i) => item(302, 64, i + 1))
  inventory[0] = item(302, 1, 1)
  inventory[35] = item(302, 63, 36)
  const { bot, crops, run } = setup(t, { inventory })
  crops.set(key(1, 71, 1), { kind: 'sweet_berry_bush', growth: 3 })
  bot.farm.configure({field:false, blocks:false, cane:false, cocoa:false, berries:true})
  bot.farm.round = () => bot.farm.holdEmpty({ x: 1.5, y: 71.5, z: 1.5 })
  bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(bot.state.inventory.slotList()[0], null)
  assert.equal(bot.state.inventory.slotList()[35].count, 64)
})

test('empty hand reports a full inventory without discarding items', async t => {
  const inventory = Array.from({ length: 36 }, (_, i) => item(302, 64, i + 1))
  const { bot, client, crops, reports, run } = setup(t, { inventory })
  crops.set(key(1, 71, 1), { kind: 'sweet_berry_bush', growth: 3 })
  bot.farm.configure({field:false, blocks:false, cane:false, cocoa:false, berries:true})
  bot.farm.round = () => bot.farm.holdEmpty({ x: 1.5, y: 71.5, z: 1.5 })
  bot.farm.start({ x: .5, z: .5, label: 'Bot' }, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(crops.get(key(1, 71, 1)).growth, 3)
  assert.ok(reports.some(report => report.includes('Kein Platz zum Freiräumen')))
  assert.equal(client.sent.some(([name]) => name === 'item_stack_request'), false)
  assert.equal(bot.state.inventory.items()[0].count, 2304)
})


test('hotbar relocation waits for container_open and closes inventory before equipping', async t => {
  const inventory = Array.from({ length: 9 }, (_, i) => item(302, 64, i + 1))
  const { bot, client, crops, run } = setup(t, { inventory, openInventory: false })
  crops.set(key(1, 71, 0), { kind: 'sweet_berry_bush', growth: 3 })
  bot.farm.configure({field:false, blocks:false, cane:false, cocoa:false, berries:true})
  bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
  assert.ok(await run(() => client.sent.some(([name]) => name === 'interact')))
  await run(() => false, 10)
  assert.equal(client.sent.some(([name]) => name === 'item_stack_request'), false)
  client.acknowledgeInventory(-1)
  assert.ok(await run(() => !bot.farm.status().enabled))
  const names = client.sent.map(([name]) => name)
  assert.ok(names.indexOf('interact') < names.indexOf('item_stack_request'))
  assert.ok(names.indexOf('item_stack_request') < names.indexOf('container_close'))
  assert.ok(names.indexOf('container_close') < names.indexOf('mob_equipment'))
  assert.equal(crops.get(key(1,71,0)).growth, 1)
})

test('missing inventory acknowledgement sends no move and reports the opening timeout', async t => {
  const inventory = Array.from({ length: 9 }, (_, i) => item(302, 64, i + 1))
  const { bot, client, crops, reports, run } = setup(t, { inventory, openInventory: false })
  crops.set(key(1,71,0), {kind:'sweet_berry_bush',growth:3})
  bot.farm.configure({field:false,blocks:false,cane:false,cocoa:false,berries:true})
  bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(client.sent.some(([name]) => name === 'item_stack_request'), false)
  assert.ok(reports.includes('Der Server hat mein Inventarfenster nicht geöffnet.'))
})

test('cancelling an inventory open closes a late acknowledgement without moving items', async t => {
  const inventory = Array.from({ length: 9 }, (_, i) => item(302, 64, i + 1))
  const { bot, client, crops, run } = setup(t, { inventory, openInventory: false })
  crops.set(key(1,71,0), {kind:'sweet_berry_bush',growth:3})
  bot.farm.configure({field:false,blocks:false,cane:false,cocoa:false,berries:true})
  bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
  assert.ok(await run(() => client.sent.some(([name]) => name === 'interact')))
  bot.farm.off()
  await run(() => false, 2)
  client.emit('container_open', {window_id:0,window_type:'inventory'})
  await run(() => false, 2)
  assert.equal(client.sent.filter(([name]) => name === 'container_close').length, 1)
  assert.equal(client.sent.some(([name]) => name === 'item_stack_request'), false)
  assert.equal(client.sent.some(([name]) => name === 'mob_equipment'), false)
})

test('status 50 reports a rejected move and avoids repeating it for every crop in the round', async t => {
  const inventory = Array.from({ length: 9 }, (_, i) => item(302, 64, i + 1))
  const { bot, client, crops, reports, run } = setup(t, { inventory, moveStatus: 50 })
  crops.set(key(1,71,0), {kind:'sweet_berry_bush',growth:3})
  crops.set(key(0,71,1), {kind:'sweet_berry_bush',growth:3})
  bot.farm.configure({field:false,blocks:false,cane:false,cocoa:false,berries:true})
  bot.farm.start({x:.5,z:.5,label:'Basis'}, true)
  assert.ok(await run(() => !bot.farm.status().enabled))
  await run(() => false, 2)
  assert.equal(client.sent.filter(([name]) => name === 'item_stack_request').length, 1)
  assert.equal(client.sent.filter(([name]) => name === 'container_close').length, 1)
  assert.ok(reports.includes('Der Server hat das Umlagern abgelehnt (Status 50).'))
  assert.equal(reports.some(report => report.includes('Kein Platz')), false)
  assert.equal(bot.state.inventory.items()[0].count, 576)
})

test('sleep suspension preserves a harvested cluster and replants once after resuming', async t => {
  const { bot, client, crops, reports, run } = setup(t)
  crops.set(key(1, 71, 0), { kind: 'wheat', growth: 7 })
  bot.farm.start({ x: .5, z: .5, label: 'Basis' }, true)
  assert.ok(await run(() => !crops.has(key(1, 71, 0))), 'Crop is harvested before the pause')
  bot.farm.suspend('sleep')
  const sent = client.sent.length
  await run(() => false, 400)
  assert.equal(client.sent.length, sent, 'The paused round emits no work packets')
  assert.equal(bot.farm.status().activity, 'Pausiert (Schlafen)')
  bot.state.position = { x: 8.5, y: 72.62, z: .5 }
  bot.farm.resume('sleep')
  assert.ok(await run(() => !bot.farm.status().enabled))
  assert.equal(crops.get(key(1, 71, 0))?.growth, 0)
  assert.equal(client.sent.filter(([name, p]) => name === 'inventory_transaction' && p.transaction?.transaction_data?.held_item?.network_id === 300).length, 1)
  assert.equal(client.sent.filter(([name, p]) => name === 'player_auth_input' && p.block_action?.some(a => a.action === 'stop_break')).length, 1)
})


test('lumberjack breaks only the second bamboo block with an empty hand, collects cascaded drops beside bases and returns', async t => {
  const { bot, client, crops, drops, pickups, run, now, scans } = setup(t)
  for (const y of [71, 72, 73, 74, 75]) crops.set(key(3, y, 0), {kind:'bamboo', growth:0})
  crops.set(key(4, 71, 0), {kind:'bamboo', growth:0})
  crops.set(key(5, 71, 0), {kind:'wheat', growth:7})
  drops.push({runtime_entity_id:90n, unique_id:90n, item:item(306,4,50), position:{x:3.5,y:71,z:.5}})
  // Bamboo bases occupy their column: pickup must work from a safe adjacent position.
  bot.state.terrain = new Terrain((x,y,z) => ({boxes:y === 70 || (y === 71 && crops.get(key(x,y,z))?.kind === 'bamboo') ? [[0,0,0,1,1,1]] : [], support:y === 70}))
  bot.state.planningTerrain = bot.state.terrain
  bot.state.chunks.set('0:-1', {x:0,z:-1,sections:new Map(),attempts:new Map(),requests:new Map()})
  const times = []
  client.on('harvest', () => times.push(now()))
  assert.equal(bot.lumberjack.start({x:.5,z:.5,label:'Bambus'}), null)
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Bambus'))
  assert.deepEqual(crops.get(key(3,71,0)), {kind:'bamboo',growth:0})
  assert.equal(crops.has(key(3,72,0)), false)
  assert.equal(crops.has(key(3,75,0)), false)
  assert.ok(crops.has(key(4,71,0)), 'Single block stays untouched')
  assert.equal(crops.get(key(5,71,0)).growth, 7, 'Other crops stay untouched')
  assert.deepEqual(pickups, ['90'])
  const actions = client.sent.flatMap(([name,p]) => name === 'player_auth_input' ? (p.block_action ?? []) : [])
  assert.ok(actions.filter(action => action.action === 'continue_break').length >= 29, 'Holds the empty-hand break for 1500 ms')
  assert.ok(actions.every(action => action.position.x === 3 && action.position.y === 72))
  const equipped = client.sent.find(([name]) => name === 'mob_equipment')
  assert.equal(equipped[1].item.network_id, 0)
  assert.ok(times.length === 1)
  assert.equal(bot.lumberjack.status().lastSummary, '1 Bambushalm geerntet.')
  assert.equal(Math.floor(bot.state.position.x),0)
  assert.equal(Math.floor(bot.state.position.z),0)
  assert.equal(client.sent.some(([name]) => name === 'inventory_transaction'), false, 'No replanting or crafting')
  const before = scans()
  await run(() => false, 590)
  assert.equal(scans(),before,'Waits 30 seconds after completing a round')
  crops.set(key(4,72,0),{kind:'bamboo',growth:0})
  assert.ok(await run(() => !crops.has(key(4,72,0))))
})

test('bamboo selection stops new harvests, survives settings reload and keeps job off after restart', async t => {
  const {mkdtempSync, rmSync} = require('node:fs')
  const path = require('node:path')
  const dir = mkdtempSync(path.join(require('node:os').tmpdir(),'wood-settings-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const file = path.join(dir,'settings.json')
  const {bot,crops,run} = setup(t)
  bot.lumberjack.loadSettings(file)
  assert.deepEqual(bot.lumberjack.status().woods,{bamboo:true,birch:false, spruce:false})
  bot.lumberjack.configure({bamboo:false,birch:false, spruce:false})
  for (const y of [71,72]) crops.set(key(2,y,0),{kind:'bamboo',growth:0})
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Bambus'))
  assert.ok(crops.has(key(2,72,0)))
  for (const bad of [null, [], {}, {bamboo:'yes',birch:false, spruce:false}, {bamboo:true}, {bamboo:true,birch:false, spruce:false,oak:false}]) assert.throws(() => bot.lumberjack.configure(bad),/boolean/)
  const next = new BotController(config, () => {throw new Error('No automatic connection')})
  t.after(() => next.stop())
  next.lumberjack.loadSettings(file)
  assert.deepEqual(next.lumberjack.status().woods,{bamboo:false,birch:false, spruce:false})
  assert.equal(next.lumberjack.status().enabled,false)
  // Files from before the birch switch hold only bamboo; birch is read as off.
  require('node:fs').writeFileSync(file,JSON.stringify({bamboo:false}))
  const old = new BotController(config, () => {throw new Error('No automatic connection')})
  t.after(() => old.stop())
  old.lumberjack.loadSettings(file)
  assert.deepEqual(old.lumberjack.status().woods,{bamboo:false,birch:false, spruce:false})
  bot.lumberjack.configure({bamboo:true,birch:false, spruce:false})
  assert.ok(await run(() => !crops.has(key(2,72,0))))
})

test('full inventory without chest space pauses bamboo harvest without dropping anything', async t => {
  const {bot,client,crops,run} = setup(t,{inventory:Array.from({length:36},(_,i) => item(302,64,100+i))})
  for (const y of [71,72]) crops.set(key(2,y,0),{kind:'bamboo',growth:0})
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Pausiert (Inventar voll)'))
  assert.ok(crops.has(key(2,72,0)))
  assert.equal(client.sent.some(([name]) => name === 'item_stack_request'),false)
  client.emit('inventory_content',{window_id:'inventory',input:Array.from({length:36},() => ({network_id:0}))})
  assert.ok(await run(() => !crops.has(key(2,72,0))))
})

test('lumberjack chest planner deposits only bamboo, including existing inventory stock', async t => {
  const {bot,run} = setup(t,{inventory:[item(306,65,11),item(301,12,12)]})
  let transfer
  bot.state.searchBlocks = async () => ({ hits: [{ x: 1, y: 71, z: 0 }] })
  bot.useChest = async (_chest, planner) => {
    transfer = planner(bot.state.inventory, { slots: Array(27).fill(null) }, 0)
    return { opened: true, moved: 0, stop: 'done', size: 27 }
  }
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  assert.ok(await run(() => !!transfer))
  assert.equal(transfer.move.name,'minecraft:bamboo')
  assert.equal(transfer.move.count,64)
  assert.equal(bot.lumberjack.surplus(),65)
  assert.equal(bot.farm.surplus(),12,'Farmer does not deposit bamboo')
})

test('stopping cancels queued lumberjack navigation and other jobs exclude it', async t => {
  const {bot,crops,run} = setup(t)
  for (const y of [71,72]) crops.set(key(8,y,0),{kind:'bamboo',growth:0})
  bot.farm.start({x:.5,z:.5,label:'Farm'})
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  assert.equal(bot.farm.status().enabled,false)
  await run(() => bot.commands.some(command => command.origin?.job?.id === 'lumberjack'))
  bot.lumberjack.off()
  await run(() => false,100)
  assert.ok(crops.has(key(8,72,0)))
  assert.equal(bot.state.navigation.status === 'moving',false)
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  bot.collector.start({x:.5,z:.5,label:'Collector'})
  assert.equal(bot.lumberjack.status().enabled,false)
})

test('lumberjack pauses for sleep and chat, resumes after reconnect, and stops on a different dimension', async t => {
  const {bot,client,clients,crops,run} = setup(t)
  for (const y of [71,72]) crops.set(key(2,y,0),{kind:'bamboo',growth:0})
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  bot.lumberjack.suspend('sleep')
  await run(() => false,50)
  assert.ok(crops.has(key(2,72,0)))
  bot.lumberjack.resume('sleep')
  bot.jobs.beginCommand('navigate', 'Alex')
  await run(() => false,50)
  assert.ok(crops.has(key(2,72,0)))
  client.emit('close')
  assert.equal(bot.lumberjack.status().enabled,true)
  await run(() => clients.length === 2)
  const next = clients[1]
  next.emit('start_game',{player_position:{x:.5,y:72.62,z:.5},dimension:0})
  next.emit('spawn')
  bot.state.chunks.set('0:0', {x:0,z:0,sections:new Map(),attempts:new Map(),requests:new Map()})
  next.emit('inventory_content',{window_id:'inventory',input:Array.from({length:36},() => ({network_id:0}))})
  assert.ok(await run(() => !crops.has(key(2,72,0))))
  bot.state.dimension = 1
  await run(() => !bot.lumberjack.status().enabled)
  assert.equal(bot.lumberjack.status().enabled,false)
})


test('disabling bamboo during a harvest finishes that stalk but leaves the next stalk untouched', async t => {
  const {bot,client,crops,run} = setup(t)
  for (const x of [1,2]) for (const y of [71,72,73]) crops.set(key(x,y,1),{kind:'bamboo',growth:0})
  client.once('harvest',() => bot.lumberjack.configure({bamboo:false,birch:false, spruce:false}))
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Bambus'))
  const second = [1,2].filter(x => crops.has(key(x,72,1)))
  assert.equal(second.length,1)
  assert.ok([1,2].every(x => crops.has(key(x,71,1))))
})

test('bamboo base is rechecked after freeing the hand so a newly exposed base is not broken', async t => {
  const {bot,client,crops,run} = setup(t)
  for (const y of [71,72]) crops.set(key(2,y,1),{kind:'bamboo',growth:0})
  const queue = client.queue.bind(client)
  client.queue = (name,params) => {
    if (name === 'mob_equipment') crops.delete(key(2,71,1))
    queue(name,params)
  }
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Bambus'))
  assert.ok(crops.has(key(2,72,1)))
  assert.equal(client.sent.some(([name,p]) => name === 'player_auth_input' && p.block_action?.some(a => a.action === 'start_break')),false)
})

test('reconnecting to a different server world in the same dimension does not resume the lumberjack', async t => {
  const {bot,client,clients,run} = setup(t)
  bot.lumberjack.start({x:.5,z:.5,label:'Basis'})
  client.emit('close')
  assert.equal(bot.lumberjack.status().enabled,true)
  await run(() => clients.length === 2)
  clients[1].emit('start_game',{player_position:{x:.5,y:72.62,z:.5},dimension:0,level_id:'other-world'})
  clients[1].emit('spawn')
  assert.equal(bot.lumberjack.status().enabled,false)
})

// A birch or spruce with eight logs at (3, 71..78, 0) on grass and a fake server for it: logs, leaves and dirt break after a number of
// continue_break ticks (the server's break time), a top-face click with dirt or a sapling places that block, and the leaves
// decay once every log is gone.
// `refuse` maps a block key to the number of break attempts the server ignores.
function treeSetup (t, inventory, { grass = false, refuse = new Map(), neighbour = new Map(), species = 'birch' } = {}) {
  const env = setup(t, { inventory })
  const { bot, client, blocks } = env
  for (const x of [-1, 0]) for (const z of [-1, 0]) bot.state.chunks.set(`${x}:${z}`, { x, z, sections: new Map(), attempts: new Map(), requests: new Map() })
  client.emit('item_registry', { itemstates: [{ name: 'minecraft:wheat_seeds', runtime_id: 300 }, { name: 'minecraft:wheat', runtime_id: 301 }, { name: 'minecraft:dirt', runtime_id: 302 }, { name: 'minecraft:beetroot_seeds', runtime_id: 303 }, { name: 'minecraft:beetroot', runtime_id: 304 }, { name: 'minecraft:cocoa_beans', runtime_id: 305 }, { name: 'minecraft:bamboo', runtime_id: 306 }, { name: 'minecraft:birch_sapling', runtime_id: 307 }, { name: 'minecraft:birch_log', runtime_id: 308 }, { name: 'minecraft:spruce_sapling', runtime_id: 309 }, { name: 'minecraft:spruce_log', runtime_id: 310 }] })
  client.emit('inventory_content', { window_id: 'inventory', input: Array.from({ length: 36 }, (_, i) => inventory[i] ?? { network_id: 0 }) })
  blocks.set(key(3, 70, 0), 'minecraft:grass_block')
  for (let y = 71; y <= 78; y++) blocks.set(key(3, y, 0), `minecraft:${species}_log`)
  for (const [x, y, z] of [[2, 78, 0], [4, 78, 0], [3, 78, 1], [3, 78, -1], [3, 79, 0]]) blocks.set(key(x, y, z), `minecraft:${species}_leaves`)
  // `neighbour`: blocks of another tree; its leaves never decay.
  for (const [at, name] of neighbour) blocks.set(at, name)
  const cell = (x, y, z) => {
    if (Math.abs(x) >= 10 || Math.abs(z) >= 10) return null
    const name = blocks.get(key(x, y, z))
    const solid = y === 70 || (name !== undefined && !/air$|sapling$/.test(name))
    return { boxes: solid ? [[0, 0, 0, 1, 1, 1]] : [], support: solid }
  }
  bot.state.terrain = new Terrain(cell)
  bot.state.planningTerrain = bot.state.terrain
  bot.state.collisionAt = cell
  bot.state.treeFlagsAt = () => 0
  bot.state.blockRuntimeIdAt = (x, y, z) => { const name = bot.state.blockNameAt(x, y, z); return name === null ? null : [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7) }
  bot.state.searchBlocks = async ids => ({ hits: [...blocks].filter(([, name]) => [].concat(ids).includes(name)).map(([at]) => { const [x, y, z] = at.split(':').map(Number); return { x, y, z, distance: 0 } }) })
  const needed = { 'minecraft:birch_log': 50, 'minecraft:birch_leaves': 5, 'minecraft:spruce_log': 50, 'minecraft:spruce_leaves': 5, 'minecraft:oak_leaves': 5, 'minecraft:dirt': 14, 'minecraft:grass_block': 17 }
  const progress = new Map()
  const broken = []
  const heldCounts = []
  const push = client.sent.push.bind(client.sent)
  client.sent.push = (...entries) => {
    for (const [name, params] of entries) {
      if (name === 'player_auth_input') for (const action of params.block_action ?? []) {
        const at = key(action.position.x, action.position.y, action.position.z)
        if (action.action === 'start_break' && refuse.get(at)) refuse.set(at, refuse.get(at) - 1)
        else if (action.action === 'start_break') progress.set(at, 0)
        else if (action.action === 'continue_break' && progress.has(at)) {
          progress.set(at, progress.get(at) + 1)
          if (progress.get(at) >= (needed[blocks.get(at)] ?? Infinity)) { progress.delete(at); broken.push([at, blocks.get(at)]); blocks.set(at, 'minecraft:air') }
        } else if (action.action === 'abort_break' || action.action === 'stop_break') progress.delete(at)
      }
      const data = name === 'inventory_transaction' ? params.transaction.transaction_data : null
      if (data?.action_type === 'click_block' && data.face === 1) {
        const above = key(data.block_position.x, data.block_position.y + 1, data.block_position.z)
        // With `grass`, the placed dirt is overgrown at once (live: within seconds next to grass).
        if (data.held_item.network_id === 302) { heldCounts.push(data.held_item.count); blocks.set(above, grass ? 'minecraft:grass_block' : 'minecraft:dirt') }
        if (data.held_item.network_id === 307) blocks.set(above, 'minecraft:birch_sapling')
        if (data.held_item.network_id === 309) blocks.set(above, 'minecraft:spruce_sapling')
      }
    }
    for (const kind of ['birch', 'spruce']) if (![...blocks.values()].includes(`minecraft:${kind}_log`)) for (const [at, name] of blocks) if (name === `minecraft:${kind}_leaves` && !neighbour.has(at)) blocks.set(at, 'minecraft:air')
    return push(...entries)
  }
  const lumberReports = []
  bot.events.subscribe(event => { if (event.type === 'job_report' && event.job === 'lumberjack') lumberReports.push(event.text) })
  bot.lumberjack.configure({ bamboo: true, birch: species === 'birch', spruce: species === 'spruce' })
  return { ...env, broken, heldCounts, lumberReports }
}

test('lumberjack fells a birch: six logs from the ground, two from a dirt pillar, climbs down and replants a sapling', async t => {
  const { bot, client, blocks, broken, heldCounts, lumberReports, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)])
  assert.equal(bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' }), null)
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  for (let y = 71; y <= 78; y++) assert.equal(blocks.get(key(3, y, 0)), y === 71 ? 'minecraft:birch_sapling' : 'minecraft:air', 'y=' + y)
  const logs = broken.filter(([, name]) => name === 'minecraft:birch_log').map(([at]) => Number(at.split(':')[1]))
  assert.deepEqual(logs, [71, 72, 73, 74, 75, 76, 77, 78], 'Bottom up')
  assert.deepEqual(broken.filter(([, name]) => name === 'minecraft:dirt').map(([at]) => at), [key(3, 72, 0), key(3, 71, 0)], 'Pillar removed top-down')
  assert.deepEqual(heldCounts, [32, 31], 'The held dirt count is predicted between clicks')
  assert.equal(bot.lumberjack.pillar.size, 0)
  assert.equal(bot.lumberjack.elevated, false)
  assert.equal(client.sent.some(([name, p]) => name === 'player_auth_input' && p.block_action?.some(a => a.action === 'predict_break' && a.position.y === 77)), false, 'The server broke the log before any prediction')
  assert.equal(bot.lumberjack.status().lastSummary, '1 Birke gefällt (8 Stämme), 1 Setzling gepflanzt.')
  assert.ok(lumberReports.includes('1 Birke gefällt (8 Stämme), 1 Setzling gepflanzt.'))
  assert.equal(Math.floor(bot.state.position.x), 0, 'Back at the anchor')
})

test('a chat target while the lumberjack stands on its pillar waits until the bot has climbed down', async t => {
  const { bot, blocks, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)])
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.state.position.y - 1.62 > 72.95 && !bot.navigator.airborne, 6000), 'On top of two dirt blocks')
  assert.equal(bot.lumberjack.elevated, true)
  assert.equal(bot.lumberjack.interruptible(), false)
  assert.ok(bot.enqueue({ type: 'navigate', x: 0, z: 0, origin: { player: 'Alex', label: 'Alex' } }))
  let early = false
  assert.ok(await run(() => {
    if (['planning', 'moving'].includes(bot.state.navigation.status) && bot.lumberjack.pillar.size) early = true
    return bot.state.navigation.status === 'arrived' && Math.floor(bot.state.position.x) === 0 && Math.floor(bot.state.position.z) === 0
  }, 3000))
  assert.equal(early, false, 'No navigation while dirt is under the feet')
  assert.equal(bot.lumberjack.pillar.size, 0)
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air')
  assert.equal(blocks.get(key(3, 72, 0)), 'minecraft:air')
  assert.equal(bot.lumberjack.status().activity, 'Pausiert (Chat-Befehl)')
})

test('without dirt a birch too tall for the ground is left standing and reported once', async t => {
  const { bot, blocks, lumberReports, run } = treeSetup(t, [item(307, 4, 12)])
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 3000))
  for (let y = 71; y <= 78; y++) assert.equal(blocks.get(key(3, y, 0)), 'minecraft:birch_log')
  assert.equal(lumberReports.filter(text => /fehlt Erde/.test(text)).length, 1)
  assert.equal(bot.lumberjack.status().lastSummary, null)
})

test('a top log left standing is finished first in the next round, from a pillar in the empty trunk column', async t => {
  const refuse = new Map([[key(3, 78, 0), 4]])
  const { bot, blocks, broken, heldCounts, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)], { refuse })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 78, 0)), 'minecraft:birch_log', 'Refused on each try from the pillar: left for the next round')
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air', 'No sapling under an unfinished tree')
  assert.equal(bot.lumberjack.pillar.size, 0)
  const climbed = heldCounts.length
  assert.ok(climbed > 0)
  assert.ok(await run(() => bot.lumberjack.status().lastSummary === '1 Birke gefällt (1 Stamm), 1 Setzling gepflanzt.', 6000))
  assert.equal(blocks.get(key(3, 78, 0)), 'minecraft:air')
  assert.equal(heldCounts[climbed], 32, 'A new climb takes the count from the inventory again, not the old prediction')
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:birch_sapling')
  assert.equal(broken.filter(([, name]) => name === 'minecraft:birch_log').length, 8)
  assert.equal(bot.lumberjack.pillar.size, 0)
})

test('leaves kept by a neighbouring tree are not waited for after felling', async t => {
  const neighbour = new Map([[key(5, 78, 0), 'minecraft:birch_leaves'], [key(6, 78, 0), 'minecraft:oak_log']])
  const { bot, blocks, run, now } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)], { neighbour })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  const start = now()
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:birch_sapling')
  assert.equal(blocks.get(key(5, 78, 0)), 'minecraft:birch_leaves', 'Still there')
  assert.ok(now() - start < 90000, `Round took ${now() - start} ms; the decay wait alone would be 120 s`)
})

test('a drop under a low bush is reached by breaking the leaves over the nearest edge column', async t => {
  // A bush over x 7..9 at head height; a wall on its near side leaves no standing place around the drop at its edge.
  const neighbour = new Map()
  for (let x = 7; x <= 9; x++) for (let z = -1; z <= 1; z++) neighbour.set(key(x, 72, z), 'minecraft:oak_leaves')
  for (let z = -1; z <= 1; z++) neighbour.set(key(6, 71, z), 'minecraft:stone')
  const { bot, client, blocks, pickups, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)], { neighbour })
  client.emit('add_item_entity', { runtime_entity_id: 70n, entity_id_self: 71n, item: item(307, 1, 70), position: { x: 7.5, y: 71.1, z: .5 } })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => pickups.includes('70'), 6000), 'The sapling under the bush is picked up')
  assert.equal(blocks.get(key(7, 72, 0)), 'minecraft:air', 'The leaf over the drop is gone')
  assert.equal(blocks.get(key(8, 72, 0)), 'minecraft:oak_leaves', 'The rest of the bush stays')
})

test('the sapling is planted right after felling, before the leaves have decayed', async t => {
  const neighbour = new Map([[key(3, 79, 0), 'minecraft:birch_leaves']])   // never decays, no log near it
  const { bot, blocks, run, now } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)], { neighbour })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Laubzerfall', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:birch_sapling', 'Planted before the decay wait')
  const waiting = now()
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.ok(now() - waiting >= 110000, 'The bot still waits for the leaves')
  assert.equal(bot.lumberjack.status().lastSummary, '1 Birke gefällt (8 Stämme), 1 Setzling gepflanzt.')
})

test('pillar dirt overgrown with grass is still climbed down and the sapling is planted', async t => {
  const { bot, blocks, broken, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12)], { grass: true })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.deepEqual(broken.filter(([, name]) => name === 'minecraft:grass_block').map(([at]) => at), [key(3, 72, 0), key(3, 71, 0)])
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:birch_sapling')
  assert.equal(blocks.get(key(3, 72, 0)), 'minecraft:air')
  assert.equal(bot.lumberjack.pillar.size, 0)
  assert.equal(bot.lumberjack.status().lastSummary, '1 Birke gefällt (8 Stämme), 1 Setzling gepflanzt.')
})

function addTree (blocks, species, x, height = 4) {
  blocks.set(key(x, 70, 0), 'minecraft:grass_block')
  for (let y = 71; y < 71 + height; y++) blocks.set(key(x, y, 0), `minecraft:${species}_log`)
  blocks.set(key(x, 71 + height, 0), `minecraft:${species}_leaves`)
}

test('lumberjack fells a tall single-trunk spruce, removes its pillar and replants the correct species', async t => {
  const { bot, client, blocks, broken, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12), item(309, 4, 13)], { species: 'spruce' })
  addTree(blocks, 'spruce', 3, 16)
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(broken.filter(([, name]) => name === 'minecraft:spruce_log').length, 16)
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:spruce_sapling')
  assert.equal(bot.lumberjack.pillar.size, 0)
  assert.equal(bot.lumberjack.elevated, false)
  assert.equal(client.sent.some(([name, p]) => name === 'inventory_transaction' && p.transaction.transaction_data.held_item.network_id === 307), false)
  assert.equal(bot.lumberjack.status().lastSummary, '1 Fichte gefällt (16 Stämme), 1 Setzling gepflanzt.')
})

test('a spruce needing more dirt is left entirely intact', async t => {
  const { bot, blocks, broken, run } = treeSetup(t, [item(309, 4, 11)], { species: 'spruce' })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 3000))
  assert.equal(broken.length, 0)
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:spruce_log')
})

test('lumberjack clears an approach through a two-block-wide low spruce leaf ring, fells and replants', async t => {
  const { bot, blocks, broken, run } = treeSetup(t, [item(302, 32, 11), item(309, 4, 12)], { species: 'spruce' })
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (dx || dz) blocks.set(key(3 + dx, 72, dz), 'minecraft:spruce_leaves')
  }
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:spruce_sapling')
  assert.equal(broken.filter(([, name]) => name === 'minecraft:spruce_log').length, 8)
  const firstLog = broken.findIndex(([, name]) => name === 'minecraft:spruce_log')
  assert.ok(broken.slice(0, firstLog).some(([, name]) => name === 'minecraft:spruce_leaves'), 'Leaves are cleared before the trunk')
  assert.equal(bot.lumberjack.pillar.size, 0)
  assert.equal(bot.lumberjack.elevated, false)
  assert.equal(Math.floor(bot.state.position.x), 0, 'Back at the anchor')
})

function lowSpruceRing (t, radius = 3, inventory = [item(302, 32, 11), item(309, 4, 12)]) {
  const env = treeSetup(t, inventory, { species: 'spruce' })
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
    if (dx || dz) env.blocks.set(key(3 + dx, 72, dz), 'minecraft:spruce_leaves')
  }
  env.bot.state.position = { x: -2.5, y: 72.62, z: .5 }
  return env
}

for (const radius of [3, 4]) test(`lumberjack opens a narrow walking corridor through a ${radius}-block-wide low spruce ring`, async t => {
  const { bot, blocks, broken, run } = lowSpruceRing(t, radius)
  bot.lumberjack.start({ x: -2.5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:spruce_sapling')
  assert.equal(broken.filter(([, name]) => name === 'minecraft:spruce_log').length, 8)
  const firstLog = broken.findIndex(([, name]) => name === 'minecraft:spruce_log')
  const access = broken.slice(0, firstLog)
  assert.equal(access.length, radius, 'Only the leaves along one corridor are cleared before felling')
  assert.ok(access.every(([at, name]) => at.endsWith(':72:0') && name === 'minecraft:spruce_leaves'))
  assert.equal(bot.lumberjack.pillar.size, 0)
  assert.equal(bot.lumberjack.elevated, false)
  assert.equal(Math.floor(bot.state.position.x), -3, 'Returns to the outside anchor')
})

test('a low spruce crown is not opened when the complete felling plan needs more dirt', async t => {
  const { bot, broken, run } = lowSpruceRing(t, 3, [item(309, 4, 12)])
  bot.lumberjack.start({ x: -2.5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 3000))
  assert.deepEqual(broken, [], 'Neither leaves nor logs are broken without enough dirt')
})

for (const obstruction of ['placed_leaves', 'stone', 'unknown', 'no_ground']) test(`spruce access stays blocked by ${obstruction}`, async t => {
  const { bot, blocks, broken, run } = lowSpruceRing(t)
  const points = [[1, 0], [5, 0], [3, -2], [3, 2]]
  if (obstruction === 'placed_leaves') {
    bot.state.treeFlagsAt = (x, y, z) => y === 72 && points.some(([px, pz]) => px === x && pz === z) ? 2 : 0
  } else if (obstruction === 'unknown') {
    const nameAt = bot.state.blockNameAt.bind(bot.state)
    const cellAt = bot.state.collisionAt.bind(bot.state)
    const unknown = (x, y, z) => y === 72 && points.some(([px, pz]) => px === x && pz === z)
    bot.state.blockNameAt = (x, y, z) => unknown(x, y, z) ? null : nameAt(x, y, z)
    bot.state.collisionAt = (x, y, z) => unknown(x, y, z) ? null : cellAt(x, y, z)
  } else if (obstruction === 'no_ground') {
    const cellAt = bot.state.collisionAt.bind(bot.state)
    bot.state.collisionAt = (x, y, z) => y === 70 && points.some(([px, pz]) => px === x && pz === z) ? { boxes: [], support: false } : cellAt(x, y, z)
  } else for (const [x, z] of points) blocks.set(key(x, 72, z), 'minecraft:stone')
  bot.lumberjack.start({ x: -2.5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 3000))
  assert.deepEqual(broken, [], 'An unsafe corridor must not cause any clearing or felling')
})

test('a pause during spruce access stops clearing and the next round can finish the tree', async t => {
  const { bot, blocks, broken, run } = lowSpruceRing(t)
  bot.lumberjack.start({ x: -2.5, z: .5, label: 'Wald' })
  assert.ok(await run(() => broken.length >= 1, 3000))
  assert.ok(broken.every(([, name]) => name === 'minecraft:spruce_leaves'))
  bot.lumberjack.suspend('command')
  const before = broken.length
  await run(() => false, 50)
  assert.equal(broken.length, before)
  bot.lumberjack.resume('command')
  assert.ok(await run(() => blocks.get(key(3, 71, 0)) === 'minecraft:spruce_sapling', 6000))
})

test('giant spruce and ambiguous touching trunks stay intact while a separate single trunk is felled', async t => {
  const { bot, blocks, broken, run } = treeSetup(t, [item(302, 32, 11), item(309, 4, 12)], { species: 'spruce' })
  for (const x of [3, 4]) for (const z of [0, 1]) for (let y = 71; y <= 78; y++) blocks.set(key(x, y, z), 'minecraft:spruce_log')
  addTree(blocks, 'spruce', -3)
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(-3, 71, 0)), 'minecraft:spruce_sapling')
  for (const x of [3, 4]) for (const z of [0, 1]) for (let y = 71; y <= 78; y++) assert.equal(blocks.get(key(x, y, z)), 'minecraft:spruce_log')
  assert.ok(broken.filter(([, name]) => name === 'minecraft:spruce_log').every(([at]) => at.startsWith('-3:')))
})

test('mixed birch and spruce work chooses the closest tree across species and replants each correctly', async t => {
  const { bot, blocks, broken, run } = treeSetup(t, [item(302, 32, 11), item(307, 4, 12), item(309, 4, 13)])
  addTree(blocks, 'spruce', -2)
  bot.lumberjack.configure({ bamboo: false, birch: true, spruce: true })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(broken.find(([, name]) => /_log$/.test(name))[1], 'minecraft:spruce_log')
  assert.equal(blocks.get(key(-2, 71, 0)), 'minecraft:spruce_sapling')
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:birch_sapling')
  assert.equal(bot.lumberjack.status().lastSummary, '1 Birke, 1 Fichte gefällt (12 Stämme), 2 Setzlinge gepflanzt.')
})

test('missing spruce saplings are remembered by species and replanted before new trees in a later round', async t => {
  const inventory = [item(302, 32, 11), item(307, 4, 12)]
  const { bot, client, blocks, broken, run } = treeSetup(t, inventory, { species: 'spruce' })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air')
  bot.lumberjack.configure({ bamboo: false, birch: true, spruce: false })
  await run(() => false, 700)
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air', 'Birch saplings must not fill a spruce spot')
  client.emit('inventory_content', { window_id: 'inventory', input: Array.from({ length: 36 }, (_, i) => [...inventory, item(309, 4, 13)][i] ?? { network_id: 0 }) })
  addTree(blocks, 'birch', -2)
  const before = broken.length
  bot.lumberjack.configure({ bamboo: false, birch: true, spruce: true })
  assert.ok(await run(() => blocks.get(key(3, 71, 0)) === 'minecraft:spruce_sapling', 6000))
  assert.equal(broken.length, before, 'Pending replant is handled before felling a new birch')
})

test('a replant that would complete a giant-spruce square is deferred without blocking other trees', async t => {
  const { bot, blocks, run } = treeSetup(t, [item(302, 32, 11), item(309, 4, 12)], { species: 'spruce' })
  for (const [x, z] of [[4, 0], [3, 1], [4, 1]]) blocks.set(key(x, 71, z), 'minecraft:spruce_sapling')
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air')
  addTree(blocks, 'spruce', -3)
  assert.ok(await run(() => blocks.get(key(-3, 71, 0)) === 'minecraft:spruce_sapling', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air')
  blocks.set(key(4, 71, 1), 'minecraft:air')
  assert.ok(await run(() => blocks.get(key(3, 71, 0)) === 'minecraft:spruce_sapling', 6000), 'The deferred spot is retried once safe')
})

test('spruce planting rechecks neighbours after equipping and before sending the click', async t => {
  const { bot, client, blocks, run } = treeSetup(t, [item(302, 32, 11), item(309, 4, 12)], { species: 'spruce' })
  for (const [x, z] of [[4, 0], [3, 1]]) blocks.set(key(x, 71, z), 'minecraft:spruce_sapling')
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => client.sent.some(([name, p]) => name === 'player_auth_input' && p.block_action?.some(a => a.action === 'abort_break' && a.position.y === 71)), 6000))
  blocks.set(key(4, 71, 1), 'minecraft:spruce_sapling')
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Wartet auf Holz', 6000))
  assert.equal(blocks.get(key(3, 71, 0)), 'minecraft:air')
  assert.equal(client.sent.some(([name, p]) => name === 'inventory_transaction' && p.transaction.transaction_data.held_item.network_id === 309), false)
})

test('interrupting a finished spruce before planting preserves its replant for resume', async t => {
  const { bot, blocks, broken, run } = treeSetup(t, [item(302, 32, 11), item(309, 4, 12)], { species: 'spruce' })
  bot.lumberjack.start({ x: .5, z: .5, label: 'Wald' })
  assert.ok(await run(() => bot.lumberjack.status().activity === 'Pflanzt Setzling', 6000))
  bot.lumberjack.suspend('command')
  await run(() => false, 5)
  bot.lumberjack.resume('command')
  assert.ok(await run(() => blocks.get(key(3, 71, 0)) === 'minecraft:spruce_sapling', 6000))
  assert.equal(broken.filter(([, name]) => name === 'minecraft:spruce_log').length, 8)
})

test('spruce logs and surplus saplings are deposited while sixteen saplings and pillar dirt stay reserved', async t => {
  const { bot, client } = treeSetup(t, [item(310, 64, 11), item(309, 20, 12), item(302, 32, 13)], { species: 'spruce' })
  let transfer
  bot.state.searchBlocks = async () => ({ hits: [{ x: 1, y: 71, z: 0 }] })
  bot.lumberjack.anchor = { x: .5, z: .5, label: 'Wald' }
  bot.lumberjack.external = promise => promise
  bot.useChest = async (_chest, planner) => {
    transfer = planner(bot.state.inventory, { slots: Array(27).fill(null) }, 0)
    return { opened: true, moved: 0, stop: 'done', size: 27 }
  }
  assert.equal(bot.lumberjack.surplus(), 68)
  await bot.lumberjack.deposit()
  assert.equal(transfer.move.name, 'minecraft:spruce_log')
  assert.equal(transfer.move.count, 64)
  client.emit('inventory_content', { window_id: 'inventory', input: [item(309, 20, 12), item(302, 32, 13)] })
  await bot.lumberjack.deposit()
  assert.equal(transfer.move.name, 'minecraft:spruce_sapling')
  assert.equal(transfer.move.count, 4)
  client.emit('inventory_content', { window_id: 'inventory', input: [item(309, 16, 12), item(302, 32, 13)] })
  assert.equal(bot.lumberjack.surplus(), 0)
})

test('farmer splits surplus between matching chest and barrel, keeps reserves and excludes targets outside the work area', async t => {
  const { bot } = setup(t, { inventory: [item(301, 12, 1), item(307, 20, 2), item(300, 64, 3)] })
  bot.state.inventory.setRegistry([{ name: 'minecraft:potato', runtime_id: 307 }])
  // Refresh after the potato registry entry is known.
  bot.state.inventory.setContent([item(301, 12, 1), item(307, 20, 2), item(300, 64, 3)])
  const p = x => ({ x, y: 71, z: 0 })
  const slot = (name, count) => ({ name: 'minecraft:' + name, count, stackId: 50, raw: null })
  const contents = new Map([[1, Array(27).fill(null)], [2, [slot('wheat', 10), ...Array(26).fill(null)]], [3, [slot('potato', 10), ...Array(26).fill(null)]], [30, [slot('wheat', 10), ...Array(26).fill(null)]]])
  bot.state.blockNameAt = x => contents.has(x) ? 'minecraft:' + (x === 3 ? 'barrel' : 'chest') : null
  bot.state.searchBlocks = async ids => { assert.ok(ids.includes('barrel')); return { hits: [p(1), p(2), p(3), p(30)] } }
  bot.storage = { list: async () => [...contents].map(([x, slots]) => ({ blocks: [p(x)], slots, kind: x === 3 ? 'barrel' : 'chest', invalid: false })) }
  const visits = []
  bot.useChest = async (chest, planner) => {
    visits.push(chest.x)
    const slots = contents.get(chest.x)
    let moved = 0
    for (let i = 0; i < 10; i++) {
      const step = planner(bot.state.inventory, { slots }, moved)
      if (!step.move) return { opened: true, moved, stop: step.stop, size: 27 }
      const move = step.move
      const from = bot.state.inventory.slotList()[move.from.slot]
      const id = from.name === 'minecraft:wheat' ? 301 : 307
      bot.state.inventory.setSlot(move.from.slot, from.count === move.count ? { network_id: 0 } : item(id, from.count - move.count, from.stackId))
      const to = slots[move.to.slot]
      slots[move.to.slot] = { ...from, count: (to?.count ?? 0) + move.count, stackId: 55 }
      moved += move.count
    }
    assert.fail('Planner did not finish')
  }
  bot.farm.anchor = { x: .5, z: .5, label: 'Farm' }
  bot.farm.external = promise => promise
  await bot.farm.deposit()
  assert.deepEqual(visits, [2, 3])
  assert.equal(contents.get(2)[0].count, 22)
  assert.equal(contents.get(3)[0].count, 14)
  assert.ok(contents.get(2).slice(1).every(s => s === null))
  assert.deepEqual(bot.state.inventory.items(), [{ name: 'minecraft:wheat_seeds', count: 64 }, { name: 'minecraft:potato', count: 16 }])
})

test('lumberjack material retrieval visits known barrel stock before an unknown nearby container', async t => {
  const { bot } = setup(t, { inventory: [] })
  const p = x => ({ x, y: 71, z: 0 })
  const dirt = { name: 'minecraft:dirt', count: 32, stackId: 50, raw: null }
  const slots = [dirt, ...Array(26).fill(null)]
  bot.state.searchBlocks = async () => ({ hits: [p(1), p(3)] })
  bot.state.blockNameAt = x => x === 3 ? 'minecraft:barrel' : x === 1 ? 'minecraft:chest' : null
  bot.storage = { list: async () => [{ blocks: [p(3)], slots, kind: 'barrel', invalid: false }] }
  const visits = []
  bot.useChest = async (chest, planner) => {
    visits.push(chest.x)
    const step = planner(bot.state.inventory, { slots }, 0)
    assert.equal(step.move.name, 'minecraft:dirt')
    assert.equal(step.move.count, 32)
    bot.state.inventory.setSlot(step.move.to.slot, item(302, 32, 60))
    return { opened: true, moved: 32, stop: 'done', size: 27 }
  }
  bot.lumberjack.anchor = { x: .5, z: .5, label: 'Wald' }
  bot.lumberjack.external = promise => promise
  await bot.lumberjack.fetchFromChest('dirt', 32)
  assert.deepEqual(visits, [3])
  assert.deepEqual(bot.state.inventory.items(), [{ name: 'minecraft:dirt', count: 32 }])
})
