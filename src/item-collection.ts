import type { ItemEntity, WorldState } from './state.js'
import { shortName } from './inventory.js'
import { WorldError } from './world.js'

export type PickupAction = {
  source_type?: string; window_id?: string | number; slot?: number
  old_item?: { network_id?: number; count?: number }; new_item?: { network_id?: number; count?: number }
}

/** Count only world items removed and credited to the player's inventory in the same server transaction. */
export function inventoryPickups (actions: PickupAction[]) {
  const inventory = new Map<number, number>(); const world = new Map<number, number>()
  for (const action of actions) {
    const target = action.source_type === 'container' && [0, 'inventory'].includes(action.window_id!) ? inventory :
      action.source_type === 'world_interaction' && action.slot === 1 ? world : null
    if (!target) continue
    for (const [item, sign] of [[action.old_item, -1], [action.new_item, 1]] as const) {
      if (!item || !Number.isInteger(item.network_id) || item.network_id! <= 0 || !Number.isInteger(item.count) || item.count! < 1 || item.count! > 255) continue
      target.set(item.network_id!, (target.get(item.network_id!) ?? 0) + sign * item.count!)
    }
  }
  return [...inventory].flatMap(([id, count]) => {
    const pickedUp = Math.min(count, -(world.get(id) ?? 0))
    return pickedUp > 0 ? [{ id, count: pickedUp }] : []
  })
}

/** Empty means all drops; only Minecraft's namespace may be omitted. */
export function itemFilter (value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 110 || !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(value.trim().toLowerCase())) throw new WorldError('Ungültige Item-ID.', 400)
  return shortName(value.trim().toLowerCase())
}

/** Farm and collector use the same tracked drops and nearest-first pickup order. */
export function nearestDrop (state: WorldState, accepts: (id: string, item: ItemEntity) => boolean) {
  const p = state.position
  if (!p) return null
  const open = [...state.items].filter(([id, item]) => accepts(id, item))
  open.sort(([, a], [, b]) => Math.hypot(a.position.x - p.x, a.position.y - (p.y - 1.62), a.position.z - p.z) -
    Math.hypot(b.position.x - p.x, b.position.y - (p.y - 1.62), b.position.z - p.z))
  return open[0] ?? null
}

export const dropColumn = (item: ItemEntity) => ({ x: Math.floor(item.position.x), z: Math.floor(item.position.z) })
export const PICKUP_MS = 1500

/** Metadata colour order shared by sheep jobs; old servers may report the generic `wool` item too. */
export const WOOL = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'].map(color => color + '_wool')
