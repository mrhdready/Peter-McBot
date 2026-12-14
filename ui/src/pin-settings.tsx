import { useSignal } from '@preact/signals'
import { access, setAccessToken } from './access'
import { message, post } from './api'

export function PinInput ({ label, value, change }: { label: string; value: string; change: (value: string) => void }) {
  return <label class="form-control flex flex-col gap-1 text-sm">
    {label}
    <input class="input input-bordered w-full" type="password" inputMode="numeric" pattern="[0-9]{6}" minLength={6} maxLength={6}
      required autoComplete="off" value={value} onInput={event => change(event.currentTarget.value)} />
  </label>
}

/** Global settings live with the other administration cards in “Mehr”. */
export function PinSettings () {
  const pin = useSignal('')
  const confirmation = useSignal('')
  const pending = useSignal(false)
  const error = useSignal('')
  const enabled = access.value?.enabled === true
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    pending.value = true
    error.value = ''
    try {
      await post(enabled ? '/api/lock/disable' : '/api/lock/enable', { pin: pin.value, ...(!enabled ? { confirmation: confirmation.value } : {}) })
      pin.value = ''; confirmation.value = ''
      setAccessToken(null)
      access.value = { enabled: !enabled, authorized: enabled, error: null }
    } catch (failure) { error.value = message(failure) } finally { pending.value = false }
  }
  return <section class="card bg-base-100 border border-base-300" aria-label="WebUI-Sperre">
    <form class="card-body p-4 gap-3" onSubmit={submit}>
      <h3 class="card-title text-base">WebUI-Sperre</h3>
      <p class="text-sm">{enabled ? 'Sperre aktiv. Diese Seite bleibt bis zum Neuladen entsperrt.' : 'Sechsstellige PIN schützt die gesamte WebUI. Gesperrt bleibt nur die Karte sichtbar.'}</p>
      <PinInput label={enabled ? 'Aktuelle PIN' : 'Neue PIN'} value={pin.value} change={value => { pin.value = value }} />
      {!enabled && <PinInput label="PIN wiederholen" value={confirmation.value} change={value => { confirmation.value = value }} />}
      {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
      <button type="submit" class={`btn ${enabled ? 'btn-outline' : 'btn-primary'}`} disabled={pending.value}>
        {pending.value ? 'Wird gespeichert …' : enabled ? 'Sperre deaktivieren' : 'Sperre aktivieren'}
      </button>
    </form>
  </section>
}

