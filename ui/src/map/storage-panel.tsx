import { authFetch as fetch } from '../access'
import { useSignal } from '@preact/signals'
import { useEffect } from 'preact/hooks'
import { command, message, post, type SlotView } from '../api'
import { InventorySlot } from '../inventory/inventory-slot'
import { inventory, loadAtlas } from '../inventory/inventory-store'
import { shortName } from '../inventory/item-icon'
import { features, snapshot } from '../store'
import { storageCapacity } from '../../../src/storage-items'
import { dimensionNumber } from './colors'
import { selectedStorage } from '../navigation'
export { selectedStorage } from '../navigation'

type Point = { x: number; y: number; z: number }
interface Record {
  blocks: Point[]; kind: string; slots: (SlotView | null)[] | null; observedAt: number | null; invalid: boolean
  lastAttempt: { at: number; error: string | null } | null
}
interface Entry { position: Point; kind: string; supported: boolean; record: Record | null }
interface Contents { dimension: number; x: number; z: number; entries: Entry[]; stackSizes: { [name: string]: number }; error: string | null }
const kindLabel = (kind: string, size?: number) => kind === 'ender_chest' ? 'Endertruhe' : kind === 'barrel' ? 'Fass'
  : size === 54 ? 'Doppeltruhe' : kind === 'trapped_chest' ? 'Redstone-Truhe' : kind.includes('copper') ? 'Kupfertruhe' : 'Truhe'
const time = (at: number) => new Date(at).toLocaleString('de-DE')

/** Archived chest slots in the map sidebar; inspecting or fetching remains an explicit bot job. */
export function StoragePanel () {
  const selection = selectedStorage.value!
  const origin = selection.pois[0]
  const data = useSignal<Contents | null>(null)
  const selectedY = useSignal(origin.y)
  const selectedSlot = useSignal<number | null>(null)
  const amount = useSignal(1)
  const error = useSignal<string | null>(null)
  const pending = useSignal(false)
  const refresh = useSignal(0)
  const state = snapshot.value
  const revision = state?.storageRevision
  const worldRevision = state?.worldRevision
  const inspection = state?.inspection
  const busy = inspection?.busy === true

  useEffect(() => {
    const abort = new AbortController()
    void loadAtlas()
    void (async () => {
      try {
        const response = await fetch(`/api/storage?dimension=${selection.dimension}&x=${origin.x}&z=${origin.z}`, { signal: abort.signal })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error)
        if (abort.signal.aborted) return
        data.value = result; error.value = null
      } catch (failure) { if (!abort.signal.aborted) error.value = message(failure) }
    })()
    return () => abort.abort()
  }, [selection.dimension, origin.x, origin.z, revision, worldRevision, busy, refresh.value])

  const entries = data.value?.entries ?? selection.pois.map(p => ({ position: p, kind: p.block?.replace(/^minecraft:/, '') ?? 'storage',
    supported: p.block !== 'minecraft:ender_chest', record: null }))
  const entry = entries.find(e => e.position.y === selectedY.value) ?? entries[0]
  const record = entry?.record
  const slots = record?.slots
  const slot = selectedSlot.value === null ? null : slots?.[selectedSlot.value]
  const canRun = features.value?.storage !== false && state?.status === 'spawned' && dimensionNumber(state.dimension) === selection.dimension && !busy && !state?.inventoryAction?.busy && !pending.value
  const own = inventory.value
  const maxStack = slot ? data.value?.stackSizes?.[slot.name] : undefined
  const capacity = slot && own?.known && maxStack !== undefined ? storageCapacity(own.slots, slot, maxStack) : null
  const validAmount = !!slot && Number.isInteger(amount.value) && amount.value >= 1 && amount.value <= slot.count
  const enoughSpace = capacity === null || capacity >= amount.value
  const fetchSlot = async () => {
    if (!entry || !slot || selectedSlot.value === null || !canRun || !validAmount || !enoughSpace || record?.invalid) return
    pending.value = true; error.value = null
    try {
      const { name, customName, details } = slot
      await post('/api/storage/fetch', { dimension: selection.dimension, position: entry.position, slot: selectedSlot.value,
        count: amount.value, expected: { name, ...(customName === undefined ? {} : { customName }), ...(details === undefined ? {} : { details }) } })
      refresh.value++
    } catch (failure) { error.value = message(failure) }
    finally { pending.value = false }
  }
  const inspect = async (positions: Point[]) => {
    pending.value = true; error.value = null
    try { await post('/api/storage/inspect', { dimension: selection.dimension, positions: positions.map(({ x, y, z }) => ({ x, y, z })) }); refresh.value++ }
    catch (failure) { error.value = message(failure) }
    finally { pending.value = false }
  }
  const stop = async () => {
    try { await command('/api/stop_navigation') } catch (failure) { error.value = message(failure) }
  }
  return (
    <section class="card bg-base-100 border border-base-300" aria-label="Lagerinhalt">
      <div class="card-body p-3 gap-3">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h3 class="card-title text-base">Lager</h3>
            <p class="text-xs tabular-nums text-base-content/70">X: {origin.x}, Z: {origin.z} · {['Oberwelt', 'Nether', 'End'][selection.dimension]}</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm btn-square" aria-label="Lageransicht schließen" onClick={() => { selectedStorage.value = null }}>✕</button>
        </div>
        {entries.length > 1 && <label class="text-sm">Lager auswählen
          <select class="select select-sm w-full mt-1" aria-label="Lagerhöhe" value={entry?.position.y} onChange={event => {
            selectedY.value = Number(event.currentTarget.value); selectedSlot.value = null
          }}>
            {entries.map(e => <option key={e.position.y} value={e.position.y}>{kindLabel(e.kind, e.record?.slots?.length)} · Y: {e.position.y}</option>)}
          </select>
        </label>}
        {entry && <>
          <h4 class="font-semibold text-sm">{kindLabel(entry.kind, slots?.length)} · Y: {entry.position.y}</h4>
          {record?.blocks.length === 2 && <p class="text-xs text-base-content/70">Gemeinsamer Inhalt beider Truhenhälften.</p>}
          <p class="text-sm text-base-content/70">{record?.observedAt != null ? `Zuletzt gesehen: ${time(record.observedAt)}` : 'Inhalt unbekannt – noch nie inspiziert.'}</p>
          {record?.invalid && <p class="text-sm text-warning">Stand ungültig: Lager wurde entfernt oder verändert. Erneut inspizieren.</p>}
          {record?.lastAttempt?.error && <p class="text-sm text-error">Letzter Versuch fehlgeschlagen ({time(record.lastAttempt.at)}): {record.lastAttempt.error}</p>}
          {slots && <>
            {slots.every(s => s === null) && <p class="text-sm">Bei der letzten Beobachtung leer.</p>}
            <div class={`grid grid-cols-9 gap-1 ${record?.invalid ? 'opacity-50' : ''}`} role="group" aria-label="Lagerinventar">
              {slots.map((slot, index) => <InventorySlot key={index} index={index} slot={slot} chosen={selectedSlot.value === index}
                onSelect={() => { selectedSlot.value = selectedSlot.value === index ? null : index; amount.value = slot?.count ?? 1 }} />)}
            </div>
            {slot && <div class="text-sm" aria-label="Lageritem">
              <p class="font-semibold">{slot.customName ?? shortName(slot.name)} ×{slot.count}</p>
              {slot.customName && <p>{shortName(slot.name)}</p>}
              {slot.maxDurability && <p>Haltbarkeit {slot.maxDurability - (slot.damage ?? 0)}/{slot.maxDurability}</p>}
              {slot.details?.map((line, i) => <p key={i}>{line}</p>)}
              <div class="flex items-end gap-2 mt-2">
                <label class="form-control">Menge
                  <input type="number" class="input input-sm w-24" aria-label="Menge holen" min={1} max={slot.count} step={1}
                    value={amount.value} onInput={event => { amount.value = Number(event.currentTarget.value) }} />
                </label>
                <button type="button" class="btn btn-primary btn-sm" disabled={!canRun || !entry.supported || record?.invalid || !validAmount || !enoughSpace}
                  onClick={fetchSlot}>Holen</button>
              </div>
              {!enoughSpace && <p class="text-warning" role="status">Nicht genug Platz im Bot-Inventar.</p>}
              <p class="text-xs text-base-content/70 mt-1">Der Bot prüft den Platz vor dem Start und an der Truhe. Danach kehrt er mit den Items zurück.</p>
            </div>}
          </>}
          {entry.kind === 'ender_chest' && <p class="text-sm text-base-content/70">Persönlicher Inhalt des Bots; Endertruhen werden nicht inspiziert.</p>}
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn btn-primary btn-sm" disabled={!canRun || !entry.supported} onClick={() => inspect([entry.position])}>Inspizieren</button>
            {entries.length > 1 && <button type="button" class="btn btn-sm" disabled={!canRun || !entries.some(e => e.supported)} onClick={() => inspect(entries.filter(e => e.supported).map(e => e.position))}>Alle inspizieren</button>}
            {busy && <button type="button" class="btn btn-sm btn-error btn-outline" onClick={stop}>Abbrechen</button>}
          </div>
        </>}
        {!data.value && !error.value && <p class="text-sm">Lagerinhalt lädt …</p>}
        {(error.value || data.value?.error) && <p role="alert" class="text-sm text-error">{error.value ?? data.value?.error}</p>}
        {inspection && (busy || inspection.result) && <div role="status" class="text-sm">
          <p>{busy ? inspection.activity : inspection.result?.message}</p>
          {!busy && inspection.result?.data?.entries?.filter(e => e.result.status !== 'done').map(e =>
            <p key={`${e.position.x}:${e.position.y}:${e.position.z}`} class="text-error">X: {e.position.x}, Y: {e.position.y}, Z: {e.position.z}: {e.result.message}</p>)}
        </div>}
      </div>
    </section>
  )
}
