/*
 * Job scheduler: decides which of the bot's jobs may work, by fixed priority (docs/GEHIRN.md, M1).
 *
 *   reflex (none yet) > command > goal (none yet) > sleep > routine
 *
 * Routines (modes) are the long-running jobs farm, lumberjack, collect, cook, breed, shepherd and angler; at most one is on.
 * Commands are finite player or web UI orders (navigate, give, put, get, drop); at most one runs, and a new one
 * replaces it. While a command runs and for HOLD_MS after it ended, the mode is suspended with reason 'command' and
 * the sleep automation does not start; a command also wakes the bot or aborts a bed approach. Sleep itself suspends
 * the mode with reason 'sleep' through the sleeper's host. The scheduler only changes state; the bot's tick drives it.
 */

export type JobStatus = 'done' | 'failed' | 'cancelled' | 'preempted'
/** Machine-readable reason of a job's end; a later brain plans with it (e.g. 'no_seed' → fetch seed first). */
export type JobReason =
  | 'finished' | 'manual' | 'replaced' | 'stopped' | 'ui_navigation' | 'disconnected' | 'preempted'
  | 'unreachable' | 'world_changed' | 'inventory_full' | 'inventory_error' | 'no_fire' | 'fire_out' | 'no_progress'
  | 'no_rod' | 'no_water' | 'cast_failed' | 'reel_failed'
  | 'no_shears' | 'data_missing' | 'pickup_failed' | 'navigation_failed' | 'storage_error' | 'partial' | 'error'
/** How a job ended: status, reason code, a German message for chat and UI, and optional numbers. */
export type JobResult = { status: JobStatus; reason?: JobReason; message: string; data?: Record<string, unknown> }
export type ModeId = 'farm' | 'lumberjack' | 'collect' | 'cook' | 'breed' | 'shepherd' | 'angler'
export type CommandId = 'navigate' | 'give' | 'put' | 'get' | 'drop' | 'inspect'
/** Owner of a navigation: a mode, a put/get run ('chest') or a give hand-over. */
export type NavigationJob = { id: ModeId | 'chest' | 'give' | 'inspect'; token: number }
export type SuspendReason = 'command' | 'sleep'

/** After a command, routine and sleep wait this long; every new command restarts it. */
export const HOLD_MS = 30000
/** A preemption waits at most this long for the running job to reach a safe point (closed inventory, settled request). */
export const SETTLE_MS = 5000
export const MODE_LABELS: Record<ModeId, string> = { farm: 'Farming', lumberjack: 'Holzfäller', collect: 'Collector', cook: 'Koch', breed: 'Züchter', shepherd: 'Schäfer', angler: 'Angler' }

const CANCELLED: JobReason[] = ['manual', 'replaced', 'stopped', 'ui_navigation']
/** Builds a result whose status follows from the reason. */
export function jobResult (reason: JobReason, message: string, data?: Record<string, unknown>): JobResult {
  const status: JobStatus = reason === 'finished' ? 'done' : reason === 'preempted' ? 'preempted' : CANCELLED.includes(reason) ? 'cancelled' : 'failed'
  return { status, reason, message, ...(data ? { data } : {}) }
}

/** What the scheduler needs from a mode; all routine modes implement it. */
export interface ModeJob {
  /** True while the mode is switched on. */
  readonly on: boolean
  /** Switches the mode off; returns false when it was already off. */
  off (reason?: string | null, code?: JobReason): boolean
  suspend (reason: SuspendReason): void
  resume (reason: SuspendReason): void
  /** False while an inventory window or request of this mode is still open. */
  interruptible (): boolean
  acceptsNavigation (token: number): boolean
  navigationEnded (token: number, status: string): void
  /** Called once with the result when the mode ends; the scheduler sets it. */
  onEnded: (result: JobResult) => void
}

type Command = { id: CommandId; player: string; token: number; label?: string }
type Hooks = {
  /** True while the sleep automation owns the bot. */
  sleepActive (): boolean
  /** A command has priority over sleep: get up or abort the bed approach. */
  interruptSleep (): void
  /** True while any job still holds an inventory window, chest or request open. */
  inventoryBusy (): boolean
  /** A mode started (`player` null) or a command began; the bot turns it into an event. */
  started (id: ModeId | CommandId, player: string | null, label?: string): void
  /** Called once for every ended mode or command; `player` names who gave a command, null for a mode. */
  ended (id: ModeId | CommandId, result: JobResult, player: string | null, label?: string): void
}
const log = (message: string) => console.log('[jobs] ' + message)

export class JobScheduler {
  private command: Command | null = null
  private holdUntil = 0
  private held = false
  private tokens = 0
  private busySince: number | null = null

  constructor (readonly modes: Readonly<Record<ModeId, ModeJob>>, private now: () => number, private hooks: Hooks) {
    for (const id of Object.keys(modes) as ModeId[]) modes[id].onEnded = result => this.hooks.ended(id, result, null)
  }

  /** The mode that is switched on, if any. */
  activeMode (): ModeId | null {
    return (Object.keys(this.modes) as ModeId[]).find(id => this.modes[id].on) ?? null
  }

  /** A mode is starting: it replaces any other mode, and an explicit start ends a waiting hold time. */
  activate (id: ModeId) {
    for (const other of Object.keys(this.modes) as ModeId[]) if (other !== id) this.modes[other].off(MODE_LABELS[id] + ' gestartet', 'replaced')
    if (!this.command) this.holdUntil = 0
    this.hooks.started(id, null)
    this.update()
  }

  /** Switches the running mode off. */
  offModes (reason: string, code: JobReason) {
    for (const mode of Object.values(this.modes)) mode.off(reason, code)
  }

  /** Starts a command; a running one ends as replaced. Returns the token that finishes it. `label` names its target or item. */
  beginCommand (id: CommandId, player: string, label?: string) {
    if (this.command) this.endCommand(jobResult('replaced', 'Durch einen neuen Auftrag ersetzt.'))
    const token = ++this.tokens
    this.command = { id, player, token, ...(label ? { label } : {}) }
    log(`Auftrag ${id} von ${player || 'Web-UI'}.`)
    this.hooks.started(id, player, label)
    if (this.hooks.sleepActive()) this.hooks.interruptSleep()
    this.update()
    return token
  }

  /** Ends the command with `token`; a replaced or already ended command is ignored. Starts the hold time. */
  finishCommand (token: number | null, result: JobResult) {
    if (token === null || this.command?.token !== token) return
    this.endCommand(result)
    this.holdUntil = this.now() + HOLD_MS
    this.update()
  }

  /** Stop: ends the command and the mode and drops the hold time. */
  stop () {
    if (this.command) this.endCommand(jobResult('stopped', 'Gestoppt.'))
    this.holdUntil = 0
    this.offModes('Stopp', 'stopped')
    this.update()
  }

  /** The connection is gone: the command fails, the mode stays on and works again after the next spawn. */
  disconnected () {
    if (this.command) this.endCommand(jobResult('disconnected', 'Verbindung getrennt.'))
    this.holdUntil = 0
    this.update()
  }

  /** True while a command runs or the hold time after it lasts; routine and sleep wait. */
  get holding () { return this.command !== null || this.now() < this.holdUntil }

  /** End of the hold time while it lasts after a command; null otherwise (also while the command runs). */
  holdDeadline () { return !this.command && this.now() < this.holdUntil ? this.holdUntil : null }

  /** Applies the command hold to the modes; the bot calls it every tick. */
  update () {
    const held = this.holding
    if (held === this.held) return
    this.held = held
    for (const mode of Object.values(this.modes)) {
      if (held) mode.suspend('command')
      else mode.resume('command')
    }
  }

  suspendModes (reason: SuspendReason) { for (const mode of Object.values(this.modes)) mode.suspend(reason) }
  resumeModes (reason: SuspendReason) { for (const mode of Object.values(this.modes)) mode.resume(reason) }

  /**
   * True while a preempted job still settles its inventory (window, chest, request); a preemption waits for it, but
   * at most SETTLE_MS in a row.
   */
  settling () {
    if (!this.hooks.inventoryBusy()) { this.busySince = null; return false }
    const now = this.now()
    this.busySince ??= now
    if (now - this.busySince < SETTLE_MS) return true
    if (now - this.busySince < SETTLE_MS + 50) log(`Sicherer Punkt nach ${SETTLE_MS / 1000} s nicht erreicht; Verdrängung erzwungen.`)
    return false
  }

  /** For the snapshot: what works now, what waits, and the end of the hold time. */
  snapshot () {
    const mode = this.activeMode()
    const sleeping = this.hooks.sleepActive()
    const active = this.command?.id ?? (sleeping ? 'sleep' : mode && !this.holding ? mode : null)
    return {
      active, command: this.command && { id: this.command.id, player: this.command.player },
      suspended: mode && (this.holding || sleeping) ? [mode] : [], holdUntil: this.holdDeadline()
    }
  }

  private endCommand (result: JobResult) {
    const command = this.command!
    this.command = null
    log(`Auftrag ${command.id} beendet: ${result.status}${result.reason ? ' (' + result.reason + ')' : ''}.`)
    this.hooks.ended(command.id, result, command.player, command.label)
  }
}
