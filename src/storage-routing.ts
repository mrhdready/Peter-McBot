import type { ChestResult } from './bot.js'
import { CHEST_CONTAINER, nextTransfer, playerContainer, stackSize, type Slot, type SlotView, type TransferStep } from './inventory.js'
import type { Position, WorldState } from './state.js'
import type { StorageStore } from './storage.js'
import { blockKey, inspectable, storageKind } from './storage-blocks.js'
import { dimensionId } from './world.js'

export type StorageHost = { readonly state: WorldState; readonly storage?: StorageStore | null }
type Slots = readonly (SlotView | null)[]
const distance = (a: Position, b: Position) => Math.hypot(a.x + .5 - b.x, a.y + .5 - b.y, a.z + .5 - b.z)
const hasSpace = (slots: Slots, name: string) => slots.some(s => s === null || (s.name === name && s.count < stackSize(name)))

/** Observations only rank loaded containers. Every open window supersedes its saved contents. */
export class StorageRouting {
  private contents = new Map<string, Slots>()
  private pairs = new Map<string, Position>()
  private deferred = new Set<string>()
  readonly candidates: Position[] = []

  static async load (host: StorageHost, hits: Position[], allowed: (p: Position) => boolean) {
    const route = new StorageRouting()
    const dimension = dimensionId(host.state.dimension)
    const records = dimension === null || !host.storage ? [] : await host.storage.list(dimension)
    const candidates = new Map(hits.map(p => [blockKey(p), p]))
    for (const record of records) {
      for (const p of record.blocks) {
        // Archived positions in unloaded chunks are never travel destinations.
        const kind = storageKind(host.state.blockNameAt(p.x, p.y, p.z))
        if (!inspectable(kind)) continue
        candidates.set(blockKey(p), p)
        const pair = host.state.storagePairAt(p)
        const pairKnown = host.state.storagePairKnownAt(p)
        if (record.invalid || !record.slots || (record.kind !== 'storage' && record.kind !== kind) ||
          (pair && !record.blocks.some(b => blockKey(b) === blockKey(pair))) || (pairKnown && !pair && record.blocks.length === 2)) continue
        route.contents.set(blockKey(p), record.slots)
        const observedPair = !pairKnown && record.blocks.length === 2 ? record.blocks.find(b => blockKey(b) !== blockKey(p)) : null
        if (observedPair) route.pairs.set(blockKey(p), observedPair)
      }
    }
    for (const p of candidates.values()) {
      if (!allowed(p)) continue
      const pair = host.state.storagePairAt(p) ?? route.pairs.get(blockKey(p))
      if (pair) {
        if (!allowed(pair)) continue
        route.pairs.set(blockKey(p), pair)
        route.pairs.set(blockKey(pair), p)
      }
      route.candidates.push({ x: p.x, y: p.y, z: p.z })
    }
    return route
  }

  private rank (slots: Slots | undefined, name: string, mode: 'put' | 'get') {
    if (!slots) return mode === 'get' ? 1 : 2
    const contains = slots.some(s => s?.name === name)
    if (mode === 'get') return contains ? 0 : 2
    if (!hasSpace(slots, name)) return 4
    if (contains) return 0
    return slots.every(s => s === null) ? 1 : 3
  }

  private compare (a: Position, b: Position, names: string[], mode: 'put' | 'get', from: Position) {
    const rank = (p: Position) => Math.min(...names.map(name => this.rank(this.contents.get(blockKey(p)), name, mode)))
    return rank(a) - rank(b) || distance(a, from) - distance(b, from)
  }

  /** Re-rank before each visit; removing a candidate also skips failed targets for this run. */
  take (remaining: Position[], names: string[], mode: 'put' | 'get', from: Position) {
    remaining.sort((a, b) => this.compare(a, b, names, mode, from))
    return remaining.shift()
  }

  depositStep (chest: Position, own: (Slot | null)[], slots: (Slot | null)[], amounts: Map<string, number>, remaining: Position[], from: Position): TransferStep {
    const oldPair = this.pairs.get(blockKey(chest))
    if (slots.length === 27 && oldPair) {
      this.contents.delete(blockKey(oldPair))
      this.pairs.delete(blockKey(oldPair)); this.pairs.delete(blockKey(chest))
    }
    this.contents.set(blockKey(chest), slots)
    for (const [name, amount] of amounts) {
      if (amount <= 0 || !hasSpace(slots, name)) continue
      // Leave this item for a better destination, even when the current container has spare slots.
      const pair = this.pairs.get(blockKey(chest))
      if (remaining.some(other => (!pair || blockKey(other) !== blockKey(pair)) && this.compare(other, chest, [name], 'put', from) < 0)) {
        this.deferred.add(blockKey(chest)); continue
      }
      const step = nextTransfer(own, playerContainer, slots, () => CHEST_CONTAINER, name, amount)
      if ('move' in step) return step
    }
    return { stop: [...amounts.values()].some(n => n > 0) ? 'target_full' : 'source_empty' }
  }

  opened (remaining: Position[], chest: Position, result: ChestResult) {
    const pair = result.size > 27 ? this.pairs.get(blockKey(chest)) : null
    const blocks = result.blocks ?? [chest, ...(pair ? [pair] : [])]
    const keys = new Set(blocks.map(blockKey))
    for (let i = remaining.length - 1; i >= 0; i--) if (keys.has(blockKey(remaining[i]))) remaining.splice(i, 1)
    // A stale destination can still serve as fallback after the better targets have been checked.
    if (this.deferred.delete(blockKey(chest)) && result.stop === 'target_full') remaining.push(chest)
  }
}
