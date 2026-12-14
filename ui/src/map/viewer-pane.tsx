import { accessToken } from '../access'
// The 3D viewer (src/ui/viewer.js, bundled to /viewer/index.js) as a map mode, loaded only when chosen.
import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { message, type Snapshot } from '../api'
import { clearTarget, selectTarget, selectedStorage } from '../navigation'
import { features, selectTab, snapshot } from '../store'
import { dimensionNumber, playerAnimal } from './colors'
import { WORLD_POI_KINDS, type MapMarks, type WorldPoi } from './controller'
import { PlaceForm } from './target-card'

export interface ViewerMarker { kind: 'surface' | 'bot' | 'player' | 'target' | 'place' | 'world' | 'hit' | 'item', x: number, z: number, y?: number, label: string, storage?: WorldPoi[] }
export interface ViewerMapData {
  session: unknown, dimension: number | null, enabled: boolean, feetY: number, markers: ViewerMarker[], route: MapMarks['route']
}
export interface ViewerPick extends ViewerMarker { y: number, left: number, top: number, session: unknown }

/** Use the same annotation sources and visibility settings as 2D; keep all search-hit heights in 3D. */
export function viewerMapData (state: Snapshot | null, marks: MapMarks, worldPois: WorldPoi[]): ViewerMapData {
  const session = state?.coverage?.session
  const dimension = dimensionNumber(state?.dimension)
  const markers: ViewerMarker[] = []
  if (state?.position) markers.push({ kind: 'bot', x: Math.floor(state.position.x), z: Math.floor(state.position.z), y: state.position.y - 1.62, label: '🤖 Bot' })
  for (const player of state?.players ?? []) markers.push({ kind: 'player', x: Math.floor(player.x), z: Math.floor(player.z), y: player.y - 1.62, label: `${playerAnimal(player.name)} ${player.name}` })
  const end = marks.route && marks.route.session === session ? marks.route.path.at(-1) : null
  if (marks.target) markers.push({ ...marks.target, y: marks.target.y ?? (end && Math.floor(end.x) === marks.target.x && Math.floor(end.z) === marks.target.z ? end.y : undefined), kind: 'target', label: '📌 Ziel' })
  if (marks.places?.dimension === dimension) for (const poi of marks.places.pois) markers.push({ ...poi, kind: 'place', label: `${poi.icon} ${poi.name}` })
  if (marks.showWorld) for (const poi of worldPois) {
    const type = WORLD_POI_KINDS[poi.kind]
    markers.push({ ...poi, y: poi.y + 1, kind: 'world', label: `${type?.icon ?? '📍'} ${type?.name ?? poi.kind}`,
      ...(poi.kind === 'storage' ? { storage: worldPois.filter(p => p.kind === 'storage' && p.x === poi.x && p.z === poi.z) } : {}) })
  }
  if (marks.hits?.session === session) for (const hit of marks.hits?.hits ?? []) markers.push({ ...hit, y: hit.y + 1, kind: 'hit', label: `⛏️ ${marks.hits!.blockId.replace(/^minecraft:/, '')}` })
  for (const item of marks.items) markers.push({ ...item, x: Math.floor(item.x), z: Math.floor(item.z), kind: 'item', label: `📦 ${item.name.replace(/^minecraft:/, '')} ×${item.count}` })
  return { session, dimension, enabled: state?.status === 'spawned' && state.coverage?.ready === true, feetY: (state?.position?.y ?? 65.62) - 1.62, markers, route: marks.route }
}

export type CameraMode = 'free' | 'bot'
export interface BotViewer {
  dispose (): void
  home (): void
  setMode (mode: CameraMode): void
  setMouseInversion (horizontal: boolean, vertical: boolean): void
  setMap (data: ViewerMapData | null): void
  setMenuOpen (open: boolean): void
}
type CreateViewer = (container: HTMLElement, report: (text: string, failed?: boolean) => void, signal: AbortSignal, playerLabel: (name: string) => string,
  callbacks: { pick: (pick: ViewerPick | null) => void, notice: (text: string) => void }, access?: string | null) => Promise<BotViewer>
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
export function ViewerPane ({ mode, invertX, invertY, data = null, ready, failed }: {
  mode: CameraMode, invertX: boolean, invertY: boolean, data?: ViewerMapData | null, ready: (viewer: BotViewer | null) => void, failed: (text: string) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const viewer = useRef<BotViewer | null>(null)
  const status = useSignal('3D lädt …')
  const notice = useSignal('')
  const picked = useSignal<ViewerPick | null>(null)
  const saving = useSignal(false)
  const contextMenu = useRef<HTMLDivElement>(null)
  const settings = useRef({ mode, invertX, invertY, data })
  settings.current = { mode, invertX, invertY, data }
  const current = (pick: ViewerPick) => {
    const state = snapshot.peek()
    return state?.status === 'spawned' && state.coverage?.ready && pick.session === state.coverage.session && settings.current.data?.dimension === dimensionNumber(state.dimension)
  }
  const choose = (pick: ViewerPick) => {
    if (!current(pick)) { picked.value = null; return }
    selectTarget(pick.x, pick.z, pick.kind === 'surface' || pick.kind === 'target' ? null : pick.label, pick.y)
    selectTab('map')
    picked.value = null
  }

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
        const created = await window.createBotViewer(box.current!, report, abort.signal, playerAnimal, {
          pick: pick => { if (!abort.signal.aborted) { saving.value = false; notice.value = ''; picked.value = pick && current(pick) ? pick : null } },
          notice: text => { if (!abort.signal.aborted) notice.value = text }
        }, accessToken())
        if (abort.signal.aborted) { created.dispose(); return }
        instance = viewer.current = created
        created.setMouseInversion(settings.current.invertX, settings.current.invertY)
        created.setMode(settings.current.mode)
        created.setMap(settings.current.data)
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
  useEffect(() => {
    viewer.current?.setMap(data)
    if (picked.peek() && (!data?.enabled || picked.peek()!.session !== data.session)) picked.value = null
  }, [data])
  useEffect(() => {
    const close = (event: PointerEvent) => { if (!contextMenu.current?.contains(event.target as Node)) picked.value = null }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') picked.value = null }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', escape) }
  }, [])
  const pick = picked.value
  useEffect(() => { viewer.current?.setMenuOpen(Boolean(pick)) }, [pick])
  useEffect(() => { if (pick) contextMenu.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [pick])

  return (
    // Above the 2D map (canvas, pins and overlay use z-index 1–3), below the floating controls (z-10).
    // touch-none: a vertical drag turns the camera instead of scrolling the page.
    <>
    <div class="absolute inset-0 z-[5] touch-none overscroll-none bg-[#202b40]">
      <div ref={box} class="absolute inset-0" />
      <p role="status" class="absolute bottom-2 left-2 z-10 pointer-events-none bg-base-100/85 rounded-box px-2 py-1 text-xs max-w-[calc(100%-1rem)]">{notice.value || status.value}</p>
    </div>
      {pick && <div ref={contextMenu} role="dialog" aria-label="3D-Zielmenü" class="absolute z-20 w-64 max-w-[calc(100%-1rem)] max-h-[60%] overflow-y-auto rounded-box bg-base-100 p-3 shadow-lg space-y-2"
        style={{ left: Math.max(8, Math.min(pick.left, (box.current?.clientWidth ?? 280) - 264)), top: Math.max(8, Math.min(pick.top, (box.current?.clientHeight ?? 400) - 250)) }}>
        <p class="font-semibold">{pick.label}</p>
        <p class="text-xs">X: {pick.x}, Y: {pick.y}, Z: {pick.z}</p>
        {saving.value
          ? <PlaceForm x={pick.x} z={pick.z} y={pick.y} onDone={() => { picked.value = null }} />
          : <div class="flex flex-col gap-1">
            <button type="button" class="btn btn-sm" onClick={() => choose(pick)}>Ziel auswählen</button>
            {features.value?.places && <button type="button" class="btn btn-sm" onClick={() => { if (current(pick)) saving.value = true; else picked.value = null }}>Ort speichern</button>}
            {features.value?.storage && pick.storage?.length && <button type="button" class="btn btn-sm" onClick={() => {
              if (current(pick)) { clearTarget(); selectedStorage.value = { dimension: data!.dimension!, pois: pick.storage! }; selectTab('map') }
              picked.value = null
            }}>Lager öffnen</button>}
            <button type="button" class="btn btn-ghost btn-sm" onClick={() => { picked.value = null; box.current?.querySelector('canvas')?.focus() }}>Schließen</button>
          </div>}
      </div>}
    </>
  )
}
