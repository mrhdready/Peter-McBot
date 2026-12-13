import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { spawnedSnapshot } from '../fixtures'
import { resetInventory } from '../inventory/inventory-store'
import { features, snapshot } from '../store'
import { MapTab } from './map-tab'
import { selectedStorage, StoragePanel } from './storage-panel'

const point = { x: 10, y: 64, z: 3 }
const slot = { name: 'minecraft:iron_pickaxe', count: 1, damage: 37, maxDurability: 250, customName: 'Bergwerk', details: ['Verzauberung 15, Stufe 3'] }
const record = (y: number) => ({ blocks: [{ ...point, y }], kind: 'chest', slots: Array.from({ length: 27 }, (_, i) => i ? null : slot),
  observedAt: 1000, invalid: false, lastAttempt: { at: 1000, error: null as string | null } })
let contents: { entries: { position: typeof point; kind: string; supported: boolean; record: ReturnType<typeof record> | null }[]; error: string | null }
const reply = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
let fetch: ReturnType<typeof vi.fn>
beforeEach(() => {
  selectedStorage.value = { dimension: 0, pois: [{ kind: 'storage', ...point }, { kind: 'storage', ...point, y: 66 }] }
  contents = { entries: [
    { position: point, kind: 'chest', supported: true, record: record(64) },
    { position: { ...point, y: 66 }, kind: 'barrel', supported: true, record: null }
  ], error: null }
  fetch = vi.fn(async (url: string) => url.startsWith('/api/storage?') ? reply(contents) : reply({}))
  vi.stubGlobal('fetch', fetch)
  snapshot.value = { ...spawnedSnapshot, storageRevision: 1 }
  features.value = { archive: true, nav: true, places: false, skin: false, storage: true }
})
afterEach(() => { cleanup(); selectedStorage.value = null; snapshot.value = null; features.value = null; resetInventory(); vi.unstubAllGlobals() })
const posts = () => fetch.mock.calls.filter(([url]) => url === '/api/storage/inspect').map(([, init]) => JSON.parse(init.body))

test('Karten-Seitenleiste zeigt gespeicherte Inventarslots ohne den Bot zu bewegen', async () => {
  render(<MapTab />)
  const inventory = await screen.findByRole('group', { name: 'Lagerinventar' })
  expect(within(inventory).getAllByRole('button')).toHaveLength(27)
  const item = within(inventory).getByRole('button', { name: /Slot 1: iron_pickaxe/ })
  expect(item.title).toContain('Bergwerk')
  expect(item.title).toContain('Verzauberung 15, Stufe 3')
  fireEvent.click(item)
  expect(screen.getByText('Bergwerk ×1')).toBeTruthy()
  expect(screen.getByText('Haltbarkeit 213/250')).toBeTruthy()
  expect(screen.getByText(/Zuletzt gesehen:/)).toBeTruthy()
  expect(posts()).toEqual([])
  fireEvent.change(screen.getByLabelText('Lagerhöhe'), { target: { value: '66' } })
  expect(screen.getByRole('heading', { name: 'Fass · Y: 66' })).toBeTruthy()
  expect(screen.queryByRole('group', { name: 'Lagerinventar' })).toBeNull()
  expect(screen.getByText(/Inhalt unbekannt/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Inspizieren' }))
  await waitFor(() => expect(posts()).toEqual([{ dimension: 0, positions: [{ ...point, y: 66 }] }]))
})

test('Alle inspizieren übergibt jede Höhe; Endertruhen bleiben ausgeschlossen', async () => {
  contents.entries.push({ position: { ...point, y: 68 }, kind: 'ender_chest', supported: false, record: null })
  render(<StoragePanel />)
  await screen.findByRole('option', { name: 'Endertruhe · Y: 68' })
  fireEvent.click(screen.getByRole('button', { name: 'Alle inspizieren' }))
  await waitFor(() => expect(posts()).toEqual([{ dimension: 0, positions: [point, { ...point, y: 66 }] }]))
  fireEvent.change(screen.getByLabelText('Lagerhöhe'), { target: { value: '68' } })
  expect((screen.getByRole('button', { name: 'Inspizieren' }) as HTMLButtonElement).disabled).toBe(true)
})

test('ungültige Inhalte und Fehler bleiben offline lesbar; neue Revision lädt frische Inhalte', async () => {
  contents.entries[0].record!.invalid = true
  contents.entries[0].record!.lastAttempt.error = 'Nicht erreichbar.'
  snapshot.value = { ...spawnedSnapshot, status: 'disconnected', storageRevision: 1 }
  render(<StoragePanel />)
  await screen.findByText(/Stand ungültig/)
  expect(screen.getByText(/Letzter Versuch fehlgeschlagen/)).toBeTruthy()
  expect(screen.getByRole('group', { name: 'Lagerinventar' })).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Inspizieren' }) as HTMLButtonElement).disabled).toBe(true)
  contents.entries[0].record = record(64)
  contents.entries[0].record.slots = Array(27).fill(null)
  snapshot.value = { ...spawnedSnapshot, storageRevision: 2 }
  await screen.findByText('Bei der letzten Beobachtung leer.')
  expect(screen.queryByText(/Stand ungültig/)).toBeNull()
})
