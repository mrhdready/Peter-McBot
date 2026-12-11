// The 3D viewer (src/ui/viewer.js, bundled to /viewer/index.js) as a map mode, loaded only when chosen.
import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { message } from '../api'
import { playerAnimal } from './colors'

export type CameraMode = 'free' | 'bot'
export interface BotViewer {
  dispose (): void
  home (): void
  setMode (mode: CameraMode): void
  setMouseInversion (horizontal: boolean, vertical: boolean): void
}
type CreateViewer = (container: HTMLElement, report: (text: string, failed?: boolean) => void, signal: AbortSignal, playerLabel: (name: string) => string) => Promise<BotViewer>
declare global { interface Window { createBotViewer?: CreateViewer } }

let bundle: Promise<void> | null = null
/** Adds the viewer bundle once; a failed load can be retried. */
export function loadViewerBundle () {
  if (window.createBotViewer) return Promise.resolve()
  bundle ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/viewer/index.js'
    script.onload = () => resolve()
    script.onerror = () => { bundle = null; script.remove(); reject(new Error('3D-Bundle konnte nicht geladen werden.')) }
    document.head.append(script)
  })
  return bundle
}

/**
 * Creates the viewer in its own box over the map and disposes it on unmount.
 * `ready` hands the instance to the map's controls; `failed` switches back to the map.
 */
export function ViewerPane ({ mode, invertX, invertY, ready, failed }: {
  mode: CameraMode, invertX: boolean, invertY: boolean, ready: (viewer: BotViewer | null) => void, failed: (text: string) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const viewer = useRef<BotViewer | null>(null)
  const status = useSignal('3D lädt …')
  const settings = useRef({ mode, invertX, invertY })
  settings.current = { mode, invertX, invertY }

  useEffect(() => {
    const abort = new AbortController()
    let instance: BotViewer | null = null
    const report = (text: string, broken = false) => {
      if (abort.signal.aborted) return
      status.value = text
      if (broken) failed(text)
    }
    void (async () => {
      try {
        await loadViewerBundle()
        if (abort.signal.aborted || !window.createBotViewer) return
        const created = await window.createBotViewer(box.current!, report, abort.signal, playerAnimal)
        if (abort.signal.aborted) { created.dispose(); return }
        instance = viewer.current = created
        created.setMouseInversion(settings.current.invertX, settings.current.invertY)
        created.setMode(settings.current.mode)
        ready(created)
      } catch (error) {
        if (!abort.signal.aborted) report('3D nicht verfügbar: ' + message(error), true)
      }
    })()
    return () => {
      abort.abort()
      instance?.dispose()
      viewer.current = null
      ready(null)
    }
  }, [])

  useEffect(() => { viewer.current?.setMode(mode) }, [mode])
  useEffect(() => { viewer.current?.setMouseInversion(invertX, invertY) }, [invertX, invertY])

  return (
    // Above the 2D map (canvas, pins and overlay use z-index 1–3), below the floating controls (z-10).
    // touch-none: a vertical drag turns the camera instead of scrolling the page.
    <div class="absolute inset-0 z-[5] touch-none overscroll-none bg-[#202b40]">
      <div ref={box} class="absolute inset-0" />
      <p role="status" class="absolute bottom-2 left-2 z-10 bg-base-100/85 rounded-box px-2 py-1 text-xs max-w-[calc(100%-1rem)]">{status.value}</p>
    </div>
  )
}
