import { useSignal } from '@preact/signals'
import { message, type PoiIcon } from '../api'
import { NAVIGATION_LABELS, POI_ICONS, clearTarget, navigating, previewHeight, previewStatus, savePlace, startNavigation, target } from '../navigation'
import { dimensionNumber } from './colors'
import { features, snapshot } from '../store'

const number = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 })

/** Name and icon for a new place at (x, z); y is the feet height when known. */
export function PlaceForm ({ x, z, y, onDone }: { x: number, z: number, y?: number, onDone: () => void }) {
  const name = useSignal('')
  const icon = useSignal<PoiIcon>('star')
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const save = async (event: Event) => {
    event.preventDefault()
    const dimension = dimensionNumber(snapshot.peek()?.dimension)
    if (!name.value.trim()) { error.value = 'Zuerst einen Namen eingeben.'; return }
    if (dimension === null) { error.value = 'Dimension unbekannt; erst verbinden.'; return }
    pending.value = true
    error.value = null
    try {
      await savePlace({ name: name.value.trim(), icon: icon.value, x, z, ...(y === undefined ? {} : { y }), dimension })
      onDone()
    } catch (failure) { error.value = 'Speichern fehlgeschlagen: ' + message(failure) } finally { pending.value = false }
  }
  return (
    <form class="space-y-2" onSubmit={save} aria-label="Ort speichern">
      <div class="flex gap-2">
        <input class="input input-sm flex-1 min-w-0" maxLength={40} placeholder="Name, z. B. Basis" aria-label="Name" value={name.value} onInput={event => { name.value = event.currentTarget.value }} />
        <select class="select select-sm w-auto" aria-label="Symbol" value={icon.value} onChange={event => { icon.value = event.currentTarget.value as PoiIcon }}>
          {(Object.keys(POI_ICONS) as PoiIcon[]).map(key => <option key={key} value={key}>{POI_ICONS[key].icon} {POI_ICONS[key].label}</option>)}
        </select>
      </div>
      <p class="text-xs text-base-content/70">X: {x}, Z: {z}{y === undefined ? '' : `, Y: ${number.format(y)}`}</p>
      {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
      <div class="flex gap-2">
        <button type="submit" class="btn btn-primary btn-sm" disabled={pending.value}>Speichern</button>
        <button type="button" class="btn btn-ghost btn-sm" onClick={onDone}>Abbrechen</button>
      </div>
    </form>
  )
}

/** The running navigation, if any. */
export function NavigationStatus () {
  const navigation = snapshot.value?.navigation
  if (!navigation || navigation.status === 'idle') return null
  return (
    <p class="text-sm" role="status">
      <span class="font-semibold">{NAVIGATION_LABELS[navigation.status]}</span>
      {navigation.target && ` – X: ${navigation.target.x}, Z: ${navigation.target.z}${navigation.target.y === undefined ? '' : `, Y: ${number.format(navigation.target.y)}`}`}
      {navigation.remaining !== undefined && navigation.status !== 'arrived' && `, ${navigation.remaining} Wegpunkte übrig`}
      {navigation.message && `. ${navigation.message}`}
    </p>
  )
}

/** The chosen target: distance, preview, "Los" and "Als Ort speichern". */
export function TargetCard () {
  const saving = useSignal(false)
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const chosen = target.value
  const state = snapshot.value
  if (!chosen) return null
  const position = state?.position
  const distance = position ? Math.round(Math.hypot(chosen.x + 0.5 - position.x, chosen.z + 0.5 - position.z)) : null
  const go = async () => {
    pending.value = true
    error.value = null
    try { await startNavigation() } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return (
    <div class="space-y-2" aria-label="Ziel">
      <div class="flex items-start justify-between gap-2">
        <div>
          <h3 class="font-semibold">{chosen.label ? `📍 ${chosen.label}` : '📌 Ziel'}</h3>
          <p class="text-sm tabular-nums">X: {chosen.x}, Z: {chosen.z}{chosen.y === undefined ? '' : `, Y: ${number.format(chosen.y)}`}{distance !== null && ` · ${distance} Blöcke entfernt`}</p>
        </div>
        <button type="button" class="btn btn-ghost btn-sm btn-square" aria-label="Ziel verwerfen" onClick={clearTarget}>✕</button>
      </div>
      {previewStatus.value && <p class="text-sm text-base-content/70">{previewStatus.value}</p>}
      {error.value && <p role="alert" class="text-sm text-error">Fehlgeschlagen: {error.value}</p>}
      {saving.value
        ? <PlaceForm x={chosen.x} z={chosen.z} y={chosen.y ?? previewHeight(chosen.x, chosen.z)} onDone={() => { saving.value = false }} />
        : (
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn btn-primary btn-sm" disabled={state?.status !== 'spawned' || navigating(state) || pending.value} onClick={go}>
              {chosen.label ? 'Hierhin gehen' : 'Los'}
            </button>
            {features.value?.places && <button type="button" class="btn btn-sm" onClick={() => { saving.value = true }}>Als Ort speichern</button>}
          </div>
        )}
    </div>
  )
}
