// Explicit live test for ladder and vine climbing. Logs in as its own bot instance (stop the regular bot first, it uses the same name).
// SMOKE_LADDER="x y z": any block of a ladder column; the script measures from its lowest block (the bot stands in it, on the floor
// below). Optional SMOKE_VINE="x y z": a block of a vine on a wall, measured the same way. The bot must start within 12 blocks of the
// lowest block and on its level; reaching the ladder is not part of the test. For each climbable the script walks to the bottom with the normal navigation, then
// drives raw player_auth_input packets per tick and predicts each tick with the bot's climbing model (terrain.move):
//   jump   - hold Jump without horizontal input; slideProbe - claim to stay at the top so the server's corrections show its slide;
//            slide - slide down without any input
//   push   - push against the wall up to the top block, then towards the exit (a neighbour column with a standing surface at the
//            top: the wall top, a side or the back), whose block keeps lifting the bot until it stands there
//   descent - from the exit, walk back into the shaft and slide down without input
// Every server correction is recorded with the predicted position of that tick, and each phase end is confirmed by reconnecting.
// It never edits blocks. Report: data/climb-smoke-result.json.
const fs = require('node:fs')
const { createClient } = require('bedrock-protocol')
const { readConfig } = require('../dist/config.js')
const { BotController } = require('../dist/bot.js')
const { EYE_HEIGHT } = require('../dist/pathfinder.js')
const { JUMP_SPEED } = require('../dist/terrain.js')

const config = readConfig()
const coordinates = name => {
  const raw = process.env[name]?.trim()
  if (!raw) return null
  const values = raw.split(/[\s,]+/).map(Number)
  if (values.length !== 3 || !values.every(Number.isInteger)) throw new Error(`${name} must be "x y z"`)
  return { x: values[0], y: values[1], z: values[2] }
}
const ladder = coordinates('SMOKE_LADDER'); const vine = coordinates('SMOKE_VINE')
if (!ladder && !vine) throw new Error('Set SMOKE_LADDER="x y z" (lowest ladder block) and/or SMOKE_VINE="x y z"')
let registry
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const plain = value => JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'bigint' ? item.toString() : item))
const round = p => ({ x: +p.x.toFixed(4), y: +p.y.toFixed(4), z: +p.z.toFixed(4) })
const DIRECTIONS = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] }
const CLIMB_LIFT = .2
const report = { checkedAt: new Date().toISOString(), result: 'failed', host: config.host, version: config.version, climbables: [] }
let bot, client
// The phase currently driven by raw inputs; corrections are recorded into it.
let phase = null
let velocity = { x: 0, z: 0 }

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

// Block state, our collision boxes and the wall side of every climbable block in the column, bottom to top.
function describeColumn (start) {
  const w = bot.state
  registry ??= require('prismarine-registry')('bedrock_' + w.blockVersion)
  const blocks = []
  for (let y = start.y; y < start.y + 64; y++) {
    if (!w.terrain.climbableAt({ x: start.x + .5, y, z: start.z + .5 })) break
    const id = w.stateAt(start.x, y, start.z)
    const state = registry.blockStates[id]
    const boxes = w.collisionAt(start.x, y, start.z)?.boxes ?? null
    // The 3/16 ladder panel from minecraft-data: the side it lies on is the wall the ladder hangs on.
    const panel = boxes?.length === 1 ? (boxes[0][0] >= .8 ? 'east' : boxes[0][3] <= .2 ? 'west' : boxes[0][2] >= .8 ? 'south' : boxes[0][5] <= .2 ? 'north' : null) : null
    const walls = Object.entries(DIRECTIONS).filter(([, [dx, dz]]) =>
      (w.collisionAt(start.x + dx, y, start.z + dz)?.boxes ?? []).some(b => b[0] === 0 && b[2] === 0 && b[3] === 1 && b[5] === 1 && b[4] >= 1)).map(([side]) => side)
    blocks.push({ y, name: state?.name ?? null, stateId: id, states: plain(state?.states ?? null), boxes, panel, walls })
  }
  return blocks
}

function yawToward (side) {
  const [dx, dz] = DIRECTIONS[side]
  return Math.atan2(-dx, dz) * 180 / Math.PI
}

// One tick of raw input, predicted with the bot's own climbing model. A tick the model refuses claims the old position.
function drive (control) {
  const w = bot.state; const nav = bot.navigator
  const from = feet()
  const grounded = nav.grounded
  const damping = grounded ? .546 : .91; const factor = grounded ? .098 : .0196
  const yaw = control.yaw * Math.PI / 180
  velocity = { x: velocity.x * damping - Math.sin(yaw) * factor * control.input, z: velocity.z * damping + Math.cos(yaw) * factor * control.input }
  const climbing = w.terrain.climbableAt(from)
  const jumpStart = !!control.jumpStart && grounded
  // claimStill reports the old position on purpose: the server then corrects with its own trajectory, which measures it directly.
  const motion = control.claimStill ? null : w.terrain.move(from, velocity.x, velocity.z, jumpStart ? JUMP_SPEED : nav.velocityY, jumpStart ? false : grounded, nav.fallFrom)
  let position = from; let velocityY = nav.velocityY; let onGround = grounded
  if (motion) {
    position = motion.position; velocityY = motion.velocityY; onGround = motion.onGround
    velocity = { x: motion.dx, z: motion.dz }
    // Held Jump on a climbable lifts like a horizontal collision (vanilla), which terrain.move only models for the jump tick.
    if (control.jumpHeld && climbing) velocityY = CLIMB_LIFT
  } else {
    if (!control.claimStill) phase.refused++
    velocity = { x: 0, z: 0 }
  }
  nav.velocityY = velocityY; nav.grounded = onGround
  if (onGround || w.terrain.climbableAt(position)) nav.fallFrom = position.y
  nav.yaw = control.yaw
  const eye = { ...position, y: position.y + EYE_HEIGHT }
  nav.sendInput((name, params) => client.queue(name, params), eye, { x: velocity.x * damping, y: velocityY, z: velocity.z * damping },
    control.input, onGround, jumpStart, { ascend: !!control.jumpHeld })
  w.position = eye
  phase.tick++
  if (phase.samples.length < 400) phase.samples.push({ tick: phase.tick, feet: round(position), velocityY: +velocityY.toFixed(4), onGround, climbing, input: control.input, jump: !!control.jumpHeld || jumpStart, refused: !motion })
  return { position, onGround }
}

// Runs control(tick, feet) every 50 ms until it returns null or the tick limit is reached.
async function run (name, limit, control) {
  phase = { name, tick: 0, refused: 0, samples: [], corrections: [], start: round(feet()) }
  velocity = { x: 0, z: 0 }
  let next = Date.now()
  for (let i = 0; i < limit; i++) {
    const c = control(i, feet())
    if (!c) break
    drive(c)
    next += 50
    await wait(Math.max(0, next - Date.now()))
  }
  const result = phase
  result.ticks = result.tick
  result.predictedEnd = round(feet())
  phase = null
  console.log(name, JSON.stringify({ ticks: result.ticks, refused: result.refused, corrections: result.corrections.length, end: result.predictedEnd }))
  return result
}

// Idle ticks (no input) until the bot stands still on the ground for 10 ticks.
const settle = (ticks = 10) => { let still = 0; return () => { still = bot.navigator.grounded ? still + 1 : 0; return still > ticks ? null : { yaw: bot.navigator.yaw, input: 0 } } }

async function confirm (result) {
  bot.enqueue('disconnect'); await wait(800); bot.enqueue('connect')
  await until(() => bot.state.status === 'spawned' && bot.state.position && Math.abs(bot.state.position.y) < 1000, 30000, 'respawn')
  await until(() => bot.state.coverage().complete, 20000, 'chunks').catch(() => {})
  const server = feet()
  result.serverEnd = round(server)
  result.offset = round({ x: server.x - result.predictedEnd.x, y: server.y - result.predictedEnd.y, z: server.z - result.predictedEnd.z })
  result.agrees = Math.hypot(result.offset.x, result.offset.z) < .3 && Math.abs(result.offset.y) < .2
  console.log('confirmed', JSON.stringify({ phase: result.name, server: result.serverEnd, offset: result.offset }))
}

async function navigateTo (target) {
  bot.navigator.step = realStep
  bot.enqueue({ type: 'navigate', x: target.x, z: target.z, y: target.y })
  await wait(200)
  await until(() => !['planning', 'moving'].includes(bot.state.navigation.status), 60000, 'navigation')
  bot.navigator.step = () => {}
  return bot.state.navigation.status === 'arrived' ? null : bot.state.navigation.message
}

let realStep
async function measure (kind, given) {
  const entry = { kind, given, phases: [] }
  report.climbables.push(entry)
  const climbable = y => bot.state.terrain.climbableAt({ x: given.x + .5, y, z: given.z + .5 })
  if (!climbable(given.y)) {
    entry.error = `No climbable block known at ${given.x} ${given.y} ${given.z}: ${bot.state.blockNameAt(given.x, given.y, given.z)}`
    return
  }
  // Any block of the column may be given; the measurement starts at its lowest block.
  let lowest = given.y
  while (lowest > given.y - 64 && climbable(lowest - 1)) lowest--
  const bottom = entry.bottom = { ...given, y: lowest }
  entry.column = describeColumn(bottom)
  const top = entry.column.at(-1).y
  const exitY = top + 1
  const wall = entry.column[0].panel ?? entry.column[0].walls[0] ?? null
  entry.height = entry.column.length; entry.wall = wall
  entry.panelMatchesWall = entry.column.map(block => block.panel === null || block.walls.includes(block.panel))
  console.log(kind, JSON.stringify({ height: entry.height, wall, panels: entry.column.map(b => b.panel), walls: entry.column.map(b => b.walls) }))
  if (!wall) { entry.error = 'No wall next to the lowest block'; return }
  // Reaching the ladder is not under test: the bot has to start close to it, on the level of its lowest block or on the wall top.
  const start = feet()
  entry.startDistance = +Math.hypot(start.x - bottom.x - .5, start.z - bottom.z - .5).toFixed(2)
  // A bot left hanging in the column by an earlier run (no exit, or stopped mid-climb) slides down first.
  const hanging = Math.floor(start.x) === bottom.x && Math.floor(start.z) === bottom.z && bot.state.terrain.climbableAt(start)
  const startsOnTop = !hanging && Math.abs(start.y - exitY) < .5
  if (entry.startDistance > 12 || (Math.abs(start.y - bottom.y) > 1.5 && !startsOnTop && !hanging)) {
    entry.error = `Bot starts ${entry.startDistance} blocks away at feet ${start.y.toFixed(2)}; move it within 12 blocks of the ladder (${bottom.x} ${bottom.y} ${bottom.z}), on the level of its bottom (${bottom.y}) or of the wall top (${exitY}), before starting`
    return
  }
  const yaw = yawToward(wall)
  // Exits: every neighbour column with a standing surface at exit height, straight ahead (the wall top) first.
  const exits = Object.keys(DIRECTIONS).filter(side => bot.state.canStandAt(bottom.x + DIRECTIONS[side][0] + .5, bottom.z + DIRECTIONS[side][1] + .5, exitY))
    .sort((a, b) => (b === wall) - (a === wall))
  entry.exits = exits
  // On the top, the exit the bot stands closest to; otherwise the preferred one.
  const exit = startsOnTop && exits.length
    ? exits.reduce((best, side) => Math.hypot(start.x - bottom.x - .5 - DIRECTIONS[side][0], start.z - bottom.z - .5 - DIRECTIONS[side][1]) <
      Math.hypot(start.x - bottom.x - .5 - DIRECTIONS[best][0], start.z - bottom.z - .5 - DIRECTIONS[best][1]) ? side : best)
    : exits[0] ?? null
  entry.exit = exit
  const opposite = side => Object.keys(DIRECTIONS).find(other => DIRECTIONS[other][0] === -DIRECTIONS[side][0] && DIRECTIONS[other][1] === -DIRECTIONS[side][1])
  const atBottom = async () => {
    const error = await navigateTo(bottom)
    if (error) throw new Error(`${kind}: bottom not reachable: ${error}`)
  }
  // From the exit column, walk back into the shaft and slide down without input.
  const descend = async name => {
    const [ex, ez] = DIRECTIONS[exit]
    const back = yawToward(opposite(exit))
    // A bot already standing on the exit next to the shaft (possibly with its centre over the shaft, where the planner cannot
    // start) begins right there; otherwise it walks onto the exit block first.
    const p = feet()
    const ready = Math.abs(p.y - exitY) < .05 && Math.abs(p.x - bottom.x - .5 - ex * .5) <= 1 && Math.abs(p.z - bottom.z - .5 - ez * .5) <= 1
    if (!ready) {
      const error = await navigateTo({ x: bottom.x + ex, y: exitY, z: bottom.z + ez })
      if (error) throw new Error(`${kind}: exit ${exit} not reachable: ${error}`)
    }
    let entered = false; let grounded = 0
    const descent = await run(name, (entry.height + 4) * 20, (i, p) => {
      // Slow input (about .03 per tick) released as soon as the bot leaves the wall top over the shaft, so the drift stays inside the column.
      if (!entered && Math.floor(p.x) === bottom.x && Math.floor(p.z) === bottom.z && (!bot.navigator.grounded || bot.state.terrain.climbableAt(p))) entered = true
      grounded = entered && bot.navigator.grounded && p.y < exitY - .5 ? grounded + 1 : 0
      return grounded > 10 ? null : { yaw: back, input: entered ? 0 : .15 }
    })
    descent.reachedBottom = Math.abs(feet().y - bottom.y) < .05
    entry.phases.push(descent)
    await confirm(descent)
    if (!descent.reachedBottom || !descent.agrees) throw new Error(`${kind}: descent did not end confirmed at the bottom`)
  }

  // 0. A bot left in the column or on the wall top by an earlier run measures the slide or the descent first and so gets down again.
  if (hanging) {
    const slideFromStart = await run('slideFromStart', (entry.height + 4) * 20, settle())
    entry.phases.push(slideFromStart)
    await confirm(slideFromStart)
  }
  if (startsOnTop) {
    if (!exit) throw new Error(`${kind}: the bot starts on top, but no neighbour column has a standing surface at ${exitY}`)
    await descend('descentFromStart')
  }

  await atBottom()
  // 1. Hold Jump for 30 ticks without horizontal input, then slide down without input.
  const jump = await run('jump', 30, i => ({ yaw, input: 0, jumpStart: i === 0, jumpHeld: true }))
  jump.peak = Math.max(...jump.samples.map(s => s.feet.y))
  entry.phases.push(jump)
  // The server's own slide: corrections while the bot claims to stay at the top give position and speed per correction.
  const probe = await run('slideProbe', 40, () => ({ yaw, input: 0, claimStill: true }))
  probe.speeds = probe.corrections.slice(1).map((c, i) => {
    const before = probe.corrections[i]
    const ticks = Number(c.serverTick) - Number(before.serverTick)
    return ticks > 0 ? +((c.position.y - before.position.y) / ticks).toFixed(4) : null
  })
  entry.phases.push(probe)
  const slide = await run('slide', 200, settle())
  entry.phases.push(slide)
  await confirm(slide)

  // 2. Push against the wall up to the top block, then against the exit side: its block below the exit keeps lifting the bot
  //    until the body clears it. Without an exit the bot climbs to the top and stops after the tick limit.
  await atBottom()
  let still = 0
  const exitYaw = exit ? yawToward(exit) : yaw
  const push = await run('push', (entry.height + 4) * 20, (i, p) => {
    still = bot.navigator.grounded && p.y >= exitY - .01 ? still + 1 : 0
    return still > 10 ? null : { yaw: p.y >= exitY - 1 ? exitYaw : yaw, input: still ? 0 : 1 }
  })
  push.reachedExit = bot.navigator.grounded && feet().y >= exitY - .01
  entry.phases.push(push)
  await confirm(push)

  // 3. Back down, so the bot ends at the bottom.
  if (push.reachedExit && push.agrees) await descend('descent')
  else entry.descentSkipped = push.reachedExit ? 'push end not confirmed by the server' : 'no exit on top of the wall'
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
      const predicted = phase.samples.at(-1)?.feet ?? null
      phase.corrections.push({ tick: phase.tick, position: round({ ...packet.position, y: packet.position.y - EYE_HEIGHT }), predicted,
        delta: packet.delta ? round(packet.delta) : null, onGround: packet.on_ground ?? null, type: plain(packet.prediction_type ?? null), serverTick: plain(packet.tick ?? null) })
      // Continue from the server's state so later ticks measure the model again instead of an accumulated error.
      bot.state.position = { ...packet.position }
      if (packet.delta) { bot.navigator.velocityY = packet.delta.y; velocity = { x: packet.delta.x, z: packet.delta.z } }
      if (packet.on_ground !== undefined) bot.navigator.grounded = packet.on_ground
    })
    return client
  })
  realStep = bot.navigator.step.bind(bot.navigator)
  bot.navigator.step = () => {}
  bot.start()
  bot.enqueue('connect')
  await until(() => bot.state.status === 'spawned' && bot.state.position, 30000, 'spawn')
  await until(() => bot.state.coverage().complete, 20000, 'complete chunk coverage').catch(() => console.log('Chunks not complete after 20 s; measuring anyway'))
  report.start = round(feet())
  if (ladder) await measure('ladder', ladder)
  if (vine) await measure('vine', vine)
  const phases = report.climbables.flatMap(entry => entry.phases)
  report.summary = phases.map(p => ({ phase: p.name, ticks: p.ticks, refused: p.refused, corrections: p.corrections.length, agrees: p.agrees ?? null, offset: p.offset ?? null }))
  report.result = report.climbables.some(entry => entry.error) ? 'incomplete'
    : phases.filter(p => p.name !== 'slideProbe').every(p => p.corrections.length === 0 && p.refused === 0 && p.agrees !== false) ? 'passed' : 'deviations'
}

main().catch(error => { report.error = error.stack || String(error); console.error(report.error); process.exitCode = 1 }).finally(() => {
  if (bot) { report.finalState = plain(bot.state.snapshot()); bot.stop() }
  fs.mkdirSync('data', { recursive: true })
  fs.writeFileSync('data/climb-smoke-result.json', JSON.stringify(report, null, 2) + '\n')
  const problems = report.climbables.filter(entry => entry.error).map(entry => entry.kind + ': ' + entry.error)
  console.log(JSON.stringify({ result: report.result, summary: report.summary, problems, error: report.error }))
  setTimeout(() => process.exit(process.exitCode || 0), 1000)
})
