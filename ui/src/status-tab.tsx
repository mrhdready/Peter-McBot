import { useSignal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { command, message, post, type ServerKeyChallenge, type SleepStatus, type Snapshot } from './api'
import { Confirm } from './confirm'
import { JOB_LABELS, STATUS_LABELS, STATUS_TONES } from './labels'
import { snapshot } from './store'

const number = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 })
const clock = (ms: number) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
const DIMENSIONS: Record<string, string> = { overworld: 'Oberwelt', nether: 'Nether', end: 'End', 0: 'Oberwelt', 1: 'Nether', 2: 'End' }

function Card ({ title, children }: { title: string, children: ComponentChildren }) {
  return (
    <section class="card bg-base-100 border border-base-300" aria-label={title}>
      <div class="card-body p-4 gap-3">
        <h3 class="card-title text-base">{title}</h3>
        {children}
      </div>
    </section>
  )
}

function Meter ({ label, value, max, tone, unit = '' }: { label: string, value: number | null, max: number | null, tone: string, unit?: string }) {
  const text = value === null ? 'unbekannt' : number.format(value) + (max === null ? '' : '/' + number.format(max)) + unit
  return (
    <div>
      <div class="flex justify-between text-sm"><span>{label}</span><span class="tabular-nums">{text}</span></div>
      <progress class={`progress ${tone} w-full`} value={value ?? 0} max={max || 1} aria-label={`${label}: ${text}`} />
    </div>
  )
}

function Fact ({ label, children }: { label: string, children: ComponentChildren }) {
  return <><dt class="text-base-content/70">{label}</dt><dd class="tabular-nums text-right">{children}</dd></>
}

/** The changed server key: the decision itself is the confirmation (accept saves the new pin and connects). */
function ServerKey ({ challenge }: { challenge: ServerKeyChallenge }) {
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const decide = async (accept: boolean) => {
    pending.value = true
    error.value = null
    try { await post('/api/server-key', { id: challenge.id, accept }) } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return (
    <div role="alert" class="alert alert-warning flex-col items-stretch text-sm gap-2">
      <p class="font-semibold">Der Schlüssel von {challenge.server} hat sich geändert.</p>
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt>Bisher</dt><dd class="font-mono break-all">{challenge.oldPin ?? 'Kein Pin gespeichert'}</dd>
        <dt>Neu</dt><dd class="font-mono break-all">{challenge.newPin}</dd>
      </dl>
      <p>Nur übernehmen, wenn du weißt, warum sich der Schlüssel geändert hat (z. B. neu aufgesetzter Server).</p>
      <div class="flex gap-2 justify-end">
        <button type="button" class="btn btn-sm" disabled={pending.value} onClick={() => decide(false)}>Abbrechen</button>
        <button type="button" class="btn btn-sm btn-error" disabled={pending.value} onClick={() => decide(true)}>Neuen Pin übernehmen</button>
      </div>
      {error.value && <p class="text-error">{error.value}</p>}
    </div>
  )
}

function Connection ({ state }: { state: Snapshot }) {
  const pending = useSignal(false)
  const asking = useSignal(false)
  const error = useSignal<string | null>(null)
  const connectable = state.status === 'disconnected' || state.status === 'error'
  const send = async (path: '/api/connect' | '/api/disconnect') => {
    asking.value = false
    pending.value = true
    error.value = null
    try { await command(path) } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return (
    <Card title="Verbindung">
      <div class="flex items-center justify-between gap-2">
        <span class={`badge ${STATUS_TONES[state.status]}`}>{STATUS_LABELS[state.status]}</span>
        {connectable
          ? <button type="button" class="btn btn-primary btn-sm" disabled={pending.value} onClick={() => send('/api/connect')}>Verbinden</button>
          : <button type="button" class="btn btn-sm" disabled={pending.value} onClick={() => { asking.value = true }}>Trennen</button>}
      </div>
      {state.serverKey && <ServerKey key={state.serverKey.id} challenge={state.serverKey} />}
      {state.lastError && <p class="text-sm text-error">Letzter Fehler: {state.lastError}</p>}
      {error.value && <p role="alert" class="text-sm text-error">Fehlgeschlagen: {error.value}</p>}
      {asking.value && <Confirm question="Bot vom Server trennen? Laufende Jobs werden unterbrochen." action="Trennen" onConfirm={() => send('/api/disconnect')} onCancel={() => { asking.value = false }} />}
    </Card>
  )
}

function Vitals ({ state }: { state: Snapshot }) {
  const slots = state.inventorySlots
  return (
    <Card title="Vitalwerte">
      <Meter label="Leben" value={state.health} max={state.maxHealth} tone="progress-error" />
      <Meter label="Hunger" value={state.hunger} max={state.maxHunger} tone="progress-warning" />
      <Meter label="Luft" value={state.airSupply} max={state.maxAirSupply} tone="progress-info" unit=" Ticks" />
      <Meter label="Rüstung" value={state.armor} max={20} tone="progress-neutral" />
      <dl class="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        <Fact label="Level">{state.experienceLevel === null ? 'unbekannt' : number.format(state.experienceLevel)}</Fact>
        <Fact label="Inventar">{slots ? `${slots.occupied} belegt · ${slots.free} frei` : 'unbekannt'}</Fact>
      </dl>
    </Card>
  )
}

function Job ({ state }: { state: Snapshot }) {
  const { active, command: running, suspended, holdUntil } = state.jobs
  return (
    <Card title="Job">
      {active
        ? <p><span class="badge badge-info">{JOB_LABELS[active]}</span>{running?.player && <span class="ml-2 text-sm">für {running.player}</span>}</p>
        : <p class="text-base-content/70">Kein aktiver Job.</p>}
      {suspended.map(mode => (
        <p key={mode} class="text-sm">{JOB_LABELS[mode]} pausiert {holdUntil === null ? 'während des Auftrags' : `bis ${clock(holdUntil)} Uhr`}.</p>
      ))}
    </Card>
  )
}

function World ({ state }: { state: Snapshot }) {
  const { position, environment } = state
  return (
    <Card title="Welt">
      <dl class="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        <Fact label="Position">
          {position ? [position.x, position.y, position.z].map(value => number.format(value)).join(' / ') : 'unbekannt'}
          {position && state.positionSource === 'predicted' && <span class="text-base-content/60"> (Prognose)</span>}
        </Fact>
        <Fact label="Dimension">{state.dimension === null ? 'unbekannt' : DIMENSIONS[state.dimension] ?? String(state.dimension)}</Fact>
        <Fact label="Uhrzeit">{environment.clock ? `${environment.clock} Uhr` : 'unbekannt'}</Fact>
        <Fact label="Licht">{environment.light === null ? 'unbekannt' : `≈ ${environment.light}/15`}</Fact>
      </dl>
    </Card>
  )
}

function Sleep ({ sleep }: { sleep: SleepStatus }) {
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const save = async (settings: { enabled: boolean, onlyWithPlayers: boolean }) => {
    pending.value = true
    error.value = null
    try { await post('/api/sleep', settings) } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return (
    <Card title="Schlafen">
      <label class="label justify-between cursor-pointer">
        <span class="text-base-content">Automatisch schlafen</span>
        <input type="checkbox" class="toggle toggle-primary" checked={sleep.enabled} disabled={pending.value}
          onChange={event => save({ enabled: event.currentTarget.checked, onlyWithPlayers: sleep.onlyWithPlayers })} />
      </label>
      <label class="label justify-between cursor-pointer">
        <span class="text-base-content">Nur wenn andere Spieler schlafen wollen</span>
        <input type="checkbox" class="toggle toggle-primary" checked={sleep.onlyWithPlayers} disabled={pending.value || !sleep.enabled}
          onChange={event => save({ enabled: sleep.enabled, onlyWithPlayers: event.currentTarget.checked })} />
      </label>
      <p class="text-sm" role="status">{sleep.message}{sleep.blocked && ' Neuer Arbeitsauftrag oder erneutes Einschalten gibt sie frei.'}</p>
      {error.value && <p role="alert" class="text-sm text-error">Speichern fehlgeschlagen: {error.value}</p>}
    </Card>
  )
}

export function StatusTab () {
  const state = snapshot.value
  if (!state) return <p class="p-4 text-base-content/70">Warte auf Daten vom Bot …</p>
  return (
    <div class="p-3 space-y-3">
      <Connection state={state} />
      <Vitals state={state} />
      <Job state={state} />
      <World state={state} />
      <Sleep sleep={state.sleep} />
      <details class="text-sm px-1">
        <summary class="cursor-pointer text-base-content/70">Technik</summary>
        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 mt-2">
          <Fact label="Geladene Chunks">{state.loadedChunks}</Fact>
          <Fact label="Herzschlag">{state.tick}</Fact>
        </dl>
      </details>
    </div>
  )
}
