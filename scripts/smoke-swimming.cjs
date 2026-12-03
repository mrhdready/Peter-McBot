// Live test: moves a dedicated player through source water, holds after Stop, then returns to the supplied shore.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { BotController } = require('../dist/bot.js')
const { readConfig } = require('../dist/config.js')
const { createClient } = require('bedrock-protocol')
const { EYE_HEIGHT } = require('../dist/pathfinder.js')
if (process.env.BOT_NAME !== 'MCBotSwim') throw new Error('Use the dedicated BOT_NAME=MCBotSwim')
const target = name => {
  const value = JSON.parse(process.env[name] || 'null')
  assert.ok(value && Object.keys(value).sort().join(',') === 'x,z' && [value.x, value.z].every(n => Number.isInteger(n) && Math.abs(n) <= 30000000), `Set ${name} to a JSON object with integer x,z`)
  return value
}
const water = target('SWIM_WATER_TARGET'); const shore = target('SWIM_SHORE_TARGET')
const seconds = Number(process.env.SWIM_HOLD_SECONDS || 900)
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 7200, 'SWIM_HOLD_SECONDS must be 1..7200')
const config = readConfig(process.env)
const report = { checkedAt: new Date().toISOString(), player: config.username, water, shore, seconds, result: 'failed', samples: [] }
const bot = new BotController(config, o => createClient({
  host: o.host, port: o.port, version: o.version, username: o.username, transport: o.transport,
  offline: true, raknetBackend: 'jsp-raknet', connectTimeout: 9000, pingTimeout: 5000,
  skinData: { SelfSignedId: require('bedrock-protocol/src/datatypes/util').uuidFrom(o.username) },
  ...(o.transport === 'nethernet' ? { nethernet: { signalling: 'http', webrtcBackend: 'werift', serverKeyPath: './data/server-key.sha256', iceHost: o.iceHost } } : {})
}))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 60000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    assert.ok(!['dead', 'error'].includes(bot.state.status), bot.state.lastError)
    if (predicate(bot.state)) return
    await wait(50)
  }
  throw new Error('Timed out: ' + JSON.stringify(bot.state.snapshot()))
}
const navigate = async destination => {
  bot.enqueue({ type: 'navigate', ...destination })
  await wait(150)
  await until(w => !['idle', 'planning', 'moving'].includes(w.navigation.status), 180000)
  assert.equal(bot.state.navigation.status, 'arrived', bot.state.navigation.message)
}
const sample = second => {
  const w = bot.state
  return { second, position: { ...w.position }, server: w.lastServerPosition, health: w.health, air: w.airSupply, corrections: w.navigation.corrections }
}
const reconnect = async () => {
  bot.enqueue('disconnect'); await wait(500); bot.enqueue('connect')
  await until(w => w.status === 'spawned' && w.coverage().complete && w.health !== null && w.airSupply !== null)
}
async function main () {
  bot.start(); bot.enqueue('connect')
  await until(w => w.status === 'spawned' && w.coverage().complete && w.health !== null && w.airSupply !== null)
  report.start = sample(0)
  await navigate(water)
  report.waterArrival = sample(0)
  const w = bot.state
  assert.ok(w.terrain.inWater({ ...w.position, y: w.position.y - EYE_HEIGHT }), 'Water target did not enter water')
  // Start a real second water leg so Stop is exercised while navigation is active.
  const neighbour = [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => ({ x: water.x + dx, z: water.z + dz }))
    .find(p => w.terrain.swimFeetAt(p.x + .5, p.z + .5, w.position.y - EYE_HEIGHT) !== null)
  assert.ok(neighbour, 'No loaded water neighbour for the Stop test')
  bot.enqueue({ type: 'navigate', ...neighbour })
  await until(w => w.navigation.status === 'moving')
  await wait(200)
  bot.enqueue('stop_navigation')
  await until(w => w.navigation.status === 'stopped')
  await wait(1000)
  const stopped = report.stopped = sample(0)
  assert.ok(stopped.health > 0 && stopped.air > 0)
  report.minAir = stopped.air
  const began = Date.now()
  for (let second = 1; second <= seconds; second++) {
    await wait(Math.max(0, began + second * 1000 - Date.now()))
    const current = sample(second)
    report.lastSample = current
    report.minAir = Math.min(report.minAir, current.air)
    assert.equal(w.status, 'spawned', w.lastError)
    assert.equal(w.navigation.status, 'stopped', w.navigation.message)
    assert.ok(current.health >= stopped.health, 'Health decreased after Stop')
    assert.ok(current.air >= stopped.air * .9, 'Air supply did not stay near full after Stop')
    assert.ok(Math.hypot(current.position.x - stopped.position.x, current.position.z - stopped.position.z) < .25, 'Horizontal drift after Stop')
    if (second % 30 === 0 || second === seconds) { report.samples.push(current); console.log('FLOAT', JSON.stringify(current)) }
  }
  report.elapsedMs = Date.now() - began
  const held = sample(seconds)
  await reconnect()
  report.serverHold = sample(seconds)
  assert.ok(Math.hypot(w.lastServerPosition.x - held.position.x, w.lastServerPosition.z - held.position.z) < .4, 'Server did not confirm the held position')
  assert.ok(w.health >= stopped.health && w.airSupply >= stopped.air, 'Reconnect reported lost health or air')
  await navigate(shore)
  report.shoreArrival = sample(seconds)
  assert.ok(w.canStandAt(w.position.x, w.position.z, w.position.y - EYE_HEIGHT), 'Shore target is not dry supporting ground')
  const landed = { ...w.position }
  await reconnect()
  report.serverShore = sample(seconds)
  assert.ok(Math.hypot(w.lastServerPosition.x - landed.x, w.lastServerPosition.z - landed.z) < .4 && Math.abs(w.lastServerPosition.y - landed.y) < .2, 'Server did not confirm the shore exit')
  report.result = 'passed'
}
main().catch(error => { report.failureState = bot.state.snapshot(); report.error = error.stack || String(error); console.error(report.error); process.exitCode = 1 }).finally(() => {
  bot.stop()
  fs.mkdirSync('data', { recursive: true })
  fs.writeFileSync('data/swimming-smoke-result.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ result: report.result, seconds, elapsedMs: report.elapsedMs, error: report.error }))
  setTimeout(() => process.exit(process.exitCode || 0), 1000)
})
