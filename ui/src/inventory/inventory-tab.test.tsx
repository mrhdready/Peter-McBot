import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import type { InventoryData } from '../api'
import { spawnedSnapshot } from '../fixtures'
import { blockIds } from '../search'
import { snapshot } from '../store'
import { itemAtlas, resetInventory, syncInventory } from './inventory-store'
import { InventoryTab, wear } from './inventory-tab'
import { ItemIcon, abbreviation } from './item-icon'

const slots: InventoryData['slots'] = Array(36).fill(null)
slots[0] = { name: 'minecraft:iron_pickaxe', count: 1, damage: 50, maxDurability: 250 }
slots[1] = { name: 'minecraft:wheat_seeds', count: 12 }
slots[9] = { name: 'minecraft:dirt', count: 64 }
slots[10] = { name: 'minecraft:dirt', count: 3 }
const data: InventoryData = { revision: 4, known: true, selected: 1, slots, items: [{ name: 'minecraft:dirt', count: 67 }, { name: 'minecraft:wheat_seeds', count: 12 }, { name: 'minecraft:iron_pickaxe', count: 1 }] }

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let fetch: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>
let stop: () => void
const posted = () => fetch.mock.calls.filter(([url, init]) => url === '/api/inventory' && init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)))

beforeEach(() => {
  fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/inventory' && init?.method === 'POST') return reply({}, 202)
    if (url === '/api/inventory') return reply(data)
    if (url === '/api/item-ids') return reply({ itemIds: ['minecraft:dirt', 'minecraft:torch'] })
    return reply({ error: 'not found' }, 404)
  })
  vi.stubGlobal('fetch', fetch)
  snapshot.value = { ...spawnedSnapshot, inventoryRevision: 4, inventorySlots: { occupied: 4, free: 32, total: 36 } }
  blockIds.value = ['minecraft:dirt', 'minecraft:wheat']
  stop = syncInventory()
})
afterEach(() => { cleanup(); stop(); resetInventory(); blockIds.value = []; vi.unstubAllGlobals(); snapshot.value = null })

test('zeigt das Raster mit Hotbar, Mengen, Haltbarkeit und Kürzeln ohne Item-Atlas', async () => {
  render(<InventoryTab />)
  expect(await screen.findByRole('button', { name: 'Slot 2 (in der Hand): wheat_seeds ×12' })).toBeTruthy()
  expect(screen.getAllByRole('button', { name: /^Slot \d+/ })).toHaveLength(36)
  expect(screen.getByRole('group', { name: 'Hotbar' }).children).toHaveLength(9)
  expect(screen.getByText('4 belegt · 32 frei')).toBeTruthy()
  await waitFor(() => expect(itemAtlas.value).toBe(false))
  // Blocks without item texture show their map colour, other items an abbreviation.
  expect(screen.getByRole('button', { name: 'Slot 10: dirt ×64' }).textContent).toBe('64')
  expect(screen.getByRole('button', { name: 'Slot 2 (in der Hand): wheat_seeds ×12' }).textContent).toBe('WS12')
  fireEvent.click(screen.getByRole('button', { name: 'Slot 1: iron_pickaxe ×1' }))
  expect(await screen.findByText('Haltbarkeit 200/250 (80 %)')).toBeTruthy()
})

test('ein neuer Revisionsstand lädt neu, ohne Verbindung gibt es kein Raster', async () => {
  render(<InventoryTab />)
  await screen.findByRole('button', { name: /^Slot 10: dirt/ })
  snapshot.value = { ...snapshot.value!, inventoryRevision: 5 }
  await waitFor(() => expect(fetch.mock.calls.filter(([url, init]) => url === '/api/inventory' && init?.method !== 'POST')).toHaveLength(2))
  snapshot.value = { ...snapshot.value!, status: 'disconnected' }
  expect(await screen.findByText('Das Inventar ist sichtbar, sobald der Bot verbunden ist.')).toBeTruthy()
})

test('Weglegen sendet die Menge, Abwerfen erst nach Rückfrage', async () => {
  render(<InventoryTab />)
  fireEvent.click(await screen.findByRole('button', { name: 'Slot 10: dirt ×64' }))
  expect(screen.getByText('Slot 10 · 64 Stück · gesamt 67')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'In Kiste weglegen' }))
  await waitFor(() => expect(posted()).toEqual([{ action: 'put', item: 'minecraft:dirt', count: 64 }]))
  fireEvent.click(screen.getByRole('button', { name: 'Alle (67)' }))
  fireEvent.click(screen.getByRole('button', { name: 'Abwerfen' }))
  expect(screen.getByRole('dialog', { name: '67 dirt abwerfen?' })).toBeTruthy()
  expect(posted()).toHaveLength(1)
  fireEvent.click(screen.getAllByRole('button', { name: 'Abwerfen' }).at(-1)!)
  await waitFor(() => expect(posted().at(-1)).toEqual({ action: 'drop', item: 'minecraft:dirt', count: 67 }))
})

test('Holen schickt Item-ID und „alle“, eine laufende Aktion sperrt und wird angezeigt', async () => {
  render(<InventoryTab />)
  fireEvent.input(await screen.findByLabelText('Item-ID'), { target: { value: 'torch' } })
  fireEvent.click(screen.getByRole('button', { name: 'Holen' }))
  await waitFor(() => expect(posted()).toEqual([{ action: 'get', item: 'torch', count: null }]))
  snapshot.value = { ...snapshot.value!, inventoryAction: { busy: true, action: 'get', item: 'torch', requested: null, moved: 0, activity: 'Suche nahe Kisten …', lastSummary: '' } }
  expect(await screen.findByText('Suche nahe Kisten …')).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Holen' }).disabled).toBe(true)
})

test('Icons kommen aus dem Item-Atlas, sonst Kürzel; Haltbarkeit nur bei Abnutzung', () => {
  itemAtlas.value = { width: 64, height: 32, items: { wheat_seeds: [16, 16, ''] } }
  const { container } = render(<ItemIcon name="minecraft:wheat_seeds" />)
  const sprite = container.firstElementChild as HTMLElement
  expect(sprite.style.backgroundPosition).toBe('-32px -32px')
  expect(sprite.style.backgroundSize).toBe('128px 64px')
  expect(abbreviation('minecraft:wheat_seeds')).toBe('WS')
  expect(abbreviation('minecraft:dirt')).toBe('Di')
  expect(wear({ name: 'x', count: 1, damage: 0, maxDurability: 250 })).toBeNull()
  expect(wear({ name: 'x', count: 1, damage: 125, maxDurability: 250 })).toBe(0.5)
})
