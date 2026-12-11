import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { spawnedSnapshot } from './fixtures'
import { StatusTab } from './status-tab'
import { snapshot } from './store'

const accepted = () => vi.fn().mockImplementation(async () => new Response('{}', { status: 202 }))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); snapshot.value = null })

test('zeigt Vitalwerte, Job und Welt', () => {
  snapshot.value = spawnedSnapshot
  render(<StatusTab />)
  expect(screen.getByLabelText('Leben: 18/20')).toBeTruthy()
  expect(screen.getByLabelText('Hunger: 15,5/20')).toBeTruthy()
  expect(screen.getByLabelText('Luft: 300/300 Ticks')).toBeTruthy()
  expect(screen.getByLabelText('Rüstung: 7/20')).toBeTruthy()
  expect(screen.getByText('9 belegt · 27 frei')).toBeTruthy()
  expect(screen.getByText('Farm')).toBeTruthy()
  expect(screen.getByText('10,2 / 64 / 3,5')).toBeTruthy()
  expect(screen.getByText('Oberwelt')).toBeTruthy()
  expect(screen.getByText('13:05 Uhr')).toBeTruthy()
  expect(screen.getByText('≈ 12/15')).toBeTruthy()
})

test('Trennen fragt erst nach und sendet nur nach Bestätigung', async () => {
  snapshot.value = spawnedSnapshot
  const fetch = accepted()
  vi.stubGlobal('fetch', fetch)
  render(<StatusTab />)
  fireEvent.click(screen.getByRole('button', { name: 'Trennen' }))
  fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Trennen' }))
  const dialog = screen.getByRole('dialog')
  fireEvent.click(dialog.querySelector('.btn-error')!)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' } }))
})

test('Verbinden sendet ohne Rückfrage', async () => {
  snapshot.value = { ...spawnedSnapshot, status: 'disconnected', lastError: 'Timeout' }
  const fetch = accepted()
  vi.stubGlobal('fetch', fetch)
  render(<StatusTab />)
  expect(screen.getByText('Letzter Fehler: Timeout')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Verbinden' }))
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' } }))
})

test('ein Auftrag nennt den Spieler und die pausierten Modi', () => {
  snapshot.value = { ...spawnedSnapshot, jobs: { active: 'navigate', command: { id: 'navigate', player: 'Steve' }, suspended: ['farm'], holdUntil: null } }
  render(<StatusTab />)
  expect(screen.getByText('Unterwegs')).toBeTruthy()
  expect(screen.getByText('für Steve')).toBeTruthy()
  expect(screen.getByText('Farm pausiert während des Auftrags.')).toBeTruthy()
})

test('die Schlafschalter speichern beide Einstellungen', async () => {
  snapshot.value = spawnedSnapshot
  const fetch = accepted()
  vi.stubGlobal('fetch', fetch)
  render(<StatusTab />)
  const [enabled, onlyWithPlayers] = screen.getAllByRole<HTMLInputElement>('checkbox')
  expect(onlyWithPlayers.disabled).toBe(false)
  fireEvent.change(enabled, { target: { checked: false } })
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/sleep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false, onlyWithPlayers: false }) }))
})
