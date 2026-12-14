import type { ActiveJob, BotStatus } from './api'

export const STATUS_LABELS: Record<BotStatus, string> = {
  disconnected: 'Getrennt', connecting: 'Verbindet …', spawned: 'Verbunden', reconnecting: 'Verbindet erneut …',
  dead: 'Tot', error: 'Fehler', awaiting_pin: 'Pin bestätigen'
}
export const STATUS_TONES: Record<BotStatus, string> = {
  disconnected: 'badge-ghost', connecting: 'badge-warning', spawned: 'badge-success', reconnecting: 'badge-warning',
  dead: 'badge-error', error: 'badge-error', awaiting_pin: 'badge-warning'
}
export const JOB_LABELS: Record<ActiveJob, string> = {
  farm: 'Farm', lumberjack: 'Holzfäller', collect: 'Collector', cook: 'Koch', breed: 'Züchter', shepherd: 'Schäfer', angler: 'Angler', sleep: 'Schlafen',
  navigate: 'Unterwegs', give: 'Übergabe', put: 'Einlagern', get: 'Holen', drop: 'Abwerfen', inspect: 'Inspizieren'
}
