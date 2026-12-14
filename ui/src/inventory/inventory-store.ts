import { authFetch as fetch } from '../access'
// The bot's inventory for the "Inventar" tab: slots, item atlas and the put/get/drop actions.
import { effect, signal } from '@preact/signals'
import { message, post, type InventoryData } from '../api'
import { snapshot } from '../store'

/** `/viewer/items.json`: flat item textures in `/viewer/items.png`, 16 px tiles at [left, top] (Java item IDs). */
export interface ItemAtlas { width: number, height: number, items: Record<string, [number, number, string]> }

export const inventory = signal<InventoryData | null>(null)
export const inventoryError = signal<string | null>(null)
/** Null while unknown, false without the Mojang asset cache: then items show an abbreviation. */
export const itemAtlas = signal<ItemAtlas | false | null>(null)
export const itemIds = signal<string[]>([])
/** The slot shown with its actions. */
export const selectedSlot = signal<number | null>(null)

let loadedRevision: number | undefined
let request: AbortController | null = null
let atlasLoading = false
let idsLoading = false

async function loadInventory () {
  request?.abort()
  const controller = request = new AbortController()
  try {
    const response = await fetch('/api/inventory', { signal: controller.signal })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error)
    if (request !== controller) return
    inventory.value = data
    inventoryError.value = null
  } catch (error) {
    if (request === controller) { inventoryError.value = 'Inventar konnte nicht geladen werden: ' + message(error); loadedRevision = undefined }
  } finally {
    if (request === controller) request = null
  }
}

export async function loadAtlas () {
  if (atlasLoading || itemAtlas.peek() !== null) return
  atlasLoading = true
  try {
    const response = await fetch('/viewer/items.json')
    const data = response.ok ? await response.json() : null
    itemAtlas.value = data?.items && data.width && data.height ? data : false
  } catch { itemAtlas.value = false } finally { atlasLoading = false }
}

async function loadItemIds () {
  if (idsLoading || itemIds.peek().length) return
  idsLoading = true
  try {
    const response = await fetch('/api/item-ids')
    if (response.ok) itemIds.value = (await response.json()).itemIds
  } catch { /* the next revision tries again */ } finally { idsLoading = false }
}

/** `put` (into chests), `get` (from chests) or `drop`; count null means all. */
export const inventoryAction = (action: 'put' | 'get' | 'drop', item: string, count: number | null) => post('/api/inventory', { action, item, count })

/** Reloads the inventory whenever the snapshot announces a new revision. */
export function syncInventory () {
  return effect(() => {
    const state = snapshot.value
    if (state?.status !== 'spawned') {
      if (inventory.peek()) inventory.value = null
      loadedRevision = undefined
      return
    }
    const revision = state.inventoryRevision
    if (revision === loadedRevision) return
    loadedRevision = revision
    void loadInventory()
    void loadItemIds()
  })
}

/** Test hook. */
export function resetInventory () {
  request?.abort()
  request = null
  loadedRevision = undefined
  inventory.value = null
  inventoryError.value = null
  itemAtlas.value = null
  itemIds.value = []
  selectedSlot.value = null
}
