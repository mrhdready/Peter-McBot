import type { Snapshot } from './api'

/** A spawned bot as the SSE stream reports it; tests override single fields. */
export const spawnedSnapshot: Snapshot = {
  status: 'spawned', lastError: null,
  health: 18, maxHealth: 20, hunger: 15.5, maxHunger: 20, airSupply: 300, maxAirSupply: 300, armor: 7, experienceLevel: 12,
  inventorySlots: { occupied: 9, free: 27, total: 36 },
  position: { x: 10.2, y: 64, z: 3.5 }, positionSource: 'server', dimension: 'overworld', loadedChunks: 81, tick: 4242,
  environment: { clock: '13:05', light: 12 },
  sleep: { enabled: true, onlyWithPlayers: false, blocked: false, message: 'Wartet auf einen Schlafanlass.' },
  worldRevision: 3, coverage: { session: 1, ready: true, knownSubchunks: 400 },
  players: [{ id: 7, name: 'Steve', x: 14.5, y: 64, z: 3.5 }],
  navigation: { status: 'idle', target: null },
  jobs: { active: 'farm', command: null, suspended: [], holdUntil: null }
}
