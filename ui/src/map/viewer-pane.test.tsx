import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/preact'
import { ViewerPane, type BotViewer } from './viewer-pane'

afterEach(() => { cleanup(); delete window.createBotViewer })

test('der Viewer startet mit Kamera und Invertierung, folgt Änderungen und wird beim Verlassen entsorgt', async () => {
  const viewer: BotViewer = { dispose: vi.fn(), home: vi.fn(), setMode: vi.fn(), setMouseInversion: vi.fn() }
  window.createBotViewer = vi.fn(async (_box, report) => { report('3D verbunden'); return viewer })
  const ready = vi.fn()
  const { rerender, unmount } = render(<ViewerPane mode="bot" invertX={true} invertY={false} ready={ready} failed={vi.fn()} />)
  await waitFor(() => expect(ready).toHaveBeenCalledWith(viewer))
  expect(viewer.setMode).toHaveBeenCalledWith('bot')
  expect(viewer.setMouseInversion).toHaveBeenCalledWith(true, false)
  expect(screen.getByText('3D verbunden')).toBeTruthy()
  rerender(<ViewerPane mode="free" invertX={true} invertY={true} ready={ready} failed={vi.fn()} />)
  expect(viewer.setMode).toHaveBeenLastCalledWith('free')
  expect(viewer.setMouseInversion).toHaveBeenLastCalledWith(true, true)
  act(() => unmount())
  await waitFor(() => expect(viewer.dispose).toHaveBeenCalled())
  expect(ready).toHaveBeenLastCalledWith(null)
})

test('ein Fehler beim Start meldet sich und schaltet zurück', async () => {
  window.createBotViewer = vi.fn(async () => { throw new Error('WebGL fehlt') })
  const failed = vi.fn()
  render(<ViewerPane mode="free" invertX={false} invertY={false} ready={vi.fn()} failed={failed} />)
  await waitFor(() => expect(failed).toHaveBeenCalledWith('3D nicht verfügbar: WebGL fehlt'))
})
