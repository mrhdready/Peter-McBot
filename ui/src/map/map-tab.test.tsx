import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { spawnedSnapshot } from '../fixtures'
import { followPlaces, followState, preview, resetNavigation, selectTarget, target } from '../navigation'
import { features, snapshot } from '../store'
import { MapTab } from './map-tab'

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const pois = [{ id: 'p1', name: 'Basis', icon: 'home', x: 30, z: 3, dimension: 0 }]

function fakeFetch () {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    if (url === '/api/preview') return reply({ session: 1, origin: spawnedSnapshot.position, target: body, path: [{ x: 11.5, y: 64, z: 3.5 }, { x: 20.5, y: 65, z: 3.5 }] })
    if (url === '/api/navigate') return reply({}, 202)
    if (url.startsWith('/api/pois?')) return reply({ dimension: 0, pois, history: [{ x: 7, z: 9, dimension: 0, at: 0 }] })
    if (url === '/api/pois' || url === '/api/pois/delete') return reply({}, 201)
    return reply({ error: 'unexpected ' + url }, 404)
  })
}
let fetch: ReturnType<typeof fakeFetch>
const posted = (path: string) => fetch.mock.calls.filter(([url]) => url === path).map(([, init]) => JSON.parse(String(init?.body)))

beforeEach(() => {
  fetch = fakeFetch()
  vi.stubGlobal('fetch', fetch)
  snapshot.value = spawnedSnapshot
  features.value = { archive: true, nav: true, places: true, skin: true }
  followState(spawnedSnapshot)
})
afterEach(() => { cleanup(); resetNavigation(); vi.unstubAllGlobals(); snapshot.value = null; features.value = null })

test('ein gewähltes Ziel zeigt Entfernung und Vorschau, „Los“ startet die Navigation', async () => {
  render(<MapTab />)
  selectTarget(20, 3)
  expect(await screen.findByText(/X: 20, Z: 3 · 10 Blöcke entfernt/)).toBeTruthy()
  await waitFor(() => expect(preview.value?.path).toHaveLength(2))
  expect(posted('/api/preview')).toEqual([{ x: 20, z: 3 }])
  expect(screen.getByText(/Wegvorschau: 2 Wegpunkte/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Los' }))
  await waitFor(() => expect(posted('/api/navigate')).toEqual([{ x: 20, z: 3 }]))
  expect(preview.value).toBeNull()
})

test('Vorschau, Ausführung und Speichern erhalten die gewählte Höhe; andere Etagen ersetzen die Vorschau', async () => {
  render(<MapTab />)
  selectTarget(20, 3, null, 65.5)
  await waitFor(() => expect(preview.value?.target.y).toBe(65.5))
  selectTarget(20, 3, null, 70.5)
  expect(preview.value).toBeNull()
  await waitFor(() => expect(preview.value?.target.y).toBe(70.5))
  expect(posted('/api/preview')).toEqual([{ x: 20, z: 3, y: 65.5 }, { x: 20, z: 3, y: 70.5 }])
  fireEvent.click(screen.getByRole('button', { name: 'Als Ort speichern' }))
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Dach' } })
  fireEvent.click(screen.getByRole('button', { name: 'Speichern' }))
  await waitFor(() => expect(posted('/api/pois')[0]).toMatchObject({ name: 'Dach', y: 70.5 }))
  fireEvent.click(await screen.findByRole('button', { name: 'Los' }))
  await waitFor(() => expect(posted('/api/navigate')).toEqual([{ x: 20, z: 3, y: 70.5 }]))
})

test('Ankunft auf einer anderen Etage löscht das gewählte Ziel nicht', () => {
  selectTarget(20, 3, null, 70.5)
  followState({ ...spawnedSnapshot, navigation: { status: 'arrived', target: { x: 20, z: 3, y: 65.5 } } })
  expect(target.value?.y).toBe(70.5)
  followState({ ...spawnedSnapshot, navigation: { status: 'moving', target: { x: 20, z: 3, y: 70.5 } } })
  followState({ ...spawnedSnapshot, navigation: { status: 'arrived', target: { x: 20, z: 3, y: 70.5 } } })
  expect(target.value).toBeNull()
})

test('das Ziel verschwindet bei Ankunft und bei einer neuen Weltsitzung', () => {
  selectTarget(20, 3)
  followState({ ...spawnedSnapshot, navigation: { status: 'arrived', target: { x: 20, z: 3 } } })
  expect(target.value).toBeNull()
  selectTarget(20, 3)
  followState({ ...spawnedSnapshot, coverage: { session: 2, ready: true, knownSubchunks: 1 } })
  expect(target.value).toBeNull()
})

test('Koordinaten werden geprüft und als Ziel übernommen', async () => {
  render(<MapTab />)
  fireEvent.input(screen.getByLabelText('X'), { target: { value: '1.5' } })
  fireEvent.input(screen.getByLabelText('Z'), { target: { value: '4' } })
  fireEvent.click(screen.getByRole('button', { name: 'Übernehmen' }))
  expect(await screen.findByText('Ganzzahlige X- und Z-Koordinaten eingeben.')).toBeTruthy()
  fireEvent.input(screen.getByLabelText('X'), { target: { value: '-12' } })
  fireEvent.click(screen.getByRole('button', { name: 'Übernehmen' }))
  await waitFor(() => expect(target.value).toEqual({ x: -12, z: 4, label: null }))
})

test('Orte: als Ziel wählen, speichern und erst nach Rückfrage löschen', async () => {
  followPlaces(spawnedSnapshot, 0, true)
  render(<MapTab />)
  expect(await screen.findByText(/Basis/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Basis als Ziel wählen' }))
  expect(target.value).toEqual({ x: 30, z: 3, label: 'Basis' })

  fireEvent.click(screen.getByRole('button', { name: 'Als Ort speichern' }))
  fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Mine' } })
  fireEvent.change(screen.getByLabelText('Symbol'), { target: { value: 'mine' } })
  fireEvent.click(screen.getByRole('button', { name: 'Speichern' }))
  await waitFor(() => expect(posted('/api/pois')).toEqual([{ name: 'Mine', icon: 'mine', x: 30, z: 3, dimension: 0 }]))

  fireEvent.click(screen.getByRole('button', { name: 'Basis löschen' }))
  expect(posted('/api/pois/delete')).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Löschen' }))
  await waitFor(() => expect(posted('/api/pois/delete')).toEqual([{ id: 'p1' }]))
})

test('eine neue Weltrevision startet die Vorschau nicht neu, eine von einem anderen Browser abgebrochene wird wiederholt', async () => {
  let cancelled = 1
  fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url !== '/api/preview') return reply({}, 404)
    if (cancelled-- > 0) return reply({ error: 'Preview cancelled; repeat selection' }, 409)
    return reply({ session: 1, origin: spawnedSnapshot.position, target: JSON.parse(String(init?.body)), path: [{ x: 20.5, y: 65, z: 3.5 }] })
  })
  selectTarget(20, 3)
  followState({ ...spawnedSnapshot, worldRevision: 4 })
  await waitFor(() => expect(preview.value?.path).toHaveLength(1), { timeout: 4000 })
  expect(posted('/api/preview')).toEqual([{ x: 20, z: 3 }, { x: 20, z: 3 }])
})
