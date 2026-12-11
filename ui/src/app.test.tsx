import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { App } from './app'
import { spawnedSnapshot as spawned } from './fixtures'
import { selectTab, snapshot, stream } from './store'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); snapshot.value = null; stream.value = 'connecting'; selectTab('status') })

test('ohne Stream zeigt die Statusleiste nur den Verbindungsaufbau, Stopp ist gesperrt', () => {
  render(<App version="1.2.3" />)
  expect(screen.getByText('Verbindet …')).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stopp' }).disabled).toBe(true)
})

test('die Statusleiste zeigt Verbindung, Vitalwerte und aktiven Job', async () => {
  stream.value = 'open'
  snapshot.value = spawned
  // The status tab repeats these values; another tab keeps the status bar the only source.
  selectTab('more')
  render(<App version="1.2.3" />)
  expect(screen.getByText('Verbunden')).toBeTruthy()
  expect(screen.getByLabelText('Leben').textContent).toContain('18/20')
  expect(screen.getByLabelText('Hunger').textContent).toContain('15,5/20')
  expect(screen.getByText('Farm')).toBeTruthy()
  snapshot.value = { ...spawned, jobs: { ...spawned.jobs, active: null } }
  await waitFor(() => expect(screen.queryByText('Farm')).toBeNull())
})

test('Stopp sendet stop_navigation und zeigt einen Fehler an', async () => {
  stream.value = 'open'
  snapshot.value = spawned
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Queue full' }), { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  render(<App version="1.2.3" />)
  fireEvent.click(screen.getByRole('button', { name: 'Stopp' }))
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Queue full'))
  expect(fetch).toHaveBeenCalledWith('/api/stop_navigation', { method: 'POST', headers: { 'Content-Type': 'application/json' } })
})

test('Tab-Leiste und Seitenleisten-Reiter wechseln denselben Bereich', async () => {
  // "Mehr" loads the chat log.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ revision: 0, lines: [] }), { status: 200 })))
  render(<App version="1.2.3" />)
  expect(screen.getByText('Warte auf Daten vom Bot …')).toBeTruthy()
  // The dock button (phone) and the tab (laptop) both exist; CSS shows one of them.
  const [dockJobs] = screen.getAllByRole('button', { name: /Jobs/ })
  fireEvent.click(dockJobs)
  await waitFor(() => expect(screen.getByRole('list', { name: 'Berufe' })).toBeTruthy())
  expect(screen.getByRole('tab', { name: 'Jobs' }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('tab', { name: 'Mehr' }))
  await waitFor(() => expect(screen.getByText('@1.2.3')).toBeTruthy())
  expect(screen.getByRole('link', { name: 'Zur bisherigen Oberfläche' }).getAttribute('href')).toBe('/')
})
