import { useSignal, type ReadonlySignal } from '@preact/signals'
import { command, message } from './api'
import { JOB_LABELS, STATUS_LABELS, STATUS_TONES } from './labels'
import { activeJob, botStatus, health, hunger, maxHealth, maxHunger, spawned, stream } from './store'

const number = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 })

function Vital ({ icon, label, value, max }: { icon: string, label: string, value: ReadonlySignal<number | null>, max: ReadonlySignal<number | null> }) {
  if (value.value === null) return null
  return (
    <span class="text-sm tabular-nums whitespace-nowrap" title={label} aria-label={label}>
      <span aria-hidden="true">{icon}</span> {number.format(value.value)}{max.value === null ? '' : '/' + number.format(max.value)}
    </span>
  )
}

/** Always visible: connection, vitals, active job and the stop button. */
export function StatusBar () {
  const pending = useSignal(false)
  const error = useSignal<string | null>(null)
  const status = botStatus.value
  const online = stream.value === 'open' && status !== null
  const job = activeJob.value

  const stop = async () => {
    pending.value = true
    error.value = null
    try { await command('/api/stop_navigation') } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }

  return (
    <>
      <header class="flex items-center gap-2 px-3 py-2 min-h-14 shrink-0 bg-base-100 border-b border-base-300">
        <div class="flex items-center gap-x-3 gap-y-1 min-w-0 flex-1 flex-wrap">
          <span class="font-semibold hidden sm:inline">Peter-McBot</span>
          <span class={`badge ${online ? STATUS_TONES[status] : 'badge-ghost'}`}>{online ? STATUS_LABELS[status] : stream.value === 'closed' ? 'Bot nicht erreichbar' : 'Verbindet …'}</span>
          {online && <Vital icon="❤️" label="Leben" value={health} max={maxHealth} />}
          {online && <Vital icon="🍗" label="Hunger" value={hunger} max={maxHunger} />}
          {online && job && <span class="badge badge-info badge-outline">{JOB_LABELS[job]}</span>}
        </div>
        <button type="button" class="btn btn-error btn-sm" disabled={!online || !spawned.value || pending.value} onClick={stop}>Stopp</button>
      </header>
      {error.value && (
        <div role="alert" class="alert alert-error rounded-none py-1 text-sm">
          <span>Stopp fehlgeschlagen: {error.value}</span>
          <button type="button" class="btn btn-ghost btn-xs" onClick={() => { error.value = null }}>Schließen</button>
        </div>
      )}
    </>
  )
}
