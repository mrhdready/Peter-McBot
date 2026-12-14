// The modes of the job scheduler: names, endpoints and their part of the SSE snapshot.
import { signal } from '@preact/signals'
import { post, type ModeId, type ModeStatus, type Snapshot } from '../api'

export interface ModeInfo { name: string, icon: string, endpoint: string, key: 'farm' | 'lumberjack' | 'collector' | 'cook' | 'breeder' | 'shepherd' | 'angler', summary: string }

export const MODES: Record<ModeId, ModeInfo> = {
  farm: { name: 'Farm', icon: '🌾', endpoint: '/api/farm', key: 'farm', summary: 'Erntet reife Pflanzen, pflanzt nach und lagert Überschuss ein.' },
  lumberjack: { name: 'Holzfäller', icon: '🪓', endpoint: '/api/lumberjack', key: 'lumberjack', summary: 'Erntet Bambus und fällt Birken und Fichten.' },
  breed: { name: 'Züchter', icon: '🐄', endpoint: '/api/breeder', key: 'breeder', summary: 'Züchtet Tiere im Gehege bis zum Mindestbestand.' },
  shepherd: { name: 'Schäfer', icon: '🐑', endpoint: '/api/shepherd', key: 'shepherd', summary: 'Schert erwachsene Schafe, sammelt Wolle und lagert sie ein.' },
  angler: { name: 'Angler', icon: '🎣', endpoint: '/api/angler', key: 'angler', summary: 'Angelt am aktuellen Standort und verwendet alle vorhandenen Angeln.' },
  cook: { name: 'Koch', icon: '🍳', endpoint: '/api/cook', key: 'cook', summary: 'Grillt Lebensmittel am Lagerfeuer.' },
  collect: { name: 'Collector', icon: '🧺', endpoint: '/api/collector', key: 'collector', summary: 'Sammelt herumliegende Items ein.' }
}
export const MODE_ORDER: ModeId[] = ['farm', 'lumberjack', 'breed', 'shepherd', 'angler', 'cook', 'collect']

/** The detail view the "Jobs" tab shows; null is the list. */
export const jobDetail = signal<ModeId | null>(null)

/** A mode's status from the snapshot; the breeder's enclosure anchor has no label of its own. */
export function modeStatus (state: Snapshot | null, id: ModeId): ModeStatus | null {
  if (id === 'breed') {
    const breeder = state?.breeder
    return breeder ? { ...breeder, anchor: breeder.anchor && { ...breeder.anchor, label: 'Gehege' } } : null
  }
  return state?.[MODES[id].key as 'farm' | 'lumberjack' | 'collector' | 'cook' | 'shepherd' | 'angler'] ?? null
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })

/** One line for a mode: what it does now, until when it pauses, where it works. */
export function activityText (id: ModeId, status: ModeStatus | null) {
  if (!status?.enabled) return `${MODES[id].name} ist aus.`
  const until = status.pausedUntil ? ` bis ${clock(status.pausedUntil)} Uhr` : ''
  return status.activity + until + (status.anchor ? ` – Anker: ${status.anchor.label}, Radius ${status.radius}.` : '')
}

/** `on`/`off`/`settings` for a mode; the answer is ignored, the SSE snapshot follows. */
export const modeAction = (id: ModeId, body: Record<string, unknown>) => post(MODES[id].endpoint, body)
