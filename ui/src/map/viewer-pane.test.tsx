import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { ViewerPane, viewerMapData, type BotViewer, type ViewerPick } from './viewer-pane'
import { spawnedSnapshot } from '../fixtures'
import { features, snapshot } from '../store'
import { resetNavigation, selectedStorage, target } from '../navigation'
import type { MapMarks } from './controller'

afterEach(() => { cleanup(); delete window.createBotViewer; resetNavigation(); snapshot.value = null; features.value = null; vi.unstubAllGlobals() })

test('der Viewer startet mit Kamera und Invertierung, folgt Änderungen und wird beim Verlassen entsorgt', async () => {
  const viewer: BotViewer = { dispose: vi.fn(), home: vi.fn(), setMode: vi.fn(), setMouseInversion: vi.fn(), setMap: vi.fn(), setMenuOpen: vi.fn() }
  window.createBotViewer = vi.fn(async (_box, report) => { report('3D verbunden'); return viewer })
  const ready = vi.fn()
  const { rerender, unmount } = render(<ViewerPane mode="bot" invertX={true} invertY={false} ready={ready} failed={vi.fn()} />)
  await waitFor(() => expect(ready).toHaveBeenCalledWith(viewer))
  expect(viewer.setMode).toHaveBeenCalledWith('bot')
  expect(viewer.setMouseInversion).toHaveBeenCalledWith(true, false)
  expect(screen.getByText('3D verbunden')).toBeTruthy()
  rerender(<ViewerPane mode="free" invertX={true} invertY={true} ready={ready} failed={vi.fn()} />)
  expect(viewer.setMode).toHaveBeenLastCalledWith('free')
  expect(viewer.setMouseInversion).toHaveBeenLastCalledWith(true, true)
  act(() => unmount())
  await waitFor(() => expect(viewer.dispose).toHaveBeenCalled())
  expect(ready).toHaveBeenLastCalledWith(null)
})

test('ein Fehler beim Start meldet sich und schaltet zurück', async () => {
  window.createBotViewer = vi.fn(async () => { throw new Error('WebGL fehlt') })
  const failed = vi.fn()
  render(<ViewerPane mode="free" invertX={false} invertY={false} ready={vi.fn()} failed={failed} />)
  await waitFor(() => expect(failed).toHaveBeenCalledWith('3D nicht verfügbar: WebGL fehlt'))
})

const emptyMarks: MapMarks = { target: null, route: null, places: null, showWorld: true, hits: null, items: [] }

test('3D übernimmt Orte und alle Trefferhöhen, filtert andere Dimensionen und alte Suchsitzungen', () => {
  const marks: MapMarks = { ...emptyMarks, target: { x: 2, z: 3, y: 70.5 },
    places: { dimension: 1, pois: [{ id: 'foreign', name: 'Nether', icon: '📍', x: 2, z: 3 }] },
    hits: { session: 1, blockId: 'minecraft:iron_ore', hits: [{ x: 4, y: 5, z: 6 }, { x: 4, y: 15, z: 6 }] } }
  const data = viewerMapData(spawnedSnapshot, marks, [{ kind: 'storage', x: 1, y: 63, z: 2 }])
  expect(data.markers.filter(marker => marker.kind === 'hit').map(marker => marker.y)).toEqual([6, 16])
  expect(data.markers.find(marker => marker.kind === 'world')?.storage).toHaveLength(1)
  expect(data.markers.find(marker => marker.kind === 'target')?.y).toBe(70.5)
  expect(data.markers.some(marker => marker.kind === 'place')).toBe(false)
  expect(data.markers.some(marker => marker.kind === 'bot')).toBe(true)
  expect(data.markers.some(marker => marker.kind === 'player')).toBe(true)
  expect(viewerMapData(spawnedSnapshot, { ...marks, showWorld: false, hits: { ...marks.hits!, session: 0 } }, []).markers.map(marker => marker.kind)).toEqual(['bot', 'player', 'target'])
})

test('3D-Menü wählt höhengenaue Ziele ohne Bewegung, speichert Höhe und öffnet dasselbe Lagerpanel', async () => {
  snapshot.value = spawnedSnapshot
  features.value = { archive: true, nav: true, places: true, skin: false, storage: true }
  const requests: { url: string, body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
    return new Response(JSON.stringify(url.startsWith('/api/pois?') ? { dimension: 0, pois: [], history: [] } : {}))
  }))
  let onPick!: (pick: ViewerPick | null) => void
  const viewer: BotViewer = { dispose: vi.fn(), home: vi.fn(), setMode: vi.fn(), setMouseInversion: vi.fn(), setMap: vi.fn(), setMenuOpen: vi.fn() }
  window.createBotViewer = vi.fn(async (_box, _report, _signal, _label, callbacks) => { onPick = callbacks.pick; return viewer })
  const data = viewerMapData(spawnedSnapshot, emptyMarks, [])
  const { rerender } = render(<ViewerPane mode="bot" invertX={false} invertY={false} data={data} ready={vi.fn()} failed={vi.fn()} />)
  await waitFor(() => expect(viewer.setMap).toHaveBeenCalledWith(data))
  const pick: ViewerPick = { session: 1, x: 4, y: 70.5, z: 6, kind: 'surface', label: '📌 Ziel', left: 20, top: 20 }
  act(() => onPick(pick))
  expect(screen.getByRole('dialog', { name: '3D-Zielmenü' })).toBeTruthy()
  expect(target.value).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Ziel auswählen' }))
  expect(target.value).toEqual({ x: 4, y: 70.5, z: 6, label: null })
  expect(requests.some(request => request.url === '/api/navigate')).toBe(false)
  act(() => onPick(pick))
  fireEvent.click(screen.getByRole('button', { name: 'Ort speichern' }))
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Brücke' } })
  fireEvent.click(screen.getByRole('button', { name: 'Speichern' }))
  await waitFor(() => expect(requests.find(request => request.url === '/api/pois')?.body).toMatchObject({ name: 'Brücke', x: 4, y: 70.5, z: 6 }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '3D-Zielmenü' })).toBeNull())
  const storage = [{ kind: 'storage', x: 4, y: 70, z: 6 }]
  act(() => onPick({ ...pick, kind: 'world', label: '📦 Lager', storage }))
  await waitFor(() => expect(viewer.setMenuOpen).toHaveBeenLastCalledWith(true))
  fireEvent.keyDown(window, { key: 'Escape' })
  await waitFor(() => expect(viewer.setMenuOpen).toHaveBeenLastCalledWith(false))
  act(() => onPick({ ...pick, kind: 'world', label: '📦 Lager', storage }))
  fireEvent.click(screen.getByRole('button', { name: 'Lager öffnen' }))
  await waitFor(() => expect(viewer.setMenuOpen).toHaveBeenLastCalledWith(false))
  expect(selectedStorage.value).toEqual({ dimension: 0, pois: storage })
  expect(target.value).toBeNull()
  act(() => onPick(pick))
  snapshot.value = { ...spawnedSnapshot, coverage: { ...spawnedSnapshot.coverage!, session: 2 } }
  rerender(<ViewerPane mode="bot" invertX={false} invertY={false} data={{ ...data, session: 2 }} ready={vi.fn()} failed={vi.fn()} />)
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '3D-Zielmenü' })).toBeNull())
  act(() => onPick(pick))
  expect(screen.queryByRole('dialog', { name: '3D-Zielmenü' })).toBeNull()
})
