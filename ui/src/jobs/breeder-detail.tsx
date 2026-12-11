import { useSignal } from '@preact/signals'
import { post, type AnimalStatus, type BreederPreview, type Species } from '../api'
import { snapshot } from '../store'
import { Card, ModeState, useAction } from './mode-detail'
import { modeAction } from './modes'

const ANIMALS: [Species, string, string][] = [
  ['cow', 'Kühe', 'Weizen'],
  ['chicken', 'Hühner', 'Samen oder Kannenpflanzenkapseln'],
  ['pig', 'Schweine', 'Karotten, Kartoffeln, Rote Bete'],
  ['sheep', 'Schafe', 'Weizen']
]
const MINIMUM = { min: 2, max: 10000 }

/** Footprint of the detected enclosure; the yellow dot is the anchor. */
function Footprint ({ preview }: { preview: BreederPreview }) {
  const xs = preview.columns.map(column => column[0])
  const zs = preview.columns.map(column => column[1])
  const minX = Math.min(...xs)
  const minZ = Math.min(...zs)
  const width = Math.max(...xs) - minX + 1
  const height = Math.max(...zs) - minZ + 1
  const stocks = ANIMALS.filter(([species]) => preview.animals[species].counted + preview.animals[species].protected > 0)
    .map(([species, label]) => `${preview.animals[species].counted + preview.animals[species].protected} ${label} (${preview.animals[species].counted} ungeschützt)`)
  return (
    <div class="flex gap-3 items-start">
      <svg role="img" aria-label="Grundriss des erkannten Geheges" viewBox={`-1 -1 ${width + 2} ${height + 2}`} class="w-28 h-28 shrink-0 bg-base-200 rounded-box">
        {preview.columns.map(([x, z]) => <rect key={`${x}:${z}`} x={x - minX} y={z - minZ} width={1} height={1} fill="#38804b" />)}
        <circle cx={preview.anchor.x - minX} cy={preview.anchor.z - minZ} r={0.3} fill="#fbbf24" />
      </svg>
      <p class="text-sm">X {minX} bis {minX + width - 1}, Z {minZ} bis {minZ + height - 1} · {stocks.length ? stocks.join(', ') : 'keine Tiere'}. Gelb: Anker.</p>
    </div>
  )
}

/** One line per animal: switch with name and food, minimum stock, current count. */
function AnimalRow ({ species, label, food, animal, disabled, onSave }: {
  species: Species, label: string, food: string, animal: AnimalStatus | undefined, disabled: boolean, onSave: (species: Species, change: Partial<AnimalStatus>) => void
}) {
  const draft = useSignal<string | null>(null)
  const commit = () => {
    if (draft.value === null) return
    const minimum = Number(draft.value)
    draft.value = null
    if (Number.isInteger(minimum) && minimum >= MINIMUM.min && minimum <= MINIMUM.max && minimum !== animal?.minimum) onSave(species, { minimum })
  }
  return (
    <li class="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 py-2">
      <input type="checkbox" role="switch" class="toggle toggle-sm toggle-primary" aria-label={label} checked={animal?.enabled ?? false} disabled={disabled}
        onChange={event => onSave(species, { enabled: event.currentTarget.checked })} />
      <span class="min-w-0">
        <span class="block">{label}{animal && <span class="text-sm text-base-content/70 tabular-nums"> · {animal.counted}{animal.babies ? ` (${animal.babies} jung)` : ''}{animal.protected ? `, ${animal.protected} geschützt` : ''}</span>}</span>
        <span class="block text-xs text-base-content/60 truncate">Futter: {food}</span>
      </span>
      <input type="number" class="input input-sm w-20" min={MINIMUM.min} max={MINIMUM.max} step={1} aria-label={`Mindestbestand ${label}`} title="Mindestbestand" disabled={disabled}
        value={draft.value ?? String(animal?.minimum ?? 4)} onInput={event => { draft.value = event.currentTarget.value }} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter') commit() }} />
    </li>
  )
}

export function BreederDetail () {
  const preview = useSignal<BreederPreview | null>(null)
  const notice = useSignal<string | null>(null)
  const action = useAction()
  const state = snapshot.value
  const breeder = state?.breeder
  const enabled = breeder?.enabled === true
  const spawned = state?.status === 'spawned'

  const inspect = async () => {
    preview.value = null
    notice.value = 'Prüft Gehege und mögliche Ausgänge …'
    const ok = await action.run(async () => { preview.value = (await post<{ preview: BreederPreview }>('/api/breeder', { action: 'inspect' })).preview })
    notice.value = ok ? 'Gehege erkannt. Grundriss prüfen und bestätigen.' : null
  }
  const confirm = async () => {
    const id = preview.value?.id
    if (!id) return
    const ok = await action.run(() => modeAction('breed', { action: 'confirm', id }))
    preview.value = null
    notice.value = ok ? 'Gehege gespeichert.' : null
  }
  // All animals are always sent together, like the old panel.
  const save = (species: Species, change: Partial<AnimalStatus>) => {
    if (!breeder) return
    const animals = Object.fromEntries(ANIMALS.map(([key]) => {
      const animal = { enabled: breeder.animals[key].enabled, minimum: breeder.animals[key].minimum, ...(key === species ? change : {}) }
      return [key, { enabled: animal.enabled, minimum: animal.minimum }]
    }))
    notice.value = null
    void action.run(() => modeAction('breed', { action: 'settings', animals }), 'Speichern fehlgeschlagen: ')
  }
  const canStart = spawned && breeder?.anchor && Object.values(breeder.animals).some(animal => animal.enabled)
  const toggle = () => { notice.value = null; void action.run(() => modeAction('breed', { action: enabled ? 'off' : 'on' })) }
  const anchor = breeder?.anchor

  return (
    <>
      <Card title="🐄 Züchter">
        <ModeState id="breed" />
        <p class="text-sm text-base-content/70">
          {anchor ? `Gehege bei ${Math.floor(anchor.x)} / ${Math.floor(anchor.y)} / ${Math.floor(anchor.z)}.` : 'Noch kein Gehege. Bot ins Gehege stellen und übernehmen; Zäune, Wände und geschlossene Tore bilden die Grenze.'}
        </p>
        {preview.value && <Footprint preview={preview.value} />}
        <div class="flex flex-wrap gap-2">
          <button type="button" class={`btn btn-sm ${enabled ? '' : 'btn-primary'}`} disabled={action.pending.value || (!enabled && !canStart)} onClick={toggle}>
            {enabled ? 'Züchter beenden' : 'Züchter starten'}
          </button>
          {preview.value
            ? <button type="button" class="btn btn-sm btn-success" disabled={action.pending.value} onClick={confirm}>Dieses Gehege bestätigen</button>
            : <button type="button" class="btn btn-sm" disabled={action.pending.value || enabled || !spawned} onClick={inspect} aria-label="Aktuelles Gehege übernehmen">{anchor ? 'Gehege neu übernehmen' : 'Gehege übernehmen'}</button>}
        </div>
        {notice.value && <p class="text-sm" role="status">{notice.value}</p>}
        {action.error.value && <p role="alert" class="text-sm text-error">{action.error.value}</p>}
      </Card>
      <Card title="Tiere">
        <div class="flex justify-end text-xs text-base-content/60 -mb-2">Mindestbestand</div>
        <ul class="divide-y divide-base-300">
          {ANIMALS.map(([species, label, food]) => (
            <AnimalRow key={species} species={species} label={label} food={food} animal={breeder?.animals[species]} disabled={action.pending.value || !breeder} onSave={save} />
          ))}
        </ul>
        <details class="text-xs text-base-content/70">
          <summary class="cursor-pointer">Regeln</summary>
          <p class="mt-1">Wenn möglich zuerst züchten, dann erwachsenen Überschuss schlachten – auch ohne Futter. Jungtiere zählen je Tierart mit. Benannte und angebundene Tiere dürfen züchten, werden aber weder mitgezählt noch getötet. Futter und Drops nutzen erreichbare Gehegetruhen. Fleisch, Leder, Federn, Eier und alle Wollfarben werden gesammelt. Kein Scheren oder Eierausbrüten. Schwert bevorzugt, sonst leere Hand. Hühnerfutter: Weizen-, Rote-Bete-, Melonen-, Kürbis- oder Fackelliliensamen und Kannenpflanzenkapseln.</p>
        </details>
      </Card>
    </>
  )
}
