// Explicit live test for viewer phase P4: logs in as its own bot instance (stop the regular bot first, it uses the same name),
// stands still and records for SMOKE_WATCH seconds (default 60) the metadata of other players and sheep: add_player,
// add_entity (sheep only) and set_entity_data. It also keeps a skin summary from player_list (no pixel data).
// Test setup: a second player sneaks, stands up, lies down in a bed and gets up again; a dyed sheep stands nearby.
// Report: data/poses-smoke-result.json. Each metadata entry lists the set `flags` names and the raw player_flags /
// flags_extended values, so pose bits can be matched to what the player did at that time (`at` in ms).
const fs = require('node:fs')
const { createClient } = require('bedrock-protocol')
const { readConfig } = require('../dist/config.js')
const { BotController } = require('../dist/bot.js')

const config = readConfig()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const plain = value => JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'bigint' ? item.toString() : item))
const shortType = type => String(type ?? '').replace(/^minecraft:/, '')
const watchSeconds = Number(process.env.SMOKE_WATCH || 60)
if (!Number.isInteger(watchSeconds) || watchSeconds < 1 || watchSeconds > 600) throw new Error('SMOKE_WATCH must be 1..600 seconds')
const MAX_DATA = 200

const report = { checkedAt: new Date().toISOString(), result: 'failed', host: config.host, seconds: watchSeconds, counts: {}, players: {}, sheep: {}, skins: {}, summary: {} }
const tracked = new Map() // runtime ID -> report entry (player or sheep)
let started = 0
let bot

const at = () => started > 0 ? Date.now() - started : 0

/** Compact view of one metadata list: set flag names, raw pose-related values and every other key with its value. */
function metadataView (entries) {
  const view = { flags: null, player_flags: null, flags_extended: null, other: {} }
  for (const entry of entries ?? []) {
    const key = String(entry.key)
    if (key === 'flags') view.flags = Object.keys(entry.value ?? {}).filter(name => name !== '_value' && entry.value[name] === true).sort()
    else if (key === 'player_flags') view.player_flags = entry.value
    else if (key === 'flags_extended') view.flags_extended = plain(entry.value)
    else view.other[key] = plain(entry.value)
  }
  return view
}

function skinView (skin) {
  if (!skin) return null
  let geometry = null
  try { geometry = JSON.parse(skin.skin_resource_pack || '{}')?.geometry?.default ?? null } catch { geometry = 'unparsable' }
  return {
    skin_id: skin.skin_id, full_skin_id: skin.full_skin_id, geometry, arm_size: skin.arm_size, persona: skin.persona, premium: skin.premium,
    skin: skin.skin_data ? { width: skin.skin_data.width, height: skin.skin_data.height, bytes: skin.skin_data.data?.length } : null,
    cape: skin.cape_data ? { width: skin.cape_data.width, height: skin.cape_data.height } : null,
    personaPieces: Array.isArray(skin.personal_pieces) ? skin.personal_pieces.length : null,
    geometryDataBytes: typeof skin.geometry_data === 'string' ? skin.geometry_data.length : null
  }
}

function onPacket (name, params) {
  report.counts[name] = (report.counts[name] || 0) + 1
  if (name === 'player_list') {
    for (const record of params.records?.records ?? []) {
      if (params.records.type !== 'add') continue
      report.skins[String(record.uuid)] = { name: String(record.username ?? ''), at: at(), ...skinView(record.skin_data) }
    }
    return
  }
  if (name === 'add_player') {
    const id = String(params.runtime_id)
    const entry = { name: String(params.username ?? ''), uuid: String(params.uuid ?? ''), addedAt: at(), add: metadataView(params.metadata), data: [] }
    report.players[id] = entry
    tracked.set(id, entry)
    return
  }
  if (name === 'add_entity') {
    if (shortType(params.entity_type) !== 'sheep') return
    const id = String(params.runtime_id)
    const entry = { addedAt: at(), add: metadataView(params.metadata), data: [] }
    report.sheep[id] = entry
    tracked.set(id, entry)
    return
  }
  if (name === 'set_entity_data') {
    const entry = tracked.get(String(params.runtime_entity_id))
    if (entry && entry.data.length < MAX_DATA) entry.data.push({ at: at(), ...metadataView(params.metadata) })
  }
}

/** Per tracked entity: every distinct flag set and raw player_flags / flags_extended value seen, in order of appearance. */
function summarise () {
  for (const [group, entries] of [['players', report.players], ['sheep', report.sheep]]) {
    for (const [id, entry] of Object.entries(entries)) {
      const seen = { flags: [], player_flags: [], flags_extended: [], otherKeys: new Set() }
      for (const view of [entry.add, ...entry.data]) {
        for (const field of ['flags', 'player_flags', 'flags_extended']) {
          if (view[field] === null) continue
          const text = JSON.stringify(view[field])
          if (!seen[field].some(item => JSON.stringify(item) === text)) seen[field].push(view[field])
        }
        for (const key of Object.keys(view.other)) seen.otherKeys.add(key)
      }
      report.summary[group + ':' + id] = { name: entry.name ?? 'sheep', updates: entry.data.length, ...seen, otherKeys: [...seen.otherKeys].sort() }
    }
  }
}

async function until (predicate, ms, label) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (['dead', 'error'].includes(bot.state.status)) throw new Error('Bot ' + bot.state.status + ': ' + bot.state.lastError)
    if (predicate()) return
    await wait(50)
  }
  throw new Error('Timed out waiting for ' + label)
}

async function main () {
  bot = new BotController(config, options => {
    const client = createClient({
      host: options.host, port: options.port, version: options.version, username: options.username, transport: options.transport,
      offline: true, raknetBackend: 'jsp-raknet', skinData: { SelfSignedId: require('bedrock-protocol/src/datatypes/util').uuidFrom(options.username) },
      connectTimeout: 9000, pingTimeout: 5000, conLog: console.log,
      ...(options.transport === 'nethernet' ? { nethernet: { webrtcBackend: 'werift', signalling: 'http', serverKeyPath: './data/server-key.sha256', iceHost: options.iceHost } } : {})
    })
    // Recorded from the first packet on: players and sheep near the spawn arrive before the bot counts as spawned.
    client.on('packet', packet => {
      const name = packet.data.name
      if (started === -1) return
      if (['player_list', 'add_player', 'add_entity', 'set_entity_data'].includes(name)) onPacket(name, packet.data.params)
    })
    return client
  })
  bot.start()
  bot.enqueue('connect')
  await until(() => bot.state.status === 'spawned' && bot.state.position, 30000, 'spawn')
  report.position = { ...bot.state.position }
  started = Date.now()
  console.log(`Recording player and sheep metadata for ${watchSeconds} s. Now: sneak, stand up, sleep in a bed, get up.`)
  for (let second = 10; second < watchSeconds; second += 10) setTimeout(() => { if (started > 0) console.log(`  ${second} s`) }, second * 1000).unref()
  await wait(watchSeconds * 1000)
  started = -1
  summarise()
  report.result = Object.keys(report.players).length ? 'watched' : 'no-players'
}

main().catch(error => { report.error = error.stack || error.message; console.error(report.error); process.exitCode = 1 }).finally(() => {
  bot?.stop()
  fs.mkdirSync('data', { recursive: true })
  fs.writeFileSync('data/poses-smoke-result.json', JSON.stringify(report, null, 2) + '\n')
  console.log('Report: data/poses-smoke-result.json, result ' + report.result + ', players ' + Object.keys(report.players).length + ', sheep ' + Object.keys(report.sheep).length)
  setTimeout(() => process.exit(), 500).unref()
})
