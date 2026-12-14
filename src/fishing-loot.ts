import { inventoryItemKey, shortName, type Slot } from './inventory.js'
import type { Position, WorldState } from './state.js'

type Drop = { key: string; count: number; since: number; until: number; picked: boolean }
type Gain = { count: number; since: number }
const distance = (a: Position, b: Position) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)

/** Only matched fishing drops and actual inventory gains become depositable; unknown items always stay protected. */
export class FishingLoot {
  private previous = new Map<string, number>()
  private caught = new Map<string, number>()
  private gains = new Map<string, Gain[]>()
  private drops = new Map<string, Drop>()
  private cast: { position: Position; since: number; until: number; drop: string | null; ambiguous: boolean } | null = null
  constructor (private host: { readonly state: WorldState; now (): number }) {}

  reset () { this.previous = this.counts(); this.caught.clear(); this.gains.clear(); this.drops.clear(); this.cast = null }
  cancelCatch () { this.cast = null; for (const [id, drop] of this.drops) if (!drop.picked) this.drops.delete(id) }
  reel (position: Position, hook: string) {
    this.step(); this.gains.clear()
    const contested = [...this.host.state.entities].some(([id, entity]) => id !== hook && entity.type === 'fishing_hook' && distance(entity.position, position) < 2)
    this.cast = { position: { ...position }, since: this.host.now(), until: this.host.now() + 3000, drop: null, ambiguous: contested }
  }
  spawned (id: string, raw: unknown, position: Position, fromFishing: boolean) {
    const cast = this.cast
    if (!cast || cast.ambiguous || !fromFishing || this.host.now() > cast.until || distance(position, cast.position) > 1) return
    if (cast.drop !== null) { this.drops.delete(cast.drop); cast.ambiguous = true; return }
    const item = raw as { network_id?: number; count?: number }
    if (!Number.isInteger(item?.network_id) || !Number.isInteger(item?.count) || item.count! < 1 || item.count! > 255) return
    const name = this.host.state.inventory.itemName(item.network_id!)
    cast.drop = id
    if (shortName(name) === 'fishing_rod' || name.startsWith('#')) return
    this.drops.set(id, { key: inventoryItemKey(name, raw), count: item.count!, since: cast.since, until: this.host.now() + 10000, picked: false })
  }
  picked (id: string) { const drop = this.drops.get(id); if (drop && this.host.now() <= drop.until) drop.picked = true }
  step () {
    const now = this.host.now(); const current = this.counts()
    for (const key of new Set([...current.keys(), ...this.previous.keys()])) {
      const diff = (current.get(key) ?? 0) - (this.previous.get(key) ?? 0)
      if (diff < 0) {
        this.caught.set(key, Math.max(0, (this.caught.get(key) ?? 0) + diff))
        this.gains.delete(key)
      } else if (diff > 0) {
        const gains = this.gains.get(key) ?? []; gains.push({ count: diff, since: now }); this.gains.set(key, gains)
      }
    }
    this.previous = current
    for (const [id, drop] of this.drops) {
      if (now > drop.until) { this.drops.delete(id); continue }
      if (!drop.picked) continue
      const gains = this.gains.get(drop.key) ?? []
      for (const gain of gains) {
        // Never pair a pickup with an inventory gain from before this cast's reel.
        if (gain.since < drop.since) continue
        const amount = Math.min(gain.count, drop.count)
        this.caught.set(drop.key, (this.caught.get(drop.key) ?? 0) + amount)
        gain.count -= amount; drop.count -= amount
      }
      if (!drop.count) this.drops.delete(id)
    }
    for (const [key, gains] of this.gains) {
      const live = gains.filter(gain => gain.count > 0 && now - gain.since <= 10000)
      if (live.length) this.gains.set(key, live); else this.gains.delete(key)
    }
  }
  slots (): (Slot | null)[] {
    this.step()
    const budget = new Map(this.caught)
    const slots = this.host.state.inventory.slotList(); const result: (Slot | null)[] = slots.map(() => null)
    // Empty small stacks first so an inventory full of separate catches actually gains a free slot.
    for (const { slot, index } of slots.map((slot, index) => ({ slot, index })).sort((a, b) => (a.slot?.count ?? 0) - (b.slot?.count ?? 0))) {
      if (!slot || shortName(slot.name) === 'fishing_rod') continue
      const key = inventoryItemKey(slot.name, slot.raw); const count = Math.min(slot.count, budget.get(key) ?? 0)
      budget.set(key, (budget.get(key) ?? 0) - count)
      if (count > 0) result[index] = { ...slot, count }
    }
    return result
  }

  private counts () {
    const counts = new Map<string, number>()
    for (const slot of this.host.state.inventory.slotList()) if (slot) {
      const key = inventoryItemKey(slot.name, slot.raw); counts.set(key, (counts.get(key) ?? 0) + slot.count)
    }
    return counts
  }
}
