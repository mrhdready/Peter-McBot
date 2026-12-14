import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import type { AnimalStatus, Snapshot } from '../api'
import { spawnedSnapshot } from '../fixtures'
import { places, resetNavigation } from '../navigation'
import { features, snapshot } from '../store'
import { JobsTab } from './jobs-tab'
import { jobDetail } from './modes'

const off = { enabled: false, anchor: null, radius: 24, activity: 'Aus', pausedUntil: null, lastSummary: null }
const animal = (enabled: boolean): AnimalStatus => ({ enabled, minimum: 4, counted: 3, babies: 1, protected: 0 })
const state: Snapshot = {
  ...spawnedSnapshot,
  farm: { ...off, enabled: true, anchor: { x: 10, z: 3, label: 'Bot-Position' }, activity: 'Erntet Weizen', lastSummary: '12 Weizen geerntet.', groups: { field: true, blocks: false, cane: false, cocoa: false, berries: false } },
  lumberjack: { ...off, groups: { field: true, blocks: false, cane: false, cocoa: false, berries: false }, woods: { bamboo: true, birch: false, spruce: false } },
  collector: { ...off, item: null },
  cook: off,
  shepherd: off,
  breeder: { ...off, anchor: null, animals: { cow: animal(true), chicken: animal(false), pig: animal(false), sheep: animal(false) } }
}

const reply = (body: unknown, status = 202) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let fetch: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>
const posted = (path: string) => fetch.mock.calls.filter(([url]) => url === path).map(([, init]) => JSON.parse(String(init?.body)))

beforeEach(() => {
  fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    if (url === '/api/breeder' && body?.action === 'inspect') {
      return reply({ preview: { id: 'pv1', anchor: { x: 1.5, y: 64, z: 1.5 }, columns: [[0, 0], [1, 0], [0, 1], [1, 1]], animals: { cow: { counted: 3, protected: 1 }, chicken: { counted: 0, protected: 0 }, pig: { counted: 0, protected: 0 }, sheep: { counted: 0, protected: 0 } } } }, 200)
    }
    return reply({})
  })
  vi.stubGlobal('fetch', fetch)
  snapshot.value = state
  features.value = { archive: true, nav: true, places: true, skin: true }
  places.value = { dimension: 0, pois: [{ id: 'p1', name: 'Felder', icon: 'farm', x: 20, z: 5, dimension: 0 }], history: [] }
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); jobDetail.value = null; resetNavigation(); snapshot.value = null; features.value = null })

test('zeigt den aktiven Job und alle Berufe; „Beenden“ schaltet den Modus aus', async () => {
  render(<JobsTab />)
  expect(screen.getByText('Erntet Weizen – Anker: Bot-Position, Radius 24.')).toBeTruthy()
  const rows = screen.getAllByRole('button', { name: /öffnen$/ }).map(row => row.getAttribute('aria-label'))
  expect(rows).toEqual(['Farm öffnen', 'Holzfäller öffnen', 'Züchter öffnen', 'Schäfer öffnen', 'Angler öffnen', 'Koch öffnen', 'Collector öffnen'])
  expect(screen.getByRole('button', { name: 'Farm öffnen' }).textContent).toContain('An')
  fireEvent.click(screen.getByRole('button', { name: 'Beenden' }))
  await waitFor(() => expect(posted('/api/farm')).toEqual([{ action: 'off' }]))
})

test('Farm: Erntegruppen werden vollständig gespeichert, „Zurück“ führt zur Liste', async () => {
  render(<JobsTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Farm öffnen' }))
  expect(await screen.findByText('Zuletzt: 12 Weizen geerntet.')).toBeTruthy()
  fireEvent.change(screen.getByRole('switch', { name: /Kakao/ }), { target: { checked: true } })
  await waitFor(() => expect(posted('/api/farm')).toEqual([{ action: 'settings', groups: { field: true, blocks: false, cane: false, cocoa: true, berries: false } }]))
  fireEvent.click(screen.getByRole('button', { name: '‹ Alle Jobs' }))
  expect(await screen.findByRole('list', { name: 'Berufe' })).toBeTruthy()
})

test('Holzfäller startet an einem gespeicherten Ort, Holzarten werden gespeichert', async () => {
  render(<JobsTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Holzfäller öffnen' }))
  fireEvent.change(await screen.findByLabelText('Anker'), { target: { value: 'p1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Holzfäller starten' }))
  await waitFor(() => expect(posted('/api/lumberjack')).toEqual([{ action: 'on', place: 'p1' }]))
  fireEvent.change(screen.getByRole('switch', { name: /Birke/ }), { target: { checked: true } })
  await waitFor(() => expect(posted('/api/lumberjack').at(-1)).toEqual({ action: 'settings', woods: { bamboo: true, birch: true, spruce: false } }))
})

test('Collector startet mit Item-Filter, ein Fehler wird angezeigt', async () => {
  fetch.mockImplementation(async () => reply({ error: 'Bot must be spawned before collecting' }, 409))
  render(<JobsTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Collector öffnen' }))
  fireEvent.input(await screen.findByLabelText('Item-ID'), { target: { value: ' wheat ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Collector starten' }))
  expect(await screen.findByText('Bot must be spawned before collecting')).toBeTruthy()
  expect(posted('/api/collector')).toEqual([{ action: 'on', place: null, item: 'wheat' }])
})

test('Züchter: Gehege prüfen, Grundriss bestätigen, Tiere gesammelt speichern', async () => {
  render(<JobsTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Züchter öffnen' }))
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Züchter starten' }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Aktuelles Gehege übernehmen' }))
  expect(await screen.findByRole('img', { name: 'Grundriss des erkannten Geheges' })).toBeTruthy()
  expect(screen.getByText(/X 0 bis 1, Z 0 bis 1 · 4 Kühe \(3 ungeschützt\)\. Gelb: Anker/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Dieses Gehege bestätigen' }))
  await waitFor(() => expect(posted('/api/breeder').at(-1)).toEqual({ action: 'confirm', id: 'pv1' }))
  fireEvent.change(screen.getByRole('switch', { name: /Schweine/ }), { target: { checked: true } })
  await waitFor(() => expect(posted('/api/breeder').at(-1)).toEqual({
    action: 'settings',
    animals: { cow: { enabled: true, minimum: 4 }, chicken: { enabled: false, minimum: 4 }, pig: { enabled: true, minimum: 4 }, sheep: { enabled: false, minimum: 4 } }
  }))
  const minimum = screen.getByLabelText<HTMLInputElement>('Mindestbestand Kühe')
  // Inputs are locked while a request runs.
  await waitFor(() => expect(minimum.disabled).toBe(false))
  fireEvent.input(minimum, { target: { value: '6' } })
  fireEvent.blur(minimum)
  await waitFor(() => expect(posted('/api/breeder').at(-1)?.animals.cow).toEqual({ enabled: true, minimum: 6 }))
})

test('Schäfer startet am Wegpunkt und zeigt seinen laufenden Status mit Beenden', async () => {
  render(<JobsTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Schäfer öffnen' }))
  fireEvent.change(await screen.findByLabelText('Anker'), { target: { value: 'p1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Schäfer starten' }))
  await waitFor(() => expect(posted('/api/shepherd')).toEqual([{ action: 'on', place: 'p1' }]))
  snapshot.value = { ...state, shepherd: { ...off, enabled: true, anchor: { x: 20, z: 5, label: 'Felder' }, activity: 'Schert Schaf' }, jobs: { ...state.jobs, active: 'shepherd' } }
  expect(await screen.findByText('Schert Schaf – Anker: Felder, Radius 24.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Schäfer beenden' }))
  await waitFor(() => expect(posted('/api/shepherd').at(-1)).toEqual({ action: 'off' }))
})


test('Angler startet ohne Ankerwahl am Standort, zeigt Status und endet', async () => {
  render(<JobsTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Angler öffnen' }))
  expect(screen.queryByLabelText('Anker')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Angler starten' }))
  await waitFor(() => expect(posted('/api/angler')).toEqual([{ action: 'on' }]))
  snapshot.value = { ...state, angler: { ...off, enabled: true, radius: 4, activity: 'Wartet auf Biss' }, jobs: { ...state.jobs, active: 'angler' } }
  expect(await screen.findByText('Wartet auf Biss')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Angler beenden' }))
  await waitFor(() => expect(posted('/api/angler').at(-1)).toEqual({ action: 'off' }))
})
