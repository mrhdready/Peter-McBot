import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { spawnedSnapshot } from '../fixtures'
import { inventory, resetInventory } from '../inventory/inventory-store'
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
  fetch = vi.fn(async (url: string) => url.startsWith('/api/storage?') ? reply({ ...contents, stackSizes: { 'minecraft:iron_pickaxe': 1 } }) : reply({}))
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

test('Holen sendet nur den gewählten Slot und die Teilmenge mit sichtbarer Itemidentität', async () => {
  contents.entries[0].record!.slots[0] = { ...slot, name: 'minecraft:stone', count: 32 }
  render(<StoragePanel />)
  fireEvent.click(await screen.findByRole('button', { name: /Slot 1: stone/ }))
  const amount = screen.getByRole('spinbutton', { name: 'Menge holen' }) as HTMLInputElement
  expect(amount.value).toBe('32')
  expect(amount.min).toBe('1'); expect(amount.max).toBe('32')
  fireEvent.input(amount, { target: { value: '7' } })
  fireEvent.click(screen.getByRole('button', { name: 'Holen' }))
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === '/api/storage/fetch').map(([, init]) => JSON.parse(init.body))).toEqual([
    { dimension: 0, position: point, slot: 0, count: 7, expected: { name: 'minecraft:stone', customName: slot.customName, details: slot.details } }
  ]))
  expect(posts()).toEqual([])
})

test('Holen zeigt Platzmangel vor dem Auftrag und sperrt ungültige Mengen', async () => {
  inventory.value = { revision: 1, known: true, selected: 0, items: [], slots: Array(36).fill({ name: 'minecraft:dirt', count: 64 }) }
  render(<StoragePanel />)
  fireEvent.click(await screen.findByRole('button', { name: /Slot 1: iron_pickaxe/ }))
  expect(screen.getByText('Nicht genug Platz im Bot-Inventar.')).toBeTruthy()
  const button = screen.getByRole('button', { name: 'Holen' }) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  inventory.value = { ...inventory.value!, slots: Array(36).fill(null) }
  await waitFor(() => expect(button.disabled).toBe(false))
  for (const value of ['0', '2', '1.5', '']) {
    fireEvent.input(screen.getByRole('spinbutton', { name: 'Menge holen' }), { target: { value } })
    expect(button.disabled).toBe(true)
  }
  expect(fetch.mock.calls.some(([url]) => url === '/api/storage/fetch')).toBe(false)
})

test('ungültiger Lagerstand sperrt Holen; ein laufender Holauftrag zeigt Abbrechen und Ergebnis', async () => {
  contents.entries[0].record!.invalid = true
  render(<StoragePanel />)
  fireEvent.click(await screen.findByRole('button', { name: /Slot 1: iron_pickaxe/ }))
  expect((screen.getByRole('button', { name: 'Holen' }) as HTMLButtonElement).disabled).toBe(true)
  snapshot.value = { ...spawnedSnapshot, inspection: { busy: true, activity: 'Items geholt; Rückkehr läuft …', result: null } }
  fireEvent.click(await screen.findByRole('button', { name: 'Abbrechen' }))
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === '/api/stop_navigation')).toBe(true))
  snapshot.value = { ...spawnedSnapshot, inspection: { busy: false, activity: '', result: { status: 'failed', reason: 'navigation_failed', message: 'Items geholt, Rückkehr gescheitert.' } } }
  await screen.findByText('Items geholt, Rückkehr gescheitert.')
})
