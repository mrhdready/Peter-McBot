import type { IncomingMessage, Server as HttpServer } from 'node:http'
import { Server } from 'socket.io'
import { Worker } from 'node:worker_threads'
import path from 'node:path'
import type { Position, WorldState } from './state.js'
import type { WorldColumn } from './world.js'
import { VIEWER_VERSION, viewerPose } from './viewer-mapping.js'
import { bundledAssetFiles, type AssetFiles } from './viewer-assets.js'
import { viewerEntity } from './entities.js'

/**
 * `bed`: the bed block the bot sleeps in; `skin`: the custom skin it connected with (null: Steve); `held`: the item in the
 * selected hotbar slot (null: empty hand); `swings`: a counter of arm swings, so a dropped volatile packet loses no swing.
 */
export type ViewerSelf = {
  name: string; sleeping: boolean; bed?: Position | null; skin?: { id: string; slim: boolean } | null
  held?: { name: string; count: number } | null; swings?: number
}

let BedBlock: any = null

// Bedrock bed `direction` (0 south, 1 west, 2 north, 3 east) points from the foot to the head piece.
const BED_STEPS = [[0, 1], [-1, 0], [0, -1], [1, 0]]

/**
 * Where a sleeper lies on the bed at `bed` (either half), from the live block: the viewer yaw from the foot toward
 * the head piece and the centre of the head piece's mattress top (9/16 above the block); null when the block is
 * unknown or not a bed. The server's position of a sleeper does not fit the eye-height rule, so the viewer lays
 * sleepers on the bed instead.
 */
export function bedPose (world: WorldState, bed: Position | null | undefined): { yaw: number; x: number; y: number; z: number } | null {
  if (!bed) return null
  const id = world.stateIdAt(bed)
  if (id === null || world.blockNameAt(bed.x, bed.y, bed.z) !== 'minecraft:bed') return null
  BedBlock ??= require('prismarine-block')('bedrock_' + world.blockVersion)
  const properties = BedBlock.fromStateId(id, 0).getProperties()
  const direction = Number(properties.direction)
  if (!Number.isInteger(direction) || direction < 0 || direction > 3) return null
  const [dx, dz] = properties.head_piece_bit ? [0, 0] : BED_STEPS[direction]
  return { yaw: viewerPose(null, direction * 90, 0).yaw, x: bed.x + dx + .5, y: bed.y + 9 / 16, z: bed.z + dz + .5 }
}

export const MAX_VIEWER_ENTITIES = 128

/**
 * Drawn entities within the live radius, nearest first and at most MAX_VIEWER_ENTITIES. Positions are feet,
 * yaw/headYaw/pitch viewer-space radians like the bot pose.
 */
export function viewerEntities (world: WorldState) {
  const p = world.position
  if (!p) return []
  const range = world.radius * 16
  const drawn = []
  for (const [id, entity] of world.entities) {
    const distance = (entity.position.x - p.x) ** 2 + (entity.position.z - p.z) ** 2
    if (distance > range * range) continue
    const look = viewerEntity(entity)
    if (!look) continue
    const pose = viewerPose({ ...entity.position }, entity.yaw, entity.pitch)
    const baby = entity.flags.has('baby')
    // `scale` sizes the model (babies report the adult box); `color`/`sheared` only matter for sheep wool.
    drawn.push({ distance, entity: { id, type: entity.type, ...look, baby, name: entity.name, scale: entity.scale ?? (baby ? .5 : 1),
      ...(entity.type === 'sheep' ? { color: entity.color ?? 0, sheared: entity.flags.has('sheared') } : {}),
      position: pose.position, yaw: pose.yaw, headYaw: viewerPose(null, entity.headYaw, 0).yaw, pitch: pose.pitch } })
  }
  return drawn.sort((a, b) => a.distance - b.distance).slice(0, MAX_VIEWER_ENTITIES).map(item => item.entity)
}

export const MAX_VIEWER_ITEMS = 128

/** Dropped items within the live radius, nearest first and at most MAX_VIEWER_ITEMS; names without the `minecraft:` prefix. */
export function viewerItems (world: WorldState) {
  const p = world.position
  if (!p) return []
  const range = world.radius * 16
  const drawn = []
  for (const [id, item] of world.items) {
    const distance = (item.position.x - p.x) ** 2 + (item.position.z - p.z) ** 2
    if (distance > range * range) continue
    drawn.push({ distance, item: { id, name: item.name.replace(/^minecraft:/, ''), count: item.count, position: { ...item.position } } })
  }
  return drawn.sort((a, b) => a.distance - b.distance).slice(0, MAX_VIEWER_ITEMS).map(entry => entry.item)
}

/** Independent viewer feed: subscriptions never request chunks or control the bot. */
export function createViewerStream (server: HttpServer, world: WorldState, assets: () => AssetFiles = bundledAssetFiles,
  self: () => ViewerSelf = () => ({ name: '', sleeping: false }), authorized: (request: IncomingMessage) => boolean = () => true) {
  const io = new Server(server, {
    path: '/api/viewer/socket', serveClient: false, maxHttpBufferSize: 1024,
    allowRequest: (request, accept) => {
      const origin = request.headers.origin
      accept(null, authorized(request) && (!origin || origin === 'http://' + request.headers.host || origin === 'https://' + request.headers.host))
    }
  })
  let worker: Worker | null = null
  let nextId = 0
  let cache = new WeakMap<WorldColumn, { sections: Array<[number, object]>; chunk: string }>()
  const pending = new Map<number, { resolve: (value: string) => void; reject: (error: Error) => void }>()
  const stopWorker = () => {
    if (worker) void worker.terminate()
    worker = null
    for (const request of pending.values()) request.reject(new Error('Viewer stopped'))
    pending.clear()
    cache = new WeakMap()
  }
  const convert = (column: WorldColumn, sections: Array<[number, object]>) => new Promise<string>((resolve, reject) => {
    if (!worker) {
      worker = new Worker(path.join(__dirname, 'viewer-worker.js'))
      const current = worker
      worker.unref()
      worker.on('message', ({ id, chunk, error }) => {
        const request = pending.get(id)
        pending.delete(id)
        if (error) request?.reject(new Error(error))
        else request?.resolve(chunk)
      })
      worker.on('error', () => { if (worker === current) stopWorker() })
      worker.on('exit', () => { if (worker === current) stopWorker() })
    }
    const id = ++nextId
    pending.set(id, { resolve, reject })
    worker.postMessage({ id, version: world.blockVersion, assets: assets(), x: column.x, z: column.z, sections })
  })
  io.on('connection', socket => {
    if (!authorized(socket.request)) { socket.disconnect(true); return }
    if (io.engine.clientsCount > 4) { socket.disconnect(true); return }
    const sent = new Map<string, string>()
    let session = -1
    let busy = false
    let awaiting = false
    let ackTimer: ReturnType<typeof setTimeout> | null = null
    let closed = false
    const send = async () => {
      if (!authorized(socket.request)) { socket.disconnect(true); return }
      if (busy || closed) return
      busy = true
      try {
        if (session !== world.worldSession) {
          session = world.worldSession
          sent.clear()
          socket.emit('reset', { session, version: VIEWER_VERSION, radius: world.radius })
        }
        const generation = session
        // Entities ride in the same volatile packet: a second volatile emit right after this one would be
        // dropped while the transport is still writing. Player positions are eye heights like the bot's.
        const me = self()
        socket.volatile.emit('position', { ...viewerPose(world.position, world.yaw, world.pitch), session, status: world.status, coverage: world.coverage(),
          self: { name: me.name, sleeping: me.sleeping, skin: me.skin ?? null, bed: me.sleeping ? bedPose(world, me.bed) : null, held: me.held ?? null, swings: me.swings ?? 0 },
          players: [...world.players].map(([id, player]) => ({ id, name: player.name, ...viewerPose({ ...player.position }, player.yaw ?? 0, player.pitch ?? 0),
            sneaking: player.sneaking === true, sleeping: player.sleeping === true, bed: player.sleeping ? bedPose(world, player.bed) : null })),
          entities: viewerEntities(world), items: viewerItems(world) })
        if (awaiting) return
        for (const key of sent.keys()) if (!world.chunks.has(key)) {
          const [x, z] = key.split(':').map(Number)
          socket.emit('unloadChunk', { x: x * 16, z: z * 16, session })
          sent.delete(key)
        }
        if (!world.coverage().ready) return
        const p = world.position
        const columns = [...world.chunks.entries()].sort(([, a], [, b]) => !p ? 0 :
          (a.x * 16 - p.x) ** 2 + (a.z * 16 - p.z) ** 2 - (b.x * 16 - p.x) ** 2 - (b.z * 16 - p.z) ** 2)
        for (const [key, column] of columns) {
          const cancelled = () => closed || !authorized(socket.request) || generation !== world.worldSession || world.chunks.get(key) !== column
          let entry = cache.get(column)
          if (!entry || entry.sections.length !== column.sections.size || entry.sections.some(([y, section]) => column.sections.get(y) !== section)) {
            const sections = [...column.sections]
            const chunk = await convert(column, sections)
            if (cancelled()) return
            entry = { sections, chunk }
            cache.set(column, entry)
          }
          if (sent.get(key) === entry.chunk) continue
          if (cancelled()) return
          sent.set(key, entry.chunk)
          awaiting = true
          ackTimer = setTimeout(() => socket.disconnect(true), 15000)
          socket.emit('loadChunk', { x: column.x * 16, z: column.z * 16, chunk: entry.chunk, session }, () => {
            if (ackTimer) clearTimeout(ackTimer)
            ackTimer = null
            awaiting = false
          })
          break // One acknowledged column at a time bounds slow-client buffering.
        }
      } catch (error) {
        if (!closed) {
          socket.emit('viewerError', error instanceof Error ? error.message : '3D stream failed')
          socket.disconnect(true)
        }
      } finally { busy = false }
    }
    const timer = setInterval(() => { void send() }, 100)
    timer.unref()
    socket.once('disconnect', () => {
      closed = true
      clearInterval(timer)
      if (ackTimer) clearTimeout(ackTimer)
      sent.clear()
      if (io.of('/').sockets.size === 0) stopWorker()
    })
    void send()
  })
  return () => { io.disconnectSockets(true); stopWorker(); void io.close() }
}
