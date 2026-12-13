import type { Position } from './state.js'

export const STORAGE_IDS = ['chest', 'trapped_chest', 'barrel', 'copper_chest', 'exposed_copper_chest', 'weathered_copper_chest', 'oxidized_copper_chest',
  'waxed_copper_chest', 'waxed_exposed_copper_chest', 'waxed_weathered_copper_chest', 'waxed_oxidized_copper_chest']
export const blockKey = (p: Position) => `${p.x}:${p.y}:${p.z}`
export const storageKind = (name: string | null | undefined) => name?.replace(/^minecraft:/, '') ?? null
export const inspectable = (name: string | null | undefined) => STORAGE_IDS.includes(storageKind(name) ?? '')

/** Bedrock chest pairing is block-entity data; adjacency alone does not imply a double chest. */
export function chestPair (nbt: unknown): { position: Position; pair: Position } | null {
  const root = nbt as { value?: Record<string, unknown> } | null
  const data = root?.value ?? nbt as Record<string, unknown> | null
  const value = (key: string) => {
    const tag = data?.[key]
    return tag && typeof tag === 'object' && 'value' in tag ? (tag as { value: unknown }).value : tag
  }
  const x = value('x'); const y = value('y'); const z = value('z'); const px = value('pairx'); const pz = value('pairz')
  if (![x, y, z, px, pz].every(n => Number.isInteger(n) && Math.abs(n as number) <= 30000000)) return null
  if (Math.abs((x as number) - (px as number)) + Math.abs((z as number) - (pz as number)) !== 1) return null
  return { position: { x: x as number, y: y as number, z: z as number }, pair: { x: px as number, y: y as number, z: pz as number } }
}

/** Both paired and explicitly unpaired container entities matter when a double chest is split. */
export function storageEntity (nbt: unknown): { position: Position; pair: Position | null } | null {
  const data = (nbt as { value?: Record<string, { value?: unknown }> })?.value
  const id = data?.id?.value
  if (typeof id !== 'string' || !/chest|barrel/i.test(id)) return null
  const position = { x: data?.x?.value as number, y: data?.y?.value as number, z: data?.z?.value as number }
  if (!Object.values(position).every(n => Number.isInteger(n) && Math.abs(n) <= 30000000)) return null
  return { position, pair: chestPair(nbt)?.pair ?? null }
}
