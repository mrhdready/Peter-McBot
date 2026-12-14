import { WebLock } from './web-lock.js'
import { blockKey, inspectable, storageKind } from './storage-blocks.js'
import { createServer, type ServerResponse, type IncomingMessage } from 'node:http'
import type { BotController, Command } from './bot.js'
import { itemFilter } from './item-collection.js'
import { slotView, stackSize } from './inventory.js'
import { POI_KINDS, RESOURCE_GROUPS, WorldError, dimensionId } from './world.js'
import { CoarsePlanner } from './coarse-planner.js'
import { EYE_HEIGHT } from './pathfinder.js'
import { MapArchive } from './map-archive.js'
import type { NavArchive } from './nav-archive.js'
import { POI_ICONS, type PlaceStore } from './places.js'
import { SKIN_PNG_MAX, type SkinStore } from './skin.js'
import { existsSync, readdirSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { createViewerStream } from './viewer-stream.js'
import { bundledAssetFiles, type ViewerAssets } from './viewer-assets.js'
import { ENTITY_TEXTURES } from './viewer-entity-models.js'
import path from 'node:path'
import { EVENT_LIMIT, EVENT_MAX_LIMIT, EVENT_MAX_WAITERS, EVENT_MAX_WAIT_MS } from './events.js'

const WORLD_LIMIT = 30000000
// Largest radius (blocks) of a resource query: at most 17 × 17 chunk files.
const RESOURCE_RADIUS = 128
// Integer query parameter: undefined when absent, null when invalid.
function integer (query: URLSearchParams, key: string, limit = WORLD_LIMIT) {
  const raw = query.get(key)
  if (raw === null) return undefined
  const value = Number(raw)
  return raw.trim() && Number.isInteger(value) && Math.abs(value) <= limit ? value : null
}
// Feet height (fractions allowed): undefined when absent, null when invalid.
function feet (query: URLSearchParams, key: string) {
  const raw = query.get(key)
  if (raw === null) return undefined
  const value = Number(raw)
  return raw.trim() && Number.isFinite(value) && value >= -64 && value <= 321 ? value : null
}
function queryDimension (query: URLSearchParams) {
  const dimension = Number(query.get('dimension'))
  return query.get('dimension')?.trim() && [0, 1, 2].includes(dimension) ? dimension : null
}

// Optional place store (POIs, navigation history); its revision rides along in SSE.
export function createWebServer (bot: BotController, archive?: MapArchive, places?: PlaceStore, skins?: SkinStore, viewerAssets?: ViewerAssets, nav?: NavArchive, lock = new WebLock()) {
  const assetFiles = () => viewerAssets?.files() ?? bundledAssetFiles()
  const streams = new Set<ServerResponse>()
  const privateResponses = new Map<ServerResponse, IncomingMessage>()
  let mapClients = 0
  // One coarse reach estimate at a time; it runs in short slices between ticks.
  let reaching = false
  const snapshot = () => JSON.stringify({ ...bot.state.snapshot(), environment: bot.environment(), sleep: bot.sleep.status(), chatRevision: bot.chatRevision, inventoryRevision: bot.state.inventory.revision, inventoryAction: bot.inventoryActions.status(), storageRevision: bot.storage?.revision, inspection: bot.inspection?.status(), jobs: bot.jobs.snapshot(), farm: bot.farm.status(), lumberjack: bot.lumberjack.status(), collector: bot.collector.status(), cook: bot.cook.status(), breeder: bot.breeder.status(), shepherd: bot.shepherd.status(), angler: bot.angler.status(), ...(places ? { placesRevision: places.revision } : {}), ...(skins ? { skin: skins.status() } : {}) })
  const broadcast = () => {
    const data = `data: ${snapshot()}\n\n`
    for (const response of streams) {
      if (response.writableLength > 65536) response.destroy()
      else response.write(data)
    }
  }
  const lockChanged = () => {
    for (const response of streams) {
      response.write('event: lock\ndata: {}\n\n')
      response.end()
    }
    streams.clear()
    for (const [response, request] of privateResponses) if (!lock.authorized(request) && !response.writableEnded) response.destroy()
  }
  const server = createServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Cache-Control', 'no-store')
    let protectedRequest = false
    const reply = (code: number, body: unknown) => {
      if (protectedRequest && !lock.authorized(request)) { code = 401; body = { error: 'WebUI ist gesperrt.' } }
      if (response.destroyed || response.writableEnded) return
      response.writeHead(code, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    const route = request.url?.split('?')[0] || '/'
    if (route === '/api/lock' && request.method === 'GET') return reply(200, { enabled: lock.enabled, authorized: lock.authorized(request), error: lock.error })
    if (['/api/lock/enable', '/api/lock/unlock', '/api/lock/disable'].includes(route) && request.method === 'POST') {
      if (request.headers.origin && ![`http://${request.headers.host}`, `https://${request.headers.host}`].includes(request.headers.origin)) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      if (route !== '/api/lock/unlock' && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
      const chunks: Buffer[] = []; let bytes = 0
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes <= 256) chunks.push(chunk)
        else { chunks.length = 0; reply(413, { error: 'Body exceeds 256 bytes' }) }
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (bytes > 256) return
        void (async () => {
          let body
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== (route === '/api/lock/enable' ? 'confirmation,pin' : 'pin')) return reply(400, { error: 'Ungültige PIN-Anfrage.' })
          const ip = request.socket.remoteAddress || 'unknown'
          if (route === '/api/lock/unlock') return reply(200, { token: await lock.unlock(body.pin, ip) })
          if (!lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
          if (route === '/api/lock/enable') await lock.enable(body.pin, body.confirmation)
          else await lock.disable(body.pin, ip)
          lockChanged()
          reply(200, { enabled: lock.enabled })
        })().catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'PIN-Anfrage fehlgeschlagen.' }))
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
      return
    }
    if (route === '/api/lock/map' && request.method === 'GET') {
      if (request.url!.length > 128) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url!, 'http://localhost').searchParams
      const aspect = Number(query.get('aspect') ?? 1)
      if (!Number.isFinite(aspect) || aspect < 0.05 || aspect > 20 || [...query.keys()].some(key => key !== 'aspect')) return reply(400, { error: 'Invalid map aspect' })
      const state = bot.state
      const p = state.position
      const dimension = dimensionId(state.dimension)
      if (state.status !== 'spawned' || !p || ![p.x, p.y, p.z].every(Number.isFinite) || dimension === null) return reply(200, { map: null })
      if (mapClients >= 4) return reply(429, { error: 'Too many map requests' })
      mapClients++
      const session = state.worldSession
      const position = { x: p.x, z: p.z }
      let width = aspect >= 1 ? Math.round(112 * aspect) : 112
      let height = aspect >= 1 ? 112 : Math.round(112 / aspect)
      const longer = Math.max(width, height)
      if (longer > 448) { width = Math.max(1, Math.round(width * 448 / longer)); height = Math.max(1, Math.round(height * 448 / longer)) }
      // Fractional origin keeps the bot exactly centred while cell coordinates remain integral.
      const originX = p.x - width / 2; const originZ = p.z - height / 2
      const x = Math.floor(originX); const z = Math.floor(originZ)
      void (async () => {
        const cells: unknown[] = Array((width + 1) * (height + 1)).fill(null)
        for (let tz = Math.floor(z / 16); tz <= Math.floor((z + height) / 16); tz++) for (let tx = Math.floor(x / 16); tx <= Math.floor((x + width) / 16); tx++) {
          if (response.destroyed) return
          const observation = state.surfaceObservation(tx, tz, dimension)
          const tile = archive ? await archive.tile(dimension, tx, tz, observation) : { cells: observation ?? Array(256).fill(null) }
          if (session !== state.worldSession || state.status !== 'spawned' || !state.position || dimension !== dimensionId(state.dimension)) return reply(200, { map: null })
          tile.cells.forEach((cell, index) => {
            const dx = tx * 16 + index % 16 - x; const dz = tz * 16 + Math.floor(index / 16) - z
            if (dx >= 0 && dz >= 0 && dx <= width && dz <= height) cells[dz * (width + 1) + dx] = cell
          })
        }
        reply(200, { map: { x, z, width, height, originX, originZ, dimension, position, cells } })
      })().catch(() => reply(500, { error: 'Karte konnte nicht geladen werden.' })).finally(() => { mapClients-- })
      return
    }
    if (route.startsWith('/api/') || route === '/viewer/skin.png') {
      if (!lock.authorized(request)) { request.resume(); return reply(401, { error: 'WebUI ist gesperrt.' }) }
      protectedRequest = true
      privateResponses.set(response, request)
      response.once('close', () => privateResponses.delete(response))
      // Stream URLs carry page-local tokens because EventSource cannot set an Authorization header.
      if (route === '/api/stream') {
        const token = new URL(request.url!, 'http://localhost').searchParams.get('access')
        if (token) request.headers.authorization = 'Bearer ' + token
        request.url = route
      }
    }
    // Atlas and block states come from the Mojang cache when present, otherwise from the bundled 1.21.4 fallback.
    // Entity textures exist only in the Mojang cache; their names come from ENTITY_TEXTURES, never from the request.
    const entityTexture = request.method === 'GET' ? /^\/viewer\/entity\/([a-z_]+)\.png$/.exec(request.url || '')?.[1] : undefined
    const entityDir = entityTexture && Object.hasOwn(ENTITY_TEXTURES, entityTexture) ? assetFiles().entityDir : undefined
    const viewerAsset = request.method !== 'GET' ? null
      : request.url === '/viewer/index.js' || request.url === '/viewer/worker.js' ? { file: path.join(__dirname, 'ui', request.url.slice(1)), type: 'text/javascript', gzip: true }
        : request.url === '/viewer/atlas.png' ? { file: assetFiles().atlas, type: 'image/png', gzip: false }
          : request.url === '/viewer/blocksStates.json' ? { file: assetFiles().blockStates, type: 'application/json', gzip: true }
            : request.url === '/viewer/entity-models.json' ? { file: path.join(__dirname, 'ui', 'viewer', 'entity-models.json'), type: 'application/json', gzip: true }
              : request.url === '/viewer/entities.json' && assetFiles().entities ? { file: assetFiles().entities!, type: 'application/json', gzip: false }
                : entityDir ? { file: path.join(entityDir, entityTexture + '.png'), type: 'image/png', gzip: false }
                  : request.url === '/viewer/items.json' && assetFiles().items ? { file: assetFiles().items!, type: 'application/json', gzip: true }
                    : request.url === '/viewer/items.png' && assetFiles().itemAtlas ? { file: assetFiles().itemAtlas!, type: 'image/png', gzip: false }
                      : null
    if (request.method === 'GET' && (request.url === '/viewer/entities.json' || request.url === '/viewer/items.json') && !viewerAsset) {
      // Without the Mojang cache there are no entity or item textures: the viewer keeps its placeholder boxes and cubes.
      reply(200, {})
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/viewer/skin.png') {
      // The skin the bot connected with; the query (?h=<sha256>) only busts the browser cache.
      const skin = skins?.activeViewerSkin()
      if (!skin) return reply(404, { error: 'The bot uses the default skin' })
      const etag = '"' + skin.id + '"'
      if (request.headers['if-none-match'] === etag) { response.writeHead(304, { ETag: etag }); response.end(); return }
      response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': skin.png.length, ETag: etag })
      response.end(skin.png)
    } else if (viewerAsset) {
      const gzip = viewerAsset.gzip && /\bgzip\b/.test(request.headers['accept-encoding'] || '')
      const file = viewerAsset.file + (gzip ? '.gz' : '')
      response.setHeader('Content-Type', viewerAsset.type)
      response.setHeader('Vary', 'Accept-Encoding')
      if (gzip) response.setHeader('Content-Encoding', 'gzip')
      const stream = createReadStream(file)
      stream.on('error', () => { if (!response.headersSent) { response.removeHeader('Content-Encoding'); reply(404, { error: 'Viewer asset unavailable' }) } else response.destroy() })
      response.once('close', () => stream.destroy())
      stream.pipe(response)
    } else if (request.method === 'GET' && ['/api/map/tiles', '/api/map/tile'].includes(request.url?.split('?')[0] || '')) {
      if (!archive) return reply(404, { error: 'Map archive is unavailable' })
      if (request.url!.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url!, 'http://localhost').searchParams
      const x = Number(query.get('x')); const z = Number(query.get('z')); const dimension = Number(query.get('dimension'))
      const tileRequest = request.url!.split('?')[0] === '/api/map/tile'
      const width = tileRequest ? 1 : Number(query.get('width')); const height = tileRequest ? 1 : Number(query.get('height'))
      if (!['x', 'z', 'dimension'].every(key => query.has(key) && query.get(key)!.trim()) || ![0, 1, 2].includes(dimension) ||
        ![x, z].every(n => Number.isInteger(n) && Math.abs(n) <= 1875000) ||
        ![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 8) || Math.abs(x + width - 1) > 1875000 || Math.abs(z + height - 1) > 1875000) return reply(400, { error: 'Invalid map viewport (maximum 8 by 8 tiles)' })
      if (mapClients >= 4) return reply(429, { error: 'Too many map requests' })
      mapClients++
      const session = bot.state.worldSession
      void (async () => {
        const tiles = []
        for (let dz = 0; dz < height; dz++) for (let dx = 0; dx < width; dx++) {
          if (response.destroyed) return
          const tile = await archive.tile(dimension, x + dx, z + dz, bot.state.surfaceObservation(x + dx, z + dz, dimension))
          if (session !== bot.state.worldSession) throw new WorldError('World changed; reload map', 409)
          if (tileRequest) {
            const etag = '"' + tile.hash + '"'
            response.setHeader('ETag', etag)
            if (request.headers['if-none-match'] === etag) { response.writeHead(304); response.end(); return }
            return reply(200, { ...tile, session })
          }
          // `nav=1` adds the navigation fingerprint for the "Navigation" view.
          const navHash = nav && query.get('nav') === '1' ? (await nav.tile(dimension, x + dx, z + dz)).hash : undefined
          tiles.push({ x: tile.x, z: tile.z, hash: tile.hash, empty: !tile.cells.some(Boolean), ...(navHash ? { nav: navHash } : {}) })
        }
        reply(200, { session, dimension, tiles, error: archive.error })
      })().catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Map archive failed' }))
        .finally(() => { mapClients-- })
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/nav/tile') {
      if (!nav) return reply(404, { error: 'Navigation archive is unavailable' })
      if (request.url.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const x = Number(query.get('x')); const z = Number(query.get('z')); const dimension = Number(query.get('dimension'))
      if (!['x', 'z', 'dimension'].every(key => query.get(key)?.trim()) || ![0, 1, 2].includes(dimension) ||
        ![x, z].every(n => Number.isInteger(n) && Math.abs(n) <= 1875000)) return reply(400, { error: 'Invalid navigation tile' })
      const session = bot.state.worldSession
      void nav.tile(dimension, x, z).then(tile => {
        const etag = '"' + tile.hash + '"'
        response.setHeader('ETag', etag)
        if (request.headers['if-none-match'] === etag) { response.writeHead(304); response.end(); return }
        reply(200, { ...tile, session })
      }).catch(() => reply(500, { error: 'Navigation archive failed' }))
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/world/pois') {
      if (!nav) return reply(404, { error: 'Navigation archive is unavailable' })
      if (request.url.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const dimension = queryDimension(query)
      if (dimension === null) return reply(400, { error: 'Invalid dimension' })
      const x = integer(query, 'x'); const z = integer(query, 'z'); const radius = integer(query, 'radius'); const limit = integer(query, 'limit', 1000)
      const kind = query.get('kind')
      if ([x, z, radius, limit].includes(null) || (x === undefined) !== (z === undefined) || (radius !== undefined && (x === undefined || radius! < 1)) ||
        (limit !== undefined && limit! < 1) || (kind !== null && !POI_KINDS.some(([name]) => name === kind))) return reply(400, { error: 'Invalid place query' })
      // Without filters the whole list is served with an ETag (the map revalidates it); filtered answers are computed per request.
      const filtered = [...query.keys()].some(key => key !== 'dimension')
      void nav.pois(dimension).then(({ pois, hash }) => {
        if (!filtered) {
          const etag = '"' + hash + '"'
          response.setHeader('ETag', etag)
          if (request.headers['if-none-match'] === etag) { response.writeHead(304); response.end(); return }
          return reply(200, { dimension, hash, pois: pois.map(([kind, x, y, z, block]) => ({ kind, x, y, z, ...(block ? { block } : {}) })) })
        }
        let list: Array<{ kind: string; x: number; y: number; z: number; distance?: number }> = pois
          .filter(p => kind === null || p[0] === kind).map(([kind, x, y, z, block]) => ({ kind, x, y, z, ...(block ? { block } : {}) }))
        if (x !== undefined && z !== undefined) {
          for (const p of list) p.distance = Math.round(Math.hypot(p.x - x!, p.z - z!) * 10) / 10
          list = list.filter(p => radius === undefined || p.distance! <= radius!).sort((a, b) => a.distance! - b.distance!)
        }
        reply(200, { dimension, total: list.length, pois: limit === undefined ? list : list.slice(0, limit!) })
      }).catch(() => reply(500, { error: 'Navigation archive failed' }))
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/world/resources') {
      if (!nav) return reply(404, { error: 'Navigation archive is unavailable' })
      if (request.url.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const dimension = queryDimension(query)
      const x = integer(query, 'x'); const z = integer(query, 'z'); const given = integer(query, 'radius', RESOURCE_RADIUS)
      const radius = given === undefined ? 64 : given
      if (dimension === null || x == null || z == null || radius === null || radius < 1) return reply(400, { error: 'Invalid resource query' })
      // All chunks overlapping the square x ± radius, z ± radius.
      const minX = Math.floor((x - radius) / 16); const maxX = Math.floor((x + radius) / 16)
      const minZ = Math.floor((z - radius) / 16); const maxZ = Math.floor((z + radius) / 16)
      void nav.resources(dimension, minX, minZ, maxX, maxZ).then(chunks => {
        const totals = Object.fromEntries(RESOURCE_GROUPS.map(([group]) => [group, 0]))
        for (const chunk of chunks) for (const group in totals) totals[group] += chunk.resources[group]
        const times = chunks.map(chunk => chunk.observedAt).filter((t): t is number => t !== null)
        reply(200, {
          dimension, x, z, radius, chunks: (maxX - minX + 1) * (maxZ - minZ + 1), observed: chunks.length,
          oldestObservedAt: times.length ? Math.min(...times) : null, newestObservedAt: times.length ? Math.max(...times) : null,
          totals, perChunk: chunks
        })
      }).catch(() => reply(500, { error: 'Navigation archive failed' }))
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/world/reach') {
      if (!nav) return reply(404, { error: 'Navigation archive is unavailable' })
      if (request.url.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const dimension = queryDimension(query)
      const x = integer(query, 'x'); const z = integer(query, 'z'); const y = feet(query, 'y')
      const fromX = integer(query, 'fromX'); const fromY = feet(query, 'fromY'); const fromZ = integer(query, 'fromZ')
      const from = [fromX, fromY, fromZ]
      if (dimension === null || x == null || z == null || y === null || from.includes(null) ||
        !(from.every(v => v === undefined) || from.every(v => v !== undefined))) return reply(400, { error: 'Invalid reach query' })
      const p = bot.state.position
      let start: { x: number; y: number; z: number }
      if (fromX !== undefined) start = { x: fromX!, y: fromY!, z: fromZ! }
      else if (p && bot.state.status === 'spawned' && dimensionId(bot.state.dimension) === dimension) {
        start = { x: Math.floor(p.x), y: Math.round((p.y - EYE_HEIGHT) * 16) / 16, z: Math.floor(p.z) }
      } else return reply(400, { error: 'No start: the bot is not in this dimension; give fromX, fromY and fromZ' })
      if (reaching) return reply(429, { error: 'Another reach estimate is running' })
      reaching = true
      let closed = false
      response.once('close', () => { closed = true })
      const planner = new CoarsePlanner(nav, dimension, start, { x, z, ...(y === undefined ? {} : { y }) }, new Set(), Date.now())
      const straight = Math.round(Math.hypot(x - start.x, z - start.z))
      void (async () => {
        while (!closed) {
          const path = planner.step(Date.now())
          if (path) return reply(200, { dimension, from: start, to: path.at(-1), reachable: true, cost: Math.round(planner.cost! * 10) / 10, steps: path.length - 1, straight })
          // Search slices are short (≈ 4 ms); yielding keeps the bot tick and other requests running.
          await new Promise(resolve => setImmediate(resolve))
        }
      })().catch(error => reply(200, { dimension, from: start, to: { x, z }, reachable: false, straight, reason: error instanceof Error ? error.message : String(error) }))
        .finally(() => { reaching = false })
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/blocks') {
      if (request.url.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const abort = new AbortController()
      response.once('close', () => abort.abort())
      void bot.searchBlocks(query.get('block') || '', Number(query.get('limit') || 50), abort.signal)
        .then(result => reply(200, result))
        .catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Search failed' }))
    } else if (request.method === 'GET' && ['/neu', '/neu/'].includes(request.url?.split('?')[0] || '')) {
      // Bookmarks from the time both interfaces ran side by side.
      response.writeHead(301, { Location: '/' })
      response.end()
    } else if (request.method === 'GET' && uiFiles.has(request.url?.split('?')[0] || '')) {
      const url = request.url!.split('?')[0]
      const file = uiFiles.get(url)!
      // Vite's hashed assets never change under their name; everything else is revalidated.
      response.writeHead(200, {
        'Content-Type': UI_TYPES[path.extname(file)],
        'Cache-Control': url.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        ...(file.endsWith('.html') ? { 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'" } : {})
      })
      const stream = createReadStream(file)
      stream.on('error', () => response.destroy())
      response.once('close', () => stream.destroy())
      stream.pipe(response)
    } else if (request.method === 'GET' && request.url === '/api/status') {
      reply(200, { ...bot.state.snapshot(), environment: bot.environment(), inventoryAction: bot.inventoryActions.status(), storageRevision: bot.storage?.revision, inspection: bot.inspection?.status(), jobs: bot.jobs.snapshot(), sleep: bot.sleep.status(), farm: bot.farm.status(), lumberjack: bot.lumberjack.status(), collector: bot.collector.status(), cook: bot.cook.status(), breeder: bot.breeder.status(), shepherd: bot.shepherd.status(), angler: bot.angler.status() })
    } else if (request.method === 'GET' && request.url === '/api/features') {
      // Which optional stores this server was started with, so the UI shows only what works.
      reply(200, { archive: Boolean(archive), nav: Boolean(archive && nav), places: Boolean(places), skin: Boolean(skins), storage: Boolean(bot.storage) })
    } else if (request.method === 'GET' && request.url === '/api/chat') {
      reply(200, bot.chatLog())
    } else if (request.method === 'GET' && request.url === '/api/inventory') {
      const inventory = bot.state.inventory
      // Totals for lists, plus the 36 slots (hotbar 0–8) with wear and the held hotbar slot for the grid.
      reply(200, { revision: inventory.revision, known: inventory.known, items: inventory.items(), selected: inventory.selected, slots: inventory.slotList().map(slot => slot && slotView(slot)) })
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/storage') {
      const storage = bot.storage
      if (!storage) return reply(404, { error: 'Lagerspeicher ist nicht verfügbar.' })
      if (request.url.length > 512) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const dimension = queryDimension(query); const x = integer(query, 'x'); const z = integer(query, 'z')
      if (dimension === null || x == null || z == null) return reply(400, { error: 'Dimension, X und Z angeben.' })
      void (async () => {
        const records = await storage.list(dimension, x, z)
        const pois = nav ? (await nav.pois(dimension)).pois.filter(p => p[0] === 'storage' && p[1] === x && p[3] === z) : []
        const positions = new Map<string, { position: { x: number; y: number; z: number }; block?: string }>()
        for (const [, px, y, pz, block] of pois) positions.set(`${px}:${y}:${pz}`, { position: { x: px, y, z: pz }, block })
        for (const record of records) for (const p of record.blocks) if (p.x === x && p.z === z && !positions.has(blockKey(p))) positions.set(blockKey(p), { position: p })
        const seen = new Set<unknown>()
        const entries = [...positions.values()].sort((a, b) => a.position.y - b.position.y).flatMap(({ position, block }) => {
          const record = records.find(r => r.blocks.some(p => blockKey(p) === blockKey(position))) ?? null
          if (record && !record.invalid && seen.has(record)) return []
          if (record && !record.invalid) seen.add(record)
          const live = dimension === dimensionId(bot.state.dimension) ? bot.state.blockNameAt(position.x, position.y, position.z) : null
          const kind = storageKind(live ?? block ?? record?.kind) ?? 'storage'
          return [{ position, kind, supported: kind === 'storage' || inspectable(kind), record }]
        })
        const stackSizes = Object.fromEntries(records.flatMap(r => r.slots?.flatMap(s => s ? [[s.name, stackSize(s.name)]] : []) ?? []))
        reply(200, { dimension, x, z, revision: storage.revision, entries, stackSizes, error: storage.error })
      })().catch(() => reply(500, { error: 'Lagerinhalt konnte nicht geladen werden.' }))
    } else if (request.method === 'POST' && ['/api/storage/inspect', '/api/storage/fetch'].includes(request.url || '')) {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const limit = 32768
      if (Number(request.headers['content-length'] || 0) > limit) { request.resume(); return reply(413, { error: 'Body exceeds limit' }) }
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limit) { rejected = true; chunks.length = 0; reply(413, { error: 'Body exceeds limit' }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: Record<string, unknown>
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
        const fetchSlot = request.url === '/api/storage/fetch'
        const keys = fetchSlot ? 'count,dimension,expected,position,slot' : 'dimension,positions'
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== keys) return reply(400, { error: `Provide ${keys} only` })
        try {
          const work = fetchSlot ? bot.inspection.fetch(body.dimension, body.position, body.slot, body.count, body.expected)
            : bot.inspection.start(body.dimension, body.positions)
          void work.catch(error => console.error('Storage job:', error))
          reply(202, bot.inspection.status()); broadcast()
        } catch (error) { reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Inspection failed' }) }
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
    } else if (request.method === 'GET' && request.url === '/api/item-ids') {
      reply(200, { itemIds: bot.state.inventory.itemIds() })
    } else if (request.method === 'POST' && request.url === '/api/inventory') {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const limit = 256
      if (Number(request.headers['content-length'] || 0) > limit) { request.resume(); return reply(413, { error: `Body exceeds ${limit} bytes` }) }
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limit) { rejected = true; chunks.length = 0; reply(413, { error: `Body exceeds ${limit} bytes` }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: Record<string, unknown>
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'action,count,item') return reply(400, { error: 'Provide action, item and count only' })
        try {
          bot.inventoryActions.execute(body.action, body.item, body.count)
          reply(202, { inventoryAction: bot.inventoryActions.status() }); broadcast()
        } catch (error) { reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Inventory action failed' }) }
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
    } else if (request.method === 'GET' && request.url === '/api/block-ids') {
      reply(200, { blockIds: bot.state.blockIds() })
    } else if (request.method === 'GET' && request.url === '/healthz') {
      reply(200, { process: 'ok' })
    // Event ring buffer with cursor (`since`), optional long-poll (`wait` seconds) and process identity (`bootId`).
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/events') {
      if (request.url.length > 256) return reply(400, { error: 'Query is too long' })
      const query = new URL(request.url, 'http://localhost').searchParams
      const bus = bot.events
      const since = integer(query, 'since', Number.MAX_SAFE_INTEGER)
      const limit = integer(query, 'limit', EVENT_MAX_LIMIT)
      const wait = integer(query, 'wait', EVENT_MAX_WAIT_MS / 1000)
      const bootId = query.get('bootId')
      if (since === null || (since ?? 0) < 0 || limit === null || (limit ?? 1) < 1 || wait === null || (wait ?? 0) < 0 || (bootId !== null && !/^[0-9a-f-]{36}$/.test(bootId))) {
        return reply(400, { error: `Use since >= 0, limit 1–${EVENT_MAX_LIMIT}, wait 0–${EVENT_MAX_WAIT_MS / 1000} s and the bootId of an earlier answer` })
      }
      // Without a cursor the client only learns where it stands; a cursor of another process starts over.
      if (since === undefined) return reply(200, { events: [], next: bus.latest, dropped: 0, bootId: bus.bootId })
      const reset = bootId !== null && bootId !== bus.bootId
      const from = reset ? 0 : since
      const answer = () => reply(200, { ...bus.read(from, limit ?? EVENT_LIMIT), bootId: bus.bootId, ...(reset ? { reset: true } : {}) })
      if (!wait || bus.latest > from) return answer()
      if (bus.waiting >= EVENT_MAX_WAITERS) return reply(429, { error: 'Too many waiting event clients' })
      const abort = new AbortController()
      response.once('close', () => abort.abort())
      void bus.wait(from, wait * 1000, abort.signal).then(answer)
    } else if (request.method === 'GET' && request.url === '/api/stream') {
      if (streams.size >= 10) return reply(503, { error: 'Too many event clients' })
      response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
      streams.add(response)
      response.write(`data: ${snapshot()}\n\n`)
      response.on('close', () => streams.delete(response))
    // Saved places and navigation history of one dimension.
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/pois') {
      if (!places) return reply(404, { error: 'Places are unavailable' })
      if (request.url.length > 128) return reply(400, { error: 'Query is too long' })
      const dimension = Number(new URL(request.url, 'http://localhost').searchParams.get('dimension') || NaN)
      void places.list(dimension).then(result => reply(200, { dimension, icons: POI_ICONS, revision: places.revision, ...result }))
        .catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Places failed' }))
    } else if (request.method === 'POST' && ['/api/pois', '/api/pois/delete'].includes(request.url || '')) {
      if (!places) return reply(404, { error: 'Places are unavailable' })
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const limit = 512
      if (Number(request.headers['content-length'] || 0) > limit) { request.resume(); return reply(413, { error: `Body exceeds ${limit} bytes` }) }
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limit) { rejected = true; chunks.length = 0; reply(413, { error: `Body exceeds ${limit} bytes` }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: Record<string, unknown>
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Provide a JSON object' })
        const work: Promise<{ code: number; body: unknown }> = request.url === '/api/pois'
          ? places.add({ name: body.name, icon: body.icon, x: body.x, z: body.z, y: body.y, dimension: body.dimension }).then(poi => ({ code: 201, body: { poi } }))
          : places.remove(body.id).then(() => ({ code: 200, body: { deleted: body.id } }))
        void work.then(result => { reply(result.code, result.body); broadcast() })
          .catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Places failed' }))
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
    } else if (request.method === 'GET' && request.url?.split('?')[0] === '/api/skin') {
      // The query only busts the browser cache (?h=<sha256>); the saved skin is always served.
      const png = skins?.png()
      if (!png) return reply(404, { error: 'No custom skin saved' })
      response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length })
      response.end(png)
    } else if (request.method === 'POST' && ['/api/skin', '/api/skin/delete'].includes(request.url || '')) {
      if (!skins) return reply(404, { error: 'Skins are unavailable' })
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const finish = (work: Promise<unknown>, code: number) => void work.then(result => { reply(code, result); broadcast() })
        .catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Skin failed' }))
      if (request.url === '/api/skin/delete') {
        if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] || 0) !== 0) return reply(400, { error: 'Delete accepts no body' })
        return finish(skins.remove(), 200)
      }
      // Base64 grows the PNG by a third; the rest is the JSON envelope.
      const limit = Math.ceil(SKIN_PNG_MAX / 3) * 4 + 256
      if (Number(request.headers['content-length'] || 0) > limit) { request.resume(); return reply(413, { error: `Body exceeds ${limit} bytes` }) }
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limit) { rejected = true; chunks.length = 0; reply(413, { error: `Body exceeds ${limit} bytes` }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: Record<string, unknown>
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Provide a JSON object' })
        finish(skins.save(body.png, body.model), 201)
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
    } else if (request.method === 'POST' && request.url === '/api/breeder') {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const limit = 512
      if (Number(request.headers['content-length'] || 0) > limit) { request.resume(); return reply(413, { error: `Body exceeds ${limit} bytes` }) }
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limit) { rejected = true; chunks.length = 0; reply(413, { error: `Body exceeds ${limit} bytes` }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: Record<string, unknown>
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
        if (!body || typeof body !== 'object' || Array.isArray(body) || !['on', 'off', 'inspect', 'confirm', 'settings'].includes(body.action as string) ||
          Object.keys(body).some(key => !['action', ...(body.action === 'confirm' ? ['id'] : body.action === 'settings' ? ['minimum', 'animals'] : [])].includes(key))) return reply(400, { error: 'Provide a breeder action and its settings only' })
        try {
          if (body.action === 'inspect') {
            void bot.breeder.inspect().then(preview => reply(200, { preview })).catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Gehegeprüfung fehlgeschlagen' }))
            return
          }
          if (body.action === 'confirm') bot.breeder.confirm(body.id)
          else if (body.action === 'settings') bot.breeder.configure(body.minimum, body.animals)
          else if (body.action === 'off') bot.breeder.off('Web-UI')
          else { const error = bot.breeder.start(); if (error) return reply(409, { error }) }
          broadcast(); reply(202, { breeder: bot.breeder.status() })
        } catch (error) { reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Züchtereinstellungen konnten nicht gespeichert werden' }) }
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
    // Farming on (around the bot or a saved place of the current dimension) or off.
    } else if (request.method === 'POST' && ['/api/farm', '/api/lumberjack', '/api/collector', '/api/cook', '/api/shepherd', '/api/angler', '/api/sleep'].includes(request.url || '')) {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const lumberjacking = request.url === '/api/lumberjack'
      const collecting = request.url === '/api/collector'
      const cooking = request.url === '/api/cook'
      const shepherding = request.url === '/api/shepherd'
      const angling = request.url === '/api/angler'
      const simpleJob = collecting || cooking || shepherding || angling
      const job = angling ? bot.angler : lumberjacking ? bot.lumberjack : shepherding ? bot.shepherd : cooking ? bot.cook : collecting ? bot.collector : bot.farm
      const key = angling ? 'angler' : lumberjacking ? 'lumberjack' : shepherding ? 'shepherd' : cooking ? 'cook' : collecting ? 'collector' : 'farm'
      const limit = 256
      if (Number(request.headers['content-length'] || 0) > limit) { request.resume(); return reply(413, { error: `Body exceeds ${limit} bytes` }) }
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > limit) { rejected = true; chunks.length = 0; reply(413, { error: `Body exceeds ${limit} bytes` }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: Record<string, unknown>
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return reply(400, { error: 'Invalid JSON' }) }
        if (request.url === '/api/sleep') {
          try { bot.sleep.configure(body); broadcast(); return reply(202, { sleep: bot.sleep.status() }) }
          catch (error) { return reply(error instanceof WorldError ? error.status : 500, { error: error instanceof Error ? error.message : 'Sleep settings could not be saved' }) }
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || !(simpleJob ? ['on', 'off'] : ['on', 'off', 'settings']).includes(body.action as string) ||
          (body.place !== undefined && body.place !== null && typeof body.place !== 'string')) return reply(400, { error: simpleJob ? 'Provide action "on" or "off" and an optional place id' : 'Provide action "on", "off" or "settings" and an optional place id' })
        if (angling && body.place != null) return reply(400, { error: 'Der Angler startet nur an der aktuellen Bot-Position.' })
        if (!simpleJob && body.action === 'settings') {
          try {
            if (lumberjacking) bot.lumberjack.configure(body.woods)
            else bot.farm.configure(body.groups)
            broadcast(); return reply(202, { [key]: job.status() })
          }
          catch (error) { return reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Farm settings could not be saved' }) }
        }
        let filter: string | null = null
        if (collecting) {
          try { filter = itemFilter(body.item) } catch (error) { return reply(400, { error: error instanceof Error ? error.message : 'Invalid item' }) }
        }
        if (body.action === 'off') { job.off('Web-UI'); broadcast(); return reply(202, { [key]: job.status() }) }
        const p = bot.state.position
        if (bot.state.status !== 'spawned' || !p) return reply(409, { error: 'Bot must be spawned before ' + (angling ? 'fishing' : shepherding ? 'shearing' : cooking ? 'cooking' : collecting ? 'collecting' : 'farming') })
        const start = (anchor: { x: number; z: number; y?: number; label: string }) => {
          if (!lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
          const error = angling ? bot.angler.start() : lumberjacking ? bot.lumberjack.start(anchor) : shepherding ? bot.shepherd.start(anchor) : cooking ? bot.cook.start(anchor) : collecting ? bot.collector.start(anchor, filter) : bot.farm.start(anchor, false)
          if (error) return reply(409, { error })
          broadcast(); reply(202, { [key]: job.status() })
        }
        if (!body.place) return start({ x: p.x, z: p.z, ...(!simpleJob ? { y: p.y - 1.62 } : {}), label: 'Bot-Position' })
        const dimension = dimensionId(bot.state.dimension)
        if (!places || dimension === null) return reply(409, { error: 'Places are unavailable' })
        const session = bot.state.worldSession
        void places.list(dimension).then(({ pois }) => {
          if (session !== bot.state.worldSession || dimension !== dimensionId(bot.state.dimension)) return reply(409, { error: 'World changed; repeat start' })
          const poi = pois.find(entry => entry.id === body.place)
          if (!poi) return reply(404, { error: 'Place not found in this dimension' })
          start({ x: poi.x + .5, z: poi.z + .5, ...(!simpleJob && poi.y !== undefined ? { y: poi.y } : {}), label: poi.name })
        }).catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof WorldError ? error.message : 'Places failed' }))
      })
      request.on('error', () => reply(400, { error: 'Incomplete request' }))
    } else if (request.method === 'POST' && request.url === '/api/server-key') {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      const abort = new AbortController()
      response.once('close', () => abort.abort())
      const chunks: Buffer[] = []; let bytes = 0; let rejected = false
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 256) { rejected = true; chunks.length = 0; reply(413, { error: 'Body exceeds 256 bytes' }) }
        else if (!rejected) chunks.push(chunk)
      })
      request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
        if (rejected) return
        let body: { id: string; accept: boolean }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (!body || Object.keys(body).sort().join(',') !== 'accept,id' || typeof body.id !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(body.id) || typeof body.accept !== 'boolean') return reply(400, { error: 'Provide challenge id and boolean accept only' })
        } catch { return reply(400, { error: 'Invalid JSON decision' }) }
        void bot.decideServerKey(body.id, body.accept, abort.signal).then(result => {
          reply(result.reason === 'replaced' ? 409 : result.status === 'failed' ? 500 : 200, result)
        }).catch(() => reply(500, { error: 'Pin-Freigabe fehlgeschlagen.' }))
      })
      request.on('error', () => { abort.abort(); reply(400, { error: 'Incomplete request' }) })
    } else if (request.method === 'POST' && ['/api/connect', '/api/disconnect', '/api/navigate', '/api/preview', '/api/stop_navigation'].includes(request.url || '')) {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}` && request.headers.origin !== `https://${request.headers.host}`) return reply(403, { error: 'Foreign origin rejected' })
      if (request.headers['content-type'] !== 'application/json') return reply(415, { error: 'Use application/json' })
      if (request.url === '/api/navigate' || request.url === '/api/preview') {
        if (Number(request.headers['content-length'] || 0) > 128) { request.resume(); return reply(413, { error: 'Body exceeds 128 bytes' }) }
        const chunks: Buffer[] = []; let bytes = 0; let rejected = false
        request.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 128) { rejected = true; chunks.length = 0; reply(413, { error: 'Body exceeds 128 bytes' }) }
          else if (!rejected) chunks.push(chunk)
        })
        request.on('end', () => {
        if (protectedRequest && !lock.authorized(request)) return reply(401, { error: 'WebUI ist gesperrt.' })
          if (rejected) return
          try {
            const target = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (!target || typeof target !== 'object' || Array.isArray(target) || !['x,z', 'x,y,z'].includes(Object.keys(target).sort().join(',')) ||
              ![target.x, target.z].every(n => Number.isInteger(n) && Math.abs(n) <= 30000000) ||
              ('y' in target && (!Number.isFinite(target.y) || Math.abs(target.y) > 30000000))) return reply(400, { error: 'Provide integer x and z, optionally finite y (-30000000..30000000)' })
            // A supplied feet height is binding, for both preview and execution.
            if (target.y !== undefined) target.exactY = true
            if (request.url === '/api/preview') {
              const abort = new AbortController()
              response.once('close', () => abort.abort())
              void bot.previewRoute(target, abort.signal).then(result => reply(200, result))
                .catch(error => reply(error instanceof WorldError ? error.status : 500, { error: error instanceof Error ? error.message : 'Preview failed' }))
              return
            }
            if (bot.state.status !== 'spawned') return reply(409, { error: 'Bot must be spawned before navigation' })
            // Every accepted navigation target enters the history.
            const accepted = bot.enqueue({ type: 'navigate', ...target })
            const dimension = dimensionId(bot.state.dimension)
            if (accepted && places && dimension !== null) {
              void places.recordNavigation(dimension, target.x, target.z, target.y).then(broadcast).catch(error => console.error('Places:', error))
            }
            reply(accepted ? 202 : 503, { command: 'navigate', target })
          } catch { reply(400, { error: 'Invalid JSON target' }) }
        })
        request.on('error', () => reply(400, { error: 'Incomplete target request' }))
        return
      }
      // These commands accept no payload, avoiding an unbounded body buffer.
      if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] || 0) !== 0) return reply(400, { error: 'Commands accept no body' })
      const command = request.url!.slice('/api/'.length) as Command
      reply(bot.enqueue(command) ? 202 : 503, { command })
    } else reply(404, { error: 'Not found' })
  })
  server.requestTimeout = 10000
  server.headersTimeout = 10000
  const closeViewer = createViewerStream(server, bot.state, assetFiles, () => {
    const skin = skins?.activeViewerSkin()
    return { name: bot.username ?? '', sleeping: bot.conditions?.selfSleeping === true, bed: bot.sleep?.status().bed ?? null,
      skin: skin ? { id: skin.id, slim: skin.slim } : null, held: bot.state.inventory?.held?.() ?? null, swings: bot.swings ?? 0 }
  }, request => lock.authorized(request))
  return {
    server, broadcast,
    close: () => {
      closeViewer()
      for (const response of streams) response.end()
      streams.clear()
      server.close()
      server.closeIdleConnections()
    }
  }
}


/*
 * The web UI (ui/, built by Vite into dist/web-ui/) is served at /.
 * Only files listed once at startup are served, so request paths never reach the file system.
 */
const UI_TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' }
const uiRoot = path.join(__dirname, 'web-ui')
const uiFiles = new Map<string, string>(existsSync(uiRoot)
  ? readdirSync(uiRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && Object.hasOwn(UI_TYPES, path.extname(entry.name)))
    .map(entry => {
      const file = path.join(entry.parentPath, entry.name)
      const route = '/' + path.relative(uiRoot, file).split(path.sep).join('/')
      return [route === '/index.html' ? '/' : route, file]
    })
  : [])
