import { authFetch as fetch } from './access'
// The part of the SSE snapshot (`GET /api/stream`) the new UI reads so far; see `snapshot` in src/web.ts and src/state.ts.
export type BotStatus = 'disconnected' | 'connecting' | 'spawned' | 'reconnecting' | 'dead' | 'error' | 'awaiting_pin'
export type ModeId = 'farm' | 'lumberjack' | 'collect' | 'cook' | 'breed' | 'shepherd' | 'angler'
export type CommandId = 'navigate' | 'give' | 'put' | 'get' | 'drop' | 'inspect'
export type ActiveJob = ModeId | CommandId | 'sleep'

export interface SleepStatus { enabled: boolean, onlyWithPlayers: boolean, blocked: boolean, message: string }

/** Where a mode works: the bot position or a saved place at start. */
export interface ModeAnchor { x: number, z: number, y?: number, label: string }
/** Common part of the mode statuses in the snapshot (`farm`, `lumberjack`, `collector`, `cook`). */
export interface ModeStatus { enabled: boolean, anchor: ModeAnchor | null, radius: number, activity: string, pausedUntil: number | null, lastSummary: string | null }
export type FarmGroup = 'field' | 'blocks' | 'cane' | 'cocoa' | 'berries'
export type WoodType = 'bamboo' | 'birch' | 'spruce'
/** Farm and lumberjack share one class; only the lumberjack reports `woods`. */
export interface FarmStatus extends ModeStatus { groups: Record<FarmGroup, boolean>, woods?: Record<WoodType, boolean> }
export interface CollectorStatus extends ModeStatus { item: string | null }
export type Species = 'cow' | 'chicken' | 'pig' | 'sheep'
export interface AnimalStatus { enabled: boolean, minimum: number, counted: number, babies: number, protected: number }
export interface BreederStatus {
  enabled: boolean, animals: Record<Species, AnimalStatus>, anchor: { x: number, y: number, z: number } | null, radius: number
  activity: string, pausedUntil: number | null, lastSummary: string | null
}
/** `POST /api/breeder {action: 'inspect'}`: the enclosure around the bot, to be confirmed. */
export interface BreederPreview {
  id: string, anchor: { x: number, y: number, z: number }, columns: [number, number][]
  animals: Record<Species, { counted: number, protected: number }>
}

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
  storageRevision?: number
  inspection?: { busy: boolean, activity: string, result: { status: string, reason?: string, message: string, data?: { entries?: { position: { x: number, y: number, z: number }, result: { status: string, message: string } }[] } } | null }
  inventoryRevision?: number
  /** The running or last put/get/drop/give; one at a time. */
  inventoryAction?: { busy: boolean, action: 'put' | 'get' | 'drop' | 'give' | null, item: string | null, requested: number | null, moved: number, activity: string, lastSummary: string }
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
  /** Everyone on the server except the bot; position only while in entity range. */
  roster?: { name: string, position: { x: number, y: number, z: number } | null }[]
  chatRevision?: number
  /** Set while the server key changed and waits for a decision (`POST /api/server-key`). */
  serverKey?: ServerKeyChallenge | null
  /** Only with a skin store: `saved`/`active` are SHA-256 hashes, null for the default skin. */
  skin?: SkinStatus
  /** Item drops the server reported in range. */
  items?: { id: string, name: string, count: number, x: number, y: number, z: number }[]
  placesRevision?: number
  navigation: {
    status: 'idle' | 'planning' | 'moving' | 'stopped' | 'arrived' | 'error'
    target: { x: number, z: number, y?: number } | null
    path?: { x: number, y: number, z: number }[]
    remaining?: number
    feetY?: number | null
    message?: string | null
  }
  jobs: { active: ActiveJob | null, command: { id: CommandId, player: string | null } | null, suspended: ModeId[], holdUntil: number | null }
  farm?: FarmStatus
  lumberjack?: FarmStatus
  collector?: CollectorStatus
  cook?: ModeStatus
  angler?: ModeStatus
  shepherd?: ModeStatus
  breeder?: BreederStatus
}

export interface ServerKeyChallenge { id: string, server: string, oldPin: string | null, newPin: string }
export interface SkinStatus { saved: string | null, model: 'classic' | 'slim' | null, active: string | null, error: string | null }
export interface ChatLine { at: number, kind: 'chat' | 'whisper' | 'bot' | 'event', name: string, text: string }

export type PoiIcon = 'home' | 'mine' | 'portal' | 'farm' | 'storage' | 'star'
export interface Poi { id: string, name: string, icon: PoiIcon, x: number, z: number, y?: number, dimension: number }
export interface HistoryEntry { x: number, z: number, y?: number, dimension: number, at: number }
/** `GET /api/pois?dimension=N`: saved places and the last navigation targets of one dimension. */
export interface Places { dimension: number, pois: Poi[], history: HistoryEntry[] }

/** One inventory slot (`GET /api/inventory`); damage and maxDurability only for items that wear. */
export interface SlotView { name: string, count: number, damage?: number, maxDurability?: number, customName?: string, details?: string[] }
export interface InventoryData { revision: number, known: boolean, items: { name: string, count: number }[], selected: number, slots: (SlotView | null)[] }

/** Optional stores the server was started with (`GET /api/features`). */
export interface Features { archive: boolean, nav: boolean, places: boolean, skin: boolean, storage?: boolean }

async function failure (response: Response) {
  return new Error((await response.json().catch(() => null))?.error ?? `HTTP ${response.status}`)
}

/** POSTs a command without body, as the bot requires `Content-Type: application/json` on every POST. */
export async function command (path: '/api/stop_navigation' | '/api/connect' | '/api/disconnect' | '/api/skin/delete') {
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
