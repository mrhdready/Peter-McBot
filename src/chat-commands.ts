import type { FarmAnchor } from './farming.js'
/*
 * Chat commands: a chat or whisper line that starts with the bot's name ("Peter go Haus", "@Peter, find diamond_ore")
 * is a command. Replies go to public chat. Navigation runs through the bot's command queue like a web request.
 */
import type { BotController, NavigationOrigin } from './bot.js'
import type { BotEvent } from './events.js'
import type { PlaceStore, Poi } from './places.js'
import type { Position } from './state.js'
import { WorldError, dimensionId } from './world.js'
import { shortName } from './inventory.js'
export { CHEST_IDS, chestStandSpot } from './inventory-actions.js'

type PendingGive = { player: string; name: string; count: number; requested: number | null }
const COOLDOWN_MS = 2000
const COME_DISTANCE = 2
// After walking up, the receiver must still be this close (horizontally) or the bot keeps the items.
const GIVE_REACH = 4
const INVENTORY_LINES = 8
const HELP = 'Befehle: hallo, go <Wegpunkt>, come, find <Block>, inventory, give <Item> [Anzahl], put <Item>|all [Anzahl], get <Item> [Anzahl], farming on|once|off [Wegpunkt], collect [<Item>|off], cook on|off [Wegpunkt], shepherd on|off [Wegpunkt], angler on|off, stop'
const MAX_AMOUNT = 2304
// The player name of commands from the web UI (see BotController and InventoryActions).
const WEB_UI = 'Web-UI'
const log = (message: string) => console.log('[chat] ' + message)
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export class ChatCommands {
  private prefix: RegExp
  private lastCommand = new Map<string, number>()

  constructor (private bot: BotController, private places: PlaceStore | null, private reach: number, name: string, private now = Date.now) {
    // The name may contain spaces; it must be followed by optional "," or ":" and then whitespace or the end.
    this.prefix = new RegExp('^\\s*@?' + escape(name).replace(/ /g, '\\s+') + '(?:\\s*[,:])?(?:\\s+(.*))?$', 'is')
    bot.events.subscribe(event => this.event(event))
  }

  private event (event: BotEvent) {
    if (event.type === 'chat' && event.kind !== 'bot') void this.handle(event.name, event.text)
    else if (event.type === 'job_report') this.say(event.text)
    // A mode's end is announced from its result; commands report through their own replies (chest summary, hand-over),
    // except chat navigations, whose end is announced here.
    else if (event.type === 'job_ended' && event.player === null) this.say(event.message)
    else if (event.type === 'job_ended' && event.job === 'navigate' && event.player !== WEB_UI) this.navigationEnded(event)
  }

  async handle (sender: string, message: string) {
    log(`<${sender}> ${message}`)
    const match = this.prefix.exec(message)
    if (!match) return
    const now = this.now()
    if (now - (this.lastCommand.get(sender) ?? -Infinity) < COOLDOWN_MS) return
    this.lastCommand.set(sender, now)
    const [word = '', ...rest] = (match[1] ?? '').trim().split(/\s+/)
    const argument = rest.join(' ')
    if (['go', 'come', 'give', 'put', 'get'].includes(word.toLowerCase())) this.bot.sleep.manualWork()
    try {
      switch (word.toLowerCase()) {
        case 'hallo': case 'hi': case 'hey': return this.say(`Hallo ${sender}!`)
        // Commands that move the bot or use a chest become scheduler commands: the mode waits until 30 s after them.
        case 'go': return await this.go(sender, argument)
        case 'come': return this.come(sender)
        case 'find': return await this.find(sender, argument)
        case 'inventory': case 'inv': return this.inventory()
        case 'give': return this.give(sender, rest)
        case 'put': return await this.put(sender, rest)
        case 'get': return await this.get(sender, rest)
        case 'farming': case 'farm': return await this.farming(sender, rest)
        case 'collect': return this.collect(rest)
        case 'cook': case 'koch': return await this.anchoredMode(rest, 'cook')
        case 'shepherd': case 'schäfer': case 'schaefer': return await this.anchoredMode(rest, 'shepherd')
        case 'angler': case 'fish': case 'angeln': return this.angling(rest)
        case 'stop': return this.stop()
        default: return this.say(HELP)
      }
    } catch (error) {
      log(`Fehler bei "${message}": ${error instanceof Error ? error.message : String(error)}`)
      this.say(error instanceof WorldError ? error.message : 'Das hat nicht geklappt.')
    }
  }

  private say (text: string) {
    log('> ' + text)
    this.bot.say(text)
  }

  private player (name: string) {
    const players = [...this.bot.state.players.values()]
    // Chat sender names may carry formatting codes (§x) or padding that add_player names do not.
    const plain = (text: string) => text.replace(/§./g, '').trim().toLowerCase()
    const found = players.find(player => player.name === name) ?? players.find(player => plain(player.name) === plain(name)) ?? null
    if (!found) log(`Absender ${JSON.stringify(name)} nicht unter sichtbaren Spielern: ${JSON.stringify(players.map(player => player.name))}`)
    return found
  }

  /**
   * Starts a navigation if the target lies within the loaded radius, or anywhere for `longRange` targets when the bot has
   * persistent navigation knowledge; answers either way.
   */
  private navigate (x: number, z: number, origin: NavigationOrigin, longRange = false) {
    const p = this.bot.state.position
    if (!p) return this.say('Meine Position ist gerade unbekannt.')
    const distance = Math.round(Math.hypot(x - p.x, z - p.z))
    if (distance > this.reach && !(longRange && this.bot.coarseSource)) return this.say(`${origin.label} ist zu weit weg (${distance} Blöcke).`)
    if (!this.bot.enqueue({ type: 'navigate', x, z, origin })) return this.say('Ich bin gerade beschäftigt, versuch es gleich nochmal.')
    this.say(`Unterwegs zu ${origin.label} (${distance} Blöcke).`)
    return true
  }

  private async go (sender: string, name: string) {
    if (!name) return this.say('Wohin? go <Wegpunkt>')
    const place = await this.place(name)
    if (place) this.navigate(place.x, place.z, { player: sender, label: place.name }, true)
  }

  private come (sender: string) {
    const player = this.player(sender)
    const p = this.bot.state.position
    if (!player) return this.say(`Ich sehe dich nicht, ${sender}.`)
    if (!p) return this.say('Meine Position ist gerade unbekannt.')
    // Stop COME_DISTANCE blocks short on the line from the bot, so the bot does not walk into the player.
    const dx = player.position.x - p.x; const dz = player.position.z - p.z; const d = Math.hypot(dx, dz)
    if (d <= COME_DISTANCE + .5) return this.say('Ich bin schon da.')
    const x = Math.floor(player.position.x - dx / d * COME_DISTANCE); const z = Math.floor(player.position.z - dz / d * COME_DISTANCE)
    this.navigate(x, z, { player: sender, label: sender })
  }

  private async find (sender: string, blockId: string) {
    if (!blockId) return this.say('Was soll ich suchen? find <Block>')
    const id = blockId.toLowerCase()
    const player = this.player(sender)
    const origin: Position | null = player ? player.position : this.bot.state.position
    const from = player ? 'von dir' : 'von mir'
    const result = await this.bot.state.searchBlocks(id, 1, origin).catch((error: unknown) => {
      if (!(error instanceof WorldError)) throw error
      if (error.status === 429) this.say('Suche läuft schon, versuch es gleich nochmal.')
      else if (error.message.startsWith('Unknown block ID')) this.say(`Den Block ${id} kenne ich nicht.`)
      else if (error.message === 'Invalid block ID') this.say(`"${blockId}" ist keine gültige Block-ID.`)
      else this.say('Suche nicht möglich: ' + error.message)
      return null
    })
    if (!result) return
    const name = result.blockId.replace(/^minecraft:/, '')
    const hit = result.hits[0]
    if (hit) return this.say(`Nächstes ${name}: ${hit.x} ${hit.y} ${hit.z} (${Math.round(hit.distance)} Blöcke ${from}).`)
    this.say(result.outcome === 'unknown'
      ? `Kein ${name} gefunden; die Umgebung ist noch nicht vollständig geladen.`
      : `Kein ${name} im geladenen Bereich.`)
  }

  private inventory () {
    const inventory = this.bot.state.inventory
    if (!inventory.known) return this.say('Mein Inventar ist noch unbekannt.')
    const items = inventory.items()
    if (!items.length) return this.say('Mein Inventar ist leer.')
    const shown = items.slice(0, INVENTORY_LINES).map(item => `${shortName(item.name)} ×${item.count}`)
    this.say('Inventar: ' + shown.join(', ') + (items.length > INVENTORY_LINES ? ` … +${items.length - INVENTORY_LINES} weitere` : ''))
  }

  /** give <item> [count]: walks up to the sender like come, then throws the items towards them. */
  private give (sender: string, words: string[]) {
    if (this.bot.inventoryActions.status().busy) return this.say('Es läuft bereits eine Inventaraktion.')
    const amountText = words.length > 1 && /^\d+$/.test(words.at(-1)!) ? words.pop()! : null
    const query = words.join(' ').toLowerCase()
    if (!query) return this.say('Was soll ich geben? give <Item> [Anzahl]')
    const requested = amountText === null ? null : Number(amountText)
    if (requested !== null && (requested < 1 || requested > 2304)) return this.say('Die Anzahl muss zwischen 1 und 2304 liegen.')
    if (!this.bot.state.inventory.known) return this.say('Mein Inventar ist noch unbekannt.')
    const items = this.bot.state.inventory.items()
    const wanted = shortName(query)
    let found = items.filter(item => shortName(item.name) === wanted)
    if (!found.length) found = items.filter(item => shortName(item.name).startsWith(wanted))
    if (!found.length) return this.say(`Ich habe kein ${wanted}.`)
    if (found.length > 1) return this.say('Mehrdeutig: ' + found.slice(0, 5).map(item => shortName(item.name)).join(', ') + (found.length > 5 ? ', …' : ''))
    const item = found[0]
    const player = this.player(sender)
    const p = this.bot.state.position
    if (!player) return this.say(`Ich sehe dich nicht, ${sender}.`)
    if (!p) return this.say('Meine Position ist gerade unbekannt.')
    const pending: PendingGive = { player: sender, name: item.name, count: requested ?? item.count, requested }
    const token = this.bot.inventoryActions.beginGive(item.name, requested, sender, (status, message) => this.giveWalked(pending, status, message))
    const dx = player.position.x - p.x; const dz = player.position.z - p.z; const d = Math.hypot(dx, dz)
    if (d <= COME_DISTANCE + .5) return this.handOver(pending)
    const x = Math.floor(player.position.x - dx / d * COME_DISTANCE); const z = Math.floor(player.position.z - dz / d * COME_DISTANCE)
    if (!this.navigate(x, z, { player: sender, label: sender, job: { id: 'give', token } })) {
      this.bot.inventoryActions.finishGive('Übergabe konnte nicht gestartet werden.')
    }
  }

  private giveResult (message: string, moved = 0) {
    this.bot.inventoryActions.finishGive(message, moved)
    this.say(message)
  }

  /** Throws the items if the receiver is still close; answers with what the server confirmed. */
  private handOver (pending: PendingGive) {
    const player = this.player(pending.player)
    const p = this.bot.state.position
    if (!player || !p || Math.hypot(player.position.x - p.x, player.position.z - p.z) > GIVE_REACH) {
      return this.giveResult(`Du bist weggelaufen, ${pending.player}. Ich behalte die Sachen.`)
    }
    const name = shortName(pending.name)
    const available = this.bot.state.inventory.items().find(item => item.name === pending.name)?.count ?? 0
    if (!available) return this.giveResult(`Ich habe kein ${name} mehr.`)
    const count = Math.min(pending.count, available)
    void this.bot.dropItems(pending.name, count, player.position).then(dropped => {
      this.giveResult(pending.requested !== null && dropped < pending.requested ? `Ich habe nur ${dropped} ${name}, hier sind sie.` : `Hier, ${dropped} ${name}.`, dropped)
    }, (error: unknown) => {
      log(`Werfen fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`)
      this.giveResult('Werfen fehlgeschlagen.')
    })
  }

  /** put <item> [count] | put all: stores items in the nearest chests. */
  private async put (sender: string, words: string[]) {
    if (words.length === 1 && words[0].toLowerCase() === 'all') {
      if (!this.bot.state.inventory.known) return this.say('Mein Inventar ist noch unbekannt.')
      if (!this.bot.state.inventory.items().length) return this.say('Mein Inventar ist leer.')
      return this.bot.inventoryActions.transfer({ player: sender, mode: 'put', all: true, query: 'all', name: null, requested: null }, text => this.say(text))
    }
    const parsed = this.amount(words, 'Was soll ich ablegen? put <Item>|all [Anzahl]')
    if (!parsed) return
    if (!this.bot.state.inventory.known) return this.say('Mein Inventar ist noch unbekannt.')
    const items = this.bot.state.inventory.items()
    const wanted = shortName(parsed.query)
    let found = items.filter(item => shortName(item.name) === wanted)
    if (!found.length) found = items.filter(item => shortName(item.name).startsWith(wanted))
    if (!found.length) return this.say(`Ich habe kein ${wanted}.`)
    if (found.length > 1) return this.say('Mehrdeutig: ' + found.slice(0, 5).map(item => shortName(item.name)).join(', ') + (found.length > 5 ? ', …' : ''))
    await this.bot.inventoryActions.transfer({ player: sender, mode: 'put', all: false, query: wanted, name: found[0].name, requested: parsed.requested }, text => this.say(text))
  }

  /** get <item> [count]: fetches items from the nearest chests; the name is matched against each chest's content. */
  private async get (sender: string, words: string[]) {
    const parsed = this.amount(words, 'Was soll ich holen? get <Item> [Anzahl]')
    if (!parsed) return
    if (!this.bot.state.inventory.known) return this.say('Mein Inventar ist noch unbekannt.')
    await this.bot.inventoryActions.transfer({ player: sender, mode: 'get', all: false, query: shortName(parsed.query), name: null, requested: parsed.requested }, text => this.say(text))
  }

  // "<item words> [count]" → the item query and the count (null for all); answers and returns null when invalid.
  private amount (words: string[], usage: string) {
    const rest = [...words]
    const amountText = rest.length > 1 && /^\d+$/.test(rest.at(-1)!) ? rest.pop()! : null
    const query = rest.join(' ').toLowerCase()
    if (!query || query === 'all') { this.say(usage); return null }
    const requested = amountText === null ? null : Number(amountText)
    if (requested !== null && (requested < 1 || requested > MAX_AMOUNT)) { this.say(`Die Anzahl muss zwischen 1 und ${MAX_AMOUNT} liegen.`); return null }
    return { query, requested }
  }

  private async anchoredMode (words: string[], id: 'cook' | 'shepherd') {
    const [action = '', ...placeWords] = words
    const mode = this.bot[id]
    const label = id === 'shepherd' ? 'Schäfer' : 'Koch'
    if (!action) {
      const status = mode.status()
      return this.say(`${label}: ${status.activity}.` + (status.lastSummary ? ' Zuletzt: ' + status.lastSummary : ''))
    }
    if (action === 'off' || action === 'aus') { if (!mode.off()) this.say(label + ' ist schon aus.'); return }
    if (action !== 'on' && action !== 'an') return this.say(`${id} on [Wegpunkt], ${id} off oder ${id} (Status)`)
    const p = this.bot.state.position
    if (!p) return this.say('Meine Position ist gerade unbekannt.')
    const session = this.bot.state.worldSession
    let anchor: FarmAnchor = { x: p.x, z: p.z, label: 'meiner Position' }
    if (placeWords.length) {
      const place = await this.place(placeWords.join(' '))
      if (!place) return
      if (session !== this.bot.state.worldSession) return this.say('Welt gewechselt; bitte erneut starten.')
      anchor = { x: place.x + .5, z: place.z + .5, label: place.name }
    }
    const error = mode.start(anchor)
    if (error) this.say(error)
  }

  private angling (words: string[]) {
    const action = words[0]?.toLowerCase()
    if (words.length > 1 || (action && !['on', 'an', 'off', 'aus'].includes(action))) return this.say('angler on, angler off oder angler (Status)')
    const mode = this.bot.angler
    if (!action) {
      const status = mode.status()
      return this.say(`Angler: ${status.activity}.` + (status.lastSummary ? ' Zuletzt: ' + status.lastSummary : ''))
    }
    if (action === 'off' || action === 'aus') { if (!mode.off()) this.say('Angler ist schon aus.'); return }
    const error = mode.start()
    if (error) this.say(error)
  }

  private collect (words: string[]) {
    if (words.length > 1) return this.say('collect [<Item>|off]')
    if (words[0]?.toLowerCase() === 'off') { if (!this.bot.collector.off()) this.say('Collector ist schon aus.'); return }
    const p = this.bot.state.position
    if (!p) return this.say('Meine Position ist gerade unbekannt.')
    const error = this.bot.collector.start({ x: p.x, z: p.z, label: 'meiner Position' }, words[0])
    if (error) this.say(error)
  }

  /** farming [on|once [place]] | farming off: anchor is the bot's position or a saved place; without arguments the status. */
  private async farming (sender: string, words: string[]) {
    const farm = this.bot.farm
    const [mode = '', ...placeWords] = words
    const action = mode.toLowerCase()
    if (!action) {
      const status = farm.status()
      if (!status.enabled) return this.say('Farming ist aus.' + (status.lastSummary ? ' Zuletzt: ' + status.lastSummary : ''))
      return this.say(`Farming ${status.once ? 'einmal' : 'an'} bei ${status.anchor?.label} (Radius ${status.radius}): ${status.activity}.` +
        (status.lastSummary ? ' Zuletzt: ' + status.lastSummary : ''))
    }
    if (action === 'off' || action === 'aus') { if (!farm.off()) this.say('Farming ist schon aus.'); return }
    if (action !== 'on' && action !== 'an' && action !== 'once') return this.say('farming on [Wegpunkt], farming once [Wegpunkt], farming off oder farming')
    const p = this.bot.state.position
    if (!p) return this.say('Meine Position ist gerade unbekannt.')
    let anchor: FarmAnchor = { x: p.x, z: p.z, y: p.y - 1.62, label: 'meiner Position' }
    const name = placeWords.join(' ')
    if (name) {
      const place = await this.place(name)
      if (!place) return
      anchor = { x: place.x + .5, z: place.z + .5, ...(place.y === undefined ? {} : { y: place.y }), label: place.name }
    }
    log(`farming ${action} von ${sender}`)
    const error = farm.start(anchor, action === 'once')
    if (error) this.say(error)
  }

  // Resolves a saved place of the current dimension by exact name, then unique prefix; answers and returns null otherwise.
  private async place (name: string): Promise<Poi | null> {
    if (!this.places) { this.say('Wegpunkte sind nicht verfügbar.'); return null }
    const dimension = dimensionId(this.bot.state.dimension)
    if (dimension === null) { this.say('Meine Dimension ist gerade unbekannt.'); return null }
    const wanted = name.replace(/\s+/g, ' ').toLowerCase()
    const { pois } = await this.places.list(dimension)
    let found: Poi[] = pois.filter(poi => poi.name.toLowerCase() === wanted)
    if (!found.length) found = pois.filter(poi => poi.name.toLowerCase().startsWith(wanted))
    if (!found.length) { this.say(`Wegpunkt "${name}" kenne ich nicht.`); return null }
    if (found.length > 1) { this.say('Mehrdeutig: ' + found.slice(0, 5).map(poi => poi.name).join(', ') + (found.length > 5 ? ', …' : '')); return null }
    return found[0]
  }

  private stop () {
    // Stop switches the mode off; its end is announced from the mode's result.
    const mode = this.bot.jobs.activeMode()
    if (mode && this.bot.jobs.modes[mode].off('Stopp', 'stopped')) { this.bot.enqueue('stop_navigation'); return }
    // A put/get run ends via its navigation or chest callbacks, which report what was moved.
    if (this.bot.inventoryActions.status().busy) { this.bot.enqueue('stop_navigation'); return }
    const active = ['planning', 'moving'].includes(this.bot.state.navigation.status)
    if (!active) return this.say('Ich laufe gerade nicht.')
    // A chat-started run reports its own end; only a web UI run needs a reply here.
    const fromChat = this.bot.navigationOrigin !== null
    this.bot.enqueue('stop_navigation')
    if (!fromChat) this.say('Angehalten.')
  }

  // Arrived and failed runs carry their line; stop and replacement end the command with a generic message.
  // A lost connection ends it before the client closes, and nobody would read the line.
  private navigationEnded (event: Extract<BotEvent, { type: 'job_ended' }>) {
    if (event.reason === 'disconnected') return
    if (event.status === 'done' || event.reason === 'unreachable') this.say(event.message)
    else this.say(`Weg zu ${event.label ?? 'Ziel'} abgebrochen.`)
  }

  // The walk to the receiver ended: hand over on arrival, otherwise end the give command like a navigation.
  private giveWalked (pending: PendingGive, status: string, message: string | null) {
    if (status === 'arrived') return this.handOver(pending)
    this.bot.inventoryActions.finishGive(`Übergabe an ${pending.player} abgebrochen.`, 0, status === 'error' ? 'unreachable' : 'stopped')
    if (status === 'error') this.say(`Weg zu ${pending.player} fehlgeschlagen: ${message ?? 'unbekannter Fehler'}`)
    else this.say(`Weg zu ${pending.player} abgebrochen.`)
  }
}
