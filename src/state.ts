import type { ServerKeyChallenge } from './server-key.js'
import { ChunkWorld } from './world.js'
import { Inventory } from './inventory.js'
import type { Entity } from './entities.js'

export type Position = { x: number; y: number; z: number }
export type Status = 'disconnected' | 'connecting' | 'spawned' | 'reconnecting' | 'dead' | 'error' | 'awaiting_pin'
// Position is eye height, normalised from add_player's feet at reception.
// yaw/pitch are Bedrock degrees, unset until a packet carries them; they and the pose fields (sneaking, sleeping,
// bed block) are only used by the 3D viewer.
export type Player = { name: string; position: Position; uniqueId: string; uuid: string; yaw?: number; pitch?: number
  sneaking?: boolean; sleeping?: boolean; bed?: Position }
export type ItemEntity = { uniqueId: string; name: string; count: number; position: Position }
export type NavigationState = {
  status: 'idle' | 'planning' | 'moving' | 'stopped' | 'arrived' | 'error';
  target: { x: number; z: number; y?: number } | null; feetY: number | null;
  path: Position[]; remaining: number; replans: number; corrections: number; message: string | null
}

export class WorldState extends ChunkWorld {
  status: Status = 'disconnected'
  position: Position | null = null
  yaw = 0
  pitch = 0
  positionSource: 'server' | 'predicted' = 'server'
  lastServerPosition: Position | null = null
  navigation: NavigationState = { status: 'idle', target: null, feetY: null, path: [], remaining: 0, replans: 0, corrections: 0, message: null }
  dimension: number | string | null = null
  lastError: string | null = null
  serverKey: ServerKeyChallenge | null = null
  health: number | null = null
  airSupply: number | null = null
  maxHealth: number | null = null
  hunger: number | null = null
  maxHunger: number | null = null
  maxAirSupply: number | null = null
  experienceLevel: number | null = null
  tick = 0
  // Other players the server currently reports near the bot, keyed by runtime entity ID; memory only.
  players = new Map<string, Player>()
  // All players online on the server (from player_list) except the bot, keyed by UUID; memory only.
  roster = new Map<string, string>()
  // The bot's own inventory; memory only.
  inventory = new Inventory()
  // Dropped item entities the server reports near the bot, keyed by runtime entity ID; memory only.
  items = new Map<string, ItemEntity>()
  // Other entities (mobs, vehicles, knots …) the server reports near the bot, keyed by runtime entity ID; memory only.
  entities = new Map<string, Entity>()
  resetWorld () {
    this.health = null; this.airSupply = null
    this.maxHealth = null; this.hunger = null; this.maxHunger = null
    this.maxAirSupply = null; this.experienceLevel = null
    this.yaw = 0
    this.pitch = 0
    this.position = null
    this.lastServerPosition = null
    this.positionSource = 'server'
    this.dimension = null
    this.players.clear()
    this.roster.clear()
    this.items.clear()
    this.entities.clear()
    this.inventory.reset()
    this.clearChunks()
  }

  vitals () {
    return {
      health: this.health, maxHealth: this.maxHealth,
      hunger: this.hunger, maxHunger: this.maxHunger,
      airSupply: this.airSupply, maxAirSupply: this.maxAirSupply,
      armor: this.inventory.armorPoints(), experienceLevel: this.experienceLevel,
      inventorySlots: this.inventory.slotCounts()
    }
  }

  snapshot () {
    const coverage = this.coverage()
    return {
      status: this.status,
      position: this.position ? { ...this.position } : null,
      positionSource: this.positionSource,
      lastServerPosition: this.lastServerPosition ? { ...this.lastServerPosition } : null,
      navigation: { ...this.navigation, path: this.navigation.path.map(point => ({ ...point })), target: this.navigation.target ? { ...this.navigation.target } : null },
      dimension: this.dimension,
      items: [...this.items].map(([id, item]) => ({ id, name: item.name, count: item.count, ...item.position })),
      players: [...this.players].map(([id, player]) => ({ id, name: player.name, ...player.position })),
      // A roster entry carries the position only while that player is in entity range.
      roster: [...this.roster].map(([uuid, name]) => {
        const near = [...this.players.values()].find(player => player.uuid === uuid)
        return { name, position: near ? { ...near.position } : null }
      }),
      lastError: this.lastError,
      serverKey: this.serverKey ? { ...this.serverKey } : null,
      ...this.vitals(),
      tick: this.tick,
      worldRevision: this.worldRevision,
      loadedChunks: coverage.loadedChunks,
      coverage
    }
  }
}
