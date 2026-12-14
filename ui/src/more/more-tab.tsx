import { PinSettings } from '../pin-settings'
import { authFetch as fetch, accessUrl } from '../access'
import { useSignal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import { command, message, post, type BotStatus, type ChatLine, type Snapshot } from '../api'
import { Confirm } from '../confirm'
import { playerAnimal } from '../map/colors'
import { features, snapshot } from '../store'

const SKIN_MAX_BYTES = 49152
const time = (ms: number) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })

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

/** The last 100 chat lines from `GET /api/chat`, reloaded when the snapshot's `chatRevision` changes; read-only. */
function Chat ({ revision }: { revision: number | undefined }) {
  const lines = useSignal<ChatLine[] | null>(null)
  const error = useSignal<string | null>(null)
  const log = useRef<HTMLOListElement>(null)
  const atEnd = useRef(true)
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/chat', { signal: controller.signal })
      .then(async response => {
        const data = await response.json()
        if (!response.ok) throw new Error(data.error)
        lines.value = data.lines
        error.value = null
      })
      .catch(failure => { if (!controller.signal.aborted) error.value = 'Chat konnte nicht geladen werden: ' + message(failure) })
    return () => controller.abort()
  }, [revision])
  // Stay at the newest line unless the user scrolled up to read.
  useLayoutEffect(() => {
    const element = log.current
    if (element && atEnd.current) element.scrollTop = element.scrollHeight
  }, [lines.value])
  const list = lines.value
  return (
    <Card title="Chat">
      {error.value && <p role="alert" class="text-sm text-error">{error.value}</p>}
      {list && list.length === 0 && <p class="text-sm text-base-content/70">Noch keine Chatzeilen seit dem Start.</p>}
      {list && list.length > 0 && (
        <ol ref={log} aria-label="Chatverlauf" class="max-h-80 overflow-y-auto space-y-1 text-sm"
          onScroll={event => { const element = event.currentTarget; atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8 }}>
          {list.map((line, index) => line.kind === 'event'
            ? <li key={index} class="text-base-content/60">{time(line.at)} · {line.text}</li>
            : (
              <li key={index} class={line.kind === 'whisper' ? 'italic' : ''}>
                <span class="text-base-content/60 tabular-nums">{time(line.at)} </span>
                <span class="font-semibold">{line.kind === 'bot' ? '🤖' : playerAnimal(line.name)} {line.name}{line.kind === 'whisper' ? ' flüstert' : ''}: </span>
                <span class="break-words">{line.text}</span>
              </li>
            ))}
        </ol>
      )}
      <p class="text-xs text-base-content/60">Nur lesen. Der Verlauf liegt im Speicher und ist nach einem Neustart des Bots leer.</p>
    </Card>
  )
}

/** Everyone on the server, nearest first; players outside the entity range last. */
export function sortedRoster (state: Snapshot) {
  const bot = state.position
  const entries = (state.roster ?? []).map(player => ({
    name: player.name,
    distance: player.position && bot ? Math.hypot(player.position.x - bot.x, player.position.z - bot.z) : null
  }))
  return entries.sort((a, b) => Number(a.distance === null) - Number(b.distance === null) || (a.distance ?? 0) - (b.distance ?? 0) ||
    a.name.localeCompare(b.name, 'de', { sensitivity: 'base' }))
}

function Players ({ state }: { state: Snapshot }) {
  const entries = sortedRoster(state)
  return (
    <Card title={`Spieler (${entries.length})`}>
      {entries.length === 0
        ? <p class="text-sm text-base-content/70">{state.status === 'spawned' ? 'Keine anderen Spieler online.' : 'Nicht verbunden.'}</p>
        : (
          <ul aria-label="Spielerliste" class="text-sm space-y-1">
            {entries.map(player => (
              <li key={player.name} class={`flex justify-between gap-2 ${player.distance === null ? 'text-base-content/60' : ''}`}>
                <span>{playerAnimal(player.name)} {player.name || 'Spieler'}</span>
                <span class="tabular-nums">{player.distance === null ? 'nicht in Reichweite' : `${Math.round(player.distance)} Blöcke`}</span>
              </li>
            ))}
          </ul>
        )}
    </Card>
  )
}

// The skin goes to the server at login only, so a saved skin that differs from the connection's needs a reconnect.
const connected = (status: BotStatus) => ['connecting', 'spawned', 'reconnecting', 'dead'].includes(status)

function Skin ({ state }: { state: Snapshot }) {
  const file = useSignal<File | null>(null)
  const model = useSignal<'classic' | 'slim'>('classic')
  const pending = useSignal(false)
  const asking = useSignal(false)
  const feedback = useSignal<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const skin = state.skin
  if (!skin) return null
  const online = connected(state.status)
  const changed = online && skin.saved !== skin.active
  const label = skin.saved ? `Eigener Skin (${skin.model === 'slim' ? 'Slim' : 'Classic'})` : 'Standard-Skin'
  const run = async (work: () => Promise<unknown>, done: string) => {
    pending.value = true
    feedback.value = null
    try { await work(); feedback.value = done } catch (failure) { feedback.value = 'Fehlgeschlagen: ' + message(failure) } finally { pending.value = false }
  }
  const upload = () => {
    const chosen = file.value
    if (!chosen) return
    if (chosen.size > SKIN_MAX_BYTES) { feedback.value = 'Die Datei ist größer als 48 KB.'; return }
    void run(async () => {
      const bytes = new Uint8Array(await chosen.arrayBuffer())
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      await post('/api/skin', { png: btoa(binary), model: model.value })
      file.value = null
      if (input.current) input.current.value = ''
    }, 'Skin gespeichert.' + (online ? ' Er gilt ab der nächsten Verbindung.' : ''))
  }
  return (
    <Card title="Skin">
      <div class="flex items-center gap-3">
        {skin.saved && <img src={accessUrl(`/api/skin?h=${skin.saved}`)} alt="Gespeicherter Skin" class="size-16 [image-rendering:pixelated] rounded bg-base-300" />}
        <p class="text-sm">
          {skin.error
            ? `Skin-Datei fehlerhaft: ${skin.error}. Der Bot verbindet mit dem Standard-Skin.`
            : label + (changed ? ' gespeichert – beim nächsten Verbinden aktiv.' : online ? ' aktiv.' : ' wird beim Verbinden verwendet.')}
        </p>
      </div>
      {changed && <button type="button" class="btn btn-sm btn-primary self-start" disabled={pending.value}
        onClick={() => run(async () => { await command('/api/disconnect'); await command('/api/connect') }, 'Verbindet mit dem neuen Skin neu …')}>Jetzt neu verbinden</button>}
      <div class="flex flex-wrap items-center gap-2">
        <input ref={input} type="file" accept="image/png" aria-label="Skin-Datei (PNG, 64×64 oder 64×32)" class="file-input file-input-sm flex-1 min-w-0"
          onChange={event => { file.value = event.currentTarget.files?.[0] ?? null }} />
        <select class="select select-sm w-28" aria-label="Modell" value={model.value} onChange={event => { model.value = event.currentTarget.value as 'classic' | 'slim' }}>
          <option value="classic">Classic</option>
          <option value="slim">Slim</option>
        </select>
      </div>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="btn btn-sm" disabled={pending.value || !file.value} onClick={upload}>Hochladen</button>
        <button type="button" class="btn btn-sm btn-error btn-outline" disabled={pending.value || (!skin.saved && !skin.error)} onClick={() => { asking.value = true }}>Standard-Skin</button>
      </div>
      {feedback.value && <p role="status" class="text-sm">{feedback.value}</p>}
      {asking.value && <Confirm question="Eigenen Skin löschen und zum Standard-Skin zurückkehren?" action="Löschen"
        onConfirm={() => { asking.value = false; void run(() => command('/api/skin/delete'), 'Standard-Skin wiederhergestellt.' + (online ? ' Er gilt ab der nächsten Verbindung.' : '')) }}
        onCancel={() => { asking.value = false }} />}
    </Card>
  )
}

function HelpTopic ({ title, children }: { title: string, children: ComponentChildren }) {
  return (
    <details class="collapse collapse-arrow bg-base-200">
      <summary class="collapse-title text-sm font-semibold py-2 min-h-0">{title}</summary>
      <div class="collapse-content text-sm space-y-2">{children}</div>
    </details>
  )
}

function Help () {
  return (
    <Card title="Hilfe">
      <div class="space-y-2">
        <HelpTopic title="Karte und Ziel">
          <p>Nord (−Z) oben. Ziehen verschiebt, Mausrad, Zwei-Finger-Geste oder +/− zoomen, 🎯 folgt wieder dem Bot. Ein Tipp auf die Karte wählt ein Ziel; erst „Los“ bewegt den Bot.</p>
          <p>Vernebelte Flächen sind ältere Beobachtungen. Navigation, Vorschau und Blocksuche nutzen nur aktuelle Weltdaten. Die gestrichelte Linie ist die Vorschau, die durchgezogene der verbleibende Weg.</p>
          <p>Im Ebenen-Menü gibt es die Navigationsansicht (begehbar, Wasser, Gefahr, begangene Trasse) und die 3D-Ansicht der geladenen Chunks.</p>
        </HelpTopic>
        <HelpTopic title="Jobs">
          <p>Es läuft immer nur ein Beruf. Chat-Aufträge und Inventaraktionen pausieren ihn, nach 30 Sekunden Ruhe geht er weiter. Eine Navigation aus der Oberfläche und „Stopp“ beenden ihn.</p>
        </HelpTopic>
        <HelpTopic title="Inventar">
          <p>Ein Tipp auf einen Slot zeigt ihn mit Haltbarkeit. „In Kiste weglegen“ und „Holen“ nutzen nahe Kisten im geladenen Bereich, „Abwerfen“ wirft in Blickrichtung. Bereits bewegte Items bleiben bei einem Abbruch bewegt.</p>
        </HelpTopic>
        <HelpTopic title="Chat-Befehle">
          <p>Befehle beginnen mit dem Namen des Bots, etwa „Peter come“, „Peter go Haus“, „Peter find iron_ore“, „Peter inv“, „Peter give dirt 5“, „Peter put all“, „Peter get torch 16“ oder „Peter stop“. Ohne passenden Befehl antwortet der Bot mit einer Übersicht.</p>
        </HelpTopic>
        <HelpTopic title="Skin">
          <p>Ein eigener Skin (PNG, 64×64 oder 64×32) geht beim Verbinden einmal an den Server und gilt daher erst ab der nächsten Verbindung. Ob andere ihn sehen, hängt auch von der Welteinstellung „Nur vertrauenswürdige Skins“ ab.</p>
        </HelpTopic>
      </div>
    </Card>
  )
}

/** The "Mehr" tab: chat, players, skin, help and version. */
export function MoreTab ({ version }: { version: string }) {
  const state = snapshot.value
  return (
    <div class="p-3 space-y-3">
      <PinSettings />
      <Chat revision={state?.chatRevision} />
      {state && <Players state={state} />}
      {state && features.value?.skin && <Skin state={state} />}
      <Help />
      <div class="flex items-center gap-3 px-1 text-sm">
        <span class="badge badge-ghost">@{version}</span>
      </div>
    </div>
  )
}
