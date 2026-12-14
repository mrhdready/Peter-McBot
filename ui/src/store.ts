import { authFetch as fetch, accessUrl, refreshAccess } from './access'
import { computed, signal } from '@preact/signals'
import type { Features, Snapshot } from './api'

/** Latest SSE snapshot; null until the first message. */
export const snapshot = signal<Snapshot | null>(null)
/** Optional server stores; null until loaded. */
export const features = signal<Features | null>(null)

/** Loads the feature flags once; retries every RETRY_MS until the bot answers. */
export async function loadFeatures (signal?: AbortSignal) {
  try {
    const response = await fetch('/api/features', signal ? { signal } : undefined)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json()
    if (!signal?.aborted) features.value = data
  } catch {
    if (!signal?.aborted) setTimeout(() => { if (!signal?.aborted) void loadFeatures(signal) }, RETRY_MS)
  }
}
/** State of the stream itself, independent of the bot's connection to the game server. */
export const stream = signal<'connecting' | 'open' | 'closed'>('connecting')

// Computed values notify only when they change, so the status bar does not re-render on every snapshot.
export const botStatus = computed(() => snapshot.value?.status ?? null)
export const spawned = computed(() => snapshot.value?.status === 'spawned')
export const health = computed(() => snapshot.value?.health ?? null)
export const maxHealth = computed(() => snapshot.value?.maxHealth ?? null)
export const hunger = computed(() => snapshot.value?.hunger ?? null)
export const maxHunger = computed(() => snapshot.value?.maxHunger ?? null)
export const activeJob = computed(() => snapshot.value?.jobs.active ?? null)

const RETRY_MS = 5000

/**
 * Follows `/api/stream`. EventSource reconnects by itself after network errors; when the server refuses the stream
 * (for example 503 with too many clients) it closes, and this retries after RETRY_MS. Returns a function that stops it.
 */
export function connectStream (open = (url: string) => new EventSource(url)) {
  let stopped = false
  let source: EventSource
  let retry: ReturnType<typeof setTimeout> | undefined
  const start = () => {
    if (stopped) return
    stream.value = 'connecting'
    source = open(accessUrl('/api/stream'))
    source.addEventListener?.('lock', () => { void refreshAccess().catch(() => {}) })
    source.onmessage = event => {
      if (stopped) return
      stream.value = 'open'
      try { snapshot.value = JSON.parse(event.data) } catch { /* keep the last good snapshot */ }
    }
    source.onerror = () => {
      if (stopped) return
      if (source.readyState !== 2) { stream.value = 'connecting'; return }
      stream.value = 'closed'
      retry = setTimeout(start, RETRY_MS)
    }
  }
  start()
  return () => { stopped = true; clearTimeout(retry); source.close() }
}

export const TABS = ['status', 'map', 'jobs', 'inventory', 'more'] as const
export type Tab = typeof TABS[number]
const TAB_KEY = 'ui.tab'

function storedTab (): Tab {
  try {
    const value = localStorage.getItem(TAB_KEY)
    return (TABS as readonly string[]).includes(value ?? '') ? value as Tab : 'status'
  } catch { return 'status' }
}

/** Selected tab, remembered per browser. */
export const tab = signal<Tab>(storedTab())
export function selectTab (next: Tab) {
  tab.value = next
  try { localStorage.setItem(TAB_KEY, next) } catch { /* private mode: keep it for this page only */ }
}
