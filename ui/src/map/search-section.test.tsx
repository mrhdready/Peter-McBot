import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { spawnedSnapshot } from '../fixtures'
import { resetNavigation, target } from '../navigation'
import { resetSearch, searchResult } from '../search'
import { snapshot } from '../store'
import { SearchSection } from './search-section'

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const result = (session: number) => ({
  blockId: 'minecraft:diamond_ore', outcome: 'found', limitReached: false, coverage: { session, knownSubchunks: 400, totalSubchunks: 420 },
  hits: [{ x: 12, y: 11, z: 4, distance: 54.2 }, { x: 13, y: 11, z: 4, distance: 54.8 }]
})

beforeEach(() => { snapshot.value = spawnedSnapshot })
afterEach(() => { cleanup(); resetSearch(); resetNavigation(); vi.unstubAllGlobals(); snapshot.value = null })

test('Blocksuche zeigt Treffer, ein Treffer wird Ziel, Zurücksetzen leert die Suche', async () => {
  const fetch = vi.fn(async (_url: string) => reply(result(1)))
  vi.stubGlobal('fetch', fetch)
  render(<SearchSection />)
  fireEvent.input(screen.getByLabelText('Max. Treffer'), { target: { value: '10' } })
  fireEvent.click(screen.getByRole('button', { name: 'Suchen' }))
  expect(await screen.findByText(/Treffer gefunden: 2\. Abdeckung: 400\/420 Subchunks\./)).toBeTruthy()
  expect(String(fetch.mock.calls[0][0])).toBe('/api/blocks?block=minecraft%3Adiamond_ore&limit=10')
  fireEvent.click(screen.getByRole('button', { name: 'X: 12, Y: 11, Z: 4 als Ziel wählen' }))
  expect(target.value).toEqual({ x: 12, z: 4, label: 'diamond_ore' })
  fireEvent.click(screen.getByRole('button', { name: 'Zurücksetzen' }))
  expect(searchResult.value).toBeNull()
})

test('ein Ergebnis aus einer anderen Weltsitzung wird verworfen', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => reply(result(2))))
  render(<SearchSection />)
  fireEvent.click(screen.getByRole('button', { name: 'Suchen' }))
  expect(await screen.findByText('Weltsitzung geändert; erneut suchen.')).toBeTruthy()
  expect(searchResult.value).toBeNull()
})

test('Drops werden nach Item-ID gefiltert und nach Entfernung sortiert', async () => {
  snapshot.value = {
    ...spawnedSnapshot,
    items: [
      { id: 'a', name: 'minecraft:wheat', count: 3, x: 30, y: 63, z: 3.5 },
      { id: 'b', name: 'minecraft:wheat_seeds', count: 1, x: 12, y: 63, z: 3.5 },
      { id: 'c', name: 'minecraft:wheat', count: 1, x: 14, y: 63, z: 3.5 }
    ]
  }
  render(<SearchSection />)
  fireEvent.click(screen.getByRole('tab', { name: '📦 Drops' }))
  expect(screen.getByText('3 bekannte Drops. Nur vom Server gemeldete Items; keine vollständige Umgebungssuche.')).toBeTruthy()
  fireEvent.input(screen.getByLabelText('Item-ID'), { target: { value: 'minecraft:wheat' } })
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'wheat als Ziel wählen' })).toHaveLength(2))
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual([expect.stringContaining('×1'), expect.stringContaining('×3')])
  fireEvent.click(screen.getAllByRole('button', { name: 'wheat als Ziel wählen' })[0])
  expect(target.value).toEqual({ x: 14, z: 3, label: 'wheat' })
})
