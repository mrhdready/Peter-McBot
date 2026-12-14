import { authFetch as fetch } from './access'
// Block search, known drops and the world-places switch, shared by the map and the "Karte" tab.
import { computed, effect, signal } from '@preact/signals'
import { message, type Snapshot } from './api'
import { snapshot } from './store'

export interface Hit { x: number, y: number, z: number, distance: number }
/** `GET /api/blocks`: hits of one block ID in the loaded chunks. */
export interface SearchResult {
  blockId: string
  outcome: 'found' | 'not_found' | 'unknown'
  hits: Hit[]
  limitReached: boolean
  stale?: boolean
  coverage: { session: unknown, knownSubchunks: number, totalSubchunks: number }
}
export type Drop = NonNullable<Snapshot['items']>[number]

const WORLD_KEY = 'ui.map.worldPois'
const OUTCOMES: Record<SearchResult['outcome'], string> = {
  found: 'Treffer gefunden', not_found: 'Keine Treffer im vollständig bekannten Bereich', unknown: 'Keine Treffer in bekannten Daten; Umgebung ist unvollständig'
}

function storedWorld () {
  try { return localStorage.getItem(WORLD_KEY) !== 'false' } catch { return true }
}

/** Which search the tab shows; the map pins the hits of the blocks search or the drops of the items search. */
export const searchTab = signal<'blocks' | 'items'>('blocks')
export const searchResult = signal<SearchResult | null>(null)
export const searching = signal(false)
export const searchError = signal<string | null>(null)
export const blockIds = signal<string[]>([])
export const itemFilter = signal('')
/** Detected places (chests, beds …) on the map; remembered per browser. */
export const showWorldPois = signal(storedWorld())

let request: AbortController | null = null
let lastSession: unknown
let blockIdsLoading = false

export function setShowWorldPois (value: boolean) {
  showWorldPois.value = value
  try { localStorage.setItem(WORLD_KEY, String(value)) } catch { /* private mode */ }
}

export function summary (result: SearchResult) {
  return OUTCOMES[result.outcome] + ': ' + result.hits.length + (result.limitReached ? ' (Trefferlimit erreicht)' : '') +
    '. Abdeckung: ' + result.coverage.knownSubchunks + '/' + result.coverage.totalSubchunks + ' Subchunks.' +
    (result.stale ? ' Weltdaten wurden inzwischen aktualisiert; bei Bedarf erneut suchen.' : '')
}

export function clearSearch () {
  request?.abort()
  request = null
  searching.value = false
  searchResult.value = null
  searchError.value = null
}

export async function searchBlocks (block: string, limit: number) {
  clearSearch()
  const controller = request = new AbortController()
  searching.value = true
  try {
    const response = await fetch('/api/blocks?' + new URLSearchParams({ block: block.trim(), limit: String(limit) }), { signal: controller.signal })
    const result = await response.json()
    if (request !== controller) return
    if (!response.ok) throw new Error(result.error)
    if (result.coverage?.session !== snapshot.peek()?.coverage?.session) throw new Error('Weltsitzung geändert; erneut suchen.')
    searchResult.value = result
  } catch (error) {
    if (request === controller) searchError.value = message(error)
  } finally {
    if (request === controller) { request = null; searching.value = false }
  }
}

/** Block-ID suggestions, loaded once the bot knows its registry. */
export async function loadBlockIds () {
  if (blockIdsLoading || blockIds.peek().length) return
  blockIdsLoading = true
  try {
    const response = await fetch('/api/block-ids')
    if (response.ok) blockIds.value = (await response.json()).blockIds
  } catch { /* the next snapshot tries again */ } finally { blockIdsLoading = false }
}

const botPosition = () => snapshot.value?.position ?? null
export const itemDistance = (item: Drop) => {
  const position = botPosition()
  return position ? Math.hypot(item.x - position.x, item.y - (position.y - 1.62), item.z - position.z) : 0
}
/** Known drops, filtered by item ID (with or without `minecraft:`) and sorted by distance. */
export const visibleItems = computed(() => {
  const state = snapshot.value
  const query = itemFilter.value.trim().toLowerCase().replace(/^minecraft:/, '')
  if (state?.status !== 'spawned' || (query && !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(query))) return []
  return (state.items ?? []).filter(item => !query || item.name.replace(/^minecraft:/, '') === query)
    .sort((a, b) => itemDistance(a) - itemDistance(b))
})

/** A new world session invalidates the hits; block IDs come with the registry. */
export function syncSearch () {
  return effect(() => {
    const state = snapshot.value
    const session = state?.coverage?.session
    if (session !== lastSession) {
      lastSession = session
      clearSearch()
      blockIds.value = []
    }
    if (state?.coverage?.ready) void loadBlockIds()
  })
}

/** Test hook. */
export function resetSearch () {
  clearSearch()
  lastSession = undefined
  blockIds.value = []
  itemFilter.value = ''
  searchTab.value = 'blocks'
}
