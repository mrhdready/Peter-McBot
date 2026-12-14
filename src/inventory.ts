/*
 * The bot's own 36-slot inventory (hotbar 0–8, main inventory 9–35) as the server reports it.
 * Bedrock inventories are server-authoritative: items leave only through an item_stack_request that names
 * each slot together with the stack network ID the server assigned, and the server confirms with item_stack_response.
 */
type Send = (name: string, params: unknown) => void
export type Slot = { name: string; count: number; stackId: number; raw: unknown }
type PacketItem = { network_id?: number; count?: number; has_stack_id?: boolean; stack_id?: number }
type ResponseSlot = { slot?: number; count?: number; item_stack_id?: number }
export type StackResponse = { status?: string | number; request_id?: number; containers?: { slot_type?: { container_id?: string | number }; slots?: ResponseSlot[] }[] }
// A drop resolves with the dropped total; a placement (raw) resolves with the server's answer, accepted or not.
type Pending = { replacements?: { slots: (Slot | null)[]; index: number; item: Slot | null }[]; total: number; deadline: number; name?: string; resolve: (value: never) => void; reject: (error: Error) => void }
export type InventoryItem = { name: string; count: number }
/** One slot in a stack request: the container name the server uses, the slot and the stack ID the server assigned (0 for empty). */
export type SlotRef = { container: string; slot: number; stackId: number }
export type Move = { name: string; count: number; from: SlotRef; to: SlotRef }
/** The next single move of a transfer, or why the transfer ends. */
export type TransferStep = { move: Move } | { stop: 'done' | 'source_empty' | 'target_full' }

const SLOTS = 36
const HOTBAR = 9
const RESPONSE_TIMEOUT_MS = 3000
const PLAYER_CONTAINERS = new Set(['hotbar', 'inventory', 'hotbar_and_inventory', 12, 28, 29])
// The name a chest's slots carry in stack requests and responses (verified live; "level_entity" is rejected).
export const CHEST_CONTAINER = 'container'
export const EMPTY_ITEM = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }
const log = (message: string) => console.log('[inv] ' + message)
/** "minecraft:dirt" → "dirt"; other namespaces stay visible. */
export const shortName = (name: string) => name.replace(/^minecraft:/, '')
/** Main slots use the combined container so request indices match inventory_content (9–35). */
export const playerContainer = (slot: number) => slot < HOTBAR ? 'hotbar' : 'hotbar_and_inventory'

let itemsByName: Record<string, { stackSize?: number; maxDurability?: number }> | null = null
const itemData = (name: string, version: string) => {
  itemsByName ??= require('prismarine-registry')('bedrock_' + version).itemsByName as Record<string, { stackSize?: number; maxDurability?: number }>
  return itemsByName[shortName(name)]
}
/** Maximum stack size of an item from minecraft-data; 64 when the item is unknown. */
export function stackSize (name: string, version = '1.26.70') {
  return itemData(name, version)?.stackSize ?? 64
}

/** The `Damage` tag of a packet item's NBT (tools, armour), searched at any depth; null without one. */
export function itemDamage (raw: unknown, depth = 0): number | null {
  if (!raw || typeof raw !== 'object' || depth > 8) return null
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'Damage') {
      const damage = typeof value === 'number' ? value : (value as { value?: unknown })?.value
      if (typeof damage === 'number' && Number.isFinite(damage)) return damage
    }
    const found = itemDamage(value, depth + 1)
    if (found !== null) return found
  }
  return null
}

/** One slot for the web UI: name, count and, for items that wear, damage and maximum durability. */
export type SlotView = { name: string; count: number; damage?: number; maxDurability?: number; customName?: string; details?: string[] }
export function slotView (slot: Slot, version = '1.26.70'): SlotView {
  const max = itemData(slot.name, version)?.maxDurability
  return { name: slot.name, count: slot.count, ...itemDetails(slot.raw), ...(max ? { damage: itemDamage(slot.raw) ?? 0, maxDurability: max } : {}) }
}

/** Display metadata only: never persist stack IDs or protocol packet objects. */
export function itemDetails (raw: unknown): { customName?: string; details?: string[] } {
  let customName: string | undefined
  const details: string[] = []
  const unwrap = (v: any): any => v && typeof v === 'object' && 'value' in v ? unwrap(v.value) : v
  const visit = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 12) return
    for (const [key, tag] of Object.entries(v)) {
      const value = unwrap(tag)
      if (key === 'display' && value && typeof value === 'object') {
        const name = unwrap(value.Name)
        if (typeof name === 'string') customName = name.slice(0, 256)
        const lore = unwrap(value.Lore)
        if (Array.isArray(lore)) for (const line of lore) if (typeof unwrap(line) === 'string') details.push(unwrap(line).slice(0, 256))
      }
      if ((key === 'ench' || key === 'Enchantments') && Array.isArray(value)) for (const entry of value) {
        const enchantment = unwrap(entry)
        if (enchantment && typeof enchantment === 'object') details.push(`Verzauberung ${String(unwrap(enchantment.id))}, Stufe ${String(unwrap(enchantment.lvl))}`)
      }
      visit(tag, depth + 1)
    }
  }
  visit(raw, 0)
  return { ...(customName ? { customName } : {}), ...(details.length ? { details: details.slice(0, 30) } : {}) }
}

/** Stack identity without count or network stack ID; retain all item metadata, including enchantments. */
export function inventoryItemKey (name: string, raw: unknown): string {
  const item = (raw ?? EMPTY_ITEM) as { metadata?: unknown; block_runtime_id?: unknown; extra?: unknown }
  const canonical = (value: unknown): unknown => typeof value === 'bigint' ? String(value) : Array.isArray(value) ? value.map(canonical) :
    value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => [key, canonical(v)])) : value
  return JSON.stringify([name, canonical([item.metadata ?? 0, item.block_runtime_id ?? 0, item.extra ?? EMPTY_ITEM.extra])])
}

/**
 * The next move of `name` (or of the first item found when null) from `source` to `target`:
 * from source slots in slot order, onto a partial stack of the same item first, then into the first empty slot.
 */
export function nextTransfer (source: readonly (Slot | null)[], sourceContainer: (slot: number) => string,
  target: readonly (Slot | null)[], targetContainer: (slot: number) => string, name: string | null, left: number): TransferStep {
  if (left <= 0) return { stop: 'done' }
  const from = source.findIndex(slot => slot !== null && (name === null || slot.name === name))
  if (from < 0) return { stop: 'source_empty' }
  const item = source[from]!
  const max = stackSize(item.name)
  let to = target.findIndex(slot => slot !== null && slot.name === item.name && slot.count < max && inventoryItemKey(slot.name, slot.raw) === inventoryItemKey(item.name, item.raw))
  if (to < 0) to = target.findIndex(slot => slot === null)
  if (to < 0) return { stop: 'target_full' }
  const there = target[to]
  const count = Math.min(left, item.count, max - (there?.count ?? 0))
  return { move: { name: item.name, count, from: { container: sourceContainer(from), slot: from, stackId: item.stackId }, to: { container: targetContainer(to), slot: to, stackId: there?.stackId ?? 0 } } }
}

/** An open chest window: its slots as the server reported them, updated from stack responses. */
export class ContainerWindow {
  constructor (readonly windowId: number | string, readonly type: unknown, public slots: (Slot | null)[]) {}
}

export class Inventory {
  private names = new Map<number, string>()
  private slots: (Slot | null)[] = new Array(SLOTS).fill(null)
  private armor: unknown[] = new Array(4).fill(undefined)
  private pending = new Map<number, Pending>()
  private nextRequestId = -1
  /** False until the server sent the inventory once after spawning. */
  known = false
  revision = 0
  /** The open chest, if any; its slots follow the stack responses like the bot's own. */
  window: ContainerWindow | null = null
  /** The hotbar slot the bot holds (0–8): its own last mob_equipment or the server's player_hotbar; 0 after a reset. */
  selected = 0

  /** Network item ID → item name, from the item_registry packet. */
  setRegistry (entries: unknown) {
    if (!Array.isArray(entries)) return
    for (const entry of entries as { name?: unknown; runtime_id?: unknown }[]) {
      if (typeof entry?.name === 'string' && Number.isInteger(entry.runtime_id)) this.names.set(entry.runtime_id as number, entry.name)
    }
  }

  setContent (items: unknown) {
    if (!Array.isArray(items)) return
    for (let i = 0; i < SLOTS; i++) this.slots[i] = this.toSlot(items[i])
    log(`Inventar erhalten: ${this.slots.filter(Boolean).length} belegte Slots.`)
    this.known = true
    this.revision++
  }

  setSlot (slot: unknown, item: unknown) {
    if (!Number.isInteger(slot) || (slot as number) < 0 || (slot as number) >= SLOTS) return
    this.slots[slot as number] = this.toSlot(item)
    const value = this.slots[slot as number]
    log(`Slot ${slot}: ${value ? `${value.count} ${value.name}` : 'leer'}.`)
    this.revision++
  }

  /** Opens the chest window from its inventory_content. */
  openWindow (windowId: number | string, type: unknown, items: unknown) {
    this.window = new ContainerWindow(windowId, type, Array.isArray(items) ? items.map(item => this.toSlot(item)) : [])
    log(`Kiste geöffnet: Fenster ${windowId}, ${this.window.slots.length} Slots, ${this.window.slots.filter(Boolean).length} belegt.`)
    return this.window
  }

  /** Server updates for the currently open container; unrelated windows cannot change it. */
  updateWindow (windowId: number | string | undefined, items: unknown) {
    if (!this.window || this.window.windowId !== windowId || !Array.isArray(items) || items.length !== this.window.slots.length) return
    this.window.slots = items.map(item => this.toSlot(item))
  }

  updateWindowSlot (windowId: number | string | undefined, index: unknown, item: unknown) {
    if (!this.window || this.window.windowId !== windowId || !Number.isInteger(index) || (index as number) < 0 || (index as number) >= this.window.slots.length) return
    this.window.slots[index as number] = this.toSlot(item)
  }

  /** The registry name of a network item ID, "#<id>" when unknown. */
  itemName (networkId: number) {
    return this.names.get(networkId) ?? '#' + networkId
  }

  /** Sorted item IDs advertised by this server, independent of chest contents. */
  itemIds () { return [...new Set(this.names.values())].sort() }

  /**
   * A slot's item as a packet item with the server's current count and stack ID; the raw packet item may be stale after a move,
   * or missing when the slot was filled by a confirmed move (then another stack of the same item, or the registry, supplies it).
   */
  packetItem (slot: number): Record<string, unknown> {
    const value = this.slots[slot]
    if (!value) return EMPTY_ITEM
    const networkId = [...this.names].find(([, name]) => name === value.name)?.[0] ?? 0
    const raw = value.raw ?? this.slots.find(other => other?.name === value.name && other.raw)?.raw ?? { ...EMPTY_ITEM, network_id: networkId }
    return { ...(raw as Record<string, unknown>), count: value.count, has_stack_id: true, stack_id: value.stackId }
  }

  /** The bot's 36 slots (copies). */
  slotList (): (Slot | null)[] {
    return this.slots.map(slot => slot && { ...slot })
  }

  slotCounts () {
    const occupied = this.slots.filter(Boolean).length
    return this.known ? { occupied, free: SLOTS - occupied, total: SLOTS } : null
  }

  setArmorContent (items: unknown) {
    if (Array.isArray(items) && items.length >= 4) this.armor = items.slice(0, 4)
  }

  setArmorSlot (slot: unknown, item: unknown) {
    if (Number.isInteger(slot) && (slot as number) >= 0 && (slot as number) < 4) this.armor[slot as number] = item
  }

  armorPoints (): number | null {
    const materials: Record<string, number[]> = {
      leather: [1, 3, 2, 1], copper: [2, 4, 3, 1], golden: [2, 5, 3, 1],
      chainmail: [2, 5, 4, 1], iron: [2, 6, 5, 2], diamond: [3, 8, 6, 3], netherite: [3, 8, 6, 3]
    }
    let points = 0
    for (let i = 0; i < 4; i++) {
      const item = this.armor[i] as PacketItem | undefined
      if (!item || !Number.isInteger(item.network_id)) return null
      if (item.network_id === 0) continue
      if (!Number.isInteger(item.count) || item.count! <= 0) return null
      const name = shortName(this.itemName(item.network_id!))
      const match = /^(leather|copper|golden|chainmail|iron|diamond|netherite)_(helmet|chestplate|leggings|boots)$/.exec(name)
      if (match && ['helmet', 'chestplate', 'leggings', 'boots'][i] === match[2]) points += materials[match[1]][i]
      else if (i === 0 && name === 'turtle_helmet') points += 2
      // shortcut: custom equipment has no protection data in the registry; extend when add-on armor is needed.
      else if (!(i === 1 && name === 'elytra') && !(i === 0 && /^(carved_pumpkin|(skeleton|wither_skeleton)_skull|(zombie|player|creeper|dragon|piglin)_head)$/.test(name))) return null
    }
    return points
  }

  /** The raw packet item of a slot, as a click sends it for the held item. */
  heldItem (slot: number) {
    return this.slots[slot]?.raw ?? EMPTY_ITEM
  }

  /** The item in the selected hotbar slot without the `minecraft:` prefix, null for an empty hand. */
  held (): InventoryItem | null {
    const slot = this.slots[this.selected]
    return slot ? { name: shortName(slot.name), count: slot.count } : null
  }

  /** Totals per item name, largest first. */
  items (): InventoryItem[] {
    const totals = new Map<string, number>()
    for (const slot of this.slots) if (slot) totals.set(slot.name, (totals.get(slot.name) ?? 0) + slot.count)
    return [...totals].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  }

  /** Drops up to `count` of the named item from as many stacks as needed; resolves with the dropped amount once the server confirms. */
  drop (send: Send, name: string, count: number, now: number): Promise<number> {
    const actions = []
    let left = count
    for (let i = 0; i < SLOTS && left > 0; i++) {
      const slot = this.slots[i]
      if (!slot || slot.name !== name) continue
      const amount = Math.min(left, slot.count)
      actions.push({
        type_id: 'drop', legacy_type_id: 3, count: amount, randomly: false,
        source: { slot_type: { container_id: playerContainer(i), dynamic_container_id: undefined }, slot: i, stack_id: slot.stackId }
      })
      left -= amount
    }
    if (!actions.length) return Promise.reject(new Error(`Kein ${shortName(name)} im Inventar.`))
    const id = this.requestId()
    const total = count - left
    log(`Werfe ${total} ${name} aus ${actions.length} Stack(s), Anfrage ${id}. Quellen: ${actions.map(action => `${action.source.slot_type.container_id}[${action.source.slot}], Stack-ID ${action.source.stack_id}, Anzahl ${action.count}`).join('; ')}`)
    send('item_stack_request', { requests: [{ request_id: id, actions, custom_names: [], cause: 'chat_public' }] })
    return new Promise((resolve, reject) => this.pending.set(id, { total, deadline: now + RESPONSE_TIMEOUT_MS, resolve: resolve as (value: never) => void, reject }))
  }

  /** Moves one stack portion with a single `place` action; resolves with the server's answer, whether accepted or not. */
  place (send: Send, move: Move, now: number): Promise<StackResponse> {
    return this.move(send, move, now, false)
  }

  /** Exchanges two complete stacks, including their item metadata, after server confirmation. */
  swap (send: Send, move: Move, now: number): Promise<StackResponse> {
    return this.move(send, move, now, true)
  }

  private move (send: Send, move: Move, now: number, swap: boolean): Promise<StackResponse> {
    const list = (ref: SlotRef) => PLAYER_CONTAINERS.has(ref.container) ? this.slots : ref.container === CHEST_CONTAINER ? this.window?.slots : undefined
    const from = list(move.from); const to = list(move.to)
    if (!from || !to) return Promise.reject(new Error('Inventarfenster nicht geöffnet.'))
    const source = from[move.from.slot]
    const target = to[move.to.slot]
    const arriving = !swap && target ? target : source
    const replacements = [{ slots: to, index: move.to.slot, item: arriving && { ...arriving } }]
    if (swap) replacements.push({ slots: from, index: move.from.slot, item: target && { ...target } })
    const ref = (slot: SlotRef) => ({ slot_type: { container_id: slot.container, dynamic_container_id: undefined }, slot: slot.slot, stack_id: slot.stackId })
    const id = this.requestId()
    log(`Lege ${move.count} ${move.name} von ${move.from.container} ${move.from.slot} nach ${move.to.container} ${move.to.slot}, Anfrage ${id}.`)
    send('item_stack_request', { requests: [{ request_id: id, actions: [{ type_id: swap ? 'swap' : 'place', legacy_type_id: swap ? 2 : 1, ...(swap ? {} : { count: move.count }), source: ref(move.from), destination: ref(move.to) }], custom_names: [], cause: 'chat_public' }] })
    return new Promise((resolve, reject) => this.pending.set(id, { replacements, total: move.count, name: move.name, deadline: now + RESPONSE_TIMEOUT_MS, resolve: resolve as (value: never) => void, reject }))
  }

  /** Applies the server's answers: confirmed slots take the reported counts and stack IDs. */
  response (responses: unknown) {
    if (!Array.isArray(responses)) return
    for (const response of responses as StackResponse[]) {
      const pending = this.pending.get(response.request_id as number)
      if (!pending) continue
      this.pending.delete(response.request_id as number)
      if (response.status !== 'ok' && response.status !== 0) {
        log(`Anfrage ${response.request_id} abgelehnt: Status ${response.status}.`)
        if (pending.name !== undefined) (pending.resolve as (value: StackResponse) => void)(response)
        else pending.reject(new Error(`Der Server hat das Werfen abgelehnt (Status ${response.status}${response.status === 49 ? ': Quellslot oder Stack-ID ungültig' : ''}).`))
        continue
      }
      log(`Anfrage ${response.request_id} bestätigt: ${(response.containers ?? []).map(container =>
        (container.slot_type?.container_id ?? '?') + ' ' + (container.slots ?? []).map(entry => `${entry.slot}=${entry.count}`).join(',')).join('; ') || 'keine Slots'}.`)
      for (const container of response.containers ?? []) {
        const id = container.slot_type?.container_id
        const slots = PLAYER_CONTAINERS.has(id as string) ? this.slots : id === CHEST_CONTAINER && this.window ? this.window.slots : null
        if (!slots) continue
        for (const entry of container.slots ?? []) {
          const index = entry.slot as number
          if (!Number.isInteger(index) || index < 0 || index >= slots.length) continue
          const replacement = pending.replacements?.find(change => change.slots === slots && change.index === index)
          const slot = replacement ? replacement.item : slots[index]
          if (!entry.count) slots[index] = null
          else if (slot) slots[index] = { ...slot, count: entry.count, stackId: Number.isInteger(entry.item_stack_id) ? entry.item_stack_id! : slot.stackId }
          // A slot that was empty now holds the moved item; only a placement says which one.
          else if (pending.name !== undefined) slots[index] = { name: pending.name, count: entry.count, stackId: entry.item_stack_id ?? 0, raw: null }
        }
      }
      this.revision++
      if (pending.name !== undefined) (pending.resolve as (value: StackResponse) => void)(response)
      else (pending.resolve as (value: number) => void)(pending.total)
    }
  }

  /** Fails requests the server has not answered in time. */
  expire (now: number) {
    for (const [id, pending] of this.pending) {
      if (now < pending.deadline) continue
      this.pending.delete(id)
      log(`Anfrage ${id} ohne Antwort.`)
      pending.reject(new Error('Der Server hat nicht geantwortet.'))
    }
  }

  /** Forgets everything; called with every world reset. The registry is resent with the next start_game. */
  reset () {
    for (const pending of this.pending.values()) pending.reject(new Error('Verbindung getrennt.'))
    this.pending.clear()
    this.names.clear()
    this.slots.fill(null)
    this.armor.fill(undefined)
    this.window = null
    this.selected = 0
    if (this.known) this.revision++
    this.known = false
  }

  // Client request IDs are negative and odd, as the vanilla client numbers them.
  private requestId () {
    const id = this.nextRequestId; this.nextRequestId -= 2
    return id
  }

  private toSlot (item: unknown): Slot | null {
    const value = item as PacketItem | undefined
    if (!value || !value.network_id || !value.count) return null
    return { name: this.names.get(value.network_id) ?? '#' + value.network_id, count: value.count, stackId: value.has_stack_id ? value.stack_id ?? 0 : 0, raw: value }
  }
}
