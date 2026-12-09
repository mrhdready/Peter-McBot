// Explicit live test for felling birches with pillaring (planned lumberjack feature). Logs in as its own bot instance (stop the
// regular bot first, it uses the same name). It edits the world: it fells the given birch and places and removes dirt.
// SMOKE_TREE="x y z": any log of a natural birch (the script starts at the lowest log). Needs dirt in the bot's inventory
// (at least SMOKE_PILLAR_HEIGHT, default 2). Phases, all recorded in data/pillar-smoke-result.json:
//   tree    - scan (neighbours sideways, up and diagonally up; max 64 logs, 6 blocks from the trunk), natural-tree check, the
//             standing column next to the trunk that reaches most logs (eye to block centre <= 4.5, line of sight by voxel
//             traversal: leaves only). Walks there and breaks the reachable logs bottom-up with the empty hand:
//             * the first log with free line of sight is first predicted after only half the hand time (does the server
//               enforce the break duration?), then with the full time;
//             * the first log behind leaves is tried once through the leaves (diagnosis only), then the leaves on the ray
//               are broken first.
//   pillar  - in the trunk column (or SMOKE_PILLAR="x z"): jump and place dirt under the feet, SMOKE_PILLAR_HEIGHT times
//             (variant 'clear': click as soon as the feet are a block above the base, else 'apex': at the top of the jump).
//             Breaks the remaining logs from the top, if any. Confirms the height by reconnecting.
//   descent - pops placedBlocks top-down: breaks the dirt under the feet and falls one block; confirms by reconnecting.
//   watch   - SMOKE_WATCH=<s> (default 0): keeps the bot idle and records leaf decay and drops (saplings, sticks) around the tree.
// SMOKE_MODE=feature instead runs one real lumberjack round (`once`, birch on, bamboo off) around the current position;
// SMOKE_TREE is then optional and names a birch whose column (logs gone, sapling at the base) the report checks.
const fs = require('node:fs')
const { createClient } = require('bedrock-protocol')
const { readConfig } = require('../dist/config.js')
const { BotController } = require('../dist/bot.js')
const { EYE_HEIGHT } = require('../dist/pathfinder.js')
const { JUMP_SPEED } = require('../dist/terrain.js')

const REACH = 4.5
const LOG = 'minecraft:birch_log'
const LEAVES = 'minecraft:birch_leaves'
const SOIL = /^minecraft:(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mycelium|moss_block|mud|muddy_mangrove_roots)$/
// Hand break times (Bedrock hardness × 1.5 s) plus one tick of margin.
const HAND_MS = { log: 3050, leaves: 350, dirt: 800 }
const WATCHED = /update_block|item_entity|take_item|remove_entity|correct_player|inventory_slot|mob_equipment|item_stack_response|container_/

const config = readConfig()
const coordinates = (name, count) => {
  const raw = process.env[name]?.trim()
  if (!raw) return null
  const values = raw.split(/[\s,]+/).map(Number)
  if (values.length !== count || !values.every(Number.isInteger)) throw new Error(`${name} must be ${count === 3 ? '"x y z"' : '"x z"'}`)
  return values
}
const treeGiven = coordinates('SMOKE_TREE', 3)
const featureMode = process.env.SMOKE_MODE?.trim() === 'feature'
if (!treeGiven && !featureMode) throw new Error('Set SMOKE_TREE="x y z" (a log of a natural birch)')
const pillarGiven = coordinates('SMOKE_PILLAR', 2)
const pillarHeight = Number(process.env.SMOKE_PILLAR_HEIGHT?.trim() || 2)
if (!Number.isInteger(pillarHeight) || pillarHeight < 1 || pillarHeight > 4) throw new Error('SMOKE_PILLAR_HEIGHT must be 1..4')
const watchSeconds = Number(process.env.SMOKE_WATCH?.trim() || 0)

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const plain = value => JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'bigint' ? item.toString() : item))
const round = p => ({ x: +p.x.toFixed(4), y: +p.y.toFixed(4), z: +p.z.toFixed(4) })
const key = p => `${p.x},${p.y},${p.z}`
const report = { checkedAt: new Date().toISOString(), result: 'failed', host: config.host, version: config.version, steps: [], packets: [], drops: [], pickups: [], blockChanges: [] }
const step = (text, data) => { console.log(text, data === undefined ? '' : JSON.stringify(plain(data))); report.steps.push({ at: Date.now(), text, ...(data === undefined ? {} : { data: plain(data) }) }) }
let bot, client, registry, realStep
// The phase currently driven by raw inputs; server corrections are recorded into it.
let phase = null
// Positions whose block changes are recorded (tree logs and leaves, pillar column), with the time of the last broken log.
const watched = new Set()
let lastLogBroken = null

async function until (predicate, ms, label) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (['dead', 'error'].includes(bot.state.status)) throw new Error('Bot ' + bot.state.status + ': ' + bot.state.lastError)
    const value = predicate()
    if (value) return value
    await wait(50)
  }
  throw new Error('Timed out waiting for ' + label)
}

const feet = () => { const p = bot.state.position; return { x: p.x, y: p.y - EYE_HEIGHT, z: p.z } }
const eye = () => ({ ...bot.state.position })
const centre = b => ({ x: b.x + .5, y: b.y + .5, z: b.z + .5 })
const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
const short = name => name.replace(/^minecraft:/, '')
const itemName = id => bot.state.inventory.names.get(id) ?? '#' + id
const countOf = name => bot.state.inventory.items().filter(item => short(item.name) === name).reduce((sum, item) => sum + item.count, 0)

// Name and block states, or null while the block is unknown.
function info (x, y, z) {
  registry ??= require('prismarine-registry')('bedrock_' + bot.state.blockVersion)
  const id = bot.state.stateAt(x, y, z)
  if (id === null || id === undefined) return null
  const state = registry.blockStates[id]
  const states = {}
  for (const [name, value] of Object.entries(state?.states ?? {})) states[name] = value?.value ?? value
  return { name: bot.state.blockNameAt(x, y, z), states }
}
const isAir = b => b !== null && /^minecraft:(air|cave_air|void_air)$/.test(b.name)

const queue = (name, params) => {
  if (report.packets.length < 1500 && /inventory_transaction|mob_equipment|item_stack_request|interact|container_close/.test(name)) report.packets.push({ at: Date.now(), sent: true, name, params: plain(params) })
  if (name === 'player_auth_input' && params.block_action && report.packets.length < 1500) report.packets.push({ at: Date.now(), sent: true, name, block_action: plain(params.block_action), position: round(params.position), pitch: +params.pitch.toFixed(1) })
  client.queue(name, params)
}

// ---- tree scan and planning ----

function scanTree (given) {
  let lowest = given[1]
  while (lowest > given[1] - 32 && info(given[0], lowest - 1, given[2])?.name === LOG) lowest--
  const base = { x: given[0], y: lowest, z: given[2] }
  if (info(base.x, base.y, base.z)?.name !== LOG) return { error: `No ${LOG} at ${given.join(' ')}: ${info(...given)?.name ?? 'unknown'}` }
  const logs = new Map([[key(base), base]]); const open = [base]
  while (open.length) {
    const b = open.pop()
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 0; dy <= 1; dy++) {
      if (!dx && !dy && !dz) continue
      const n = { x: b.x + dx, y: b.y + dy, z: b.z + dz }
      if (logs.has(key(n)) || Math.max(Math.abs(n.x - base.x), Math.abs(n.z - base.z)) > 6) continue
      const block = info(n.x, n.y, n.z)
      if (block === null) return { error: `Unknown block at ${key(n)}`, base }
      if (block.name !== LOG) continue
      if (logs.size >= 64) return { error: 'More than 64 logs', base }
      logs.set(key(n), n); open.push(n)
    }
  }
  const list = [...logs.values()].sort((a, b) => a.y - b.y)
  // Natural: the lowest log on soil, upright logs, at least one non-persistent leaf block touching a log.
  const soil = info(base.x, base.y - 1, base.z)?.name ?? null
  const upright = list.every(b => (info(b.x, b.y, b.z)?.states.pillar_axis ?? 'y') === 'y')
  const leaves = new Map()
  for (const b of list) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    const n = { x: b.x + dx, y: b.y + dy, z: b.z + dz }
    const block = info(n.x, n.y, n.z)
    if (block?.name === LEAVES) leaves.set(key(n), { ...n, persistent: block.states.persistent_bit === true || block.states.persistent_bit === 1 })
  }
  const natural = [...leaves.values()].some(l => !l.persistent)
  return { base, logs: list, soil, upright, naturalLeaves: natural, leavesNextToLogs: leaves.size, isTree: !!soil && SOIL.test(soil) && upright && natural }
}

// Cells a ray from the eye to `to` (a point in `target`) passes through (voxel traversal), without the start and target cells.
function rayCells (from, target, to) {
  const d = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z }
  const cell = { x: Math.floor(from.x), y: Math.floor(from.y), z: Math.floor(from.z) }
  const stepOf = v => v > 0 ? 1 : v < 0 ? -1 : 0
  const s = { x: stepOf(d.x), y: stepOf(d.y), z: stepOf(d.z) }
  const tMax = {}; const tDelta = {}
  for (const a of ['x', 'y', 'z']) {
    tDelta[a] = s[a] ? Math.abs(1 / d[a]) : Infinity
    tMax[a] = s[a] ? ((s[a] > 0 ? cell[a] + 1 - from[a] : from[a] - cell[a]) * tDelta[a]) : Infinity
  }
  const cells = []
  for (let i = 0; i < 32; i++) {
    const a = tMax.x <= tMax.y && tMax.x <= tMax.z ? 'x' : tMax.y <= tMax.z ? 'y' : 'z'
    if (tMax[a] > 1) break
    cell[a] += s[a]; tMax[a] += tDelta[a]
    if (cell.x === target.x && cell.y === target.y && cell.z === target.z) break
    cells.push({ ...cell })
  }
  return cells
}

// Run 1: a ray to the centre of the lowest log passed through the log above it, so the centres of the faces turned towards
// the eye are tried as well (face numbers as in block actions: 0 down, 1 up, 2 north, 3 south, 4 west, 5 east).
function aimPoints (from, target) {
  const c = centre(target)
  const points = [{ point: c, face: 1 }]
  if (from.y > target.y + 1) points.push({ point: { ...c, y: target.y + .999 }, face: 1 })
  if (from.y < target.y) points.push({ point: { ...c, y: target.y + .001 }, face: 0 })
  if (from.x < target.x) points.push({ point: { ...c, x: target.x + .001 }, face: 4 })
  if (from.x > target.x + 1) points.push({ point: { ...c, x: target.x + .999 }, face: 5 })
  if (from.z < target.z) points.push({ point: { ...c, z: target.z + .001 }, face: 2 })
  if (from.z > target.z + 1) points.push({ point: { ...c, z: target.z + .999 }, face: 3 })
  return points
}

// What lies between the eye and `target` on the best aim point: leaves to break first, or the first other obstacle (unknown
// counts as one). Logs in `ignore` (broken earlier) do not block. Prefers a clear ray, then the one with the fewest leaves.
function sight (from, target, ignore = new Set()) {
  let best = null
  for (const aim of aimPoints(from, target)) {
    const leaves = []
    let blocked = null
    for (const c of rayCells(from, target, aim.point)) {
      const block = info(c.x, c.y, c.z)
      if (block === null) { blocked = { ...c, name: 'unknown' }; break }
      if (isAir(block) || ignore.has(key(c))) continue
      if (/_leaves$/.test(block.name)) { leaves.push(c); continue }
      if (!(bot.state.collisionAt(c.x, c.y, c.z)?.boxes?.length)) continue
      blocked = { ...c, name: block.name }; break
    }
    const view = { blocked, leaves, aim }
    if (!best || (best.blocked && !blocked) || (!best.blocked && !blocked && leaves.length < best.leaves.length)) best = view
    if (!blocked && !leaves.length) break
  }
  return best
}

function chooseStand (tree) {
  const candidates = []
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if (!dx && !dz) continue
    const x = tree.base.x + dx; const z = tree.base.z + dz
    for (const feetY of [tree.base.y, tree.base.y + .5, tree.base.y - .5, tree.base.y + 1, tree.base.y - 1]) {
      if (!bot.state.canStandAt(x + .5, z + .5, feetY)) continue
      const from = { x: x + .5, y: feetY + EYE_HEIGHT, z: z + .5 }
      const lower = new Set()
      const reachable = []
      for (const log of tree.logs) {
        if (distance(from, centre(log)) <= REACH && !sight(from, log, lower).blocked) reachable.push(log)
        lower.add(key(log))
      }
      const p = feet()
      candidates.push({ x, z, feetY, reachable: reachable.length, d: Math.hypot(x + .5 - p.x, z + .5 - p.z) })
      break
    }
  }
  candidates.sort((a, b) => b.reachable - a.reachable || a.d - b.d)
  return candidates
}

// ---- actions ----

async function navigateTo (target) {
  bot.navigator.step = realStep
  bot.enqueue({ type: 'navigate', x: target.x, z: target.z, ...(target.y === undefined ? {} : { y: target.y }) })
  await wait(200)
  await until(() => !['planning', 'moving'].includes(bot.state.navigation.status), 60000, 'navigation')
  await wait(300)
  bot.navigator.step = () => {}
  return bot.state.navigation.status === 'arrived' ? null : bot.state.navigation.message || bot.state.navigation.status
}

// Idle input ticks looking at `point` until `done` or the timeout.
async function lookTicks (point, done, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (done()) return true
    bot.navigator.lookAt(queue, point)
    await wait(50)
  }
  return Boolean(done())
}

// Breaks one block with block actions: start, continue each tick, predict + stop after `predictAfter` ms. Measures when the
// server's update_block arrives (before or after the prediction).
async function breakBlock (block, predictAfter, label, aim = { point: centre(block), face: 1 }) {
  const at = { x: block.x, y: block.y, z: block.z }
  const point = aim.point
  const action = name => ({ action: name, position: at, face: aim.face })
  const send = list => bot.navigator.lookAt(queue, point, { flags: ['block_action'], fields: { block_action: list.map(action) } })
  const before = bot.state.blockRuntimeIdAt(at.x, at.y, at.z)
  const changed = () => bot.state.blockRuntimeIdAt(at.x, at.y, at.z) !== before
  const start = Date.now()
  let changedAt = null
  send(['start_break']); await wait(50)
  while (Date.now() - start < predictAfter && !changed()) { send(['continue_break']); await wait(50) }
  if (changed()) changedAt = Date.now() - start
  const beforePredict = changed()
  if (!beforePredict) { send(['predict_break']); await wait(50) }
  send(['stop_break']); await wait(50)
  const ok = await lookTicks(point, changed, 1000)
  if (changedAt === null && ok) changedAt = Date.now() - start
  if (!ok) { send(['abort_break']); await wait(50) }
  const result = { label, block: at, predictAfter, broken: ok, brokenBeforePredict: beforePredict, changedAfterMs: changedAt, now: info(at.x, at.y, at.z)?.name ?? null }
  step('Break ' + label, result)
  return result
}

// Puts a stack of `name` into the hotbar if needed (through the opened inventory window) and selects it.
async function holdItem (name) {
  let slots = bot.state.inventory.slotList()
  let index = slots.findIndex((slot, i) => i < 9 && slot && short(slot.name) === name)
  if (index < 0) {
    const from = slots.findIndex(slot => slot && short(slot.name) === name)
    const to = slots.findIndex((slot, i) => i < 9 && !slot)
    if (from < 0) return { error: 'no-' + name }
    if (to < 0) return { error: 'hotbar-full' }
    let window = null
    const opened = packet => { if (packet.window_type === 'inventory' || packet.window_type === -1) window = packet }
    client.on('container_open', opened)
    queue('interact', { action_id: 'open_inventory', target_entity_id: client.entityId, has_position: false })
    await lookTicks(feet(), () => window !== null, 3000)
    client.off('container_open', opened)
    if (!window) return { error: 'inventory-not-opened' }
    const move = { name: slots[from].name, count: slots[from].count, from: { container: 'inventory', slot: from, stackId: slots[from].stackId }, to: { container: 'hotbar', slot: to, stackId: 0 } }
    report.hotbarMove = await bot.state.inventory.place(queue, move, Date.now()).catch(error => ({ error: error.message }))
    queue('container_close', { window_id: window.window_id, window_type: window.window_type, server: false })
    await wait(300)
    slots = bot.state.inventory.slotList()
    index = slots[to] && short(slots[to].name) === name ? to : -1
    if (index < 0) return { error: name + '-move-failed' }
  }
  const slot = slots[index]
  const held = { ...(slot.raw ?? {}), count: slot.count, has_stack_id: true, stack_id: slot.stackId }
  queue('mob_equipment', { runtime_entity_id: client.entityId, item: held, slot: index, selected_slot: index, window_id: 'inventory' })
  await wait(300)
  // The server reports no slot update after placing a block (run 1), so the held count is predicted locally.
  return { index, held, count: slot.count, model: slot.count }
}

// One raw input tick without horizontal input, predicted with the bot's terrain model (gravity, landing, jump).
function drive ({ jump = false, pitch = 0 } = {}) {
  const w = bot.state; const nav = bot.navigator
  const from = feet()
  const grounded = nav.grounded
  const jumpStart = jump && grounded
  const motion = w.terrain.move(from, 0, 0, jumpStart ? JUMP_SPEED : nav.velocityY, jumpStart ? false : grounded, nav.fallFrom)
  let position = from; let velocityY = nav.velocityY; let onGround = grounded
  if (motion) { position = motion.position; velocityY = motion.velocityY; onGround = motion.onGround } else if (phase) phase.refused++
  nav.velocityY = velocityY; nav.grounded = onGround
  if (onGround) nav.fallFrom = position.y
  const eyeAt = { ...position, y: position.y + EYE_HEIGHT }
  nav.sendInput(queue, eyeAt, { x: 0, y: velocityY, z: 0 }, 0, onGround, jumpStart, { pitch })
  w.position = eyeAt
  if (phase) {
    phase.tick++
    if (phase.samples.length < 600) phase.samples.push({ tick: phase.tick, feet: round(position), velocityY: +velocityY.toFixed(4), onGround, jump: jumpStart, refused: !motion })
  }
  return { position, velocityY, onGround }
}

function beginPhase (name) { phase = { name, tick: 0, refused: 0, samples: [], corrections: [], start: round(feet()) }; return phase }
function endPhase () { const done = phase; done.ticks = done.tick; done.predictedEnd = round(feet()); phase = null; return done }

// Idle ticks until the bot has stood on the ground for `ticks` ticks.
async function settle (ticks = 6, limit = 80) {
  let still = 0
  for (let i = 0; i < limit && still <= ticks; i++) {
    const r = drive({ pitch: 89 })
    still = r.onGround ? still + 1 : 0
    await wait(50)
  }
  return bot.navigator.grounded
}

// The server's position after a reconnect, compared with the prediction.
async function confirm (result) {
  bot.enqueue('disconnect'); await wait(800); bot.enqueue('connect')
  await until(() => bot.state.status === 'spawned' && bot.state.position && Math.abs(bot.state.position.y) < 1000, 30000, 'respawn')
  await until(() => bot.state.coverage().complete, 20000, 'chunks').catch(() => {})
  await until(() => bot.state.inventory.known, 10000, 'inventory_content').catch(() => {})
  const server = feet()
  result.serverEnd = round(server)
  result.offset = round({ x: server.x - result.predictedEnd.x, y: server.y - result.predictedEnd.y, z: server.z - result.predictedEnd.z })
  result.agrees = Math.hypot(result.offset.x, result.offset.z) < .3 && Math.abs(result.offset.y) < .2
  step('Confirmed ' + result.name, { server: result.serverEnd, offset: result.offset })
}

// Jumps and places one dirt block under the feet. 'clear': click in the first tick the feet are a block above the base,
// 'apex': in the first tick the bot no longer rises.
async function placeUnder (base, variant, hand) {
  const below = { x: base.x, y: base.y - 1, z: base.z }
  const target = { x: base.x, y: base.y, z: base.z }
  watched.add(key(target))
  const placed = () => info(target.x, target.y, target.z)?.name === 'minecraft:dirt'
  const attempt = { variant, base: target, clickTick: null, clickFeet: null, placedAfterTicks: null, landedOn: null }
  let tick = 0
  let landed = 0
  for (; tick < 40 && landed < 4; tick++) {
    const p = feet()
    const rising = tick > 0 && bot.navigator.velocityY > 0
    const ready = variant === 'clear' ? p.y >= base.y + 1 : tick > 0 && !rising && p.y >= base.y + 1
    if (attempt.clickTick === null && tick > 0 && ready) {
      const runtime = bot.state.blockRuntimeIdAt(below.x, below.y, below.z) ?? 0
      const slot = bot.state.inventory.slotList()[hand.index]
      // Run 1: the second click sent the stale count 32 and the server rejected it (resent blocks). Follow the server only when
      // it reports a new count itself.
      if ((slot?.count ?? 0) !== hand.model) { hand.model = slot?.count ?? 0; hand.count = hand.model }
      const held = { ...hand.held, count: hand.count, stack_id: slot?.stackId ?? hand.held.stack_id }
      attempt.heldCount = hand.count; attempt.modelCount = slot?.count ?? null
      bot.navigator.clickBlock(queue, below, runtime, held, { face: 1, clickPos: { x: .5, y: 1, z: .5 }, hotbarSlot: hand.index })
      attempt.clickTick = tick; attempt.clickFeet = +p.y.toFixed(4)
    }
    const r = drive({ jump: tick === 0, pitch: 89 })
    if (attempt.placedAfterTicks === null && placed()) attempt.placedAfterTicks = tick - (attempt.clickTick ?? tick)
    landed = tick > 2 && r.onGround ? landed + 1 : 0
    await wait(50)
  }
  // A late update_block can still arrive.
  if (!placed()) await lookTicks({ ...centre(target) }, placed, 1000)
  attempt.placed = placed()
  if (attempt.placed) hand.count--
  attempt.landedOn = +feet().y.toFixed(4)
  attempt.onTop = Math.abs(feet().y - (base.y + 1)) < .01
  step('Place ' + variant, attempt)
  return attempt
}

async function pillarUp (column, tree) {
  const result = beginPhase('pillar')
  result.attempts = []; result.placedBlocks = []; result.logsFromPillar = []
  const hand = await holdItem('dirt')
  if (hand.error) { result.error = hand.error; return endPhase() }
  for (let level = 0; level < pillarHeight; level++) {
    const base = { x: column.x, y: Math.round(feet().y), z: column.z }
    // Two free blocks above the head while jumping; a tree log there is broken first.
    for (const dy of [2, 3]) {
      const above = { x: base.x, y: base.y + dy, z: base.z }
      const block = info(above.x, above.y, above.z)
      if (block?.name === LOG) result.logsFromPillar.push(await breakBlock(above, HAND_MS.log, 'log above pillar'))
      else if (block?.name === LEAVES) await breakBlock(above, HAND_MS.leaves, 'leaves above pillar')
    }
    const head = [2, 3].map(dy => info(base.x, base.y + dy, base.z))
    if (head.some(b => !isAir(b))) { result.error = `No headroom above ${key(base)}: ${head.map(b => b?.name ?? 'unknown').join(', ')}`; break }
    let attempt = await placeUnder(base, 'clear', hand)
    result.attempts.push(attempt)
    if (!attempt.placed) {
      await settle()
      attempt = await placeUnder(base, 'apex', hand)
      result.attempts.push(attempt)
    }
    if (!attempt.placed) { result.error = 'Placement rejected at ' + key(base); break }
    result.placedBlocks.push({ x: base.x, y: base.y, z: base.z })
    await settle()
  }
  // Remaining logs of the tree, now reachable from the top of the pillar.
  if (tree) {
    const gone = new Set()
    for (const log of tree.logs) {
      if (info(log.x, log.y, log.z)?.name !== LOG) { gone.add(key(log)); continue }
      const view = sight(eye(), log, gone)
      if (distance(eye(), centre(log)) > REACH || view.blocked) continue
      for (const leaf of view.leaves) await breakBlock(leaf, HAND_MS.leaves, 'leaves on ray (pillar)')
      const r = await breakBlock(log, HAND_MS.log, 'log from pillar', view.aim)
      result.logsFromPillar.push(r)
      if (r.broken) { gone.add(key(log)); lastLogBroken = Date.now() }
    }
  }
  const done = endPhase()
  await confirm(done)
  return done
}

async function descend (placedBlocks) {
  const result = beginPhase('descent')
  result.pops = []
  const stack = [...placedBlocks]
  while (stack.length) {
    const top = stack.at(-1)
    const p = feet()
    const pop = { block: top, feetBefore: +p.y.toFixed(4) }
    if (Math.abs(p.y - (top.y + 1)) > .01) { pop.error = 'Not standing on the top block'; result.pops.push(pop); break }
    pop.break = await breakBlock(top, HAND_MS.dirt, 'pillar dirt')
    if (!pop.break.broken) { pop.error = 'Dirt not broken'; result.pops.push(pop); break }
    stack.pop()
    pop.grounded = await settle()
    pop.feetAfter = +feet().y.toFixed(4)
    pop.fellOneBlock = Math.abs(pop.feetAfter - top.y) < .01
    result.pops.push(pop)
    step('Pop', pop)
  }
  result.left = stack
  const done = endPhase()
  await confirm(done)
  return done
}

async function main () {
  bot = new BotController(config, options => {
    client = createClient({
      host: options.host, port: options.port, version: options.version, username: options.username, transport: options.transport,
      offline: true, raknetBackend: 'jsp-raknet', skinData: { SelfSignedId: require('bedrock-protocol/src/datatypes/util').uuidFrom(options.username) },
      connectTimeout: 9000, pingTimeout: 5000,
      ...(options.transport === 'nethernet' ? { nethernet: { webrtcBackend: 'werift', signalling: 'http', serverKeyPath: './data/server-key.sha256', iceHost: options.iceHost } } : {})
    })
    client.on('correct_player_move_prediction', packet => {
      if (!phase || !packet.position) return
      phase.corrections.push({ tick: phase.tick, position: round({ ...packet.position, y: packet.position.y - EYE_HEIGHT }), predicted: phase.samples.at(-1)?.feet ?? null,
        delta: packet.delta ? round(packet.delta) : null, onGround: packet.on_ground ?? null })
      // Continue from the server's state so later ticks measure the model again.
      bot.state.position = { ...packet.position }
      if (packet.delta) bot.navigator.velocityY = packet.delta.y
      if (packet.on_ground !== undefined) bot.navigator.grounded = packet.on_ground
    })
    // Registered before the bot's own handler, so the old block is still known here.
    client.on('update_block', packet => {
      const p = packet.position
      if (!watched.has(key(p)) || (packet.layer ?? 0) !== 0) return
      const before = info(p.x, p.y, p.z)?.name ?? null
      setImmediate(() => report.blockChanges.push({ at: Date.now(), sinceLastLog: lastLogBroken && Date.now() - lastLogBroken, position: { x: p.x, y: p.y, z: p.z }, before, after: info(p.x, p.y, p.z)?.name ?? null }))
    })
    client.on('add_item_entity', packet => {
      report.drops.push({ at: Date.now(), sinceLastLog: lastLogBroken && Date.now() - lastLogBroken, id: String(packet.runtime_entity_id), name: itemName(packet.item?.network_id), count: packet.item?.count, position: round(packet.position) })
    })
    client.on('take_item_entity', packet => {
      report.pickups.push({ at: Date.now(), id: String(packet.runtime_entity_id), byBot: String(packet.target) === String(client.entityId) })
    })
    client.on('packet', packet => {
      const name = packet.data.name
      if (phase && WATCHED.test(name) && report.packets.length < 1500) report.packets.push({ at: Date.now(), name, params: plain(packet.data.params) })
    })
    return client
  })
  realStep = bot.navigator.step.bind(bot.navigator)
  bot.start()
  bot.enqueue('connect')
  await until(() => bot.state.status === 'spawned' && bot.state.position, 30000, 'spawn')
  await until(() => bot.state.inventory.known, 10000, 'inventory_content')
  await until(() => bot.state.coverage().complete, 20000, 'complete chunk coverage').catch(() => step('Chunks not complete after 20 s; continuing'))
  report.start = round(feet())
  report.dirtBefore = countOf('dirt')
  // SMOKE_MODE=feature: one real lumberjack round (src/farming.ts, birch on, bamboo off) around the current position.
  if (featureMode) {
    report.mode = 'feature'
    report.lumberReports = []
    bot.lumberjack.onReport = text => { step('Holzfäller: ' + text); report.lumberReports.push(text) }
    const { trunkBase, SPECIES } = require('../dist/trees.js')
    const base = treeGiven && trunkBase(bot.state, { x: treeGiven[0], y: treeGiven[1], z: treeGiven[2] }, SPECIES.birch)
    if (base) for (let y = base.y - 1; y < base.y + 12; y++) watched.add(key({ x: base.x, y, z: base.z }))
    report.base = base
    bot.lumberjack.configure({ bamboo: false, birch: true, spruce: false })
    const error = bot.lumberjack.start({ x: feet().x, z: feet().z, label: 'Smoke' }, true)
    if (error) { report.result = 'not-started'; report.error = error; return }
    await until(() => !bot.lumberjack.status().enabled, 900000, 'lumberjack round')
    report.lumberjack = bot.lumberjack.status()
    report.pillarLeft = bot.lumberjack.pillar.list()
    report.dirtAfter = countOf('dirt')
    report.saplingsAfter = countOf('birch_sapling')
    report.logsAfter = countOf('birch_log')
    if (base) report.baseColumn = Array.from({ length: 10 }, (_, i) => ({ y: base.y + i, name: info(base.x, base.y + i, base.z)?.name ?? null }))
    const seen = new Set()
    report.dropSummary = report.drops.filter(d => !seen.has(d.id) && seen.add(d.id)).reduce((all, d) => { all[d.name] = (all[d.name] ?? 0) + (d.count ?? 1); return all }, {})
    const summary = report.lumberReports.find(text => /gefällt/.test(text))
    const replanted = !base || report.baseColumn[0].name === 'minecraft:birch_sapling'
    const logsLeft = base ? report.baseColumn.filter(b => b.name === LOG).length : 0
    report.result = summary && !report.pillarLeft.length && replanted && !logsLeft ? 'passed' : 'check-report'
    return
  }

  if (report.dirtBefore < pillarHeight) { report.result = 'no-dirt'; report.error = `Needs ${pillarHeight} dirt in the inventory, has ${report.dirtBefore}`; return }

  // ---- tree ----
  const tree = report.tree = scanTree(treeGiven)
  step('Tree', { base: tree.base, logs: tree.logs?.length, soil: tree.soil, upright: tree.upright, naturalLeaves: tree.naturalLeaves, isTree: tree.isTree, error: tree.error })
  if (tree.error) { report.result = 'scan-failed'; return }
  if (!tree.isTree) { report.result = 'not-a-natural-tree'; return }
  for (const log of tree.logs) watched.add(key(log))
  for (const log of tree.logs) for (let dx = -3; dx <= 3; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
    if (info(log.x + dx, log.y + dy, log.z + dz)?.name === LEAVES) watched.add(key({ x: log.x + dx, y: log.y + dy, z: log.z + dz }))
  }
  report.leavesWatched = [...watched].length - tree.logs.length
  const stands = report.stands = chooseStand(tree)
  if (!stands.length) { report.result = 'no-stand'; return }
  bot.navigator.step = () => {}
  const walkError = await navigateTo({ x: stands[0].x, z: stands[0].z })
  if (walkError) { report.result = 'navigation-failed'; report.error = walkError; return }
  report.standAt = round(feet())
  // Empty hand: select an empty hotbar slot if there is one (dirt in the hand breaks as fast, but keeps the test clean).
  const emptySlot = bot.state.inventory.slotList().findIndex((slot, i) => i < 9 && !slot)
  if (emptySlot >= 0) {
    queue('mob_equipment', { runtime_entity_id: client.entityId, item: bot.state.inventory.packetItem(emptySlot), slot: emptySlot, selected_slot: emptySlot, window_id: 'inventory' })
    await wait(300)
  }
  const ground = report.ground = { breaks: [], unreachable: [] }
  const gone = new Set()
  let durationTested = false; let throughLeavesTested = false
  for (const log of tree.logs) {
    const view = sight(eye(), log, gone)
    if (distance(eye(), centre(log)) > REACH || view.blocked) { ground.unreachable.push({ ...log, reach: +distance(eye(), centre(log)).toFixed(2), blocked: view.blocked }); continue }
    if (!view.leaves.length && !durationTested) {
      durationTested = true
      ground.earlyPredict = await breakBlock(log, HAND_MS.log / 2, 'log, predicted after half the hand time', view.aim)
      if (ground.earlyPredict.broken) { gone.add(key(log)); lastLogBroken = Date.now(); continue }
    }
    if (view.leaves.length && !throughLeavesTested) {
      throughLeavesTested = true
      ground.throughLeaves = { leaves: view.leaves, ...(await breakBlock(log, HAND_MS.log, 'log through leaves (diagnosis)', view.aim)) }
      if (ground.throughLeaves.broken) { gone.add(key(log)); lastLogBroken = Date.now(); continue }
    }
    for (const leaf of view.leaves) ground.breaks.push(await breakBlock(leaf, HAND_MS.leaves, 'leaves on ray'))
    const r = await breakBlock(log, HAND_MS.log, 'log', view.aim)
    ground.breaks.push(r)
    if (r.broken) { gone.add(key(log)); lastLogBroken = Date.now() }
  }
  step('Ground phase', { broken: gone.size, unreachable: ground.unreachable.length })

  // ---- pillar and descent ----
  const column = pillarGiven ? { x: pillarGiven[0], z: pillarGiven[1] } : { x: tree.base.x, z: tree.base.z }
  report.pillarColumn = column
  bot.navigator.step = () => {}
  const toColumn = await navigateTo({ x: column.x, z: column.z, ...(pillarGiven ? {} : { y: tree.base.y }) })
  if (toColumn) { report.result = 'pillar-column-not-reached'; report.error = toColumn; return }
  for (let dy = 0; dy < pillarHeight; dy++) watched.add(key({ x: column.x, y: Math.round(feet().y) + dy, z: column.z }))
  report.pillar = await pillarUp(column, pillarGiven ? null : tree)
  report.descent = await descend(report.pillar.placedBlocks)
  report.logsLeft = tree.logs.filter(log => info(log.x, log.y, log.z)?.name === LOG)

  // ---- watch ----
  if (watchSeconds > 0) {
    step(`Watching leaf decay and drops for ${watchSeconds} s`)
    bot.navigator.step = realStep
    await wait(watchSeconds * 1000)
  }
  report.dirtAfter = countOf('dirt')
  report.leafDecays = report.blockChanges.filter(c => c.before === LEAVES && c.after !== LEAVES).map(c => c.sinceLastLog)
  // A reconnect resends add_item_entity for items still lying around (run 1 counted 14 logs for 5), so count each ID once.
  const seen = new Set()
  report.dropSummary = report.drops.filter(d => !seen.has(d.id) && seen.add(d.id)).reduce((all, d) => { all[d.name] = (all[d.name] ?? 0) + (d.count ?? 1); return all }, {})
  const ok = report.pillar.placedBlocks.length === pillarHeight && report.pillar.agrees && report.descent.left.length === 0 && report.descent.agrees &&
    report.descent.pops.every(p => p.fellOneBlock)
  report.result = ok ? (report.logsLeft.length ? 'passed-logs-left' : 'passed') : 'deviations'
}

main().catch(error => { report.error = error.stack || String(error); console.error(report.error); process.exitCode = 1 }).finally(() => {
  if (bot) { report.finalState = plain(bot.state.snapshot()); bot.stop() }
  fs.mkdirSync('data', { recursive: true })
  fs.writeFileSync('data/pillar-smoke-result.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ result: report.result, error: report.error, ground: report.ground && { unreachable: report.ground.unreachable.length, earlyPredict: report.ground.earlyPredict?.broken, throughLeaves: report.ground.throughLeaves?.broken },
    pillar: report.pillar && { placed: report.pillar.placedBlocks.length, agrees: report.pillar.agrees, error: report.pillar.error }, descent: report.descent && { left: report.descent.left.length, agrees: report.descent.agrees },
    leafDecays: report.leafDecays?.length, drops: report.dropSummary }))
  console.log('Report: data/pillar-smoke-result.json')
  setTimeout(() => process.exit(process.exitCode || 0), 1000)
})
