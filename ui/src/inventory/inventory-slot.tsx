import type { SlotView } from '../api'
import { ItemIcon, shortName } from './item-icon'

/** Remaining durability as a fraction, or null for items that do not wear or are undamaged. */
export function wear (slot: SlotView) {
  if (!slot.maxDurability || !slot.damage) return null
  return Math.max(0, 1 - slot.damage / slot.maxDurability)
}

export function InventorySlot ({ index, slot, held = false, chosen = false, onSelect }: { index: number, slot: SlotView | null, held?: boolean, chosen?: boolean, onSelect?: () => void }) {
  const left = slot ? wear(slot) : null
  const label = `Slot ${index + 1}${held ? ' (in der Hand)' : ''}: ${slot ? `${shortName(slot.name)} ×${slot.count}` : 'leer'}`
  return (
    <button type="button" aria-label={label} title={slot ? [slot.customName ?? shortName(slot.name), ...(slot.details ?? []), ...(slot.maxDurability ? [`Haltbarkeit ${slot.maxDurability - (slot.damage ?? 0)}/${slot.maxDurability}`] : [])].join('\n') : undefined} aria-pressed={chosen} disabled={!slot}
      class={`relative aspect-square min-w-0 flex items-center justify-center rounded border bg-base-300/60 ${chosen ? 'border-primary ring-2 ring-primary' : held ? 'border-warning' : 'border-base-content/15'}`}
      onClick={onSelect}>
      {slot && <ItemIcon name={slot.name} />}
      {slot && slot.count > 1 && <span class="absolute bottom-0 right-0.5 text-xs font-bold text-white [text-shadow:1px_1px_0_#000]">{slot.count}</span>}
      {left !== null && (
        <span aria-hidden="true" class="absolute bottom-0.5 left-1 right-1 h-1 bg-black/70">
          <span class="block h-full" style={{ width: `${Math.round(left * 100)}%`, background: `hsl(${Math.round(left * 120)} 80% 45%)` }} />
        </span>
      )}
    </button>
  )
}

