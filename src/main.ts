import { WebLock } from './web-lock.js'
import { StorageStore } from './storage.js'
import { createClient, type ClientOptions } from 'bedrock-protocol'
import { createHash } from 'node:crypto'
import { SERVER_KEY_PATH, readServerKey } from './server-key.js'
import { readConfig } from './config.js'
import { BotController } from './bot.js'
import { createWebServer } from './web.js'
import { MapArchive } from './map-archive.js'
import { NavArchive } from './nav-archive.js'
import { PlaceStore } from './places.js'
import { SkinStore } from './skin.js'
import { ChatCommands } from './chat-commands.js'
import { ViewerAssets } from './viewer-assets.js'

const config = readConfig()
const serverKey = readServerKey(SERVER_KEY_PATH)
if (serverKey) console.log('BDS operator key pin (SHA-256): ' + serverKey)
const skins = new SkinStore('./data/skin.json')
if (skins.error) console.error('Skin:', skins.error)
const bot = new BotController(config, options => {
  const clientOptions: ClientOptions & { skinData: Record<string, unknown> } = {
    host: options.host, port: options.port, version: options.version,
    username: options.username, transport: options.transport,
    offline: true, raknetBackend: 'jsp-raknet',
    // The skin is read at every connect, so an upload applies on the next connection.
    skinData: { SelfSignedId: require('bedrock-protocol/src/datatypes/util').uuidFrom(options.username), ...skins.connectSkinData() },
    connectTimeout: 9000, pingTimeout: 5000,
    conLog: (message: string) => console.log(message),
    ...(options.transport === 'nethernet' ? { nethernet: { webrtcBackend: 'werift' as const, signalling: 'http' as const, serverKeyPath: SERVER_KEY_PATH, iceHost: options.iceHost } } : {})
  }
  return createClient(clientOptions)
}, () => web.broadcast())
// Places share the map archive's server/world key.
const mapServer = JSON.stringify([config.host.toLowerCase(), config.port, config.transport])
bot.farm.loadSettings('./data/farms/' + createHash('sha256').update(JSON.stringify([mapServer, config.mapWorldId])).digest('hex') + '.json')
bot.lumberjack.loadSettings('./data/lumberjacks/' + createHash('sha256').update(JSON.stringify([mapServer, config.mapWorldId])).digest('hex') + '.json')
bot.sleep.loadSettings('./data/sleep/' + createHash('sha256').update(JSON.stringify([mapServer, config.mapWorldId])).digest('hex') + '.json')
bot.breeder.loadSettings('./data/breeders/' + createHash('sha256').update(JSON.stringify([mapServer, config.mapWorldId])).digest('hex') + '.json')
const archive = new MapArchive('./data/maps', mapServer, config.mapWorldId)
const places = new PlaceStore('./data/places', mapServer, config.mapWorldId)
bot.state.onSurfaceTile = tile => archive.observe(tile)
const storage = new StorageStore('./data/storage', mapServer, config.mapWorldId)
bot.storage = storage
bot.state.onStorageInvalidated = (dimension, position) => { void storage.invalidate(dimension, position).catch(error => console.error('Storage:', error)) }
void storage.list(0).catch(error => console.error('Storage:', error))
storage.onChanged = record => bot.events.emit({ type: 'storage_changed', dimension: record.dimension, blocks: record.blocks, observedAt: record.observedAt, invalid: record.invalid })
const nav = new NavArchive('./data/maps', mapServer, config.mapWorldId)
bot.state.onNavTile = tile => {
  nav.observe(tile, (x, y, z) => bot.state.standableAt(x, y, z))
  void storage.reconcile(tile, bot.state).catch(error => console.error('Storage:', error))
}
bot.onTrail = (dimension, from, to) => nav.link(dimension, from, to)
bot.coarseSource = nav
// "In reach" means within the loaded chunk radius, the only area navigation can plan in.
if (config.chatCommands) new ChatCommands(bot, places, config.radius * 16, config.username)
const mapTimer = setInterval(() => {
  void archive.flush().catch(error => console.error('Map persistence:', error))
  void nav.flush().catch(error => console.error('Navigation persistence:', error))
}, 5000)
mapTimer.unref()
const viewerAssets = new ViewerAssets('./data/viewer-assets')
if (config.minecraftEula) {
  void viewerAssets.prepare().catch(error => console.error('[viewer] Minecraft assets unavailable, using the bundled 1.21.4 textures:', error instanceof Error ? error.message : error))
} else if (viewerAssets.files().source === 'fallback') {
  console.log('[viewer] using the bundled 1.21.4 textures; set MINECRAFT_EULA=true to download the Minecraft client assets')
}
const web = createWebServer(bot, archive, places, skins, viewerAssets, nav, new WebLock('./data/web-lock.json'))
web.server.on('error', error => {
  console.error(error)
  bot.stop()
  web.close()
  clearInterval(mapTimer)
  void archive.flush().catch(error => console.error('Map persistence:', error))
  void nav.flush().catch(error => console.error('Navigation persistence:', error))
  process.exitCode = 1
})
web.server.listen(config.webPort, config.webHost, () => {
  bot.start()
  const address = web.server.address()
  console.log(`MC Bot web listening on ${config.webHost}:${typeof address === 'object' && address ? address.port : config.webPort}; manual connect required`)
})
async function shutdown () {
  bot.stop()
  web.close()
  clearInterval(mapTimer)
  try { await archive.flush() }
  catch (error) { console.error('Map persistence:', error); process.exitCode = 1 }
  try { await nav.flush() }
  catch (error) { console.error('Navigation persistence:', error); process.exitCode = 1 }
  setTimeout(() => process.exit(process.exitCode ? Number(process.exitCode) : 0), 5000).unref()
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
