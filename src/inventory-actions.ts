import type { BotController, ChestResult, ChestStop } from './bot.js'
import type { Position } from './state.js'
import { WorldError } from './world.js'
import { CHEST_CONTAINER, nextTransfer, playerContainer, shortName, type Slot, type TransferStep } from './inventory.js'
import { jobResult, type JobReason } from './jobs.js'
import { STORAGE_IDS } from './storage-blocks.js'
import { StorageRouting } from './storage-routing.js'

// A put/get run over up to MAX_CHESTS chests. `name` is the full item name; get resolves exact IDs from the registry before chest prefixes,
// and null for "put all". `query` is what the player typed.
type ChestRun = {
  token: number; player: string; mode: 'put' | 'get'; all: boolean; query: string; name: string | null; requested: number | null
  moved: number; opened: number; tried: number; candidates: Position[]; routing: StorageRouting; lastStop: ChestStop | null; problem: string | null
}

// Every chest kind counts; ender chests, barrels and shulker boxes do not.
export const CHEST_IDS = STORAGE_IDS.filter(id => id !== 'barrel')
// Interaction reach from the bot's eyes to the chest centre, with some margin below the vanilla 6 blocks.
const CHEST_REACH = 4.5
const MAX_CHESTS = 5
// Unreachable chests do not count against MAX_CHESTS; this bounds how many are tried at all.
const MAX_CANDIDATES = 10
const chestLabel = (count: number) => count === 1 ? '1 Kiste' : `${count} Kisten`
const log = (message: string) => console.log('[inventory] ' + message)

/** The nearest free neighbour column of a chest (also diagonal) to stand on, with the feet at most one block above or below it. */
export function chestStandSpot (world: { canStandAt (x: number, z: number, feetY: number): boolean }, chest: Position, from: Position) {
  let best: { x: number; z: number; distance: number } | null = null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const x = chest.x + dx; const z = chest.z + dz
    if (![chest.y, chest.y - 1, chest.y + 1].some(feetY => world.canStandAt(x + .5, z + .5, feetY))) continue
    const distance = Math.hypot(x + .5 - from.x, z + .5 - from.z)
    if (!best || distance < best.distance) best = { x, z, distance }
  }
  return best
}

export class InventoryActions {
  private chestRun: ChestRun | null = null
  private chestToken = 0
  private search: AbortController | null = null
  private report: (text: string) => void = () => {}
  private busy = false
  private action: 'put' | 'get' | 'drop' | 'give' | null = null
  private item: string | null = null
  private requested: number | null = null
  private moved = 0
  private activity = ''
  private lastSummary = ''
  // The scheduler's token of the running give/put/get/drop command.
  private command: number | null = null
  // The give walk under way and who gets its end; a newer give replaces it.
  private give: { token: number; walked: (status: string, message: string | null) => void } | null = null
  private giveToken = 0

  constructor (private bot: BotController, private reach: number) {}

  status () {
    return { busy: this.busy, action: this.action, item: this.item, requested: this.requested, moved: this.moved, activity: this.activity, lastSummary: this.lastSummary }
  }

  private say (text: string) {
    this.activity = text
    this.lastSummary = text
    this.report(text)
  }

  // Ends the command with the last summary; `reason` says why it ended early.
  private complete (reason: JobReason = 'finished', message = this.lastSummary || this.activity, remaining?: number) {
    if (!this.busy) return
    this.busy = false
    const command = this.command; this.command = null
    this.bot.jobs.finishCommand(command, jobResult(reason, message, { moved: this.moved, ...(remaining === undefined ? {} : { remaining }) }))
  }

  private begin (action: 'put' | 'get' | 'drop' | 'give', item: string, count: number | null, report = (_text: string) => {}, player = 'Web-UI') {
    if (this.bot.inspection?.status().busy) throw new WorldError('Es läuft bereits eine Lagerinspektion.', 409)
    if (this.busy) throw new WorldError('Es läuft bereits eine Inventaraktion.', 409)
    if (this.bot.state.status !== 'spawned' || !this.bot.state.position) throw new WorldError('Bot ist nicht verbunden.', 409)
    if (!this.bot.state.inventory.known) throw new WorldError('Mein Inventar ist noch unbekannt.', 409)
    this.report = report
    this.busy = true; this.action = action; this.item = item; this.requested = count; this.moved = 0
    this.activity = action === 'give' ? 'Übergabe an Spieler läuft …' : action === 'drop' ? 'Abwerfen läuft …' : 'Suche nahe Kisten …'
    this.lastSummary = ''
    this.bot.sleep.manualWork()
    this.command = this.bot.jobs.beginCommand(action, player, item)
  }

  /**
   * Starts a give command; `walked` gets the end of its walk to the receiver (navigation origin `job: {id: 'give', token}`
   * with the returned token).
   */
  beginGive (item: string, count: number | null, player = '', walked: (status: string, message: string | null) => void = () => {}) {
    this.begin('give', item, count, undefined, player)
    this.give = { token: ++this.giveToken, walked }
    return this.give.token
  }

  /** The give walk with `token` ended; only the newest one is handed on. */
  giveNavigationEnded (token: number, status: string, message: string | null) {
    const give = this.give
    if (give?.token !== token) return
    this.give = null
    give.walked(status, message)
  }

  finishGive (message: string, moved = 0, reason: JobReason = 'finished') {
    this.give = null
    if (!this.busy || this.action !== 'give') return
    this.moved = moved; this.say(message); this.complete(reason)
  }

  /** Starts a UI action; null means all of this item, never the whole inventory. */
  execute (action: unknown, item: unknown, count: unknown) {
    if (!['put', 'get', 'drop'].includes(action as string) || typeof item !== 'string' || !/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(item) || item.length > 110 || item === 'all' ||
      (count !== null && (!Number.isInteger(count) || (count as number) < 1 || (count as number) > 2304))) throw new WorldError('Aktion, Item-ID und Anzahl (1–2304 oder Alles) angeben.')
    if (this.bot.inspection?.status().busy) throw new WorldError('Es läuft bereits eine Lagerinspektion.', 409)
    if (this.busy) throw new WorldError('Es läuft bereits eine Inventaraktion.', 409)
    if (this.bot.state.status !== 'spawned' || !this.bot.state.position || !this.bot.state.inventory.known) throw new WorldError('Bot oder Inventar ist noch nicht bereit.', 409)
    const mode = action as 'put' | 'get' | 'drop'
    const requested = count as number | null
    let name = item
    if (mode !== 'get') {
      const found = this.bot.state.inventory.items().find(entry => entry.name === item || shortName(entry.name) === item)
      if (!found) throw new WorldError(`Kein ${shortName(item)} im Inventar.`, 409)
      name = found.name
    }
    if (mode !== 'drop') {
      // transfer claims the lock synchronously before the search yields.
      const work = this.transfer({ player: 'Web-UI', mode, all: false, query: shortName(name), name: mode === 'put' ? name : null, requested })
      void work.catch(error => { this.say(error instanceof Error ? error.message : String(error)); this.complete() })
      return
    }
    this.begin(mode, name, requested)
    this.bot.stopInventoryNavigation()
    void this.bot.dropItems(name, requested ?? 2304).then(dropped => {
      this.moved = dropped
      this.say(requested !== null && dropped < requested ? `Nur ${dropped} von ${requested} ${shortName(name)} abgeworfen.` : `${dropped} ${shortName(name)} abgeworfen.`)
    }, (error: unknown) => { this.say('Abwerfen fehlgeschlagen: ' + (error instanceof Error ? error.message : String(error))); this.complete('inventory_error') })
      .finally(() => this.complete())
  }

  async transfer (base: Pick<ChestRun, 'player' | 'mode' | 'all' | 'query' | 'name' | 'requested'>, report?: (text: string) => void) {
    this.begin(base.mode, base.query, base.requested, report, base.player)
    const search = new AbortController()
    this.search = search
    try { await this.startChestRun(base) }
    catch (error) {
      if (search.signal.aborted || (this.search && this.search !== search)) return
      this.search = null; this.complete('storage_error', error instanceof Error ? error.message : String(error)); throw error
    }
  }

  /** Stops a search immediately; an open chest settles its pending transfer before reporting. */
  cancel () {
    if (this.search) {
      this.search.abort(); this.search = null
      this.say('Abgebrochen. 0 Gegenstände bewegt.'); this.complete('stopped')
    }
    if (this.chestRun && !this.bot.chestBusy) this.finishChestRun(this.chestRun, 'Abgebrochen.')
  }

  private async startChestRun (base: Pick<ChestRun, 'player' | 'mode' | 'all' | 'query' | 'name' | 'requested'>) {
    const p = this.bot.state.position
    if (!p) { this.say('Meine Position ist gerade unbekannt.'); this.complete(); return }
    const session = this.bot.state.worldSession
    const search = this.search
    // An exact item ID must not fall back to a different item when a chest lacks it (wheat → wheat_seeds).
    let name = base.name
    if (base.mode === 'get') {
      const ids = this.bot.state.inventory.itemIds()
      name = ids.find(id => id === base.query || shortName(id) === base.query) ?? null
      if (!name) {
        const matches = ids.filter(id => shortName(id).startsWith(base.query))
        if (matches.length > 1) {
          this.search = null
          this.say('Mehrdeutig: ' + matches.slice(0, 5).map(shortName).join(', ') + (matches.length > 5 ? ', …' : ''))
          this.complete('error'); return
        }
        name = matches[0] ?? null
      }
    }
    const result = await this.bot.state.searchBlocks(STORAGE_IDS, 20, p, search?.signal).catch((error: unknown) => {
      if (this.search !== search) return null
      this.say(error instanceof WorldError && error.status === 429 ? 'Suche läuft schon, versuch es gleich nochmal.' : 'Kistensuche nicht möglich: ' + (error instanceof Error ? error.message : String(error)))
      return null
    })
    const routing = result ? await StorageRouting.load(this.bot, result.hits, hit => Math.hypot(hit.x + .5 - p.x, hit.z + .5 - p.z) <= this.reach) : null
    if (this.search !== search) return
    if (session !== this.bot.state.worldSession) { this.search = null; this.say('Welt gewechselt; Auftrag abgebrochen.'); this.complete(); return }
    this.search = null
    if (!result || !routing) { this.complete(); return }
    const candidates = routing.candidates
    if (!candidates.length) {
      this.say(result.outcome === 'unknown' ? 'Keine Kiste gefunden; die Umgebung ist noch nicht vollständig geladen.' : 'Keine Kiste in der Nähe.')
      this.complete(); return
    }
    const run: ChestRun = { ...base, name, token: ++this.chestToken, moved: 0, opened: 0, tried: 0, candidates, routing, lastStop: null, problem: null }
    this.chestRun = run
    log(`[chest] ${run.mode} ${run.query} (${run.requested ?? 'alles'}): ${candidates.length} Kiste(n) in Reichweite.`)
    this.activity = 'Kistensuche abgeschlossen; starte Umlagern.'
    this.nextChest(run)
  }

  // Walks to the next candidate, or opens it at once when it is already within reach.
  private nextChest (run: ChestRun): void {
    if (this.chestRun !== run) return
    if (run.opened >= MAX_CHESTS || run.tried >= MAX_CANDIDATES || !run.candidates.length) return this.finishChestRun(run)
    const p = this.bot.state.position
    if (!p) return this.finishChestRun(run, 'Meine Position ist gerade unbekannt.')
    const names = run.mode === 'put' ? [...this.putAmounts(run, this.bot.state.inventory.slotList(), 0).keys()] : [run.name ?? run.query]
    if (!names.length) return this.finishChestRun(run)
    const chest = run.routing.take(run.candidates, names, run.mode, p)!
    run.tried++
    this.activity = `Kiste ${run.tried}: ${chest.x} ${chest.y} ${chest.z}`
    if (Math.hypot(chest.x + .5 - p.x, chest.y + .5 - p.y, chest.z + .5 - p.z) <= CHEST_REACH) return this.openChest(run, chest)
    const best = chestStandSpot(this.bot.state, chest, p)
    if (!best) { log(`[chest] Kein Standplatz an (${chest.x}, ${chest.y}, ${chest.z}); nächste Kiste.`); return this.nextChest(run) }
    run.candidates.unshift(chest)
    if (!this.bot.enqueue({ type: 'navigate', x: best.x, z: best.z, origin: { player: run.player, label: `Kiste ${chest.x} ${chest.y} ${chest.z}`, job: { id: 'chest', token: run.token } } })) {
      return this.finishChestRun(run, 'Ich bin gerade beschäftigt, versuch es gleich nochmal.')
    }
  }

  navigationEnded (token: number, status: string): void {
    const run = this.chestRun
    if (!run || run.token !== token) return
    const chest = run.candidates.shift()!
    if (status === 'arrived') return this.openChest(run, chest)
    if (status === 'error') { log(`[chest] Kiste (${chest.x}, ${chest.y}, ${chest.z}) nicht erreichbar; nächste.`); return this.nextChest(run) }
    this.finishChestRun(run, 'Abgebrochen.')
  }

  private openChest (run: ChestRun, chest: Position): void {
    this.bot.useChest(chest, (inventory, window, moved) => this.chestStep(run, chest, inventory.slotList(), window.slots, moved)).then(
      result => this.chestDone(run, chest, result),
      (error: unknown) => this.finishChestRun(run, 'Abgebrochen: ' + (error instanceof Error ? error.message : String(error))))
  }

  // The next move inside an open chest. For get, the item name is resolved against this chest's content first.
  private chestStep (run: ChestRun, position: Position, own: (Slot | null)[], chest: (Slot | null)[], moved: number): TransferStep {
    if (this.chestRun !== run) return { stop: 'done' }
    this.moved = run.moved + moved
    const left = run.requested === null ? Infinity : run.requested - run.moved - moved
    if (run.mode === 'put') {
      if (left <= 0) return { stop: 'done' }
      return run.routing.depositStep(position, own, chest, this.putAmounts(run, own, moved), run.candidates, this.bot.state.position!)
    }
    if (run.name === null) {
      const names = [...new Set(chest.filter((slot): slot is Slot => slot !== null).map(slot => slot.name))]
      let found = names.filter(name => shortName(name) === run.query)
      if (!found.length) found = names.filter(name => shortName(name).startsWith(run.query))
      if (!found.length) return { stop: 'source_empty' }
      if (found.length > 1) { run.problem = 'Mehrdeutig: ' + found.slice(0, 5).map(shortName).join(', ') + (found.length > 5 ? ', …' : ''); return { stop: 'done' } }
      run.name = found[0]
    }
    return nextTransfer(chest, () => CHEST_CONTAINER, own, playerContainer, run.name, left)
  }

  private putAmounts (run: ChestRun, own: (Slot | null)[], moved: number) {
    const amounts = new Map<string, number>()
    for (const slot of own) if (slot && (run.all || slot.name === run.name)) {
      amounts.set(slot.name, (amounts.get(slot.name) ?? 0) + slot.count)
    }
    if (run.requested !== null) for (const [name, count] of amounts) amounts.set(name, Math.min(count, Math.max(0, run.requested - run.moved - moved)))
    return amounts
  }

  private chestDone (run: ChestRun, chest: Position, result: ChestResult): void {
    if (this.chestRun !== run) return
    if (result.storageError) {
      run.moved += result.moved; this.moved = run.moved
      this.chestRun = null; this.say(result.storageError); this.complete('storage_error'); return
    }
    run.lastStop = result.stop
    if (!result.opened) {
      if (result.stop === 'cancelled') return this.finishChestRun(run, 'Abgebrochen.')
      log(`[chest] Kiste (${chest.x}, ${chest.y}, ${chest.z}) ließ sich nicht öffnen; nächste.`)
      return this.nextChest(run)
    }
    run.opened++
    run.moved += result.moved
    this.moved = run.moved
    // A double chest opens both halves; the other half is no longer a candidate of its own.
    run.routing.opened(run.candidates, chest, result)
    if (run.problem) return this.finishChestRun(run, run.problem, false)
    const more = run.candidates.length > 0 && run.opened < MAX_CHESTS && run.tried < MAX_CANDIDATES
    const item = run.name ? shortName(run.name) : run.query
    switch (result.stop) {
      case 'done': return this.finishChestRun(run)
      case 'target_full':
        if (run.mode === 'get') { this.say('Mein Inventar ist voll.'); return this.finishChestRun(run) }
        if (more) this.say('Kiste voll, versuche die nächste.')
        return this.nextChest(run)
      case 'source_empty':
        if (run.mode === 'put') return this.finishChestRun(run)
        // Without a count the bot collects from every chest, so running dry in one is no news.
        if (more && run.requested !== null) this.say(result.moved ? `Hier nur ${result.moved} ${item}, versuche die nächste.` : `Hier kein ${item}, versuche die nächste.`)
        return this.nextChest(run)
      case 'cancelled': return this.finishChestRun(run, 'Abgebrochen.')
      case 'closed': return this.finishChestRun(run, 'Die Kiste wurde geschlossen.')
      case 'rejected': return this.finishChestRun(run, 'Der Server hat das Umlagern abgelehnt.')
      default: return this.finishChestRun(run, 'Die Kiste hat nicht geantwortet.')
    }
  }

  // Ends the run with a summary of what the server confirmed; `reason` explains an early end.
  private finishChestRun (run: ChestRun, reason?: string, summarize = true) {
    if (this.chestRun !== run) return
    this.chestRun = null
    const remaining = run.requested !== null ? Math.max(0, run.requested - run.moved) : run.mode === 'put'
      ? [...this.putAmounts(run, this.bot.state.inventory.slotList(), 0).values()].reduce((a, b) => a + b, 0) : 0
    const code: JobReason = reason?.startsWith('Abgebrochen') ? 'stopped' : !run.opened ? 'unreachable' : reason ? 'error' : run.mode === 'get' && run.lastStop === 'target_full' ? 'inventory_full' : remaining ? 'partial' : 'finished'
    if (!summarize) { log(`[chest] Ende: ${reason}`); this.complete(code, reason ?? ''); return this.say(reason ?? '') }
    const item = run.name ? shortName(run.name) : run.query
    const chests = chestLabel(run.opened)
    let summary: string
    if (run.mode === 'put') {
      const what = run.all ? `${run.moved} Gegenstände` : `${run.moved} ${item}`
      if (!run.opened) summary = 'Ich komme an keine Kiste heran.'
      else if (run.requested !== null && run.moved < run.requested && run.lastStop === 'source_empty') summary = `Ich hatte nur ${run.moved} ${item}, in ${chests} abgelegt.`
      else if (run.requested !== null && run.moved < run.requested) summary = `Nur ${run.moved} von ${run.requested} ${item} abgelegt (${chests}).`
      else summary = `${what} in ${chests} abgelegt.` + (run.lastStop === 'target_full' ? ' Der Rest passt nicht mehr.' : '')
    } else if (!run.opened) summary = 'Ich komme an keine Kiste heran.'
    else if (!run.moved) summary = run.lastStop === 'target_full' ? 'Nichts geholt.' : `Kein ${item} gefunden (${chests} durchsucht).`
    else if (run.requested !== null && run.moved < run.requested) summary = `Nur ${run.moved} von ${run.requested} ${item} geholt (${chests} durchsucht).`
    else summary = `${run.moved} ${item} aus ${chests} geholt.`
    if (run.mode === 'get' && run.requested === null && run.moved > 0 && run.lastStop === 'target_full') summary += ' Mein Inventar ist voll; ich konnte nicht alles holen.'
    log(`[chest] Ende: ${summary}${reason ? ' (' + reason + ')' : ''}`)
    const text = reason ? `${reason} ${summary}` : summary
    this.complete(code, text, run.mode === 'get' && run.requested === null ? undefined : remaining)
    this.say(text)
  }

}
