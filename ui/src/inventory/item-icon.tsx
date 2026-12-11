import { computed } from '@preact/signals'
import { blockColor } from '../map/colors'
import { blockIds } from '../search'
import { itemAtlas } from './inventory-store'

const SCALE = 2
// Only real blocks get their map colour; the colour lookup guesses from name parts and would colour seeds or slices too.
const blocks = computed(() => new Set(blockIds.value.map(id => id.replace(/^minecraft:/, ''))))
export const shortName = (name: string) => name.replace(/^minecraft:/, '')

/** "wheat_seeds" → "WS", "dirt" → "Di": the fallback without an item texture. */
export function abbreviation (name: string) {
  const words = shortName(name).replace(/^#/, '').split(/[_:./]+/).filter(Boolean)
  if (words.length > 1) return (words[0][0] + words[words.length - 1][0]).toUpperCase()
  const word = words[0] ?? '?'
  return word[0].toUpperCase() + (word[1] ?? '')
}

/** A stable colour per item name for the fallback tile. */
export function itemHue (name: string) {
  let hash = 0
  for (const char of shortName(name)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % 360
}

/** The item's texture from the atlas (32 px); blocks without one (wool, dirt …) as a bevelled tile in their map colour; else an abbreviation on a hashed colour. */
export function ItemIcon ({ name }: { name: string }) {
  const atlas = itemAtlas.value
  const tile = atlas ? atlas.items[shortName(name)] : undefined
  if (atlas && tile) {
    return (
      <span aria-hidden="true" class="block size-8 [image-rendering:pixelated]" style={{
        backgroundImage: 'url(/viewer/items.png)',
        backgroundPosition: `-${tile[0] * SCALE}px -${tile[1] * SCALE}px`,
        backgroundSize: `${atlas.width * SCALE}px ${atlas.height * SCALE}px`
      }} />
    )
  }
  const block = blocks.value.has(shortName(name)) ? blockColor(name) : undefined
  // The map colours are muted for terrain; in the inventory they read better a little stronger.
  if (block) return <span aria-hidden="true" class="block size-7 rounded-sm saturate-150 brightness-125 shadow-[inset_-3px_-3px_0_rgb(0_0_0/.3),inset_3px_3px_0_rgb(255_255_255/.25)]" style={{ background: block }} />
  return (
    <span aria-hidden="true" class="flex size-8 items-center justify-center rounded text-xs font-bold text-white"
      style={{ background: `hsl(${itemHue(name)} 45% 38%)` }}>{abbreviation(name)}</span>
  )
}
