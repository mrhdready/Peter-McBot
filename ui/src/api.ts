// The part of the SSE snapshot (`GET /api/stream`) the new UI reads so far; see `snapshot` in src/web.ts and src/state.ts.
export type BotStatus = 'disconnected' | 'connecting' | 'spawned' | 'reconnecting' | 'dead' | 'error' | 'awaiting_pin'
export type ModeId = 'farm' | 'lumberjack' | 'collect' | 'cook' | 'breed'
export type CommandId = 'navigate' | 'give' | 'put' | 'get' | 'drop'
export type ActiveJob = ModeId | CommandId | 'sleep'

export interface SleepStatus { enabled: boolean, onlyWithPlayers: boolean, blocked: boolean, message: string }

export interface Snapshot {
  status: BotStatus
  lastError: string | null
  health: number | null
  maxHealth: number | null
  hunger: number | null
  maxHunger: number | null
  airSupply: number | null
  maxAirSupply: number | null
  armor: number | null
  experienceLevel: number | null
  inventorySlots: { occupied: number, free: number, total: number } | null
  position: { x: number, y: number, z: number } | null
  positionSource: 'server' | 'predicted' | null
  dimension: number | string | null
  loadedChunks: number
  tick: number
  environment: { clock: string | null, light: number | null }
  sleep: SleepStatus
  worldRevision: number
  coverage: { session: unknown, ready: boolean, knownSubchunks: number } | null
  players: { id: number | string, name: string, x: number, y: number, z: number }[]
  /** Item drops the server reported in range. */
  items?: { id: string, name: string, count: number, x: number, y: number, z: number }[]
  placesRevision?: number
  navigation: {
    status: 'idle' | 'planning' | 'moving' | 'stopped' | 'arrived' | 'error'
    target: { x: number, z: number } | null
    path?: { x: number, y: number, z: number }[]
    remaining?: number
    feetY?: number | null
    message?: string | null
  }
  jobs: { active: ActiveJob | null, command: { id: CommandId, player: string | null } | null, suspended: ModeId[], holdUntil: number | null }
}

export type PoiIcon = 'home' | 'mine' | 'portal' | 'farm' | 'storage' | 'star'
export interface Poi { id: string, name: string, icon: PoiIcon, x: number, z: number, y?: number, dimension: number }
export interface HistoryEntry { x: number, z: number, dimension: number, at: number }
/** `GET /api/pois?dimension=N`: saved places and the last navigation targets of one dimension. */
export interface Places { dimension: number, pois: Poi[], history: HistoryEntry[] }

/** Optional stores the server was started with (`GET /api/features`). */
export interface Features { archive: boolean, nav: boolean, places: boolean, skin: boolean }

async function failure (response: Response) {
  return new Error((await response.json().catch(() => null))?.error ?? `HTTP ${response.status}`)
}

/** POSTs a command without body, as the bot requires `Content-Type: application/json` on every POST. */
export async function command (path: '/api/stop_navigation' | '/api/connect' | '/api/disconnect') {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' } })
  if (!response.ok) throw await failure(response)
}

/** POSTs a JSON body and returns the JSON answer. */
export async function post<T> (path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}) })
  if (!response.ok) throw await failure(response)
  return response.json()
}

export const message = (error: unknown) => error instanceof Error ? error.message : String(error)
