import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { access, setAccessToken } from '../access'
import { spawnedSnapshot } from '../fixtures'
import { features, snapshot } from '../store'
import { MoreTab, sortedRoster } from './more-tab'

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const lines = [
  { at: Date.UTC(2026, 11, 11, 9, 0), kind: 'event', name: '', text: 'Verbunden' },
  { at: Date.UTC(2026, 11, 11, 9, 1), kind: 'chat', name: 'Alex', text: 'Peter come' },
  { at: Date.UTC(2026, 11, 11, 9, 1), kind: 'bot', name: 'Peter', text: 'Komme!' }
]
let fetch: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>
const calls = (path: string) => fetch.mock.calls.filter(([url]) => url === path)

beforeEach(() => {
  fetch = vi.fn(async (url: string) => {
    if (url === '/api/chat') return reply({ revision: 3, lines })
    if (url === '/api/skin' || url === '/api/skin/delete') return reply({ saved: null, model: null, active: null, error: null })
    return reply({}, 202)
  })
  vi.stubGlobal('fetch', fetch)
  features.value = { archive: true, nav: true, places: true, skin: true }
  snapshot.value = {
    ...spawnedSnapshot,
    chatRevision: 3,
    roster: [{ name: 'Zoe', position: null }, { name: 'Alex', position: { x: 13, y: 64, z: 0 } }],
    skin: { saved: 'abc', model: 'slim', active: null, error: null }
  }
})
afterEach(() => { cleanup(); setAccessToken(null); access.value = null; vi.unstubAllGlobals(); snapshot.value = null; features.value = null })

test('zeigt den Chatverlauf und lädt bei neuer Revision nach', async () => {
  render(<MoreTab version="1.2.3" />)
  expect(await screen.findByText('Peter come')).toBeTruthy()
  expect(screen.getByText(/Verbunden$/)).toBeTruthy()
  expect(screen.getByText('Komme!')).toBeTruthy()
  snapshot.value = { ...snapshot.value!, chatRevision: 4 }
  await waitFor(() => expect(calls('/api/chat')).toHaveLength(2))
  expect(screen.getByText('@1.2.3')).toBeTruthy()
})

test('Spieler stehen nach Entfernung sortiert, außer Reichweite zuletzt', () => {
  const state = { ...snapshot.value!, position: { x: 10, y: 64, z: 4 } }
  expect(sortedRoster(state)).toEqual([{ name: 'Alex', distance: 5 }, { name: 'Zoe', distance: null }])
  snapshot.value = state
  render(<MoreTab version="1" />)
  expect(screen.getByRole('region', { name: 'Spieler (2)' })).toBeTruthy()
  expect(screen.getByText('5 Blöcke')).toBeTruthy()
  expect(screen.getByText('nicht in Reichweite')).toBeTruthy()
})

test('ein neuer Skin bietet Neuverbinden an, Hochladen schickt PNG und Modell', async () => {
  render(<MoreTab version="1" />)
  expect(screen.getByText('Eigener Skin (Slim) gespeichert – beim nächsten Verbinden aktiv.')).toBeTruthy()
  const input = screen.getByLabelText('Skin-Datei (PNG, 64×64 oder 64×32)')
  Object.defineProperty(input, 'files', { value: [new File([new Uint8Array([137, 80, 78, 71])], 'skin.png', { type: 'image/png' })] })
  fireEvent.change(input)
  fireEvent.click(screen.getByRole('button', { name: 'Hochladen' }))
  await waitFor(() => expect(calls('/api/skin')).toHaveLength(1))
  expect(JSON.parse(String(calls('/api/skin')[0][1]?.body))).toEqual({ png: 'iVBORw==', model: 'classic' })
  await screen.findByText('Skin gespeichert. Er gilt ab der nächsten Verbindung.')
  fireEvent.click(screen.getByRole('button', { name: 'Jetzt neu verbinden' }))
  await waitFor(() => expect(calls('/api/connect')).toHaveLength(1))
  expect(calls('/api/disconnect')).toHaveLength(1)
})

test('der Standard-Skin kommt erst nach Rückfrage', async () => {
  render(<MoreTab version="1" />)
  fireEvent.click(screen.getByRole('button', { name: 'Standard-Skin' }))
  expect(calls('/api/skin/delete')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Löschen' }))
  await waitFor(() => expect(calls('/api/skin/delete')).toHaveLength(1))
  expect(await screen.findByText('Standard-Skin wiederhergestellt. Er gilt ab der nächsten Verbindung.')).toBeTruthy()
})


test('Skin-Vorschau nutzt nach PIN-Freigabe das Token der aktuellen Seite', () => {
  setAccessToken('page-secret')
  access.value = { enabled: true, authorized: true, error: null }
  render(<MoreTab version="1" />)
  expect(screen.getByAltText('Gespeicherter Skin').getAttribute('src')).toBe('/api/skin?h=abc&access=page-secret')
})
