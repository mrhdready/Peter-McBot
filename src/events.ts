/*
 * Event bus (docs/GEHIRN.md, M2): typed events of the bot's body and jobs, kept in a ring buffer with a running
 * sequence number, so HTTP clients (a later brain) can poll `GET /api/events?since=N` with a cursor or long-poll.
 * Memory only; `seq` restarts with the process, which a new `bootId` tells clients.
 */
import type { FishingState } from './angler.js'
import type { ServerKeyChallenge } from './server-key.js'
import { randomUUID } from 'node:crypto'
import type { Position, WorldState } from './state.js'
import type { CommandId, JobReason, JobStatus, ModeId } from './jobs.js'

export type DayPhase = 'day' | 'night'
/** An event without its envelope; `emit` adds `seq` and `time`. */
export type BotEventBody =
  /** A mode started (`player` null) or a command began; `label` names a command's target or item. */
  | { type: 'job_started'; job: ModeId | CommandId; player: string | null; label?: string }
  | { type: 'job_ended'; job: ModeId | CommandId; player: string | null; label?: string; status: JobStatus; reason?: JobReason; message: string; data?: Record<string, unknown> }
  /** A mode's intermediate report, e.g. a round summary. */
  | { type: 'job_report'; job: ModeId; text: string }
  | ({ type: 'fishing_state' } & FishingState)
  | { type: 'chat'; kind: 'chat' | 'whisper' | 'bot'; name: string; text: string }
  | { type: 'spawned'; dimension: number | string | null; position: Position | null; roster: string[] }
  | { type: 'disconnected'; reason: string }
  | { type: 'server_key_approval'; challenge: ServerKeyChallenge }
  | { type: 'server_key_decided'; id: string; accepted: boolean }
  | { type: 'health_changed'; health: number; previous: number }
  | { type: 'vitals_changed'; vitals: ReturnType<WorldState['vitals']> }
  | { type: 'died' }
  | { type: 'player_joined' | 'player_left' | 'player_seen' | 'player_lost'; name: string }
  | { type: 'player_near' | 'player_far'; name: string; distance: number }
  | { type: 'time_phase'; phase: DayPhase }
  | { type: 'weather_changed'; rain: boolean; thunder: boolean }
  | { type: 'storage_changed'; dimension: number; blocks: Position[]; observedAt: number | null; invalid: boolean }
  | { type: 'item_picked'; name: string; count: number }
export type BotEvent = BotEventBody & { seq: number; time: number }
export type EventType = BotEventBody['type']

export const EVENT_BUFFER = 500
export const EVENT_LIMIT = 100
export const EVENT_MAX_LIMIT = 500
/** Longest long-poll wait and most concurrent waiting clients. */
export const EVENT_MAX_WAIT_MS = 25000
export const EVENT_MAX_WAITERS = 10

const log = (message: string) => console.error('[events] ' + message)

export class EventBus {
  /** Changes with every process start; a client holding another one starts over. */
  readonly bootId = randomUUID()
  private ring: BotEvent[] = []
  private seq = 0
  private listeners = new Set<(event: BotEvent) => void>()
  private waiters = new Set<() => void>()

  constructor (private now: () => number = Date.now, private size = EVENT_BUFFER) {}

  /** Sequence number of the newest event; 0 before the first. */
  get latest () { return this.seq }

  /** Number of long-poll clients waiting right now. */
  get waiting () { return this.waiters.size }

  emit (body: BotEventBody) {
    const event = { ...body, seq: ++this.seq, time: this.now() } as BotEvent
    this.ring.push(event)
    if (this.ring.length > this.size) this.ring.shift()
    // A failing subscriber must not break the bot's tick or other subscribers.
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch (error) { log(`Abonnent fehlgeschlagen bei ${event.type}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    for (const wake of [...this.waiters]) wake()
    return event
  }

  /** Calls `listener` synchronously for every later event; returns the unsubscribe function. */
  subscribe (listener: (event: BotEvent) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Events after `since` (the `next` of the previous read), oldest first, at most `limit`. `dropped` counts events after
   * `since` that already fell out of the ring; `next` is the cursor for the following read.
   */
  read (since: number, limit = EVENT_LIMIT) {
    const after = Math.min(Math.max(0, since), this.seq)
    const oldest = this.ring[0]?.seq ?? this.seq + 1
    const dropped = Math.max(0, oldest - after - 1)
    const events = this.ring.filter(event => event.seq > after).slice(0, Math.max(1, Math.min(limit, EVENT_MAX_LIMIT)))
    return { events, next: events.at(-1)?.seq ?? after, dropped }
  }

  /**
   * Resolves true as soon as an event after `since` exists, false after `ms` or when `signal` aborts. Callers check
   * `waiting` against EVENT_MAX_WAITERS first.
   */
  wait (since: number, ms: number, signal?: AbortSignal): Promise<boolean> {
    if (this.seq > since) return Promise.resolve(true)
    if (ms <= 0 || signal?.aborted) return Promise.resolve(false)
    return new Promise(resolve => {
      const finish = (found: boolean) => {
        clearTimeout(timer); this.waiters.delete(wake); signal?.removeEventListener('abort', aborted)
        resolve(found)
      }
      const wake = () => { if (this.seq > since) finish(true) }
      const aborted = () => finish(false)
      const timer = setTimeout(() => finish(false), Math.min(ms, EVENT_MAX_WAIT_MS))
      this.waiters.add(wake)
      signal?.addEventListener('abort', aborted, { once: true })
    })
  }
}
