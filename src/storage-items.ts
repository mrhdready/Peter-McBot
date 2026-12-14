export type StorageItem = { name: string; customName?: string; details?: string[] }
type StoredSlot = StorageItem & { count: number; damage?: number }

/** Identity available in the archive; wear and count may change. Hidden NBT is not archived. */
export function sameStorageItem (a: StorageItem, b: StorageItem) {
  return a.name === b.name && (a.customName ?? '') === (b.customName ?? '') &&
    JSON.stringify(a.details ?? []) === JSON.stringify(b.details ?? [])
}

/** A plausibility check on archived/display data; the live planner also checks packet metadata before merging. */
export function storageCapacity (slots: readonly (StoredSlot | null)[], item: StoredSlot, maxStack: number) {
  return slots.reduce((total, slot) => total + (slot === null ? maxStack :
    sameStorageItem(slot, item) && (slot.damage ?? 0) === (item.damage ?? 0) ? Math.max(0, maxStack - slot.count) : 0), 0)
}
