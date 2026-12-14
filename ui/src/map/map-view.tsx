import { selectedStorage, StoragePanel } from './storage-panel'
import { effect, useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import type { Snapshot } from '../api'
import { POI_ICONS, clearTarget, places, preview, selectTarget, shownDimension, target } from '../navigation'
import { searchResult, searchTab, setShowWorldPois, showWorldPois, visibleItems } from '../search'
import { features, selectTab, snapshot } from '../store'
import { dimensionNumber } from './colors'
import { MapController, type MapInput, type MapMarks, type WorldPoi } from './controller'
import { MapTab } from './map-tab'
import { TargetCard } from './target-card'
import { viewerMapData, ViewerPane, type BotViewer, type CameraMode } from './viewer-pane'
import './map.css'

const NAV_KEY = 'ui.map.nav'
const DIMENSIONS = ['Oberwelt', 'Nether', 'End']

function storedNav () {
  try { return localStorage.getItem(NAV_KEY) === 'true' } catch { return false }
}
const storedFlag = (key: string) => { try { return localStorage.getItem(key) === 'true' } catch { return false } }
const storeFlag = (key: string, value: boolean) => { try { localStorage.setItem(key, String(value)) } catch { /* private mode */ } }

export function mapInput (state: Snapshot): MapInput {
  return {
    session: state.coverage?.session,
    worldRevision: state.worldRevision,
    knownSubchunks: state.coverage?.knownSubchunks ?? null,
    position: state.position,
    dimension: dimensionNumber(state.dimension),
    players: state.players ?? [],
    navigationStatus: state.navigation?.status ?? null
  }
}

/** Route, target and places for the map: the running navigation wins over the preview. */
export function mapMarks (state: Snapshot | null): MapMarks {
  const navigation = state?.status === 'spawned' && state.navigation.status === 'moving' && state.coverage?.ready
    ? { session: state.coverage.session, path: state.navigation.path ?? [], dashed: false }
    : null
  const route = preview.value
  const list = places.value
  return {
    target: target.value,
    route: navigation ?? (route ? { session: route.session, origin: route.origin, path: route.path, dashed: true } : null),
    places: list && { dimension: list.dimension, pois: list.pois.map(poi => ({ id: poi.id, name: poi.name, icon: POI_ICONS[poi.icon]?.icon ?? '📍', x: poi.x, z: poi.z, ...(poi.y === undefined ? {} : { y: poi.y }) })) },
    showWorld: showWorldPois.value,
    hits: searchTab.value === 'blocks' && searchResult.value ? { session: searchResult.value.coverage.session, blockId: searchResult.value.blockId, hits: searchResult.value.hits } : null,
    items: searchTab.value === 'items' ? visibleItems.value : []
  }
}

function Swatch ({ color }: { color: string }) {
  return <i class="inline-block size-3 mr-1.5 align-[-0.1rem] rounded-sm border border-white/30" style={{ background: color }} />
}

function Legend ({ nav }: { nav: boolean }) {
  return (
    <ul aria-label="Legende" class="bg-base-100/90 rounded-box shadow px-3 py-2 text-xs grid grid-cols-2 gap-x-4 gap-y-0.5">
      <li><span aria-hidden="true" class="mr-1.5">🤖</span>Bot</li>
      <li><span aria-hidden="true" class="mr-1.5">🦊</span>Spieler</li>
      <li><span aria-hidden="true" class="mr-1.5">📌</span>Ziel</li>
      <li><span aria-hidden="true" class="mr-1.5">📍</span>Ort</li>
      <li><span aria-hidden="true" class="mr-1.5">⛏️</span>Suchtreffer</li>
      <li><span aria-hidden="true" class="mr-1.5">📦</span>Drop</li>
      <li><span aria-hidden="true" class="mr-1.5">🛏️</span>Weltort</li>
      <li><Swatch color="#202b40" />Unbekannt</li>
      {nav
        ? <>
          <li><Swatch color="#5ca048" />Begehbar</li>
          <li><Swatch color="#3c6ec8" />Wasser</li>
          <li><Swatch color="#c83c32" />Gefahr</li>
          <li><Swatch color="#5a5046" />Nicht passierbar</li>
          <li><Swatch color="#ffe066" />Begangene Trasse</li>
        </>
        : <>
          <li><Swatch color="repeating-linear-gradient(45deg,#d5ac50 0 2px,#858b92 2px 4px)" />Daten fehlen oben</li>
          <li><Swatch color="#c5ccd3" />Historisch</li>
        </>}
    </ul>
  )
}

/** The 2D map with floating controls: zoom and follow on the right, the layer menu top left, status bottom left. */
export function MapView () {
  const frame = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const ground = useRef<HTMLCanvasElement>(null)
  const pins = useRef<HTMLDivElement>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const controller = useRef<MapController | null>(null)
  const status = useSignal('')
  const info = useSignal('')
  const following = useSignal(true)
  const dimension = useSignal(0)
  const navView = useSignal(storedNav())
  // 3D is not remembered: it loads a large bundle and a WebGL context.
  const threeD = useSignal(false)
  const camera = useSignal<CameraMode>('free')
  const invertX = useSignal(storedFlag('ui.viewer.invertX'))
  const invertY = useSignal(storedFlag('ui.viewer.invertY'))
  const viewer = useRef<BotViewer | null>(null)
  const worldPois = useSignal<{ session: unknown, dimension: number, pois: WorldPoi[] } | null>(null)
  const notice = useSignal('')
  const menu = useSignal(false)
  const legend = useSignal(false)
  const sheet = useSignal(false)
  const chosen = target.value
  const storage = selectedStorage.value
  const available = features.value
  const navAvailable = available?.nav === true

  useEffect(() => {
    if (!available?.archive) return
    const map = new MapController(
      { canvas: canvas.current!, ground: ground.current!, pins: pins.current!, overlay: overlay.current! },
      {
        worldPois: (pois, dimension, session) => { worldPois.value = { pois, dimension, session } },
        status: text => { status.value = text },
        info: text => { info.value = text },
        follow: value => { following.value = value },
        dimension: value => { if (shownDimension.peek() !== value) selectedStorage.value = null; dimension.value = value; shownDimension.value = value },
        storage: (pois, dimension) => { clearTarget(); selectedStorage.value = { dimension, pois }; selectTab('map') },
        // On a laptop the target card sits in the sidebar's "Karte" tab.
        select: (x, z, label) => { selectTarget(x, z, label ?? null); selectTab('map') },
        place: poi => { selectTarget(poi.x, poi.z, poi.name, poi.y); selectTab('map') }
      }
    )
    controller.current = map
    map.setNavView(navView.peek() && navAvailable)
    map.setWorldPois(navAvailable)
    const element = frame.current!
    const measure = () => map.resize(element.clientWidth / element.clientHeight)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    const stop = effect(() => {
      const state = snapshot.value
      map.setMarks(mapMarks(state))
      if (state) map.setState(mapInput(state))
    })
    return () => { stop(); observer?.disconnect(); map.destroy(); controller.current = null }
  }, [available?.archive])

  if (!available) return <div class="absolute inset-0 flex items-center justify-center text-base-content/60">Karte lädt …</div>
  if (!available.archive) return <div class="absolute inset-0 flex items-center justify-center p-4 text-center text-base-content/60">Dieser Server läuft ohne Kartenarchiv; die Karte ist nicht verfügbar.</div>

  const setNav = (value: boolean) => {
    threeD.value = false
    notice.value = ''
    navView.value = value
    try { localStorage.setItem(NAV_KEY, String(value)) } catch { /* private mode */ }
    controller.current?.setNavView(value)
  }

  return (
    <div ref={frame} class="absolute inset-0 overflow-hidden bg-[#202b40]">
      <canvas ref={ground} class="map-ground" aria-hidden="true" />
      <canvas ref={canvas} class="map-canvas" tabIndex={0} aria-label="Draufsicht der Umgebung, Nord oben. Pfeiltasten zeigen benachbarte Blöcke, Umschalt und Pfeiltasten verschieben die Karte." />
      <div ref={pins} class="map-pins" aria-label="Markierungen" />
      <div ref={overlay} class="pin-overlay above" role="tooltip" hidden />
      {threeD.value && <ViewerPane mode={camera.value} invertX={invertX.value} invertY={invertY.value}
        data={viewerMapData(snapshot.value, mapMarks(snapshot.value), worldPois.value?.session === snapshot.value?.coverage?.session && worldPois.value?.dimension === dimensionNumber(snapshot.value?.dimension) ? worldPois.value.pois : [])}
        ready={instance => { viewer.current = instance }} failed={text => { threeD.value = false; notice.value = text }} />}

      <div class="absolute top-2 left-2 z-10">
        <button type="button" class="btn btn-sm shadow" aria-expanded={menu.value} onClick={() => { menu.value = !menu.value }}>Ebenen</button>
        {menu.value && (
          <div class="mt-2 w-60 rounded-box bg-base-100 shadow-lg p-3 space-y-3 text-sm" role="group" aria-label="Ebenen">
            <fieldset>
              <legend class="font-semibold mb-1">Ansicht</legend>
              <label class="flex items-center gap-2 cursor-pointer"><input type="radio" class="radio radio-sm" name="map-view" checked={!navView.value && !threeD.value} onChange={() => setNav(false)} />Karte</label>
              <label class={`flex items-center gap-2 ${navAvailable ? 'cursor-pointer' : 'opacity-50'}`}><input type="radio" class="radio radio-sm" name="map-view" checked={navView.value && !threeD.value} disabled={!navAvailable} onChange={() => setNav(true)} />Navigation</label>
              <label class="flex items-center gap-2 cursor-pointer"><input type="radio" class="radio radio-sm" name="map-view" checked={threeD.value} onChange={() => { controller.current?.home(); threeD.value = true; notice.value = '' }} />3D</label>
            </fieldset>
            {threeD.value && <>
              <label class="block">
                <span class="font-semibold">Kamera</span>
                <select class="select select-sm w-full mt-1" value={camera.value} onChange={event => { camera.value = event.currentTarget.value as CameraMode }}>
                  <option value="free">Frei</option>
                  <option value="bot">Bot-Sicht</option>
                </select>
              </label>
              <label class="flex items-center justify-between cursor-pointer">
                <span>Maus horizontal invertieren</span>
                <input type="checkbox" class="toggle toggle-sm" checked={invertX.value} onChange={event => { invertX.value = event.currentTarget.checked; storeFlag('ui.viewer.invertX', invertX.value) }} />
              </label>
              <label class="flex items-center justify-between cursor-pointer">
                <span>Maus vertikal invertieren</span>
                <input type="checkbox" class="toggle toggle-sm" checked={invertY.value} onChange={event => { invertY.value = event.currentTarget.checked; storeFlag('ui.viewer.invertY', invertY.value) }} />
              </label>
              <p class="text-xs text-base-content/70">Ziehen zum Umsehen, WASD bewegt, Q/E abwärts/aufwärts. Rechtsklick oder langes Drücken öffnet das Zielmenü. 3D zeigt nur die geladenen Chunks der Bot-Dimension.</p>
            </>}
            {!threeD.value && <>
            <label class="block">
              <span class="font-semibold">Dimension</span>
              <select class="select select-sm w-full mt-1" value={String(dimension.value)} onChange={event => {
                const value = Number(event.currentTarget.value)
                dimension.value = value
                shownDimension.value = value
                selectedStorage.value = null
                controller.current?.setDimension(value)
              }}>
                {DIMENSIONS.map((name, index) => <option key={name} value={String(index)}>{name}</option>)}
              </select>
            </label>
            </>}
            {navAvailable && (
              <label class="flex items-center justify-between cursor-pointer">
                <span>Weltorte</span>
                <input type="checkbox" class="toggle toggle-sm" checked={showWorldPois.value} onChange={event => setShowWorldPois(event.currentTarget.checked)} />
              </label>
            )}
            <label class="flex items-center justify-between cursor-pointer">
              <span>Legende</span>
              <input type="checkbox" class="toggle toggle-sm" checked={legend.value} onChange={event => { legend.value = event.currentTarget.checked }} />
            </label>
          </div>
        )}
      </div>

      <div class="absolute top-2 right-2 z-10 flex flex-col gap-2">
        {!threeD.value && (
          <div class="join join-vertical shadow">
            <button type="button" class="btn btn-sm join-item text-lg" aria-label="Karte vergrößern" onClick={() => controller.current?.zoom(0.5)}>+</button>
            <button type="button" class="btn btn-sm join-item text-lg" aria-label="Karte verkleinern" onClick={() => controller.current?.zoom(2)}>−</button>
          </div>
        )}
        <button type="button" class={`btn btn-sm shadow ${following.value && !threeD.value ? 'btn-primary' : ''}`} aria-pressed={!threeD.value && following.value} aria-label={threeD.value ? 'Kamera zum Bot' : 'Bot folgen'} title={threeD.value ? 'Kamera zum Bot' : 'Zum Bot und ihm folgen'} onClick={() => threeD.value ? viewer.current?.home() : controller.current?.home()}>🎯</button>
        <button type="button" class={`btn btn-sm shadow lg:hidden ${sheet.value ? 'btn-active' : ''}`} aria-expanded={sheet.value} aria-label="Ziel und Orte" onClick={() => { sheet.value = !sheet.value }}>📍</button>
      </div>

      <div class="absolute bottom-2 left-2 right-2 z-10 flex flex-col items-start gap-2 pointer-events-none">
        {legend.value && <Legend nav={!threeD.value && navView.value && navAvailable} />}
        {!threeD.value && (
          <div class="bg-base-100/85 rounded-box px-2 py-1 text-xs max-w-full" role="status">
            {notice.value && <p class="text-error">{notice.value}</p>}
            <p>{status.value}</p>
            {info.value && <p class="hidden lg:block">{info.value}</p>}
          </div>
        )}
        {/* Phone only: the chosen target as a bottom sheet, or the whole "Ziel und Orte" panel via 📍. */}
        {(sheet.value || chosen || storage) && (
          <div class="lg:hidden pointer-events-auto w-full max-h-[60dvh] overflow-y-auto rounded-box bg-base-100 shadow-lg" role="dialog" aria-label="Ziel und Orte">
            {sheet.value
              ? <>
                <div class="flex justify-end px-2 pt-2"><button type="button" class="btn btn-ghost btn-sm" onClick={() => { sheet.value = false }}>Schließen</button></div>
                <MapTab />
              </>
              : <div class="p-3">{storage ? <StoragePanel key={`${storage.dimension}:${storage.pois[0].x}:${storage.pois[0].z}`} /> : <TargetCard />}</div>}
          </div>
        )}
      </div>
    </div>
  )
}
