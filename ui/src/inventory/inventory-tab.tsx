import { useSignal } from '@preact/signals'
import { useEffect } from 'preact/hooks'
import { message, type SlotView } from '../api'
import { Confirm } from '../confirm'
import { snapshot } from '../store'
import { inventory, inventoryAction, inventoryError, itemIds, loadAtlas, selectedSlot } from './inventory-store'
import { ItemIcon, shortName } from './item-icon'

const HOTBAR = 9
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)

/** Remaining durability as a fraction, or null for items that do not wear or are undamaged. */
export function wear (slot: SlotView) {
  if (!slot.maxDurability || !slot.damage) return null
  return Math.max(0, 1 - slot.damage / slot.maxDurability)
}

function Slot ({ index, slot, held }: { index: number, slot: SlotView | null, held: boolean }) {
  const chosen = selectedSlot.value === index
  const left = slot ? wear(slot) : null
  const label = `Slot ${index + 1}${held ? ' (in der Hand)' : ''}: ${slot ? `${shortName(slot.name)} ×${slot.count}` : 'leer'}`
  return (
    <button type="button" aria-label={label} title={slot ? shortName(slot.name) : undefined} aria-pressed={chosen} disabled={!slot}
      class={`relative aspect-square min-w-0 flex items-center justify-center rounded border bg-base-300/60 ${chosen ? 'border-primary ring-2 ring-primary' : held ? 'border-warning' : 'border-base-content/15'}`}
      onClick={() => { selectedSlot.value = chosen ? null : index }}>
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

function Grid () {
  const data = inventory.value!
  const slot = (index: number) => <Slot key={index} index={index} slot={data.slots[index] ?? null} held={index === data.selected} />
  return (
    <div class="space-y-2">
      <div class="grid grid-cols-9 gap-1" role="group" aria-label="Inventar">{range(HOTBAR, 36).map(slot)}</div>
      <div class="grid grid-cols-9 gap-1 pt-2 border-t border-base-300" role="group" aria-label="Hotbar">{range(0, HOTBAR).map(slot)}</div>
    </div>
  )
}

/** The chosen slot: name, count, wear and what can be done with it. */
function SlotActions ({ index, slot }: { index: number, slot: SlotView }) {
  const count = useSignal(String(slot.count))
  const asking = useSignal(false)
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const busy = snapshot.value?.inventoryAction?.busy === true
  const total = inventory.value?.items.find(item => item.name === slot.name)?.count ?? slot.count
  const amount = () => {
    const value = Number(count.value)
    return Number.isInteger(value) && value >= 1 ? Math.min(value, total) : null
  }
  const run = async (action: 'put' | 'drop') => {
    asking.value = false
    pending.value = true
    error.value = null
    try { await inventoryAction(action, slot.name, amount()) } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  const left = wear(slot)
  return (
    <section class="card bg-base-100 border border-base-300" aria-label="Ausgewählter Slot">
      <div class="card-body p-4 gap-3">
        <div class="flex items-center gap-3">
          <ItemIcon name={slot.name} />
          <div class="flex-1 min-w-0">
            <h3 class="font-semibold truncate">{shortName(slot.name)}</h3>
            <p class="text-sm text-base-content/70">Slot {index + 1}{index < HOTBAR ? ' (Hotbar)' : ''} · {slot.count} Stück · gesamt {total}</p>
            {slot.maxDurability && <p class="text-sm text-base-content/70">Haltbarkeit {slot.maxDurability - (slot.damage ?? 0)}/{slot.maxDurability}{left !== null ? ` (${Math.round(left * 100)} %)` : ''}</p>}
          </div>
          <button type="button" class="btn btn-ghost btn-sm btn-square" aria-label="Auswahl schließen" onClick={() => { selectedSlot.value = null }}>✕</button>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <label class="flex items-center gap-2 text-sm">Anzahl
            <input type="number" class="input input-sm w-24" min={1} max={total} aria-label="Anzahl" value={count.value} onInput={event => { count.value = event.currentTarget.value }} />
          </label>
          <button type="button" class="btn btn-sm" onClick={() => { count.value = String(total) }}>Alle ({total})</button>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn btn-primary btn-sm" disabled={busy || pending.value || amount() === null} onClick={() => run('put')}>In Kiste weglegen</button>
          <button type="button" class="btn btn-error btn-outline btn-sm" disabled={busy || pending.value || amount() === null} onClick={() => { asking.value = true }}>Abwerfen</button>
        </div>
        {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
      </div>
      {asking.value && <Confirm question={`${amount()} ${shortName(slot.name)} abwerfen?`} action="Abwerfen" onConfirm={() => run('drop')} onCancel={() => { asking.value = false }} />}
    </section>
  )
}

/** Fetch an item from nearby chests; an empty count fetches all. */
function FetchForm () {
  const item = useSignal('')
  const count = useSignal('')
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const busy = snapshot.value?.inventoryAction?.busy === true
  const submit = async (event: Event) => {
    event.preventDefault()
    const name = item.value.trim()
    const amount = count.value.trim() ? Number(count.value) : null
    if (!name || (amount !== null && (!Number.isInteger(amount) || amount < 1 || amount > 2304))) { error.value = 'Item-ID und Anzahl (1–2304, leer: alle) angeben.'; return }
    pending.value = true
    error.value = null
    try { await inventoryAction('get', name, amount) } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return (
    <form class="space-y-2" onSubmit={submit} aria-label="Aus Kisten holen">
      <div class="flex gap-2">
        <input class="input input-sm flex-1 min-w-0" list="item-ids" maxLength={110} placeholder="Item-ID, z. B. torch" aria-label="Item-ID" autoComplete="off"
          value={item.value} onInput={event => { item.value = event.currentTarget.value }} />
        <datalist id="item-ids">{itemIds.value.map(id => <option key={id} value={id} />)}</datalist>
        <input type="number" class="input input-sm w-20" min={1} max={2304} placeholder="Alle" aria-label="Anzahl holen" value={count.value} onInput={event => { count.value = event.currentTarget.value }} />
        <button type="submit" class="btn btn-sm" disabled={busy || pending.value}>Holen</button>
      </div>
      {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
    </form>
  )
}

/** The "Inventar" tab: the grid like in the game, the chosen slot's actions and fetching from chests. */
export function InventoryTab () {
  useEffect(() => { void loadAtlas() }, [])
  const state = snapshot.value
  const data = inventory.value
  const action = state?.inventoryAction
  const index = selectedSlot.value
  const slot = index !== null && data ? data.slots[index] ?? null : null
  if (state?.status !== 'spawned') return <p class="p-4 text-base-content/70">Das Inventar ist sichtbar, sobald der Bot verbunden ist.</p>
  return (
    <div class="p-3 space-y-3">
      <section class="card bg-base-100 border border-base-300" aria-label="Inventar des Bots">
        <div class="card-body p-3 gap-2">
          <div class="flex items-baseline justify-between">
            <h3 class="card-title text-base">Inventar</h3>
            {state.inventorySlots && <span class="text-sm text-base-content/70">{state.inventorySlots.occupied} belegt · {state.inventorySlots.free} frei</span>}
          </div>
          {inventoryError.value && <p role="alert" class="text-sm text-error">{inventoryError.value}</p>}
          {data?.known ? <Grid /> : <p class="text-sm text-base-content/70">Warte auf Inventardaten vom Server …</p>}
        </div>
      </section>
      {slot && index !== null && <SlotActions key={`${index}:${slot.name}`} index={index} slot={slot} />}
      <section class="card bg-base-100 border border-base-300" aria-label="Aus Kisten holen">
        <div class="card-body p-4 gap-2">
          <h3 class="card-title text-base">Aus Kisten holen</h3>
          <FetchForm />
        </div>
      </section>
      {action && (action.busy || action.lastSummary) && (
        <p class={`text-sm px-1 ${action.busy ? '' : 'text-base-content/70'}`} role="status">{action.busy ? action.activity : `Zuletzt: ${action.lastSummary}`}</p>
      )}
    </div>
  )
}
