import { authFetch as fetch } from './access'
import type { WorldPoi } from './map/controller'
// Navigation target, route preview and saved places, shared by the map and the "Karte" tab.
// Taken over from src/ui/app.js, where the target lived in the #target-x/#target-z inputs.
import { effect, signal } from '@preact/signals'
import { message, post, type Places, type PoiIcon, type Snapshot } from './api'
import { features, snapshot } from './store'

export interface Target { x: number, z: number, y?: number, label: string | null }
export interface Point { x: number, y: number, z: number }
/** `POST /api/preview`: a route the bot would take; it never moves the bot. */
export interface Preview { session: unknown, origin: Point, target: { x: number, z: number, y?: number }, path: Point[] }

export const POI_ICONS: Record<PoiIcon, { icon: string, label: string }> = {
  star: { icon: '⭐', label: 'Sonstiges' }, home: { icon: '🏠', label: 'Basis' }, mine: { icon: '⛏️', label: 'Mine' },
  portal: { icon: '🌀', label: 'Portal' }, farm: { icon: '🌾', label: 'Farm' }, storage: { icon: '📦', label: 'Lager' }
}
export const NAVIGATION_LABELS: Record<Snapshot['navigation']['status'], string> = {
  idle: 'Inaktiv', planning: 'Weg wird gesucht', moving: 'Unterwegs', stopped: 'Gestoppt', arrived: 'Ziel erreicht', error: 'Navigation abgebrochen'
}
const COORDINATE_MAX = 30000000

/** The chosen target; always in the bot's dimension. */
export const target = signal<Target | null>(null)
export const selectedStorage = signal<{ dimension: number; pois: WorldPoi[] } | null>(null)
export const preview = signal<Preview | null>(null)
export const previewStatus = signal('')
/** Dimension the map shows (it may differ from the bot's). */
export const shownDimension = signal(0)
/** Places of the shown dimension; null until loaded. */
export const places = signal<Places | null>(null)
export const placesError = signal<string | null>(null)

let previewTimer: ReturnType<typeof setTimeout> | null = null
let previewRequest: AbortController | null = null
let previewWanted = false
let previewContext = ''
let lastSession: unknown = undefined
let lastNavigation: string | null = null
let placesKey = ''
let placesRequest: AbortController | null = null

export const navigating = (state: Snapshot | null) => state?.navigation.status === 'planning' || state?.navigation.status === 'moving'
export const validCoordinate = (value: number) => Number.isInteger(value) && Math.abs(value) <= COORDINATE_MAX
const coordinates = ({ x, z, y }: Target) => ({ x, z, ...(y === undefined ? {} : { y }) })
const sameTarget = (a: { x: number, z: number, y?: number }, b: { x: number, z: number, y?: number }) => a.x === b.x && a.z === b.z && a.y === b.y
// The world revision changes every few seconds (growing crops and the like) and is left out: restarting on each change
// would cancel the running preview before it finishes. Position counts by block only.
const block = (position: Snapshot['position'] | undefined) => position ? [Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)] : null
const previewKey = (state: Snapshot | null) => JSON.stringify([state?.coverage?.session, navigating(state), block(state?.position), target.peek()])
// The server runs one preview at a time; a request from another browser cancels ours (409 "… repeat selection").
const PREVIEW_RETRIES = 3
const RETRY_MS = 1500
let previewRetries = 0

/** Stops a pending preview; with keep, the shown route and status stay until the next one arrives (no flicker). */
export function cancelPreview (keep = false) {
  if (!keep) previewStatus.value = ''
  if (previewTimer !== null) clearTimeout(previewTimer)
  previewTimer = null
  previewRequest?.abort()
  previewRequest = null
  if (!keep) preview.value = null
}

/** Asks for a route preview of the target after a short pause; the bot stays where it is. */
export function schedulePreview (delay = 250, retry = false) {
  const shown = preview.peek()
  const chosen = target.peek()
  cancelPreview(Boolean(shown && chosen && sameTarget(shown.target, chosen)))
  if (!retry) previewRetries = 0
  previewWanted = true
  const state = snapshot.peek()
  previewContext = previewKey(state)
  if (!chosen || !state || state.status !== 'spawned' || !state.coverage?.ready || !state.position) return
  if (navigating(state)) { previewStatus.value = 'Keine Vorschau während einer Navigation.'; return }
  if (!preview.peek()) previewStatus.value = 'Wegvorschau wird berechnet …'
  previewTimer = setTimeout(async () => {
    previewTimer = null
    const controller = previewRequest = new AbortController()
    try {
      const result = await post<Preview>('/api/preview', coordinates(chosen), controller.signal)
      if (previewRequest !== controller) return
      const now = snapshot.peek()
      const position = now?.position
      if (result.session !== now?.coverage?.session || !position) return
      // The bot moved while the route was planned: plan again rather than leaving the status hanging.
      if (Math.hypot(result.origin.x - position.x, result.origin.y - position.y, result.origin.z - position.z) > 1) { previewRequest = null; schedulePreview(); return }
      preview.value = result
      previewStatus.value = `Wegvorschau: ${result.path.length} Wegpunkte. Erst „Los“ bewegt den Bot.`
    } catch (error) {
      if (previewRequest !== controller) return
      if (message(error).endsWith('repeat selection') && previewRetries < PREVIEW_RETRIES) {
        previewRetries++
        previewRequest = null
        schedulePreview(RETRY_MS, true)
        return
      }
      preview.value = null
      previewStatus.value = 'Keine Wegvorschau: ' + message(error)
    } finally {
      if (previewRequest === controller) previewRequest = null
    }
  }, delay)
}

export function selectTarget (x: number, z: number, label: string | null = null, y?: number) {
  if (!validCoordinate(x) || !validCoordinate(z) || (y !== undefined && (!Number.isFinite(y) || Math.abs(y) > COORDINATE_MAX))) return
  selectedStorage.value = null
  target.value = { x, z, label, ...(y === undefined ? {} : { y }) }
  schedulePreview()
}

export function clearTarget () {
  target.value = null
  previewWanted = false
  cancelPreview()
}

/** Sends the bot to the target; the target pin stays until it arrives. */
export async function startNavigation () {
  const chosen = target.peek()
  if (!chosen) return
  previewWanted = false
  cancelPreview()
  await post('/api/navigate', coordinates(chosen))
}

/** The SSE snapshot's effect on target and preview (the old SSE handler's navigation part). */
export function followState (state: Snapshot) {
  const session = state.coverage?.session
  if (session !== lastSession) {
    lastSession = session
    clearTarget()
  }
  const navigation = state.navigation
  const chosen = target.peek()
  // The target disappears once the bot arrives at it.
  if (navigation.status === 'arrived' && lastNavigation !== 'arrived' && chosen && navigation.target && sameTarget(navigation.target, chosen)) clearTarget()
  lastNavigation = navigation.status
  if (navigating(state) || !state.coverage?.ready) {
    if (preview.peek() || previewTimer !== null || previewRequest) cancelPreview()
  } else if (previewWanted && previewContext !== previewKey(state)) schedulePreview()
}

async function loadPlaces (dimension: number) {
  placesRequest?.abort()
  const controller = placesRequest = new AbortController()
  try {
    const response = await fetch('/api/pois?dimension=' + dimension, { signal: controller.signal })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error)
    if (placesRequest !== controller) return
    places.value = { dimension: result.dimension, pois: result.pois, history: result.history }
    placesError.value = null
  } catch (error) {
    if (placesRequest === controller) placesError.value = 'Orte konnten nicht geladen werden: ' + message(error)
  } finally {
    if (placesRequest === controller) placesRequest = null
  }
}

/** Reloads the places after a server-side change (placesRevision) or when the map shows another dimension. */
export function followPlaces (state: Snapshot | null, dimension: number, enabled: boolean) {
  const key = JSON.stringify([state?.placesRevision, dimension])
  if (!enabled || key === placesKey) return
  placesKey = key
  void loadPlaces(dimension)
}

export async function savePlace (place: { name: string, icon: PoiIcon, x: number, z: number, y?: number, dimension: number }) {
  await post('/api/pois', place)
  void loadPlaces(shownDimension.peek())
}

export async function deletePlace (id: string) {
  await post('/api/pois/delete', { id })
  void loadPlaces(shownDimension.peek())
}

/** Feet height of the previewed route's end when it leads to the target, for a place's Y. */
export function previewHeight (x: number, z: number) {
  const route = preview.peek()
  return route && route.target.x === x && route.target.z === z ? route.path.at(-1)?.y : undefined
}

/** Wires target, preview and places to the SSE stream; returns the disposer. */
export function syncNavigation () {
  return effect(() => {
    const state = snapshot.value
    if (state) followState(state)
    followPlaces(state, shownDimension.value, features.value?.places === true)
  })
}

/** Test hook: forgets the module state between tests. */
export function resetNavigation () {
  selectedStorage.value = null
  clearTarget()
  lastSession = undefined
  lastNavigation = null
  placesKey = ''
  placesRequest?.abort()
  placesRequest = null
  places.value = null
  placesError.value = null
  shownDimension.value = 0
}
