import type { Position } from './state.js'

// Bedrock uses Item1..Item4, not Java's Items list (see Geyser's CampfireBlockEntityTranslator).
const value = (tag: any) => tag?.value
export function campfireOccupancy (nbt: any): number | null {
  const tags = nbt?.type === 'compound' ? nbt.value : null
  if (!tags || tags.id?.type !== 'string' || value(tags.id) !== 'Campfire' || tags.Items !== undefined) return null
  let occupied = 0
  for (let i = 1; i <= 4; i++) {
    const tag = tags['Item' + i]
    if (tag === undefined) continue
    if (tag.type !== 'compound') return null
    const count = value(tag.value?.Count)
    if (!Number.isInteger(count) || count < 0 || count > 1) return null
    if (count && (typeof value(tag.value?.Name) !== 'string' || !value(tag.value.Name) || value(tag.value.Name) === 'minecraft:air')) return null
    occupied += count
  }
  return occupied
}

export function campfireEntity (nbt: any): { position: Position; occupied: number | null } | null {
  if (value(nbt?.value?.id) !== 'Campfire') return null
  const position = { x: value(nbt.value.x), y: value(nbt.value.y), z: value(nbt.value.z) }
  if (!Object.values(position).every(n => Number.isSafeInteger(n) && Math.abs(n) <= 30000000)) return null
  return { position, occupied: campfireOccupancy(nbt) }
}
