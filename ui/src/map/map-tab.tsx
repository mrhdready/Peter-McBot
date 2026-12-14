import { selectedStorage, StoragePanel } from './storage-panel'
import { useSignal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { message, type Poi } from '../api'
import { Confirm } from '../confirm'
import { POI_ICONS, deletePlace, places, placesError, selectTarget, shownDimension, target, validCoordinate } from '../navigation'
import { features, snapshot } from '../store'
import { dimensionNumber } from './colors'
import { SearchSection } from './search-section'
import { NavigationStatus, PlaceForm, TargetCard } from './target-card'

const clock = (ms: number) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })

function Section ({ title, children }: { title: string, children: ComponentChildren }) {
  return (
    <section class="card bg-base-100 border border-base-300" aria-label={title}>
      <div class="card-body p-4 gap-3">
        <h3 class="card-title text-base">{title}</h3>
        {children}
      </div>
    </section>
  )
}

/** X/Z input for a target that is not on the visible map. */
function CoordinateForm () {
  const x = useSignal('')
  const z = useSignal('')
  const error = useSignal<string | null>(null)
  const submit = (event: Event) => {
    event.preventDefault()
    const targetX = Number(x.value)
    const targetZ = Number(z.value)
    if (!x.value.trim() || !z.value.trim() || !validCoordinate(targetX) || !validCoordinate(targetZ)) { error.value = 'Ganzzahlige X- und Z-Koordinaten eingeben.'; return }
    error.value = null
    selectTarget(targetX, targetZ)
  }
  return (
    <form class="space-y-1" onSubmit={submit} aria-label="Koordinaten">
      <div class="flex gap-2">
        <input class="input input-sm w-24" inputMode="numeric" placeholder="X" aria-label="X" value={x.value} onInput={event => { x.value = event.currentTarget.value }} />
        <input class="input input-sm w-24" inputMode="numeric" placeholder="Z" aria-label="Z" value={z.value} onInput={event => { z.value = event.currentTarget.value }} />
        <button type="submit" class="btn btn-sm">Übernehmen</button>
      </div>
      {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
    </form>
  )
}

function PlaceList () {
  const asking = useSignal<Poi | null>(null)
  const savingBot = useSignal(false)
  const error = useSignal<string | null>(null)
  const state = snapshot.value
  const list = places.value
  const live = list !== null && dimensionNumber(state?.dimension) === list.dimension
  const position = live ? state?.position : null
  const distance = (x: number, z: number) => position ? Math.round(Math.hypot(x + 0.5 - position.x, z + 0.5 - position.z)) : null
  const pois = [...(list?.pois ?? [])].sort((a, b) => (distance(a.x, a.z) ?? 0) - (distance(b.x, b.z) ?? 0) || a.name.localeCompare(b.name))
  const remove = async (poi: Poi) => {
    asking.value = null
    error.value = null
    try { await deletePlace(poi.id) } catch (failure) { error.value = 'Löschen fehlgeschlagen: ' + message(failure) }
  }
  const botPosition = state?.position
  return (
    <>
      {placesError.value && <p role="alert" class="text-sm text-error">{placesError.value}</p>}
      {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
      {savingBot.value && botPosition
        ? <PlaceForm x={Math.floor(botPosition.x)} z={Math.floor(botPosition.z)} y={botPosition.y - 1.62} onDone={() => { savingBot.value = false }} />
        : <button type="button" class="btn btn-sm self-start" disabled={!botPosition} onClick={() => { savingBot.value = true }}>Bot-Position speichern</button>}
      {!live && list && <p class="text-sm text-base-content/70">Die Karte zeigt eine andere Dimension als der Bot; Ziele sind dort nicht wählbar.</p>}
      {pois.length === 0
        ? <p class="text-sm text-base-content/70">Noch keine Orte in dieser Dimension.</p>
        : (
          <ul class="divide-y divide-base-300" aria-label="Gespeicherte Orte">
            {pois.map(poi => {
              const away = distance(poi.x, poi.z)
              return (
                <li key={poi.id} class="flex items-center gap-2 py-2">
                  <span class="flex-1 min-w-0">
                    <span class="block truncate">{POI_ICONS[poi.icon]?.icon ?? '📍'} {poi.name}</span>
                    <span class="block text-xs text-base-content/70 tabular-nums">X: {poi.x}, Z: {poi.z}{poi.y === undefined ? '' : `, Y: ${poi.y}`}{away !== null && ` · ${away} Blöcke`}</span>
                  </span>
                  <button type="button" class="btn btn-sm" disabled={!live} aria-label={`${poi.name} als Ziel wählen`} onClick={() => selectTarget(poi.x, poi.z, poi.name, poi.y)}>Ziel</button>
                  <button type="button" class="btn btn-sm btn-ghost text-error" aria-label={`${poi.name} löschen`} onClick={() => { asking.value = poi }}>Löschen</button>
                </li>
              )
            })}
          </ul>
        )}
      <h4 class="font-semibold text-sm mt-2">Zuletzt angesteuert</h4>
      {!list?.history.length
        ? <p class="text-sm text-base-content/70">Noch keine Navigationsziele in dieser Dimension.</p>
        : (
          <ul class="divide-y divide-base-300" aria-label="Zuletzt angesteuerte Ziele">
            {list.history.map(entry => (
              <li key={`${entry.x}:${entry.y}:${entry.z}:${entry.at}`} class="flex items-center gap-2 py-2">
                <span class="flex-1 text-sm tabular-nums">X: {entry.x}, Z: {entry.z}{entry.y === undefined ? '' : `, Y: ${entry.y}`} <span class="text-base-content/70">· {clock(entry.at)}</span></span>
                <button type="button" class="btn btn-sm" disabled={!live} aria-label={`X: ${entry.x}, Z: ${entry.z}${entry.y === undefined ? '' : `, Y: ${entry.y}`} als Ziel wählen`} onClick={() => selectTarget(entry.x, entry.z, null, entry.y)}>Ziel</button>
              </li>
            ))}
          </ul>
        )}
      {asking.value && <Confirm question={`Ort „${asking.value.name}“ löschen?`} action="Löschen" onConfirm={() => remove(asking.value!)} onCancel={() => { asking.value = null }} />}
    </>
  )
}

/** The "Karte" tab: target, running navigation and saved places of the shown dimension. */
export function MapTab () {
  const placesEnabled = features.value?.places === true
  return (
    <div class="p-3 space-y-3">
      {selectedStorage.value && <StoragePanel key={`${selectedStorage.value.dimension}:${selectedStorage.value.pois[0].x}:${selectedStorage.value.pois[0].z}`} />}
      <Section title="Ziel">
        {target.value
          ? <TargetCard />
          : <p class="text-sm text-base-content/70">Auf die Karte tippen oder klicken, um ein Ziel zu wählen, oder Koordinaten eingeben.</p>}
        <CoordinateForm />
        <NavigationStatus />
      </Section>
      <Section title="Umgebungssuche">
        <SearchSection />
      </Section>
      {placesEnabled && (
        <Section title={`Orte (${['Oberwelt', 'Nether', 'End'][shownDimension.value] ?? 'Dimension ' + shownDimension.value})`}>
          <PlaceList />
        </Section>
      )}
    </div>
  )
}
