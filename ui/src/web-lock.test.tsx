import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { act } from 'preact/test-utils'
import { access, accessToken, authFetch, refreshAccess, setAccessToken } from './access'
import { PinSettings } from './pin-settings'
import { AccessApp, LockedMap } from './web-lock'
import { snapshot } from './store'

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const context = {
  clearRect: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
  createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) })
}
class Source {
  static opened: Source[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  readyState = 1
  addEventListener = vi.fn()
  close = vi.fn()
  constructor (readonly url: string) { Source.opened.push(this) }
}

beforeEach(() => {
  setAccessToken(null); access.value = null; Source.opened = []
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => context as unknown as CanvasRenderingContext2D)
  vi.stubGlobal('EventSource', Source)
})
afterEach(() => {
  cleanup(); setAccessToken(null); access.value = null; snapshot.value = null
  document.documentElement.classList.remove('webui-locked')
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers()
})

test('gesperrter Start lädt nur Sperrstatus und öffentliche Karte, ohne private Feeds oder Steuerung', async () => {
  const fetch = vi.fn(async (url: string) => url === '/api/lock'
    ? reply({ enabled: true, authorized: false, error: null }) : reply({ map: null }))
  vi.stubGlobal('fetch', fetch)
  render(<AccessApp version="test" />)
  await waitFor(() => expect(access.value?.enabled).toBe(true))
  expect(screen.getByRole('button', { name: 'Entsperren' })).toBeTruthy()
  expect(screen.queryByRole('navigation')).toBeNull()
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.queryByLabelText('Bot')).toBeNull()
  expect(Source.opened).toHaveLength(0)
  expect(fetch.mock.calls.every(([url]) => url === '/api/lock' || url.startsWith('/api/lock/map?aspect='))).toBe(true)
  expect(document.documentElement.classList.contains('webui-locked')).toBe(true)
})

test('Aktivieren sendet beide PIN-Eingaben und sperrt die aktuelle Seite', async () => {
  access.value = { enabled: false, authorized: true, error: null }
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => reply({ enabled: true }))
  vi.stubGlobal('fetch', fetch)
  render(<PinSettings />)
  fireEvent.input(screen.getByLabelText('Neue PIN'), { target: { value: '012345' } })
  fireEvent.input(screen.getByLabelText('PIN wiederholen'), { target: { value: '012345' } })
  fireEvent.submit(screen.getByRole('button', { name: 'Sperre aktivieren' }).closest('form')!)
  await waitFor(() => expect(access.value?.authorized).toBe(false))
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toEqual({ pin: '012345', confirmation: '012345' })
  expect(accessToken()).toBeNull()
})

test('Deaktivieren verlangt die PIN erneut, Fehler erhält die Freigabe und Erfolg entfernt den Schutz', async () => {
  access.value = { enabled: true, authorized: true, error: null }; setAccessToken('page-secret')
  let correct = false
  const fetch = vi.fn(async () => correct ? reply({ enabled: false }) : reply({ error: 'PIN ist falsch.' }, 401))
  vi.stubGlobal('fetch', fetch)
  render(<PinSettings />)
  fireEvent.input(screen.getByLabelText('Aktuelle PIN'), { target: { value: '999999' } })
  const form = screen.getByRole('button', { name: 'Sperre deaktivieren' }).closest('form')!
  fireEvent.submit(form)
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'PIN ist falsch.')
  expect(accessToken()).toBe('page-secret')
  expect(access.value?.enabled).toBe(true)
  correct = true
  fireEvent.input(screen.getByLabelText('Aktuelle PIN'), { target: { value: '012345' } })
  fireEvent.submit(form)
  await waitFor(() => expect(access.value?.enabled).toBe(false))
  expect(accessToken()).toBeNull()
})

test('Entsperren hält das Token nur im Seitenspeicher und startet damit den privaten Stream', async () => {
  let unlocked = false
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/lock/unlock') { unlocked = true; return reply({ token: 'page-secret' }) }
    if (url === '/api/lock') return reply({ enabled: true, authorized: unlocked, error: null })
    if (url === '/api/features') return reply({ archive: false, nav: false, places: false, skin: false })
    return reply({ map: null })
  }))
  const storage = vi.spyOn(Storage.prototype, 'setItem')
  render(<AccessApp version="test" />)
  await waitFor(() => expect(access.value?.enabled).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: 'Entsperren' }))
  fireEvent.input(screen.getByLabelText('PIN'), { target: { value: '012345' } })
  fireEvent.submit(screen.getByRole('button', { name: 'Freigeben' }).closest('form')!)
  await waitFor(() => expect(Source.opened).toHaveLength(1))
  expect(Source.opened[0].url).toBe('/api/stream?access=page-secret')
  expect(storage).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Entsperren' })).toBeNull()
  unlocked = false
  await act(async () => { await refreshAccess() })
  expect(Source.opened[0].close).toHaveBeenCalled()
  expect(accessToken()).toBeNull()
  expect(screen.getByRole('button', { name: 'Entsperren' })).toBeTruthy()
})

test('Sperrkarte hat keine Eingabewege und löscht Gelände und Bot nach Verbindungsverlust', async () => {
  vi.useFakeTimers()
  let connected = true
  const map = { x: 0, z: 0, originX: 0.25, originZ: 0.25, width: 1, height: 1, dimension: 0, position: { x: 0.75, z: 0.75 }, cells: Array(4).fill(['minecraft:stone', 64, true]) }
  const fetch = vi.fn(async () => reply({ map: connected ? map : null }))
  vi.stubGlobal('fetch', fetch)
  const { container } = render(<LockedMap />)
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(screen.getByLabelText('Bot')).toBeTruthy()
  const canvas = container.querySelector('canvas')!
  expect(canvas.hasAttribute('tabindex')).toBe(false)
  fireEvent.wheel(canvas, { deltaY: 100 }); fireEvent.keyDown(canvas, { key: '+' }); fireEvent.click(canvas)
  expect(fetch).toHaveBeenCalledTimes(1)
  connected = false
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(screen.queryByLabelText('Bot')).toBeNull()
  expect(context.clearRect).toHaveBeenCalled()
})

test('private HTTP-Aufrufe tragen das Seitentoken; 401 entfernt die Freigabe', async () => {
  setAccessToken('page-secret'); access.value = { enabled: true, authorized: true, error: null }
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => reply({ error: 'WebUI ist gesperrt.' }, 401))
  vi.stubGlobal('fetch', fetch)
  await authFetch('/api/status')
  const headers = fetch.mock.calls[0][1]!.headers as Headers
  expect(headers.get('Authorization')).toBe('Bearer page-secret')
  expect(access.value?.authorized).toBe(false)
  expect(accessToken()).toBeNull()
})
