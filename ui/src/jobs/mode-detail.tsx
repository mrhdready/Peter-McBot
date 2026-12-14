import { useSignal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { message, type FarmGroup, type FarmStatus, type ModeId, type WoodType } from '../api'
import { dimensionNumber } from '../map/colors'
import { POI_ICONS, places } from '../navigation'
import { features, snapshot } from '../store'
import { MODES, activityText, modeAction, modeStatus } from './modes'

const FARM_GROUPS: [FarmGroup, string, string][] = [
  ['field', 'Feldfrüchte', 'Weizen, Karotten, Kartoffeln, Rote Bete'],
  ['blocks', 'Blockfrüchte', 'Melonen, Kürbisse – Stängel bleiben stehen'],
  ['cane', 'Zuckerrohr', 'Untersten Block erhalten'],
  ['cocoa', 'Kakao', 'Reife Schoten ernten und nachpflanzen'],
  ['berries', 'Süßbeeren', 'Reife Beeren pflücken, Strauch erhalten']
]
const WOODS: [WoodType, string, string][] = [
  ['bamboo', 'Bambus', 'Zweiten Block abbauen, Basis erhalten'],
  ['birch', 'Birke', 'Ganze Bäume fällen, mit Erde hochbauen, nachpflanzen'],
  ['spruce', 'Fichte', 'Nur 1×1-Stämme fällen, mit Erde hochbauen, einzeln nachpflanzen']
]
const DEFAULT_GROUPS: Record<FarmGroup, boolean> = { field: true, blocks: false, cane: false, cocoa: false, berries: false }
const DEFAULT_WOODS: Record<WoodType, boolean> = { bamboo: true, birch: false, spruce: false }
const HINTS: Partial<Record<ModeId, string>> = {
  farm: 'Auswahl wird gespeichert. Nach jeder Runde kehrt der Bot zum Anker zurück.',
  lumberjack: 'Erntet Bambus ab zwei Blöcken Höhe und fällt Birken und normale Fichten im Radius von 24 Blöcken, sammelt Drops und lagert die Ernte in Kisten ein. Für hohe Bäume braucht der Bot Erde im Inventar.',
  shepherd: 'Schert erwachsene Schafe mit nachgewachsener Wolle im gleichen Radius wie die Farm. Sammelt Wolle und lagert sie in erreichbaren Kisten ein. Benötigt eine Schere; ohne Ersatzschere endet der Job. Bei Platzmangel pausiert er.',
  angler: 'Angelt an einer freien Wasseroberfläche innerhalb von vier Blöcken und verwendet Ersatzangeln. Bei vollem Inventar lagert er eigene Fänge in nahe Kisten oder Fässer ein und kehrt zurück. Angeln und mitgebrachte Gegenstände bleiben erhalten. Ohne Lagerplatz wartet er 30 Sekunden. Bei Pause und Stopp wird eingeholt.',
  cook: 'Grillt vorhandene Lebensmittel an einem brennenden Lagerfeuer im Umkreis von bis zu 24 Blöcken und sammelt fertiges Essen ein.',
  collect: 'Sammelt Items im Umkreis des Ankers ein, auf Wunsch nur eine Item-ID.'
}

/** Runs one request at a time and keeps its error. */
export function useAction () {
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const run = async (work: () => Promise<unknown>, prefix = '') => {
    if (pending.peek()) return false
    pending.value = true
    error.value = null
    try { await work(); return true } catch (failure) { error.value = prefix + message(failure); return false } finally { pending.value = false }
  }
  return { pending, error, run }
}

export function Switch ({ label, hint, checked, disabled, onChange }: { label: string, hint?: string, checked: boolean, disabled?: boolean, onChange: (checked: boolean) => void }) {
  return (
    <label class="flex items-center justify-between gap-3 py-1.5 cursor-pointer">
      <span>
        <span class="block">{label}</span>
        {hint && <span class="block text-xs text-base-content/70">{hint}</span>}
      </span>
      <input type="checkbox" role="switch" class="toggle toggle-sm toggle-primary" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)} />
    </label>
  )
}

export function Card ({ title, children }: { title: string, children: ComponentChildren }) {
  return (
    <section class="card bg-base-100 border border-base-300" aria-label={title}>
      <div class="card-body p-4 gap-3">
        <h3 class="card-title text-base">{title}</h3>
        {children}
      </div>
    </section>
  )
}

/** The mode's current activity and its last round. */
export function ModeState ({ id }: { id: ModeId }) {
  const status = modeStatus(snapshot.value, id)
  return (
    <div class="space-y-1" role="status">
      <p class="font-semibold">{activityText(id, status)}</p>
      {status?.lastSummary && <p class="text-sm text-base-content/70">Zuletzt: {status.lastSummary}</p>}
    </div>
  )
}

/** Bot position or a saved place of the bot's dimension; the choice applies at start. */
function AnchorSelect ({ value, disabled, onChange }: { value: string, disabled: boolean, onChange: (value: string) => void }) {
  const list = places.value
  const pois = features.value?.places && list && list.dimension === dimensionNumber(snapshot.value?.dimension) ? list.pois : []
  return (
    <label class="block">
      <span class="text-sm font-semibold">Anker</span>
      <select class="select select-sm w-full mt-1" aria-label="Anker" value={pois.some(poi => poi.id === value) ? value : ''} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
        <option value="">Aktuelle Bot-Position</option>
        {pois.map(poi => <option key={poi.id} value={poi.id}>{POI_ICONS[poi.icon]?.icon ?? '📍'} {poi.name}</option>)}
      </select>
    </label>
  )
}

/** Farm, lumberjack, cook and collector: anchor, their settings, start and stop. */
export function ModeDetail ({ id }: { id: ModeId }) {
  const anchor = useSignal('')
  const item = useSignal('')
  const toggle = useAction()
  const settings = useAction()
  const state = snapshot.value
  const status = modeStatus(state, id)
  const enabled = status?.enabled === true
  const info = MODES[id]
  const farm = id === 'farm' || id === 'lumberjack' ? status as FarmStatus | null : null

  const start = () => toggle.run(() => modeAction(id, enabled
    ? { action: 'off' }
    : id === 'angler' ? { action: 'on' } : { action: 'on', place: anchor.value || null, ...(id === 'collect' ? { item: item.value.trim() } : {}) }))
  const saveGroups = (group: FarmGroup, checked: boolean) => settings.run(() => modeAction(id, { action: 'settings', groups: { ...DEFAULT_GROUPS, ...farm?.groups, [group]: checked } }), 'Speichern fehlgeschlagen: ')
  const saveWoods = (wood: WoodType, checked: boolean) => settings.run(() => modeAction(id, { action: 'settings', woods: { ...DEFAULT_WOODS, ...farm?.woods, [wood]: checked } }), 'Speichern fehlgeschlagen: ')
  const collector = id === 'collect' ? state?.collector : null

  return (
    <>
      <Card title={`${info.icon} ${info.name}`}>
        <ModeState id={id} />
        {HINTS[id] && <p class="text-sm text-base-content/70">{HINTS[id]}</p>}
        {id !== 'angler' && <AnchorSelect value={anchor.value} disabled={enabled || toggle.pending.value} onChange={value => { anchor.value = value }} />}
        {id === 'collect' && (
          <label class="block">
            <span class="text-sm font-semibold">Item-ID (leer: alle)</span>
            <input class="input input-sm w-full mt-1" maxLength={110} placeholder="z. B. wheat" autoComplete="off" aria-label="Item-ID"
              disabled={enabled} value={enabled ? collector?.item ?? '' : item.value} onInput={event => { item.value = event.currentTarget.value }} />
          </label>
        )}
        <button type="button" class={`btn btn-sm self-start ${enabled ? '' : 'btn-primary'}`} disabled={toggle.pending.value || (!enabled && state?.status !== 'spawned')} onClick={start}>
          {enabled ? `${info.name} beenden` : `${info.name} starten`}
        </button>
        {toggle.error.value && <p role="alert" class="text-sm text-error">{toggle.error.value}</p>}
      </Card>
      {id === 'farm' && (
        <Card title="Erntegruppen">
          <div class="divide-y divide-base-300">
            {FARM_GROUPS.map(([group, label, hint]) => (
              <Switch key={group} label={label} hint={hint} checked={farm?.groups?.[group] ?? DEFAULT_GROUPS[group]} disabled={settings.pending.value} onChange={checked => saveGroups(group, checked)} />
            ))}
          </div>
          {settings.error.value && <p role="alert" class="text-sm text-error">{settings.error.value}</p>}
        </Card>
      )}
      {id === 'lumberjack' && (
        <Card title="Holzarten">
          <div class="divide-y divide-base-300">
            {WOODS.map(([wood, label, hint]) => (
              <Switch key={wood} label={label} hint={hint} checked={farm?.woods?.[wood] ?? DEFAULT_WOODS[wood]} disabled={settings.pending.value} onChange={checked => saveWoods(wood, checked)} />
            ))}
          </div>
          {settings.error.value && <p role="alert" class="text-sm text-error">{settings.error.value}</p>}
        </Card>
      )}
    </>
  )
}
