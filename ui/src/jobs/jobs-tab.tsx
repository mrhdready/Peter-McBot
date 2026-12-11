import { useSignal } from '@preact/signals'
import { message, type ModeId, type Snapshot } from '../api'
import { JOB_LABELS } from '../labels'
import { snapshot } from '../store'
import { BreederDetail } from './breeder-detail'
import { ModeDetail } from './mode-detail'
import { MODES, MODE_ORDER, activityText, jobDetail, modeAction, modeStatus } from './modes'

const clock = (ms: number) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
const isMode = (job: string | null): job is ModeId => job !== null && job in MODES

/** What the bot works on right now; a running mode can be ended here. */
function ActiveJob ({ state }: { state: Snapshot }) {
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const { active, command, suspended, holdUntil } = state.jobs
  const end = async (id: ModeId) => {
    pending.value = true
    error.value = null
    try { await modeAction(id, { action: 'off' }) } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return (
    <section class="card bg-base-100 border border-base-300" aria-label="Aktiver Job">
      <div class="card-body p-4 gap-2">
        <h3 class="card-title text-base">Aktiver Job</h3>
        {active
          ? (
            <div class="flex items-start gap-3">
              <span aria-hidden="true" class="text-2xl leading-none">{isMode(active) ? MODES[active].icon : '📋'}</span>
              <div class="flex-1 min-w-0">
                <p class="font-semibold">{JOB_LABELS[active]}{command?.player && <span class="font-normal text-sm"> für {command.player}</span>}</p>
                {isMode(active) && <p class="text-sm text-base-content/70">{activityText(active, modeStatus(state, active))}</p>}
              </div>
              {isMode(active) && <button type="button" class="btn btn-sm" disabled={pending.value} onClick={() => end(active)}>Beenden</button>}
            </div>
          )
          : <p class="text-base-content/70">Kein aktiver Job.</p>}
        {suspended.map(mode => (
          <p key={mode} class="text-sm">{JOB_LABELS[mode]} pausiert {holdUntil === null ? 'während des Auftrags' : `bis ${clock(holdUntil)} Uhr`}.</p>
        ))}
        {error.value && <p role="alert" class="text-sm text-error">Beenden fehlgeschlagen: {error.value}</p>}
      </div>
    </section>
  )
}

function ModeList ({ state }: { state: Snapshot | null }) {
  return (
    <ul class="card bg-base-100 border border-base-300 divide-y divide-base-300" aria-label="Berufe">
      {MODE_ORDER.map(id => {
        const status = modeStatus(state, id)
        const paused = state?.jobs.suspended.includes(id)
        return (
          <li key={id}>
            <button type="button" class="w-full flex items-center gap-3 p-3 text-left hover:bg-base-200" aria-label={`${MODES[id].name} öffnen`} onClick={() => { jobDetail.value = id }}>
              <span aria-hidden="true" class="text-2xl leading-none">{MODES[id].icon}</span>
              <span class="flex-1 min-w-0">
                <span class="block font-semibold">{MODES[id].name}</span>
                <span class="block text-sm text-base-content/70 truncate">{status?.enabled ? status.activity : MODES[id].summary}</span>
              </span>
              <span class={`badge ${status?.enabled ? (paused ? 'badge-warning' : 'badge-success') : 'badge-ghost'}`}>{status?.enabled ? (paused ? 'Pausiert' : 'An') : 'Aus'}</span>
              <span aria-hidden="true" class="text-base-content/50">›</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** The "Jobs" tab: the active job above the list of modes, each with its own detail view. */
export function JobsTab () {
  const state = snapshot.value
  const detail = jobDetail.value
  if (detail) {
    return (
      <div class="p-3 space-y-3">
        <button type="button" class="btn btn-ghost btn-sm" onClick={() => { jobDetail.value = null }}>‹ Alle Jobs</button>
        {detail === 'breed' ? <BreederDetail /> : <ModeDetail id={detail} />}
      </div>
    )
  }
  return (
    <div class="p-3 space-y-3">
      {state ? <ActiveJob state={state} /> : <p class="text-base-content/70">Warte auf Daten vom Bot …</p>}
      <ModeList state={state} />
    </div>
  )
}
