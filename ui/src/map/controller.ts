import { authFetch as fetch } from '../access'
// The 2D map: tile loading, painting, pins and pointer handling, taken over from src/ui/app.js.
// The drawing logic is unchanged; the old globals became fields, and the SSE handler's map part became setState().
import { navText, playerAnimal, rasterCells, rasterNav, type MapCell, type NavCell } from './colors'
import { DEFAULT_SIZE, clampView, tileRegions, viewAround, viewSize, zoomView, type View } from './view'

export interface Player { id: number | string, name: string, x: number, y: number, z: number }
export interface Position { x: number, y: number, z: number }

/** What the map needs from the SSE snapshot. */
export interface MapInput {
  session: unknown
  worldRevision: number
  knownSubchunks: number | null
  position: Position | null
  /** The bot's dimension (0–2), null while unknown. */
  dimension: number | null
  players: Player[]
  navigationStatus: string | null
}

export interface PlacePin { id: string, name: string, icon: string, x: number, z: number, y?: number }
export interface BlockHit { x: number, y: number, z: number }
export interface Drop { id: string | number, name: string, count: number, x: number, y: number, z: number }
/** Places the bot detected by itself (`GET /api/world/pois`). */
export interface WorldPoi { block?: string, kind: string, x: number, y: number, z: number }
export const WORLD_POI_KINDS: Record<string, { icon: string, name: string }> = {
  storage: { icon: '📦', name: 'Lager' }, bed: { icon: '🛏️', name: 'Bett' }, crafting: { icon: '🛠️', name: 'Werkbank' },
  cooking: { icon: '🔥', name: 'Kochstelle' }, magic: { icon: '✨', name: 'Verzauberung/Brauen' }
}
/** Drawn on top of the terrain: a route (solid while navigating, dashed for a preview), the target and saved places. */
export interface MapMarks {
  target: { x: number, z: number, y?: number } | null
  route: { session: unknown, origin?: Position, path: Position[], dashed: boolean } | null
  /** Places of one dimension; shown only while the map shows that dimension. */
  places: { dimension: number, pois: PlacePin[] } | null
  /** Detected places of the shown dimension; loaded only after setWorldPois(true). */
  showWorld: boolean
  /** Hits of the last block search (one pin per column) and known drops, both in the bot's dimension. */
  hits: { session: unknown, blockId: string, hits: BlockHit[] } | null
  items: Drop[]
}

export interface MapElements { canvas: HTMLCanvasElement, ground: HTMLCanvasElement, pins: HTMLElement, overlay: HTMLElement }
export interface MapCallbacks {
  worldPois?: (pois: WorldPoi[], dimension: number, session: unknown) => void
  storage?: (pois: WorldPoi[], dimension: number) => void
  status: (text: string) => void
  info: (text: string) => void
  follow: (following: boolean) => void
  dimension: (dimension: number) => void
  /** A block chosen as target (click, tap, Enter) in the bot's dimension. */
  select: (x: number, z: number, label?: string) => void
  /** A saved place chosen as target. */
  place: (place: PlacePin) => void
}

const NOT_LIVE = 'Ziele nur in der Dimension des Bots wählen; 🎯 öffnet sie.'

interface Tile {
  x: number, z: number, hash: string, session?: unknown
  cells: (MapCell | null)[], live: boolean[]
  raster?: HTMLCanvasElement, rasterKey?: string, navRaster?: HTMLCanvasElement, navRasterKey?: string
}
interface NavTile { x: number, z: number, hash: string, session?: unknown, cells: (NavCell | null)[], trail: [number, number, number, [number, number, number][]][] }
interface MapData {
  x: number, z: number, width: number, height: number, dimension: number, session: unknown
  cells: (MapCell | null)[], historical: boolean[], palette: string[], tiles: Tile[], navTiles: Map<string, NavTile>, navCells: (NavCell | null)[] | null
}
interface PinSpec {
  key: string, kind: 'bot' | 'player' | 'target' | 'poi' | 'world' | 'hit' | 'item', x: number, z: number
  player?: Player, poi?: PlacePin, world?: WorldPoi, hits?: BlockHit[], item?: Drop
}
interface Pin { key: string, element: HTMLElement, spec: PinSpec }
type PointerSample = { clientX: number, clientY: number, pointerType: string }

const UNKNOWN_GROUND = '#202b40'
const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']

async function json<T> (response: Response): Promise<T> {
  const data = await response.json()
  if (!response.ok) throw new Error(data.error)
  return data
}

export class MapController {
  private readonly context: CanvasRenderingContext2D
  private readonly groundContext: CanvasRenderingContext2D
  private view: View | null = null
  private aspect = 1
  private following = true
  private mapDimension = 0
  private liveDimension: number | null = null
  private navView = false
  private session: unknown = undefined
  private bot: Position | null = null
  private players: Player[] = []
  private marks: MapMarks = { target: null, route: null, places: null, showWorld: false, hits: null, items: [] }
  private worldEnabled = false
  private stateSeen = false
  private worldPois: { dimension: number | null, hash: string | null, pois: WorldPoi[] } = { dimension: null, hash: null, pois: [] }
  private previousNavigation: string | null = null
  private stateKey = ''
  private current: MapData | null = null
  private request: AbortController | null = null
  private lastLoad = 0
  private dirty = true
  private terrainKey: string | null = null
  private renderedKey: string | null = null
  private cursor: { x: number, z: number } | null = null
  private pins = new Map<string, Pin>()
  private overlayKey: string | null = null
  private lastPointerType = 'mouse'
  private pointerFrame: number | null = null
  private pointerSample: PointerSample | null = null
  private readonly pointers = new Map<number, { x: number, y: number }>()
  private drag: { x: number, z: number, view: View } | null = null
  private pinch: { distance: number, view: View, scale: number, anchorX: number, anchorZ: number } | null = null
  private dragged = false
  private readonly tileCache = new Map<string, Tile>()
  private readonly navCache = new Map<string, NavTile>()
  private readonly listeners: [EventTarget, string, EventListener, AddEventListenerOptions?][] = []

  constructor (private readonly elements: MapElements, private readonly callbacks: MapCallbacks) {
    this.context = elements.canvas.getContext('2d')!
    this.groundContext = elements.ground.getContext('2d')!
    const canvas = elements.canvas
    this.listen(canvas, 'pointerdown', event => this.pointerDown(event as PointerEvent))
    this.listen(canvas, 'pointermove', event => this.pointerMove(event as PointerEvent))
    this.listen(canvas, 'pointerup', event => this.pointerUp(event as PointerEvent))
    this.listen(canvas, 'pointercancel', event => this.pointerCancel(event as PointerEvent))
    this.listen(canvas, 'lostpointercapture', event => { if (this.pointers.has((event as PointerEvent).pointerId)) this.pointerUp(event as PointerEvent) })
    this.listen(canvas, 'wheel', event => this.wheel(event as WheelEvent), { passive: false })
    this.listen(canvas, 'click', event => this.click(event as MouseEvent))
    this.listen(canvas, 'keydown', event => this.keyDown(event as KeyboardEvent))
    callbacks.status('Karte verfügbar, sobald Weltdaten geladen sind.')
  }

  private listen (target: EventTarget, type: string, listener: EventListener, options?: AddEventListenerOptions) {
    target.addEventListener(type, listener, options)
    this.listeners.push([target, type, listener, options])
  }

  destroy () {
    this.request?.abort()
    this.request = null
    if (this.pointerFrame !== null) cancelAnimationFrame(this.pointerFrame)
    for (const [target, type, listener, options] of this.listeners) target.removeEventListener(type, listener, options)
  }

  get followingBot () { return this.following }
  get dimension () { return this.mapDimension }

  /** The SSE snapshot's map part: session resets, follow-bot and the reload triggers. */
  setState (input: MapInput) {
    this.stateSeen = true
    const arrived = input.navigationStatus === 'arrived' && this.previousNavigation !== 'arrived'
    this.previousNavigation = input.navigationStatus
    const position = input.position
    const stateKey = JSON.stringify([input.session, input.worldRevision, input.knownSubchunks, position ? Math.floor(position.x / 16) : null, position ? Math.floor(position.z / 16) : null])
    if (stateKey !== this.stateKey || arrived) this.dirty = true
    this.stateKey = stateKey
    if (input.session !== this.session) {
      this.session = input.session
      this.worldPois = { dimension: null, hash: null, pois: [] }
      this.callbacks.worldPois?.([], this.mapDimension, this.session)
      this.reset()
    }
    this.bot = position
    this.players = input.players
    this.liveDimension = input.dimension
    if (this.following && this.liveDimension !== null && this.mapDimension !== this.liveDimension) {
      this.mapDimension = this.liveDimension
      this.callbacks.dimension(this.mapDimension)
      this.abort()
      this.dirty = true
      this.current = null
    }
    if (this.following && this.bot && this.view && !this.drag && !this.pinch) {
      const centred = viewAround(this.bot.x, this.bot.z, viewSize(this.view), this.aspect)
      if (Math.abs(centred.x - this.view.x) >= 16 || Math.abs(centred.z - this.view.z) >= 16) {
        this.view = centred
        this.dirty = true
        this.abort()
      }
    }
    void this.load()
    this.draw()
  }

  setMarks (marks: MapMarks) {
    this.marks = marks
    this.draw()
  }

  /** Loads the detected places with the tiles (only with the navigation archive). */
  setWorldPois (enabled: boolean) {
    if (enabled === this.worldEnabled) return
    this.worldEnabled = enabled
    this.invalidate()
  }

  private get live () { return this.mapDimension === this.liveDimension }

  /** Chooses the block at map cell (x, z) as target, if the map shows the bot's dimension. */
  private select (x: number, z: number, label?: string) {
    const map = this.current
    if (!map || ![x, z].every(Number.isFinite) || x < 0 || z < 0 || x >= map.width || z >= map.height) return
    if (!this.live) { this.callbacks.info(NOT_LIVE); return }
    this.describeCell(Math.floor(x), Math.floor(z))
    this.callbacks.select(map.x + Math.floor(x), map.z + Math.floor(z), label)
  }

  private activate (pin: Pin) {
    const map = this.current
    if (!map) return
    this.hideOverlay()
    if (pin.spec.kind === 'poi') {
      if (!this.live) { this.callbacks.info(NOT_LIVE); return }
      this.callbacks.place(pin.spec.poi!)
      return
    }
    const spec = pin.spec
    if (spec.world?.kind === 'storage' && this.callbacks.storage) {
      this.callbacks.storage(this.worldPois.pois.filter(p => p.kind === 'storage' && p.x === spec.world!.x && p.z === spec.world!.z), this.mapDimension)
      return
    }
    const label = spec.kind === 'world' ? WORLD_POI_KINDS[spec.world!.kind]?.name ?? spec.world!.kind
      : spec.kind === 'hit' ? this.marks.hits?.blockId.replace(/^minecraft:/, '')
        : spec.kind === 'item' ? spec.item!.name.replace(/^minecraft:/, '') : undefined
    this.select(spec.x - map.x, spec.z - map.z, label)
  }

  /** The frame's width / height; the view keeps its zoom level and centre. */
  resize (aspect: number) {
    if (!Number.isFinite(aspect) || aspect <= 0 || Math.abs(aspect - this.aspect) < 0.02) return
    this.aspect = aspect
    if (!this.view) return
    this.view = viewAround(this.view.x + this.view.width / 2, this.view.z + this.view.height / 2, viewSize(this.view), aspect)
    this.invalidate()
  }

  setNavView (navView: boolean) {
    if (navView === this.navView) return
    this.navView = navView
    this.invalidate()
  }

  setDimension (dimension: number) {
    this.setFollowing(false)
    this.mapDimension = dimension
    this.invalidate()
  }

  zoom (factor: number) {
    if (!this.view) return
    const next = zoomView(this.view, factor, this.aspect)
    if (!next) return
    this.view = next
    this.invalidate()
  }

  /** Centres on the bot in its dimension and follows it again. */
  home () {
    this.setFollowing(true)
    if (this.liveDimension !== null && this.liveDimension !== this.mapDimension) {
      this.mapDimension = this.liveDimension
      this.callbacks.dimension(this.mapDimension)
    }
    this.view = viewAround(this.bot?.x ?? 0, this.bot?.z ?? 0, this.view ? viewSize(this.view) : DEFAULT_SIZE, this.aspect)
    this.invalidate()
  }

  private setFollowing (following: boolean) {
    if (following === this.following) return
    this.following = following
    this.callbacks.follow(following)
  }

  private abort () {
    this.request?.abort()
    this.request = null
  }

  private clearCanvases () {
    const { canvas, ground } = this.elements
    this.context.clearRect(0, 0, canvas.width, canvas.height)
    this.groundContext.clearRect(0, 0, ground.width, ground.height)
  }

  private reset () {
    this.abort()
    this.current = null
    this.cursor = null
    this.lastLoad = 0
    this.renderedKey = null
    this.clearPins()
    this.clearCanvases()
  }

  private invalidate () {
    this.abort()
    this.dirty = true
    this.current = null
    this.cursor = null
    this.renderedKey = null
    // Pins belong to the old viewport.
    this.clearPins()
    this.clearCanvases()
    void this.load()
  }

  private setMapSize (width: number, height: number) {
    const { canvas, ground } = this.elements
    if (canvas.width !== width || canvas.height !== height || ground.width !== width || ground.height !== height) {
      canvas.width = ground.width = width
      canvas.height = ground.height = height
      this.renderedKey = null
    }
  }

  private async load () {
    // Before the first snapshot the bot position is unknown; a view around (0, 0) would stick when the bot is close to it.
    if (!this.stateSeen) return
    if (this.drag || this.pinch || this.request || (!this.dirty && Date.now() - this.lastLoad < 5000)) return
    const controller = this.request = new AbortController()
    this.lastLoad = Date.now()
    this.dirty = false
    try {
      await this.loadTiles(controller)
    } catch (error) {
      if (this.request === controller) this.callbacks.status('Karte konnte nicht aktualisiert werden: ' + (error instanceof Error ? error.message : String(error)))
    } finally {
      if (this.request === controller) this.request = null
    }
  }

  private async loadTiles (controller: AbortController) {
    if (!this.view) this.view = viewAround(this.bot?.x ?? 0, this.bot?.z ?? 0, DEFAULT_SIZE, this.aspect)
    this.view = clampView(this.view)
    const viewport = { ...this.view }
    const dimension = this.mapDimension
    const withNav = this.navView
    const session = this.session
    const manifest: { tiles: { x: number, z: number, hash: string, empty?: boolean, nav?: string }[], error: string | null } = { tiles: [], error: null }
    const regions = tileRegions(viewport, dimension)
    for (let offset = 0; offset < regions.length; offset += 4) {
      const pages = await Promise.all(regions.slice(offset, offset + 4).map(region => {
        const query = new URLSearchParams(Object.entries(withNav ? { ...region, nav: 1 } : region).map(([key, value]) => [key, String(value)]))
        return fetch('/api/map/tiles?' + query, { signal: controller.signal }).then(response => json<{ session: unknown, tiles: typeof manifest.tiles, error: string | null }>(response))
      }))
      if (this.request !== controller || pages.some(page => page.session !== session)) { this.dirty = true; return }
      for (const page of pages) {
        manifest.tiles.push(...page.tiles.filter(tile => !tile.empty))
        if (page.error) manifest.error = page.error
      }
    }
    if (this.worldEnabled) {
      const same = this.worldPois.dimension === dimension && this.worldPois.hash
      const response = await fetch('/api/world/pois?dimension=' + dimension, { signal: controller.signal, headers: same ? { 'If-None-Match': '"' + this.worldPois.hash + '"' } : {} })
      if (response.status !== 304) {
        const data = await json<{ hash: string, pois: WorldPoi[] }>(response)
        if (this.request !== controller) return
        this.worldPois = { dimension, hash: data.hash, pois: data.pois }
        this.callbacks.worldPois?.(data.pois, dimension, session)
      }
    }
    const visibleTiles = new Map((this.current?.tiles || []).map(tile => [dimension + ':' + tile.x + ':' + tile.z, tile]))
    // Visible navigation tiles stay reusable beyond the small LRU, like map tiles.
    const visibleNav = this.current?.navTiles || new Map<string, NavTile>()
    const navTiles = new Map<string, NavTile>()
    const tiles: Tile[] = []
    const fetchTile = async <T extends { hash: string, session?: unknown }>(path: string, x: number, z: number, cached: T | undefined) => {
      const params = new URLSearchParams({ dimension: String(dimension), x: String(x), z: String(z) })
      const result = await fetch(path + '?' + params, { signal: controller.signal, headers: cached ? { 'If-None-Match': '"' + cached.hash + '"' } : {} })
      if (result.status === 304) return cached!
      const data = await json<T>(result)
      if (this.request !== controller || data.session !== session) { this.dirty = true; return null }
      return data
    }
    for (let offset = 0; offset < manifest.tiles.length; offset += 4) {
      const batch = await Promise.all(manifest.tiles.slice(offset, offset + 4).map(async item => {
        const key = dimension + ':' + item.x + ':' + item.z
        let tile: Tile | null | undefined = this.tileCache.get(key) || visibleTiles.get(key)
        if (tile?.hash !== item.hash) {
          tile = await fetchTile<Tile>('/api/map/tile', item.x, item.z, tile ?? undefined)
          if (!tile) return null
          if (tile.hash !== item.hash) this.dirty = true
        }
        if (this.request !== controller) return null
        this.tileCache.delete(key)
        this.tileCache.set(key, tile)
        while (this.tileCache.size > 128) this.tileCache.delete(this.tileCache.keys().next().value!)
        if (!withNav) return { tile, nav: null }
        let navTile: NavTile | null | undefined = this.navCache.get(key) || visibleNav.get(key)
        if (!item.nav) navTile = null
        else if (navTile?.hash !== item.nav) {
          navTile = await fetchTile<NavTile>('/api/nav/tile', item.x, item.z, navTile ?? undefined)
          if (!navTile) return null
          if (navTile.hash !== item.nav) this.dirty = true
        }
        if (this.request !== controller) return null
        if (navTile) { this.navCache.delete(key); this.navCache.set(key, navTile) }
        while (this.navCache.size > 128) this.navCache.delete(this.navCache.keys().next().value!)
        return { tile, nav: navTile || null }
      }))
      if (this.request !== controller || batch.some(entry => !entry)) return
      for (const entry of batch) {
        tiles.push(entry!.tile)
        if (entry!.nav) navTiles.set(dimension + ':' + entry!.tile.x + ':' + entry!.tile.z, entry!.nav)
      }
    }
    if (this.request !== controller) return
    const { width, height } = viewport
    const navCells: (NavCell | null)[] | null = withNav ? Array(width * height).fill(null) : null
    if (navCells) for (const nav of navTiles.values()) nav.cells.forEach((cell, i) => {
      const localX = nav.x * 16 + i % 16 - viewport.x
      const localZ = nav.z * 16 + Math.floor(i / 16) - viewport.z
      if (cell && localX >= 0 && localZ >= 0 && localX < width && localZ < height) navCells[localZ * width + localX] = cell
    })
    const palette: string[] = []
    const indices = new Map<string, number>()
    const cells: (MapCell | null)[] = Array(width * height).fill(null)
    const historical: boolean[] = Array(cells.length).fill(false)
    for (const tile of tiles) tile.cells.forEach((cell, i) => {
      if (!cell) return
      const localX = tile.x * 16 + i % 16 - viewport.x
      const localZ = tile.z * 16 + Math.floor(i / 16) - viewport.z
      if (localX < 0 || localZ < 0 || localX >= width || localZ >= height) return
      const name = String(cell[0])
      if (!indices.has(name)) { indices.set(name, palette.length); palette.push(name) }
      const offset = localZ * width + localX
      cells[offset] = [indices.get(name)!, cell[1], cell[2]]
      historical[offset] = !tile.live[i]
    })
    this.current = { x: viewport.x, z: viewport.z, width, height, dimension, cells, historical, palette, tiles, navTiles, navCells, session }
    this.terrainKey = JSON.stringify([dimension, viewport, withNav, tiles.map(tile => tile.hash), [...navTiles.values()].map(nav => nav.hash)])
    this.setMapSize(width, height)
    this.callbacks.status(width + ' × ' + height + ' Blöcke. ' + (withNav
      ? 'Navigationswissen: höchste stehbare Fläche je Spalte und die vom Bot begangene Trasse.'
      : 'Erkundete Oberflächen bleiben gespeichert; leicht vernebelte Flächen sind historisch.') + (manifest.error ? ' Speicherfehler: ' + manifest.error : ''))
    this.draw()
  }

  private paintTerrain (map: MapData) {
    if (this.renderedKey === this.terrainKey) return
    const ground = this.groundContext
    ground.fillStyle = UNKNOWN_GROUND
    ground.fillRect(0, 0, map.width, map.height)
    ground.imageSmoothingEnabled = false
    const visible = new Map(map.tiles.map(tile => [tile.x + ':' + tile.z, tile]))
    for (const tile of map.tiles) {
      // The top row's relief depends on the northern tile, so its fingerprint is part of the raster key.
      const north = visible.get(tile.x + ':' + (tile.z - 1))
      if (map.navCells) {
        // The navigation view keeps its own raster per tile so switching views does not discard the block raster.
        const nav = map.navTiles.get(map.dimension + ':' + tile.x + ':' + tile.z)
        const northNav = map.navTiles.get(map.dimension + ':' + tile.x + ':' + (tile.z - 1))
        const navKey = (nav ? nav.hash : '') + ':' + (northNav ? northNav.hash : '')
        if (!tile.navRaster || tile.navRasterKey !== navKey) {
          if (!tile.navRaster) { tile.navRaster = document.createElement('canvas'); tile.navRaster.width = tile.navRaster.height = 16 }
          rasterNav(tile.navRaster.getContext('2d')!, nav?.cells, map.dimension, northNav ? northNav.cells.slice(240) : null)
          tile.navRasterKey = navKey
        }
        ground.drawImage(tile.navRaster, tile.x * 16 - map.x, tile.z * 16 - map.z)
        continue
      }
      const rasterKey = tile.hash + ':' + (north ? north.hash : '')
      if (!tile.raster || tile.rasterKey !== rasterKey) {
        if (!tile.raster) { tile.raster = document.createElement('canvas'); tile.raster.width = tile.raster.height = 16 }
        rasterCells(tile.raster.getContext('2d')!, tile.cells, 16, null, tile.live.map(live => !live), map.dimension, north ? north.cells.slice(240) : null)
        tile.rasterKey = rasterKey
      }
      ground.drawImage(tile.raster, tile.x * 16 - map.x, tile.z * 16 - map.z)
    }
    this.renderedKey = this.terrainKey
  }

  /** Screen pixels per block, for line widths that stay constant on screen. */
  private pixel (map: MapData) {
    return map.width / Math.max(1, this.elements.canvas.getBoundingClientRect().width)
  }

  // Walked trail edges, stored in both endpoints; each is drawn once from its "lower" end.
  private drawTrail (map: MapData) {
    const context = this.context
    context.beginPath()
    for (const nav of map.navTiles.values()) for (const [x, , z, links] of nav.trail) {
      for (const [dx, dy, dz] of links) {
        if (dx < 0 || (dx === 0 && (dz < 0 || (dz === 0 && dy < 0)))) continue
        context.moveTo(x + 0.5 - map.x, z + 0.5 - map.z)
        context.lineTo(x + dx + 0.5 - map.x, z + dz + 0.5 - map.z)
      }
    }
    context.lineCap = 'round'
    context.setLineDash([])
    context.strokeStyle = '#ffe066'
    context.lineWidth = 1.5 * this.pixel(map)
    context.stroke()
  }

  private draw () {
    const map = this.current
    if (!map) return
    const context = this.context
    this.paintTerrain(map)
    context.clearRect(0, 0, map.width, map.height)
    context.strokeStyle = '#ffffff30'
    context.lineWidth = 0.15
    context.beginPath()
    for (let x = ((-map.x % 16) + 16) % 16; x <= map.width; x += 16) { context.moveTo(x, 0); context.lineTo(x, map.height) }
    for (let z = ((-map.z % 16) + 16) % 16; z <= map.height; z += 16) { context.moveTo(0, z); context.lineTo(map.width, z) }
    context.stroke()
    if (map.navCells) this.drawTrail(map)
    const route = this.live ? this.marks.route : null
    if (route && route.session === map.session && route.path.length && this.bot) {
      const origin = route.origin || this.bot
      // Thin dark line of constant screen width; dashed preview, solid active navigation.
      // Corners are rounded for display only: each waypoint is a curve control point, the curve passes through segment midpoints.
      const points = route.path.map(point => [point.x - map.x, point.z - map.z])
      context.beginPath()
      context.moveTo(origin.x - map.x, origin.z - map.z)
      for (let i = 0; i < points.length - 1; i++) {
        context.quadraticCurveTo(points[i][0], points[i][1], (points[i][0] + points[i + 1][0]) / 2, (points[i][1] + points[i + 1][1]) / 2)
      }
      context.lineTo(points[points.length - 1][0], points[points.length - 1][1])
      const pixel = this.pixel(map)
      context.lineJoin = 'round'
      context.lineCap = 'round'
      context.setLineDash(route.dashed ? [6 * pixel, 4 * pixel] : [])
      context.strokeStyle = '#111111'
      context.lineWidth = 2 * pixel
      context.stroke()
      context.setLineDash([])
    }
    if (this.cursor) {
      context.strokeStyle = '#fff'
      context.lineWidth = 0.4
      context.strokeRect(this.cursor.x, this.cursor.z, 1, 1)
    }
    // Bot, target, places and players are DOM pins above the canvas.
    this.updatePins(map)
  }

  // Push order is the hit-test tie-break: a place beats the target or the bot on the same cell.
  private pinSpecs (map: MapData) {
    const specs: PinSpec[] = []
    const live = this.live
    const places = this.marks.places
    if (places && places.dimension === this.mapDimension) {
      for (const poi of places.pois) specs.push({ key: 'poi:' + poi.id, kind: 'poi', x: poi.x + 0.5, z: poi.z + 0.5, poi })
    }
    if (this.marks.showWorld && this.worldPois.dimension === this.mapDimension) {
      const columns = new Set<string>()
      for (const world of this.worldPois.pois) {
        const column = world.x + ':' + world.z
        if (world.kind === 'storage' && columns.has(column)) continue
        if (world.kind === 'storage') columns.add(column)
        specs.push({ key: 'world:' + world.x + ':' + world.y + ':' + world.z, kind: 'world', x: world.x + 0.5, z: world.z + 0.5, world })
      }
    }
    // One hit pin per X/Z column; the overlay lists the heights.
    const hits = this.marks.hits
    if (live && hits && hits.session === map.session) {
      const columns = new Map<string, PinSpec>()
      for (const hit of hits.hits) {
        const key = 'hit:' + hit.x + ':' + hit.z
        if (!columns.has(key)) columns.set(key, { key, kind: 'hit', x: hit.x + 0.5, z: hit.z + 0.5, hits: [] })
        columns.get(key)!.hits!.push(hit)
      }
      specs.push(...columns.values())
    }
    if (live) for (const item of this.marks.items) specs.push({ key: 'item:' + item.id, kind: 'item', x: item.x, z: item.z, item })
    if (live) for (const player of this.players) specs.push({ key: 'player:' + player.id, kind: 'player', x: player.x, z: player.z, player })
    const target = this.marks.target
    if (live && target) specs.push({ key: 'target', kind: 'target', x: target.x + 0.5, z: target.z + 0.5 })
    if (live && this.bot) specs.push({ key: 'bot', kind: 'bot', x: this.bot.x, z: this.bot.z })
    return specs.filter(spec => spec.x >= map.x && spec.x < map.x + map.width && spec.z >= map.z && spec.z < map.z + map.height)
  }

  private createPin (spec: PinSpec) {
    const element = document.createElement('span')
    element.setAttribute('aria-hidden', 'true')
    const look: Record<PinSpec['kind'], [string, string]> = {
      player: ['pin pin-center pin-player', spec.player ? playerAnimal(spec.player.name) : ''],
      bot: ['pin pin-center', '🤖'],
      target: ['pin pin-pushpin', '📌'],
      poi: ['pin pin-tip', '📍'],
      world: ['pin pin-center pin-world', WORLD_POI_KINDS[spec.world?.kind ?? '']?.icon ?? '❔'],
      hit: ['pin pin-center pin-hit', '⛏️'],
      item: ['pin pin-center pin-item', '📦']
    }
    ;[element.className, element.textContent] = look[spec.kind]
    return element
  }

  private updatePins (map: MapData) {
    const next = new Map<string, Pin>()
    for (const spec of this.pinSpecs(map)) {
      const pin = this.pins.get(spec.key) || { key: spec.key, element: this.createPin(spec), spec }
      pin.spec = spec
      pin.element.style.left = (spec.x - map.x) / map.width * 100 + '%'
      pin.element.style.top = (spec.z - map.z) / map.height * 100 + '%'
      next.set(spec.key, pin)
    }
    const changed = next.size !== this.pins.size || [...next.keys()].some(key => !this.pins.has(key))
    this.pins = next
    if (changed) this.elements.pins.replaceChildren(...[...next.values()].map(pin => pin.element))
    if (this.overlayKey) this.showOverlay(this.overlayKey)
  }

  private clearPins () {
    this.pins = new Map()
    this.elements.pins.replaceChildren()
    this.hideOverlay()
  }

  private overlayText (spec: PinSpec) {
    const bot = this.bot
    const away = (x: number, z: number) => bot && this.live ? '\n' + Math.round(Math.hypot(x - bot.x, z - bot.z)) + ' Blöcke vom Bot entfernt' : ''
    const hint = this.lastPointerType === 'touch' ? '\nErneut tippen: als Ziel wählen' : '\nKlicken: als Ziel wählen'
    if (spec.kind === 'poi') {
      const poi = spec.poi!
      return poi.icon + ' ' + poi.name + '\nX: ' + poi.x + ', Z: ' + poi.z + away(spec.x, spec.z) + hint
    }
    if (spec.kind === 'world') {
      const world = spec.world!
      const kind = WORLD_POI_KINDS[world.kind]
      return (kind?.icon ?? '❔') + ' ' + (kind?.name ?? world.kind) + ' (automatisch erkannt)\nX: ' + world.x + ', Y: ' + world.y + ', Z: ' + world.z + away(spec.x, spec.z) + hint
    }
    if (spec.kind === 'hit') {
      const levels = spec.hits!.map(hit => hit.y).sort((a, b) => a - b)
      return '⛏️ ' + (this.marks.hits?.blockId ?? '') + ' (' + levels.length + ' Treffer)\nX: ' + Math.floor(spec.x) + ', Z: ' + Math.floor(spec.z) +
        '\nY: ' + levels.slice(0, 5).join(', ') + (levels.length > 5 ? ' +' + (levels.length - 5) + ' weitere' : '') + away(spec.x, spec.z) + hint
    }
    if (spec.kind === 'item') {
      const item = spec.item!
      return '📦 ' + item.name.replace(/^minecraft:/, '') + ' ×' + item.count + '\nX: ' + item.x.toFixed(1) + ', Y: ' + item.y.toFixed(1) + ', Z: ' + item.z.toFixed(1) + away(item.x, item.z) + hint
    }
    if (spec.kind === 'target') return '📌 Ziel\nX: ' + Math.floor(spec.x) + ', Z: ' + Math.floor(spec.z) + away(spec.x, spec.z)
    if (spec.kind === 'player') {
      const player = spec.player!
      return playerAnimal(player.name) + ' ' + (player.name || 'Spieler') + '\nX: ' + player.x.toFixed(1) + ', Y: ' + player.y.toFixed(1) + ', Z: ' + player.z.toFixed(1) +
        (bot ? '\n' + Math.round(Math.hypot(player.x - bot.x, player.z - bot.z)) + ' Blöcke vom Bot entfernt' : '')
    }
    return '🤖 Bot' + (bot ? '\nX: ' + bot.x.toFixed(1) + ', Y: ' + bot.y.toFixed(1) + ', Z: ' + bot.z.toFixed(1) : '')
  }

  private showOverlay (key: string) {
    const pin = this.pins.get(key)
    const map = this.current
    if (!pin || !map) { this.hideOverlay(); return }
    this.overlayKey = key
    const overlay = this.elements.overlay
    const left = (pin.spec.x - map.x) / map.width * 100
    const top = (pin.spec.z - map.z) / map.height * 100
    overlay.textContent = this.overlayText(pin.spec)
    overlay.style.left = Math.max(15, Math.min(85, left)) + '%'
    overlay.style.top = top + '%'
    overlay.className = 'pin-overlay ' + (top < 30 ? 'below' : 'above')
    overlay.hidden = false
  }

  private hideOverlay () {
    this.overlayKey = null
    this.elements.overlay.hidden = true
  }

  // Pins ignore the pointer so dragging and zooming stay on the canvas; the canvas hit-tests them in screen pixels.
  private pinAt (clientX: number, clientY: number) {
    const map = this.current
    if (!map) return null
    const bounds = this.elements.canvas.getBoundingClientRect()
    let best: Pin | null = null
    let bestDistance = 20
    for (const pin of this.pins.values()) {
      const x = bounds.left + (pin.spec.x - map.x) * bounds.width / map.width
      // Pushpins and place tips point at their block from above.
      const z = bounds.top + (pin.spec.z - map.z) * bounds.height / map.height - (pin.spec.kind === 'poi' || pin.spec.kind === 'target' ? 14 : 0)
      const distance = Math.hypot(clientX - x, clientY - z)
      // Strictly nearer only: on a tie the earlier pin wins.
      if (distance < bestDistance) { best = pin; bestDistance = distance }
    }
    return best
  }

  private describeCell (x: number, z: number) {
    const map = this.current
    if (!map) return
    x = Math.max(0, Math.min(map.width - 1, x))
    z = Math.max(0, Math.min(map.height - 1, z))
    this.cursor = { x, z }
    const cell = map.cells[z * map.width + x]
    this.callbacks.info('X: ' + (map.x + x) + ', Z: ' + (map.z + z) + ': ' + (map.navCells ? navText(map.navCells[z * map.width + x]) :
      cell ? map.palette[cell[0] as number] + (cell[1] === null ? ' (vollständig Luft)' : ', Y: ' + cell[1]) +
        (cell[2] ? '' : ' – Oberhalb fehlen Daten; keine bestätigte Oberfläche.') + (map.historical[z * map.width + x] ? ' – Historische Beobachtung; aktuell nicht bestätigt.' : '') : 'Unbekannte Daten.'))
    this.draw()
  }

  private layers () { return [this.elements.ground, this.elements.pins] }

  private resetTransforms () {
    for (const layer of this.layers()) { layer.style.transform = ''; layer.style.transformOrigin = '' }
  }

  private pointerDown (event: PointerEvent) {
    // Touch shows a pin's overlay first, mouse uses hover.
    this.lastPointerType = event.pointerType || 'mouse'
    if (!this.view || (event.button !== undefined && event.button !== 0)) return
    // A primary pointer starts a new gesture: drop fingers whose pointerup never arrived, or the next tap would count as a pinch.
    if (event.isPrimary) this.pointers.clear()
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    this.elements.canvas.setPointerCapture?.(event.pointerId)
    if (this.pointers.size === 1) {
      this.drag = { x: event.clientX, z: event.clientY, view: { ...this.view } }
      this.dragged = false
      return
    }
    if (this.pointers.size === 2) {
      // A second finger turns the gesture into a pinch; a drag in progress is dropped.
      if (this.drag) { this.view = this.drag.view; this.drag = null }
      this.resetTransforms()
      this.hideOverlay()
      const [a, b] = [...this.pointers.values()]
      const bounds = this.elements.canvas.getBoundingClientRect()
      const anchorX = this.following ? 0.5 : ((a.x + b.x) / 2 - bounds.left) / bounds.width
      const anchorZ = this.following ? 0.5 : ((a.y + b.y) / 2 - bounds.top) / bounds.height
      this.pinch = { distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), view: { ...this.view }, scale: 1, anchorX, anchorZ }
      this.dragged = true
    }
  }

  private pointerMove (event: PointerEvent) {
    if (this.pointers.has(event.pointerId)) this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (this.pinch) {
      const [a, b] = [...this.pointers.values()]
      if (!b) return
      this.pinch.scale = Math.hypot(a.x - b.x, a.y - b.y) / this.pinch.distance
      // Scale the current raster for live feedback; the zoomed view is loaded on release.
      for (const layer of this.layers()) {
        layer.style.transformOrigin = this.pinch.anchorX * 100 + '% ' + this.pinch.anchorZ * 100 + '%'
        layer.style.transform = 'scale(' + this.pinch.scale + ')'
      }
      this.context.clearRect(0, 0, this.elements.canvas.width, this.elements.canvas.height)
      return
    }
    this.pointerSample = { clientX: event.clientX, clientY: event.clientY, pointerType: event.pointerType }
    if (this.pointerFrame === null) this.pointerFrame = requestAnimationFrame(() => this.applyPointer())
  }

  private applyPointer () {
    this.pointerFrame = null
    const event = this.pointerSample
    this.pointerSample = null
    const map = this.current
    if (!event || !map) return
    const bounds = this.elements.canvas.getBoundingClientRect()
    const drag = this.drag
    if (drag) {
      const dx = (event.clientX - drag.x) / bounds.width * drag.view.width
      const dz = (event.clientY - drag.z) / bounds.height * drag.view.height
      // Fingers wobble more than a mouse; a tap within the slop stays a tap.
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.z) > (event.pointerType === 'touch' ? 10 : 4)) this.dragged = true
      if (this.dragged) {
        this.setFollowing(false)
        this.view = clampView({ ...drag.view, x: Math.round(drag.view.x - dx), z: Math.round(drag.view.z - dz) })
        // Reuse the current raster while dragging; request the final viewport on release.
        this.context.clearRect(0, 0, this.elements.canvas.width, this.elements.canvas.height)
        const transform = 'translate(' + (drag.view.x - this.view.x) / this.view.width * bounds.width + 'px,' + (drag.view.z - this.view.z) / this.view.height * bounds.height + 'px)'
        // Pins move with the terrain while dragging.
        for (const layer of this.layers()) layer.style.transform = transform
        this.hideOverlay()
        return
      }
    }
    const x = Math.floor((event.clientX - bounds.left) / bounds.width * map.width)
    const z = Math.floor((event.clientY - bounds.top) / bounds.height * map.height)
    if (this.cursor?.x !== x || this.cursor?.z !== z) this.describeCell(x, z)
    // Hovering a pin shows its overlay.
    if (event.pointerType !== 'touch') {
      const pin = this.pinAt(event.clientX, event.clientY)
      if (pin) { if (this.overlayKey !== pin.key) this.showOverlay(pin.key) } else if (this.overlayKey && this.lastPointerType !== 'touch') this.hideOverlay()
    }
  }

  private pointerUp (event: PointerEvent) {
    this.pointers.delete(event.pointerId)
    if (this.pinch) {
      if (this.pointers.size > 0) return
      const pinch = this.pinch
      this.pinch = null
      this.resetTransforms()
      const next = zoomView(pinch.view, 1 / pinch.scale, this.aspect, pinch.anchorX, pinch.anchorZ)
      this.view = next ?? pinch.view
      this.invalidate()
      return
    }
    if (!this.drag) return
    // Keep the pointer type so lifting a finger is not taken as a hover.
    this.pointerSample = { clientX: event.clientX, clientY: event.clientY, pointerType: event.pointerType }
    this.applyPointer()
    this.drag = null
    this.resetTransforms()
    if (this.dragged) this.invalidate()
  }

  private pointerCancel (event: PointerEvent) {
    this.pointers.delete(event.pointerId)
    if (this.pinch) { this.view = this.pinch.view; this.pinch = null; this.resetTransforms(); this.draw() }
    if (this.drag) { this.view = this.drag.view; this.drag = null; this.resetTransforms(); this.draw() }
    this.dragged = false
  }

  private wheel (event: WheelEvent) {
    event.preventDefault()
    this.zoom(event.deltaY > 0 ? 2 : 0.5)
  }

  private click (event: MouseEvent) {
    if (this.dragged) { this.dragged = false; return }
    const map = this.current
    if (!map) return
    // A place is chosen directly. Touch shows another pin's overlay first and chooses it with the next tap;
    // a mouse click on the bot, a player or the target is a plain cell click.
    const pin = this.pinAt(event.clientX, event.clientY)
    if (pin?.spec.kind === 'poi') { this.activate(pin); return }
    if (this.lastPointerType === 'touch') {
      if (pin && this.overlayKey !== pin.key) { this.showOverlay(pin.key); return }
      this.hideOverlay()
      if (pin) { this.activate(pin); return }
    } else if (pin && (pin.spec.kind === 'world' || pin.spec.kind === 'hit' || pin.spec.kind === 'item')) { this.activate(pin); return }
    const bounds = this.elements.canvas.getBoundingClientRect()
    this.select((event.clientX - bounds.left) / bounds.width * map.width, (event.clientY - bounds.top) / bounds.height * map.height)
  }

  private keyDown (event: KeyboardEvent) {
    if (this.view && event.shiftKey && ARROWS.includes(event.key)) {
      event.preventDefault()
      this.setFollowing(false)
      this.view = clampView({
        ...this.view,
        x: this.view.x + (event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0),
        z: this.view.z + (event.key === 'ArrowDown' ? 16 : event.key === 'ArrowUp' ? -16 : 0)
      })
      this.invalidate()
      return
    }
    const map = this.current
    if (map && this.cursor && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      this.select(this.cursor.x + 0.5, this.cursor.z + 0.5)
      return
    }
    if (!map || !ARROWS.includes(event.key)) return
    event.preventDefault()
    const cursor = this.cursor || { x: Math.floor(map.width / 2), z: Math.floor(map.height / 2) }
    this.describeCell(cursor.x + (event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0), cursor.z + (event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0))
  }
}
