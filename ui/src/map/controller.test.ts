import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { playerAnimal } from './colors'
import { MapController, type MapInput, type WorldPoi } from './controller'

// happy-dom has no 2D canvas: a context whose drawing calls do nothing.
function fakeContext () {
  const values: Record<PropertyKey, unknown> = {
    createImageData: (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) })
  }
  return new Proxy(values, {
    get: (target, key) => key in target ? target[key] : () => {},
    set: (target, key, value) => { target[key] = value; return true }
  })
}

const reply = (body: unknown, init: { status?: number } = {}) => new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { 'Content-Type': 'application/json' } })
const stone = Array(256).fill(['minecraft:stone', 60, true])
// The archive knows exactly one tile, (0, 0) in the overworld.
function fakeFetch (session = 1) {
  return vi.fn(async (url: string) => {
    const [path, search] = url.split('?')
    const query = new URLSearchParams(search)
    const number = (key: string) => Number(query.get(key))
    if (path === '/api/map/tiles') {
      const inside = number('x') <= 0 && 0 < number('x') + number('width') && number('z') <= 0 && 0 < number('z') + number('height')
      return reply({ session, dimension: number('dimension'), tiles: inside && number('dimension') === 0 ? [{ x: 0, z: 0, hash: 'h1', ...(query.get('nav') ? { nav: 'n1' } : {}) }] : [], error: null })
    }
    if (path === '/api/map/tile') return reply({ x: 0, z: 0, hash: 'h1', session, cells: stone, live: Array(256).fill(true) })
    if (path === '/api/nav/tile') return reply({ x: 0, z: 0, hash: 'n1', session, cells: Array(256).fill([1, 61]), trail: [] })
    if (path === '/api/world/pois') return reply({ hash: 'w1', pois: [{ kind: 'bed', x: -20, y: 60, z: -20 }] })
    return reply({ error: 'unexpected ' + url }, { status: 404 })
  })
}

const input = (overrides: Partial<MapInput> = {}): MapInput => ({
  session: 1, worldRevision: 1, knownSubchunks: 100, position: { x: 8, y: 61, z: 8 }, dimension: 0,
  players: [{ id: 7, name: 'Steve', x: 10, y: 61, z: 9 }], navigationStatus: 'idle', ...overrides
})

let map: MapController
let pins: HTMLElement
let calls: { status: string[], follow: boolean[], dimension: number[], select: number[][], place: string[], info: string[], labels: (string | undefined)[], storage: { pois: WorldPoi[], dimension: number }[] }
let canvas: HTMLCanvasElement
let fetch: ReturnType<typeof fakeFetch>

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeContext() as unknown as CanvasRenderingContext2D)
  fetch = fakeFetch()
  vi.stubGlobal('fetch', fetch)
  pins = document.createElement('div')
  calls = { status: [], follow: [], dimension: [], select: [], place: [], info: [], labels: [], storage: [] }
  canvas = document.createElement('canvas')
  map = new MapController(
    { canvas, ground: document.createElement('canvas'), pins, overlay: document.createElement('div') },
    {
      status: text => calls.status.push(text), info: text => calls.info.push(text), follow: value => calls.follow.push(value), dimension: value => calls.dimension.push(value),
      storage: (pois, dimension) => calls.storage.push({ pois, dimension }),
      select: (x, z, label) => { calls.select.push([x, z]); calls.labels.push(label) }, place: poi => calls.place.push(poi.name)
    }
  )
})
afterEach(() => { map.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const requested = (path: string) => fetch.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith(path))

test('lädt die Kacheln um den Bot und setzt Bot- und Spieler-Pins', async () => {
  map.setState(input())
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112 Blöcke/))
  expect(requested('/api/map/tiles')).toEqual(['/api/map/tiles?dimension=0&x=-3&z=-3&width=7&height=7'])
  expect(requested('/api/map/tile?')).toEqual(['/api/map/tile?dimension=0&x=0&z=0'])
  expect([...pins.children].map(pin => pin.textContent)).toEqual([playerAnimal('Steve'), '🤖'])
  expect(pins.children[0].className).toContain('pin-player')
})

test('Zoom lädt einen kleineren Ausschnitt, die Navigationsansicht lädt das Navigationsraster', async () => {
  map.setState(input())
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112/))
  map.zoom(0.5)
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^56 × 56/))
  map.setNavView(true)
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/Navigationswissen/))
  expect(requested('/api/map/tiles').at(-1)).toContain('nav=1')
  expect(requested('/api/nav/tile')).toHaveLength(1)
})

test('eine andere Dimension löst die Karte vom Bot, „Bot folgen“ holt sie zurück', async () => {
  map.setState(input())
  await vi.waitFor(() => expect(pins.children).toHaveLength(2))
  map.setDimension(1)
  expect(calls.follow).toEqual([false])
  await vi.waitFor(() => expect(requested('/api/map/tiles').at(-1)).toContain('dimension=1'))
  // Pins belong to the bot's dimension only.
  expect(pins.children).toHaveLength(0)
  map.home()
  expect(calls.follow).toEqual([false, true])
  expect(calls.dimension).toEqual([0])
  await vi.waitFor(() => expect(pins.children).toHaveLength(2))
})

test('folgt dem Bot in eine andere Dimension und setzt bei neuer Weltsitzung zurück', async () => {
  map.setState(input())
  await vi.waitFor(() => expect(pins.children).toHaveLength(2))
  map.setState(input({ dimension: 1 }))
  expect(calls.dimension).toEqual([1])
  map.setState(input({ dimension: 1, session: 2 }))
  expect(pins.children).toHaveLength(0)
})

// 112 × 112 blocks around the bot at (8, 8) start at -48; the stubbed canvas is 448 px wide, 4 px per block.
const ORIGIN = -48
const at = (x: number, z: number, lift = 0) => canvas.dispatchEvent(new MouseEvent('click', { clientX: (x - ORIGIN) * 4, clientY: (z - ORIGIN) * 4 - lift, bubbles: true }))
const marks = { target: { x: 5, z: 5 }, route: null, places: { dimension: 0, pois: [{ id: 'p1', name: 'Basis', icon: '🏠', x: 2, z: 3 }] }, showWorld: false, hits: null, items: [] }

test('Ziel und Orte werden als Pins gezeigt, ein Klick wählt Feld oder Ort', async () => {
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 448, 448))
  map.setState(input())
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112/))
  map.setMarks(marks)
  expect([...pins.children].map(pin => pin.textContent)).toEqual(['📍', playerAnimal('Steve'), '📌', '🤖'])
  at(-10, -10)
  expect(calls.select).toEqual([[-10, -10]])
  at(2.5, 3.5, 14)
  expect(calls.place).toEqual(['Basis'])
})

test('in einer anderen Dimension gibt es keine Ziele, Orte nur dort, wo sie liegen', async () => {
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 448, 448))
  map.setState(input())
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112/))
  map.setDimension(1)
  map.setMarks(marks)
  await vi.waitFor(() => expect([...pins.children].map(pin => pin.textContent)).toEqual([]))
  at(-10, -10)
  expect(calls.select).toEqual([])
})

test('ein Finger ohne pointerup macht den nächsten Tipp nicht zum Pinch', async () => {
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 448, 448))
  map.setState(input())
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112/))
  const touch = (type: string, pointerId: number, x: number) => canvas.dispatchEvent(new PointerEvent(type, { pointerId, isPrimary: true, pointerType: 'touch', button: 0, clientX: x, clientY: 152 }))
  touch('pointerdown', 1, 100)
  touch('pointerdown', 2, 152)
  touch('pointermove', 2, 158)
  touch('pointerup', 2, 158)
  canvas.dispatchEvent(new MouseEvent('click', { clientX: 158, clientY: 152 }))
  expect(calls.select).toEqual([[-9, -10]])
})

test('Weltorte, Suchtreffer (ein Pin je Spalte) und Drops werden gezeigt und als Ziel mit Namen gewählt', async () => {
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 448, 448))
  map.setWorldPois(true)
  map.setState(input())
  await vi.waitFor(() => expect(requested('/api/world/pois')).toEqual(['/api/world/pois?dimension=0']))
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112/))
  map.setMarks({
    target: null, route: null, places: null, showWorld: true,
    hits: { session: 1, blockId: 'minecraft:diamond_ore', hits: [{ x: -30, y: 12, z: -30 }, { x: -30, y: 10, z: -30 }] },
    items: [{ id: 'i1', name: 'minecraft:wheat', count: 3, x: -5.5, y: 61, z: -25.5 }]
  })
  expect([...pins.children].map(pin => pin.textContent)).toEqual(['🛏️', '⛏️', '📦', playerAnimal('Steve'), '🤖'])
  at(-29.5, -29.5)
  at(-5.5, -25.5)
  at(-19.5, -19.5)
  expect(calls.select).toEqual([[-30, -30], [-6, -26], [-20, -20]])
  expect(calls.labels).toEqual(['diamond_ore', 'wheat', 'Bett'])
})


test('gestapelte Lager teilen einen Pin; ein Klick erhält alle Höhen für die Seitenleiste', async () => {
  const baseFetch = fakeFetch()
  const pois = [{ kind: 'storage', x: -20, y: 64, z: -20, block: 'minecraft:chest' }, { kind: 'storage', x: -20, y: 66, z: -20, block: 'minecraft:barrel' }]
  fetch.mockImplementation(async url => String(url).startsWith('/api/world/pois') ? reply({ hash: 'stack', pois }) : baseFetch(url))
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 448, 448))
  map.setWorldPois(true)
  map.setState(input())
  await vi.waitFor(() => expect(calls.status.at(-1)).toMatch(/^112 × 112/))
  map.setMarks({ ...marks, target: null, places: null, showWorld: true })
  expect([...pins.children].filter(pin => pin.textContent === '📦')).toHaveLength(1)
  at(-19.5, -19.5)
  expect(calls.storage).toEqual([{ pois, dimension: 0 }])
  expect(calls.select).toEqual([])
})
