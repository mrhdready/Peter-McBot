import type { WorldState, Position } from './state.js'
import { MAX_DROP, JUMP_SPEED, STEP_HEIGHT } from './terrain.js'

export { EYE_HEIGHT } from './pathfinder.js'
import { RoutePlanner, EYE_HEIGHT, type Target } from './pathfinder.js'
import { CoarsePlanner, coarseKey, type CoarseSource } from './coarse-planner.js'
import type { TrailNode } from './nav-archive.js'
import { dimensionId } from './world.js'
export type { Target } from './pathfinder.js'
type Send = (name: string, params: unknown) => void
const distance = (a: Target, b: Target) => Math.hypot(a.x - b.x, a.z - b.z)
const MAX_STALLED_REPLANS = 3
const CORRECTION_PATH_TOLERANCE = .5
const CORRECTION_HEIGHT_TOLERANCE = .1
const UNKNOWN_WAYPOINT_WAIT_MS = 3000
const log = (message: string) => console.log('[nav] ' + message)
const fixed = (n: number) => n.toFixed(2)
// Temporary diagnosis of a 3D-viewer/game yaw mismatch (docs/viewer-entities.md); remove once it is resolved.
export const DEBUG_YAW = process.env.VIEWER_DEBUG_YAW === '1'
const YAW_LOG_STEP = 30
function segmentDistance (p: Target, a: Target, b: Target) {
  const lx = b.x - a.x; const lz = b.z - a.z; const length = lx * lx + lz * lz
  const t = length > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * lx + (p.z - a.z) * lz) / length)) : 0
  return Math.hypot(p.x - (a.x + t * lx), p.z - (a.z + t * lz))
}
const GROUND_DAMPING = .546
const GROUND_FACTOR = .098
// Steady ground speed with full forward input, as in vanilla walking: about .216 blocks per tick (4.3 blocks/s).
const WALK_SPEED = GROUND_FACTOR / (1 - GROUND_DAMPING)
const CORNER_SPEED = WALK_SPEED / 3
// Target speed shrinks by this factor per block of remaining distance; slower than friction, so braking needs no reverse input.
const BRAKE_RATE = .35
const CORNER_RADIUS = .2
// Speed and input limit for steps, jumps, drops and airborne ticks, unchanged from the original slow movement.
const CAREFUL_SPEED = .06
const CAREFUL_INPUT_LIMIT = .3
const LOOKAHEAD = 8
const DOOR_WAIT_MS = 2000
const DOOR_CLOSE_TIMEOUT_MS = 10000
// Doors are closed again only within this horizontal distance; beyond it they stay open.
const DOOR_REACH = 4
const DOOR_PLAYER_DISTANCE = 2
// Long-distance navigation: the next segment is planned ahead once this few waypoints remain.
const LOOKAHEAD_WAYPOINTS = 8
// Wait this long for the chunks of the next segment before planning the coarse route again.
const SEGMENT_WAIT_MS = 10000
// Coarse replans count as progress once the bot got this much closer to the final target.
const LONG_PROGRESS = 16
// Coarse path nodes this close to the bot stay usable after a failed segment.
const BLOCK_KEEP_DISTANCE = 3
type LongRoute = {
  target: Target; dimension: number; coarse: CoarsePlanner | null; path: TrailNode[]
  // Coarse path index of the current segment's start and goal, and the goal itself (the final target on the last segment).
  segmentStart: number; index: number; subgoal: Target | null
  blocked: Set<string>; replans: number; bestDistance: number; waitingSince: number | null
  lookahead: { planner: RoutePlanner; index: number; target: Target } | null; lookaheadFailed: boolean
}
const EMPTY_ITEM = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } }
const doorKey = (p: Position) => p.x + ':' + p.y + ':' + p.z
// pass: straight, level and edge-free, keep walking speed; corner: level turn on safe ground; stop: brake to the waypoint.
type WaypointKind = 'pass' | 'corner' | 'stop'
// A climb edge being walked: the shaft is the column of its lower end, the exit the waypoint beside the top.
type Climb = { up: boolean; shaft: { x: number; z: number }; exit: Position; from: Position; to: Position }
// True once p has passed waypoint b on the line from a to b and is still within the same row of blocks.
function crossed (p: Target, a: Target, b: Target) {
  const lx = b.x - a.x; const lz = b.z - a.z; const length = Math.hypot(lx, lz)
  if (length < .01) return true
  const along = ((p.x - b.x) * lx + (p.z - b.z) * lz) / length
  const lateral = Math.abs((p.x - b.x) * lz - (p.z - b.z) * lx) / length
  return along >= 0 && lateral <= .5
}

export class Navigator {
  private planner: RoutePlanner | null = null
  private planningOrigin: Position | null = null
  private session = 0
  private revision = 0
  private tick = 0n
  private tickBase = 0n
  private lastCorrection = -1n
  private velocity = { x: 0, z: 0 }
  private velocityY = -.0784
  private grounded = true
  private fallFrom = 0
  private settling = false
  private neutral = false
  private inputActive = false
  private teleportPending = false
  private jumping = false
  // A jump in place requested for pillaring, and the pitch held from its take-off until the landing.
  private jumpRequest: { pitch: number } | null = null
  private jumpPitch: number | null = null
  private waterExit = false
  private jumpReleased = false
  private progressAt = 0
  private bestDistance = Infinity
  private yaw = 0
  // What set the yaw of the next input packet, and the last yaw logged by DEBUG_YAW.
  private yawSource = 'walk'
  private loggedYaw: number | null = null
  private stalledReplans = 0
  private previousWaypoint: Position | null = null
  private waitingSince: number | null = null
  private doorPending: { key: string; door: Position; since: number } | null = null
  // Doors this bot opened; each is closed once the bot has been inside and left the door block.
  private openedDoors: Array<{ door: Position; entered: boolean; closeSince?: number; closeStartedAt?: number }> = []
  private allowed: ((p: Position) => boolean) | undefined
  // Targets outside the loaded chunks: a coarse route over the persistent knowledge, walked as live-planned segments.
  private long: LongRoute | null = null
  private clock = 0

  restrictTo (allowed?: (p: Position) => boolean) { this.allowed = allowed }

  constructor (private world: WorldState, private coarseSource: () => CoarseSource | null = () => null) {}
  get settlingMotion () { return this.settling || this.neutral }

  reset () {
    this.allowed = undefined; this.long = null
    this.world.navigation.path = []; this.planner = null; this.planningOrigin = null
    this.doorPending = null; this.openedDoors = []
    this.velocity = { x: 0, z: 0 }; this.neutral = false; this.inputActive = false; this.teleportPending = false; this.tick = 0n; this.tickBase = 0n; this.lastCorrection = -1n
    this.velocityY = -.0784; this.grounded = true; this.fallFrom = 0; this.settling = false
    this.jumping = false; this.jumpReleased = false; this.jumpRequest = null; this.jumpPitch = null
    this.waterExit = false
    this.world.navigation = { status: 'idle', target: null, feetY: null, path: [], remaining: 0, replans: 0, corrections: 0, message: null }
  }

  acknowledgeTeleport () { this.teleportPending = true }
  synchroniseTick (tick: bigint) { this.tickBase = tick - BigInt(this.world.tick); this.tick = tick }

  private settleFromRest () {
    const p = this.world.position
    if (this.world.status !== 'spawned' || !p || this.world.canStandAt(p.x, p.z, p.y - EYE_HEIGHT)) return false
    const feet = { ...p, y: p.y - EYE_HEIGHT }
    // Wake positions can be above the floor; use collision-checked gravity instead of snapping to a surface.
    if (!this.world.terrain.move(feet, 0, 0, -.0784, false, feet.y)) return false
    this.session = this.world.worldSession
    this.velocity = { x: 0, z: 0 }; this.velocityY = -.0784; this.grounded = false
    this.fallFrom = feet.y; this.settling = true; this.jumping = false
    return true
  }

  start (target: Target, now: number) {
    this.stop()
    this.world.navigation = { status: 'planning', target: { ...target }, feetY: null, path: [], remaining: 0, replans: 0, corrections: 0, message: null }
    const p = this.world.position
    if (this.world.status !== 'spawned' || !p) return this.fail('Bot ist nicht verbunden und gespawnt.')
    if (![target.x, target.z].every(n => Number.isInteger(n) && Math.abs(n) <= 30000000)) return this.fail('X und Z müssen ganzzahlige Blockkoordinaten sein.')
    const supported = this.world.terrain.canNavigateAt(p.x, p.z, p.y - EYE_HEIGHT)
    if (!supported && !this.settleFromRest()) {
      this.fail('Startposition hat keine bekannte, sichere Standfläche mit ausreichend Freiraum.')
      this.settling = false; this.neutral = false
      return
    }
    this.world.navigation.feetY = p.y - EYE_HEIGHT
    if (supported) {
      this.grounded = this.world.canStandAt(p.x, p.z, p.y - EYE_HEIGHT); this.fallFrom = p.y - EYE_HEIGHT; this.settling = false
      if (this.grounded) { this.waterExit = false; this.velocityY = -.0784 }
    }
    const targetColumn = this.world.chunks.get(Math.floor(target.x / 16) + ':' + Math.floor(target.z / 16))
    const source = this.coarseSource(); const dimension = dimensionId(this.world.dimension)
    // Columns inside the radius are listed before their data arrives; without data a long route plans the way there.
    if (!targetColumn?.sections?.size && source && dimension !== null) {
      this.long = { target: this.world.navigation.target!, dimension, coarse: null, path: [], segmentStart: 0, index: 0, subgoal: null,
        blocked: new Set(), replans: 0, bestDistance: distance(p, target), waitingSince: null, lookahead: null, lookaheadFailed: false }
    } else if (!targetColumn) return this.fail('Ziel liegt außerhalb der geladenen Chunks.')
    this.session = this.world.worldSession
    this.progressAt = now; this.clock = now
    this.stalledReplans = 0; this.waitingSince = null
    this.world.blockedDoors.clear()
    if (this.long) this.beginCoarse(now)
    else if (!this.settling) this.plan()
  }

  private beginCoarse (now: number) {
    const long = this.long!; const p = this.world.position!
    const source = this.coarseSource()
    if (!source) return this.fail('Weltwissen ist nicht verfügbar.')
    const start = { x: Math.floor(p.x), y: Math.round((p.y - EYE_HEIGHT) * 16) / 16, z: Math.floor(p.z) }
    long.coarse = new CoarsePlanner(source, long.dimension, start, long.target, long.blocked, now)
    long.path = []; long.segmentStart = 0; long.index = 0; long.subgoal = null; long.waitingSince = null
    long.lookahead = null; long.lookaheadFailed = false
    this.planner = null; this.planningOrigin = null
    this.world.navigation.path = []; this.world.navigation.remaining = 0; this.world.navigation.status = 'planning'
    this.progressAt = now
    log(`Langstrecke: Grobplanung von (${start.x}, ${start.y}, ${start.z}) nach (${long.target.x}, ${long.target.z}).`)
  }

  private stepCoarse (now: number) {
    const long = this.long!
    let path: TrailNode[] | null
    try { path = long.coarse!.step(now) } catch (error) { return this.fail(error instanceof Error ? error.message : String(error)) }
    if (!path) return
    long.coarse = null; long.path = path
    this.progressAt = now
    log(`Langstrecke: Grobpfad mit ${path.length} Knoten.`)
    this.nextSegment(now)
  }

  // The farthest coarse path node after `from` that lies in a loaded chunk at least one chunk inside the radius and is live navigable.
  private pickSubgoal (from: number): { index: number; target: Target } | null {
    const long = this.long!; const p = this.world.position!
    const cx = Math.floor(p.x / 16); const cz = Math.floor(p.z / 16); const margin = this.world.radius - 1
    for (let i = long.path.length - 1; i > from; i--) {
      const n = long.path[i]; const nx = Math.floor(n.x / 16); const nz = Math.floor(n.z / 16)
      const final = i === long.path.length - 1
      if (!this.world.chunks.get(nx + ':' + nz)?.sections?.size) continue
      // The final target only needs a loaded chunk; the live planner checks it like any normal target.
      if (final) return { index: i, target: long.target }
      if ((nx - cx) ** 2 + (nz - cz) ** 2 > margin * margin || !this.world.terrain.canNavigateAt(n.x + .5, n.z + .5, n.y)) continue
      return { index: i, target: { x: n.x, z: n.z, y: n.y } }
    }
    return null
  }

  private nextSegment (now: number) {
    const long = this.long!
    const nav = this.world.navigation
    nav.path = []; nav.remaining = 0; nav.status = 'planning'
    const next = this.pickSubgoal(long.index)
    if (!next) {
      if (long.waitingSince === null) { long.waitingSince = now; this.progressAt = now }
      if (now - long.waitingSince > SEGMENT_WAIT_MS) return this.segmentFailed('Nächster Abschnitt des Grobpfads ist live nicht erreichbar.')
      return
    }
    long.waitingSince = null; long.segmentStart = long.index; long.index = next.index; long.subgoal = next.target
    long.lookahead = null; long.lookaheadFailed = false
    const p = this.world.position!
    const remaining = distance(p, long.target)
    if (remaining < long.bestDistance - LONG_PROGRESS) { long.bestDistance = remaining; long.replans = 0 }
    this.stalledReplans = 0; this.progressAt = now
    nav.message = `Langstrecke: Abschnitt bis (${next.target.x}, ${next.target.z}), Grobpfad ${next.index}/${long.path.length - 1}.`
    log(nav.message)
    if (!this.settling) this.plan()
  }

  // Plans the following segment from the last waypoint while the bot still walks, then appends it without stopping.
  private stepLookahead () {
    const long = this.long!; const nav = this.world.navigation
    if (!long.subgoal || long.subgoal === long.target || long.lookaheadFailed || long.coarse || nav.path.length > LOOKAHEAD_WAYPOINTS || !nav.path.length) return
    const last = nav.path[nav.path.length - 1]
    try {
      if (!long.lookahead) {
        const next = this.pickSubgoal(long.index)
        if (!next) return
        long.lookahead = { planner: new RoutePlanner(this.world, { x: last.x, y: last.y + EYE_HEIGHT, z: last.z }, next.target, this.allowed), ...next }
      }
      const more = long.lookahead.planner.step()
      if (!more) return
      if (Math.abs(more[0].x - last.x) > 1e-6 || Math.abs(more[0].z - last.z) > 1e-6 || Math.abs(more[0].y - last.y) > 1e-6) throw new Error('Anschluss passt nicht')
      nav.path.push(...more.slice(1)); nav.remaining = nav.path.length
      long.segmentStart = long.index; long.index = long.lookahead.index; long.subgoal = long.lookahead.target; long.lookahead = null
      nav.message = `Langstrecke: Abschnitt bis (${long.subgoal.x}, ${long.subgoal.z}), Grobpfad ${long.index}/${long.path.length - 1}.`
      log(nav.message + ' (vorausgeplant)')
    } catch {
      // The segment is planned normally on arrival instead.
      long.lookahead = null; long.lookaheadFailed = true
    }
  }

  // A live segment of a long route failed: block that part of the coarse path for this run and plan the coarse route again.
  private segmentFailed (message: string) {
    const long = this.long
    if (!long || this.world.status !== 'spawned' || !this.world.position) return this.fail(message)
    if (++long.replans > MAX_STALLED_REPLANS) return this.fail('Langstrecke nach wiederholten Grob-Neuplanungen ohne Fortschritt abgebrochen: ' + message)
    const p = this.world.position
    for (let i = long.segmentStart + 1; i <= long.index && i < long.path.length; i++) {
      const n = long.path[i]
      if (Math.hypot(n.x + .5 - p.x, n.z + .5 - p.z) > BLOCK_KEEP_DISTANCE) long.blocked.add(coarseKey(n))
    }
    log(`Langstrecke: Abschnitt gescheitert (${message}); Grob-Neuplanung ${long.replans}/${MAX_STALLED_REPLANS}.`)
    this.world.navigation.message = message
    this.waitingSince = null; this.doorPending = null; this.stalledReplans = 0
    this.velocity = { x: 0, z: 0 }; this.neutral = this.inputActive
    if (!this.grounded && !this.world.terrain.canFloatAt(p.x, p.z, p.y - EYE_HEIGHT)) this.settling = true
    this.beginCoarse(this.clock)
  }

  stop (message = 'Navigation gestoppt.') {
    const active = ['planning', 'moving'].includes(this.world.navigation.status)
    this.world.navigation.path = []; this.planner = null; this.planningOrigin = null; this.doorPending = null; this.long = null
    if (active) {
      this.world.navigation.status = 'stopped'; this.world.navigation.message = message
      const p = this.world.position
      const supported = p !== null && this.world.canStandAt(p.x, p.z, p.y - EYE_HEIGHT)
      this.world.navigation.remaining = 0; this.neutral = this.inputActive || !supported; this.settling = !supported
    }
    if (this.grounded || this.waterExit || (this.world.position && this.world.terrain.inWater({ ...this.world.position, y: this.world.position.y - EYE_HEIGHT }))) this.velocity = { x: 0, z: 0 }
  }

  private fail (message: string) {
    if (['planning', 'moving'].includes(this.world.navigation.status) || this.settling) log(`Abbruch: ${message}`)
    this.stop(message)
    this.world.navigation.status = 'error'; this.world.navigation.message = message
  }

  private plan () {
    this.world.navigation.path = []; this.world.navigation.remaining = 0
    this.planningOrigin = null
    // A long route plans live only towards its current segment goal; without one the coarse route is still being prepared.
    if (this.long && !this.long.subgoal) { this.planner = null; this.world.navigation.status = 'planning'; return }
    try {
      const p = this.world.position!; const feet = p.y - EYE_HEIGHT
      this.planner = new RoutePlanner(this.world, p, this.long?.subgoal ?? this.world.navigation.target!, this.allowed)
      this.planningOrigin = { x: p.x, y: this.world.terrain.swimFeetAt(p.x, p.z, feet) ?? feet, z: p.z }
    }
    catch (error) { return this.segmentFailed(error instanceof Error ? error.message : String(error)) }
    this.revision = this.world.worldRevision
    this.world.navigation.status = 'planning'
  }

  private replan (message: string) {
    // Only replans without waypoint progress count towards the limit; `replans` stays the total for the status view.
    this.world.navigation.replans++
    this.waitingSince = null; this.doorPending = null
    if (++this.stalledReplans > MAX_STALLED_REPLANS) return this.segmentFailed('Navigation nach wiederholten Änderungen ohne Fortschritt abgebrochen: ' + message)
    log(`Neuplanung ${this.stalledReplans}/${MAX_STALLED_REPLANS} ohne Fortschritt (gesamt ${this.world.navigation.replans}), verbleibende Wegpunkte ${this.world.navigation.path.length}: ${message}`)
    this.world.navigation.message = message
    const p = this.world.position!
    if (this.grounded || this.world.terrain.canFloatAt(p.x, p.z, p.y - EYE_HEIGHT)) {
      this.velocity = { x: 0, z: 0 }; this.neutral = this.inputActive
      this.plan()
    } else {
      this.world.navigation.path = []; this.world.navigation.remaining = 0; this.world.navigation.status = 'planning'; this.settling = true
    }
  }

  serverCorrection (position: Position, tick?: bigint, delta?: Position, onGround?: boolean) {
    if (tick !== undefined) {
      if (tick <= this.lastCorrection) return false
      this.lastCorrection = tick
      if (tick > this.tick) this.tick = tick
    }
    this.world.position = { ...position }; this.world.lastServerPosition = { ...position }; this.world.positionSource = 'server'
    this.world.setCenter(position)
    const correctedWater = this.world.status === 'spawned' && this.world.terrain.inWater({ ...position, y: position.y - EYE_HEIGHT })
    if (['planning', 'moving'].includes(this.world.navigation.status) || this.settling || correctedWater) {
      this.world.navigation.corrections++
      const feet = position.y - EYE_HEIGHT
      this.grounded = this.world.canStandAt(position.x, position.z, feet) && onGround !== false
      this.velocityY = delta?.y ?? (this.grounded ? -.0784 : this.velocityY)
      this.world.navigation.feetY = feet
      if (this.grounded) { this.fallFrom = feet; this.waterExit = false }
      const water = this.world.terrain.inWater({ ...position, y: feet })
      // On a ladder or vine the server lifts or lowers the bot slowly and resets the fall distance; that is safe ground.
      const climbing = !water && this.world.terrain.climbableAt({ ...position, y: feet })
      if (climbing) { this.fallFrom = feet; this.jumping = true }
      // On a planned climb edge the server's lift, slide and rise out of the top all stay within the edge.
      const climb = this.climbSegment()
      const onClimb = climb !== null && this.onClimb(climb, position, feet)
      const landing = this.world.terrain.surfaceAt(position.x, position.z, feet + .0001, this.fallFrom - MAX_DROP)
      const waterLanding = this.world.terrain.swimFeetAt(position.x, position.z, feet)
      const waterFlight = !water && this.waterExit && waterLanding !== null
      if (!water && !climbing && !onClimb && ((this.velocityY > .0001 && !this.jumping && !this.waterExit) || this.velocityY > JUMP_SPEED + .0001 || feet > this.fallFrom + 1.26 || (!this.grounded && (feet < this.fallFrom - MAX_DROP - .0001 || (landing === null && !waterFlight))))) {
        log(`Unsichere Serverkorrektur: Füße ${fixed(feet)}, Fallstart ${fixed(this.fallFrom)}, vertikal ${fixed(this.velocityY)}, Boden ${this.grounded}, Sprung ${this.jumping}, Wasserausstieg ${this.waterExit}, Landung ${landing}.`)
        this.fail('Serverkorrektur verlässt den sicheren Bereich; Navigation gestoppt.')
        this.settling = false; this.neutral = false
      } else if (['planning', 'moving'].includes(this.world.navigation.status)) {
        if (this.world.navigation.status === 'planning') {
          // A correction while settling has no route to invalidate; resume the search once surfaced or landed.
          if (this.settling || !this.planner) return true
          const origin = this.planningOrigin
          const level = water ? waterLanding : feet
          const safe = this.grounded || (water && this.world.terrain.canFloatAt(position.x, position.z, feet))
          if (safe && origin && level !== null && Math.floor(origin.x) === Math.floor(position.x) && Math.floor(origin.z) === Math.floor(position.z) &&
              distance(origin, position) <= CORRECTION_PATH_TOLERANCE && Math.abs(origin.y - level) <= CORRECTION_HEIGHT_TOLERANCE) return true
          if (water && !safe) {
            this.planner = null; this.planningOrigin = null; this.settling = true
            return true
          }
          this.replan('Startposition während der Wegsuche geändert; Weg wird neu geplant.')
          return true
        }
        // Small corrections that keep the bot on its current path segment are accepted without replanning.
        const waypoint = this.world.navigation.path[0]; const previous = this.previousWaypoint
        const offPath = waypoint && previous ? segmentDistance(position, previous, waypoint) : Infinity
        const height = waypoint && previous ? Math.min(Math.abs(feet - previous.y), Math.abs(feet - waypoint.y)) : Infinity
        const keep = onClimb || this.world.navigation.status === 'moving' && (this.grounded || climbing || waterFlight || (water && this.world.terrain.canFloatAt(position.x, position.z, feet))) &&
          offPath <= CORRECTION_PATH_TOLERANCE && height <= (waterFlight || climbing ? 1.26 : water ? 1.1 : CORRECTION_HEIGHT_TOLERANCE)
        log(`Serverkorrektur: Abstand zum Weg ${fixed(offPath)}, Höhenabweichung ${fixed(height)}, ${keep ? 'übernommen' : 'Neuplanung'}`)
        if (keep) this.velocity = { x: 0, z: 0 }
        else this.replan('Serverkorrektur übernommen; Weg wird neu geplant.')
      }
    }
    return true
  }

  // The climb edge the bot is on: the previous waypoint and the next one are more than a block apart vertically (walked steps,
  // jumps and drops never are). The shaft is the column of the lower end.
  private climbSegment (): Climb | null {
    const previous = this.previousWaypoint; const waypoint = this.world.navigation.path[0]
    if (this.world.navigation.status !== 'moving' || !previous || !waypoint || Math.abs(waypoint.y - previous.y) <= 1 + 1e-4) return null
    const up = waypoint.y > previous.y; const low = up ? previous : waypoint
    return { up, shaft: { x: Math.floor(low.x), z: Math.floor(low.z) }, exit: up ? waypoint : previous, from: previous, to: waypoint }
  }

  // True while p is inside the climb: within the shaft and exit columns and between the two heights.
  private onClimb (climb: Climb, p: Position, feet: number) {
    const { from, to } = climb
    return feet >= Math.min(from.y, to.y) - .5 && feet <= Math.max(from.y, to.y) + 1.5 &&
      p.x >= Math.min(from.x, to.x) - 1 && p.x <= Math.max(from.x, to.x) + 1 && p.z >= Math.min(from.z, to.z) - 1 && p.z <= Math.max(from.z, to.z) + 1
  }

  // A blocked or unknown next waypoint makes this one a stop, so the bot brakes before the replan instead of running into it.
  private waypointKind (previous: Position, waypoint: Position, next: Position | undefined): WaypointKind {
    if (!next || !this.world.canStandAt(next.x, next.z, next.y) || this.doorToOpen(waypoint, next) || Math.abs(previous.y - waypoint.y) > 1e-4 || Math.abs(next.y - waypoint.y) > 1e-4 || this.nearDrop(waypoint)) return 'stop'
    const ix = waypoint.x - previous.x; const iz = waypoint.z - previous.z; const inLength = Math.hypot(ix, iz)
    const ox = next.x - waypoint.x; const oz = next.z - waypoint.z; const outLength = Math.hypot(ox, oz)
    if (inLength < .01 || outLength < .01) return 'corner'
    return (ix * ox + iz * oz) / (inLength * outLength) >= .999 ? 'pass' : 'corner'
  }

  // The closed door or gate in either block of a step that has to be opened because the step is blocked without it.
  private doorToOpen (from: Position, to: Position): Position | null {
    if (this.allowed) return null
    const door = this.world.closedDoorAt(to.x, to.z, to.y) ?? this.world.closedDoorAt(from.x, from.z, from.y)
    return door && this.world.terrain.transition(from, to.x, to.z) === null ? door : null
  }

  private clickDoor (send: Send, door: Position) {
    const state = this.world.doorAt(door.x, door.y, door.z)
    if (!state) return
    this.clickBlock(send, door, state.runtimeId, this.world.inventory.heldItem(0))
    // Flush the click even at rest, with the crosshair aimed at the clicked door half.
    this.lookAt(send, { x: door.x + .5, y: door.y + .5, z: door.z + .5 })
  }

  /**
   * Right-clicks a block with hotbar slot 0 (`held` is that slot's item) on the face that points towards the bot
   * (2 north, 3 south, 4 west, 5 east). The server handles the click only together with a following input packet.
   * `options` override face, click position and hotbar slot, e.g. face 1 (top) for planting on farmland.
   */
  clickBlock (send: Send, block: Position, runtimeId: number, held: unknown = EMPTY_ITEM, options: { face?: number; clickPos?: Position; hotbarSlot?: number } = {}) {
    const p = this.world.position
    if (!p) return
    const dx = p.x - block.x - .5; const dz = p.z - block.z - .5
    const face = options.face ?? (Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 5 : 4) : (dz > 0 ? 3 : 2))
    const click = options.clickPos ?? { x: face === 5 ? 1 : face === 4 ? 0 : .5, y: .5, z: face === 3 ? 1 : face === 2 ? 0 : .5 }
    this.yaw = Math.atan2(-(block.x + .5 - p.x), block.z + .5 - p.z) * 180 / Math.PI
    this.yawSource = 'click'
    send('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [],
      transaction_data: { action_type: 'click_block', trigger_type: 'player_input', block_position: { x: block.x, y: block.y, z: block.z }, face, hotbar_slot: options.hotbarSlot ?? 0, hand: 'main_hand',
        held_item: held, player_pos: { ...p }, click_pos: click, block_runtime_id: runtimeId, client_prediction: 'success', client_cooldown_state: 'off' } } })
  }

  /**
   * One input packet without moving that looks at `point` (yaw and pitch). `extra` adds input flags and packet fields,
   * e.g. `block_action` for breaking a block (verified live: flag `block_action` plus the action list).
   */
  lookAt (send: Send, point: Position, extra: { flags?: string[]; fields?: Record<string, unknown> } = {}) {
    const p = this.world.position
    if (!p) return
    this.yaw = Math.atan2(-(point.x - p.x), point.z - p.z) * 180 / Math.PI
    this.yawSource = 'look'
    const pitch = Math.atan2(p.y - point.y, Math.hypot(point.x - p.x, point.z - p.z)) * 180 / Math.PI
    this.sendInput(send, p, { x: 0, y: -.0784, z: 0 }, 0, this.grounded, false, { pitch, ...extra })
  }

  /** Uses the selected hotbar item in the air (cast/reel); a following input confirms the current look direction. */
  useItem (send: Send, slot: number) {
    const p = this.world.position
    if (!p) return
    send('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use', actions: [],
      transaction_data: { action_type: 'click_air', trigger_type: 'player_input', block_position: { x: 0, y: 0, z: 0 }, face: 0, hotbar_slot: slot, hand: 'main_hand',
        held_item: this.world.inventory.packetItem(slot), player_pos: { ...p }, click_pos: { x: 0, y: 0, z: 0 }, block_runtime_id: 0, client_prediction: 'success', client_cooldown_state: 'off' } } })
  }

  interactEntity (send: Send, id: string, point: Position, action: 'interact' | 'attack', slot: number) {
    const p = this.world.position
    const target = this.world.entities.get(id)
    if (!p || !target) return
    send('inventory_transaction', { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: 'item_use_on_entity', actions: [],
      transaction_data: { entity_runtime_id: BigInt(id), action_type: action, hotbar_slot: slot, hand: 'main_hand',
        held_item: this.world.inventory.packetItem(slot), player_pos: { ...p }, click_pos: { x: point.x - target.position.x, y: point.y - target.position.y, z: point.z - target.position.z } } } })
    this.lookAt(send, point)
  }

  /**
   * Jumps in place on the next tick (pillaring), looking down with `pitch` until the landing. Only while no navigation runs and
   * the bot stands still on the ground; returns false otherwise. Gravity and the landing are the settling ticks of `step`.
   */
  jump (pitch = 0) {
    if (['planning', 'moving'].includes(this.world.navigation.status) || this.settling || this.neutral || !this.grounded || !this.world.position) return false
    this.jumpRequest = { pitch }
    return true
  }

  /** True from a requested jump until the bot stands still on the ground again. */
  get airborne () { return this.jumpRequest !== null || this.settling || this.neutral || !this.grounded }

  /** Turns the bot towards a point with one input packet without moving it. */
  face (send: Send, toward: Target) {
    const p = this.world.position
    if (!p) return
    this.yaw = Math.atan2(-(toward.x - p.x), toward.z - p.z) * 180 / Math.PI
    this.yawSource = 'face'
    this.sendInput(send, p, { x: 0, y: -.0784, z: 0 }, 0, this.grounded)
  }

  // Clicks the door once, then waits for the server's block update; a door that stays closed is avoided by a replan.
  private openDoor (send: Send, door: Position, now: number) {
    if (!this.grounded) return
    const key = doorKey(door)
    if (this.doorPending?.key !== key) {
      this.doorPending = { key, door, since: now }
      this.velocity = { x: 0, z: 0 }; this.neutral = false
      log(`Öffne Tür/Tor bei (${door.x}, ${door.y}, ${door.z}).`)
      return this.clickDoor(send, door)
    }
    this.progressAt = now
    if (now - this.doorPending.since < DOOR_WAIT_MS) return
    // Both halves of a door count as blocked for the rest of this navigation.
    for (const dy of [-1, 0, 1]) if (this.world.doorAt(door.x, door.y + dy, door.z)) this.world.blockedDoors.add(doorKey({ ...door, y: door.y + dy }))
    log(`Tür/Tor bei (${door.x}, ${door.y}, ${door.z}) nach ${DOOR_WAIT_MS / 1000} s nicht geöffnet; gilt für diese Navigation als Wand.`)
    this.replan('Tür oder Tor ließ sich nicht öffnen; Weg wird ohne sie neu geplant.')
  }

  // Closes doors this bot opened once it has passed through, unless another player is close to the door.
  private closeDoors (send: Send, now: number) {
    const p = this.world.position
    if (!this.openedDoors.length) return false
    if (!p || this.world.status !== 'spawned' || this.world.worldSession !== this.session) { this.openedDoors = []; return false }
    let waiting = false
    let timeout = ''
    this.openedDoors = this.openedDoors.filter(entry => {
      if (timeout) return false
      const { door } = entry; const cx = door.x + .5; const cz = door.z + .5
      const distance = Math.hypot(p.x - cx, p.z - cz)
      const state = this.world.doorAt(door.x, door.y, door.z)
      if (state && !state.open) return false
      // The player box (half width .3) overlaps the door block.
      if (Math.abs(p.x - cx) < .8 && Math.abs(p.z - cz) < .8) { entry.entered = true; return true }
      if (!entry.entered) return distance <= DOOR_REACH
      if (distance > DOOR_REACH) { log(`Tür/Tor bei (${door.x}, ${door.y}, ${door.z}) außer Reichweite; bleibt offen.`); return false }
      waiting = true
      entry.closeStartedAt ??= now
      if (now - entry.closeStartedAt >= DOOR_CLOSE_TIMEOUT_MS) {
        timeout = `Server hat das Schließen der Tür/des Tors bei (${door.x}, ${door.y}, ${door.z}) innerhalb von ${DOOR_CLOSE_TIMEOUT_MS / 1000} Sekunden nicht bestätigt; Navigation abgebrochen. Tür/Tor möglicherweise noch offen.`
        return false
      }
      if (!state) return true
      if ([...this.world.players.values()].some(other => Math.hypot(other.position.x - cx, other.position.z - cz) <= DOOR_PLAYER_DISTANCE && Math.abs(other.position.y - EYE_HEIGHT - door.y) <= 3)) {
        return true
      }
      // Keep tracking until the server confirms closing; clicks are toggles, so never retry every tick.
      if (entry.closeSince !== undefined && now - entry.closeSince < DOOR_WAIT_MS) return true
      entry.closeSince = now
      log(`Schließe Tür/Tor bei (${door.x}, ${door.y}, ${door.z}).`)
      this.clickDoor(send, door)
      return true
    })
    if (timeout) {
      this.openedDoors = []
      this.fail(timeout)
    }
    return waiting
  }

  // True when any of the eight columns around p is a drop, a hole or unknown at p's feet height.
  private nearDrop (p: Position) {
    const bx = Math.floor(p.x); const bz = Math.floor(p.z)
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if ((dx || dz) && this.world.terrain.dropHazard(bx + dx, bz + dz, p.y)) return true
    }
    return false
  }

  // Target speed is the lowest allowed speed at any upcoming waypoint plus a braking margin for the distance to it.
  // The bot steers at the first waypoint it must not pass through, which lies on the same straight line.
  private speedProfile (p: Position, d: number) {
    const path = this.world.navigation.path
    let previous = this.previousWaypoint!; let travelled = d; let speed = WALK_SPEED; let aim = path[0]
    for (let i = 0; i < Math.min(path.length, LOOKAHEAD); i++) {
      const kind = this.waypointKind(previous, path[i], path[i + 1])
      speed = Math.min(speed, (kind === 'pass' ? WALK_SPEED : kind === 'corner' ? CORNER_SPEED : 0) + BRAKE_RATE * travelled)
      if (kind !== 'pass' || travelled > WALK_SPEED / BRAKE_RATE) break
      aim = path[i + 1]
      travelled += distance(path[i], path[i + 1]); previous = path[i]
    }
    return { speed, aim }
  }

  private move (send: Send, dx: number, dz: number, input: number, jump = false) {
    const p = this.world.position!
    const water = this.world.terrain.inWater({ ...p, y: p.y - EYE_HEIGHT })
    const damping = this.world.terrain.waterPhysicsAt({ ...p, y: p.y - EYE_HEIGHT }) ? .8 : this.grounded ? .546 : .91
    const motion = this.world.terrain.move({ x: p.x, y: p.y - EYE_HEIGHT, z: p.z }, dx, dz, jump ? JUMP_SPEED : this.velocityY, jump ? false : this.grounded, this.fallFrom)
    // Pushing against the wall of a ladder or vine is blocked horizontally on purpose: the collision lifts the bot.
    if (!motion || (!water && input > 0 && Math.hypot(dx, dz) > .001 && Math.hypot(motion.dx, motion.dz) < .0001 && motion.onGround &&
      !this.world.terrain.climbableAt({ ...p, y: p.y - EYE_HEIGHT }))) return false
    if (this.allowed && !this.allowed(motion.position)) return false
    this.velocity = { x: motion.dx, z: motion.dz }; this.velocityY = motion.velocityY; this.grounded = motion.onGround
    const stillWet = this.world.terrain.inWater(motion.position)
    if (water || stillWet) {
      const surface = this.world.terrain.swimFeetAt(p.x, p.z, p.y - EYE_HEIGHT)
      this.waterExit = true; this.fallFrom = Math.max(p.y - EYE_HEIGHT, surface === null ? p.y - EYE_HEIGHT : surface + .5)
      if (!['planning', 'moving'].includes(this.world.navigation.status)) this.session = this.world.worldSession
    }
    if (jump) this.jumping = true
    // Climbing resets the fall distance and leaves upward momentum like a jump.
    if (!stillWet && this.world.terrain.climbableAt(motion.position)) { this.fallFrom = motion.position.y; this.jumping = true }
    if (this.grounded) {
      if (!stillWet) this.fallFrom = motion.position.y
      this.jumping = false; this.waterExit = stillWet
    }
    const next = { ...motion.position, y: motion.position.y + EYE_HEIGHT }
    this.sendInput(send, next, { x: motion.dx * damping, y: motion.velocityY, z: motion.dz * damping }, input, motion.onGround, jump,
      { ascend: motion.ascend, ...(this.jumpPitch !== null ? { pitch: this.jumpPitch } : {}) })
    this.world.navigation.feetY = motion.position.y
    this.world.position = next; this.world.positionSource = 'predicted'; this.world.setCenter(next)
    return true
  }

  step (send: Send, now: number) {
    if (this.world.status !== 'spawned') return
    this.clock = now
    const waitingForDoors = this.closeDoors(send, now)
    if (waitingForDoors) {
      this.velocity = { x: 0, z: 0 }
      this.progressAt = now; this.bestDistance = Infinity
    }
    const position = this.world.position
    const water = position && this.world.terrain.inWater({ ...position, y: position.y - EYE_HEIGHT })
    if (position && this.waterExit && this.session === this.world.worldSession && !this.world.terrain.isKnownAt(position.x, position.z, position.y - EYE_HEIGHT)) {
      const message = 'Weltdaten im Wasser fehlen; Navigation gestoppt, Auftaucheingabe bleibt aktiv.'
      if (this.world.navigation.message !== message) this.fail(message)
      this.velocity = { x: 0, z: 0 }; this.neutral = false; this.settling = false
      // Let the server resolve buoyancy and collisions until the missing cells are known again.
      this.sendInput(send, position, { x: 0, y: 0, z: 0 }, 0, false, false, { ascend: true })
      return
    }
    // Safety input continues during idle, planning, Stop and route errors; it never drives horizontally.
    if (water && (waitingForDoors || this.settling || this.world.navigation.status !== 'moving')) {
      this.velocity = { x: 0, z: 0 }; this.neutral = false
      const wasSettling = this.settling
      this.settling = false
      if (!this.move(send, 0, 0, 0)) {
        if (this.world.navigation.message !== 'Auftauchen durch Hindernis oder unbekannte Weltdaten blockiert.') this.fail('Auftauchen durch Hindernis oder unbekannte Weltdaten blockiert.')
        this.settling = false; this.neutral = false
        this.sendInput(send, this.world.position!, { x: 0, y: 0, z: 0 }, 0, false, false, { ascend: true })
        return
      }
      const p = this.world.position!
      if (!this.world.terrain.canNavigateAt(p.x, p.z, p.y - EYE_HEIGHT)) { this.settling = true; return }
      if (wasSettling && this.world.navigation.status === 'planning') this.plan()
      if (waitingForDoors || this.world.navigation.status !== 'planning') return
    }
    if (this.jumpRequest && this.world.position && !['planning', 'moving'].includes(this.world.navigation.status)) {
      // Pillaring: one jump in place; the settling ticks below then carry the bot up and down until it lands.
      this.jumpPitch = this.jumpRequest.pitch; this.jumpRequest = null
      this.velocity = { x: 0, z: 0 }
      if (this.move(send, 0, 0, 0, true)) this.settling = !this.grounded
      else this.jumpPitch = null
      return
    }
    if (!this.settling && !['planning', 'moving'].includes(this.world.navigation.status)) this.settleFromRest()
    if (this.teleportPending && !this.settling && ['planning', 'moving'].includes(this.world.navigation.status) && this.world.position) {
      this.sendInput(send, this.world.position, { x: 0, y: -.0784, z: 0 }, 0, true)
      return
    }
    if ((this.neutral || this.settling) && this.world.position) {
      this.neutral = false
      if (this.settling) {
        if (!this.move(send, this.velocity.x * .91, this.velocity.z * .91, 0)) {
          this.fail('Keine sichere Landung innerhalb eines Blocks; manuell prüfen.')
          this.neutral = false; this.settling = false; return
        }
        if (this.grounded && this.world.canStandAt(this.world.position.x, this.world.position.z, this.world.position.y - EYE_HEIGHT)) {
          this.settling = false; this.velocity = { x: 0, z: 0 }; this.jumpPitch = null
          if (this.world.navigation.status === 'planning') this.plan()
        }
      } else this.sendInput(send, this.world.position, { x: 0, y: -.0784, z: 0 }, 0, true)
      return
    }
    if (waitingForDoors && this.world.position) {
      // Keep gravity and flotation active, but never leave a door before the server confirms closing.
      if (!this.move(send, 0, 0, 0)) this.fail('Keine sichere Warteposition beim Schließen der Tür oder des Tors.')
      return
    }
    const nav = this.world.navigation; const p = this.world.position
    if (!['planning', 'moving'].includes(nav.status) || !p) return
    if (this.world.worldSession !== this.session) return this.fail('Weltsitzung geändert; Navigation gestoppt.')
    if (this.long?.coarse) return this.stepCoarse(now)
    if (this.long && !this.long.subgoal && nav.status === 'planning') return this.nextSegment(now)
    if (nav.status === 'planning' && now - this.progressAt > 15000) return this.segmentFailed('Zeitlimit der Wegsuche erreicht (15 Sekunden).')
    if (nav.status === 'planning') {
      if (!this.planner) return
      try {
        const path = this.planner!.step()
        if (!path) return
        if (this.world.worldRevision !== this.revision && path.some(p => !this.world.terrain.canNavigateAt(p.x, p.z, p.y))) return this.replan('Weg während der Suche blockiert.')
        nav.path = path; nav.remaining = path.length; nav.status = 'moving'; this.planner = null; this.planningOrigin = null
        this.bestDistance = Infinity; this.progressAt = now
        this.previousWaypoint = { x: p.x, y: p.y - EYE_HEIGHT, z: p.z }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith('Kein Weg')) {
          const doors = this.world.describeDoors(p.x, p.z, p.y - EYE_HEIGHT)
          log(`Kein Weg; Türen/Tore im Umkreis von 8 Blöcken (Türöffnen ${this.world.openDoors && !this.allowed ? 'an' : 'aus'}): ${doors.length ? '' : 'keine'}`)
          for (const line of doors) log('  ' + line)
        }
        this.segmentFailed(message)
      }
      return
    }
    const path = this.world.navigation.path
    if (!path[0]) return
    const climb = this.climbSegment()
    if (!water && !climb && !this.world.canStandAt(p.x, p.z, p.y - EYE_HEIGHT) && !this.world.terrain.climbableAt({ ...p, y: p.y - EYE_HEIGHT }) && this.world.terrain.surfaceAt(p.x, p.z, p.y - EYE_HEIGHT + .0001, this.fallFrom - MAX_DROP) === null && this.world.terrain.swimFeetAt(p.x, p.z, p.y - EYE_HEIGHT) === null) return this.fail('Aktuelle Position ist nicht mehr sicher begehbar; Navigation gestoppt.')
    // Waypoints the bot passes through or rounds are consumed in the same tick, so it keeps sending input without a pause.
    for (;;) {
      const waypoint = path[0]
      // Unknown (e.g. reloading) waypoint data: stand still and wait briefly instead of replanning at once.
      if (this.grounded && !this.world.terrain.isKnownAt(waypoint.x, waypoint.z, waypoint.y)) {
        if (this.waitingSince === null) {
          this.waitingSince = now; this.velocity = { x: 0, z: 0 }; this.neutral = this.inputActive
          log(`Weltdaten am Wegpunkt (${fixed(waypoint.x)}, ${fixed(waypoint.y)}, ${fixed(waypoint.z)}) unbekannt; warte bis zu ${UNKNOWN_WAYPOINT_WAIT_MS / 1000} s.`)
        }
        if (now - this.waitingSince < UNKNOWN_WAYPOINT_WAIT_MS) return
        return this.replan('Weltdaten am Weg nach Wartezeit weiterhin nicht verfügbar.')
      }
      if (this.waitingSince !== null) { this.waitingSince = null; this.progressAt = now; this.bestDistance = Infinity }
      const door = this.doorToOpen({ x: p.x, y: p.y - EYE_HEIGHT, z: p.z }, waypoint)
      if (door) return this.openDoor(send, door, now)
      if (this.doorPending) {
        log(`Tür/Tor bei (${this.doorPending.door.x}, ${this.doorPending.door.y}, ${this.doorPending.door.z}) ist offen.`)
        this.openedDoors.push({ door: this.doorPending.door, entered: false })
        this.doorPending = null; this.progressAt = now; this.bestDistance = Infinity
      }
      if (!this.world.terrain.canNavigateAt(waypoint.x, waypoint.z, waypoint.y)) return this.replan('Weg blockiert oder Weltdaten nicht mehr verfügbar.')
      const kind = this.waypointKind(this.previousWaypoint!, waypoint, path[1])
      const d = distance(p, waypoint)
      const surfaceY = water ? this.world.terrain.swimFeetAt(p.x, p.z, p.y - EYE_HEIGHT) : null
      const waterLevel = this.world.terrain.swimFeetAt(waypoint.x, waypoint.z, waypoint.y)
      const onWaypointLevel = this.grounded && Math.abs(p.y - EYE_HEIGHT - waypoint.y) < .08 ||
        (surfaceY !== null && waterLevel !== null && Math.abs(surfaceY - waterLevel) <= .3 && this.world.terrain.canFloatAt(p.x, p.z, p.y - EYE_HEIGHT))
      // A careful segment brakes towards even a pass waypoint and approaches it without ever crossing it, so .08 also counts.
      const reached = onWaypointLevel && (d < .08 || (kind === 'corner' ? d < CORNER_RADIUS : kind === 'pass' && crossed(p, this.previousWaypoint!, waypoint)))
      if (!reached) break
      path.shift(); nav.remaining = path.length
      this.bestDistance = Infinity; this.progressAt = now
      this.previousWaypoint = { ...waypoint }; this.stalledReplans = 0
      if (!path.length && this.long && this.long.subgoal !== this.long.target) {
        // Intermediate goal of a long route: continue with the next segment, the run goes on.
        this.long.subgoal = null; this.velocity = { x: 0, z: 0 }; this.neutral = this.inputActive
        return this.nextSegment(now)
      }
      if (!path.length) {
        this.stop('Ziel laut Client-Prognose erreicht.'); nav.status = 'arrived'
      }
      if (kind === 'stop' || !path.length) return
    }
    const waypoint = path[0]
    const d = distance(p, waypoint)
    const remaining = d + Math.abs(p.y - EYE_HEIGHT - waypoint.y)
    if (remaining < this.bestDistance - .025) { this.bestDistance = remaining; this.progressAt = now }
    if (now - this.progressAt > 5000) {
      const previous = this.previousWaypoint!; const next = path[1]
      log(`Kein Fortschritt: Füße (${fixed(p.x)}, ${fixed(p.y - EYE_HEIGHT)}, ${fixed(p.z)}), am Boden ${this.grounded}, ` +
        `Geschwindigkeit ${fixed(Math.hypot(this.velocity.x, this.velocity.z))}, vorheriger Wegpunkt (${fixed(previous.x)}, ${fixed(previous.y)}, ${fixed(previous.z)}), ` +
        `Wegpunkt (${fixed(waypoint.x)}, ${fixed(waypoint.y)}, ${fixed(waypoint.z)}) Art ${this.waypointKind(previous, waypoint, next)} Abstand ${fixed(d)}, ` +
        `nächster ${next ? `(${fixed(next.x)}, ${fixed(next.y)}, ${fixed(next.z)})` : 'keiner'}, verbleibend ${path.length}`)
      return this.segmentFailed('Kein ausreichender Fortschritt; Navigation gestoppt.')
    }
    if (this.long) this.stepLookahead()
    // A climb edge is driven by the shared climbing controller until the bot stands at the height of its end; the last bit to
    // the end's centre is walked carefully like any step.
    const edge = this.climbSegment()
    if (edge && !(this.grounded && Math.abs(p.y - EYE_HEIGHT - waypoint.y) < .08)) {
      const feet = { x: p.x, y: p.y - EYE_HEIGHT, z: p.z }
      if (!this.onClimb(edge, p, feet.y)) return this.replan('Bot hat den Kletterweg verlassen.')
      const control = this.world.terrain.climbControl(feet, this.velocity, this.grounded, edge.shaft, edge.exit, edge.up)
      if (!control) return this.replan('Kletterweg hat keine Wand mehr zum Hochdrücken.')
      if (control.input > 0) this.yaw = Math.atan2(-control.dirX, control.dirZ) * 180 / Math.PI
      if (!this.move(send, control.x, control.z, control.input)) this.replan('Kletterschritt ist nicht sicher.')
      return
    }
    // Steps, jumps, drops and segments next to an edge keep the slow, careful approach; only safe level segments use walking speed.
    const previous = this.previousWaypoint!
    const careful = !this.grounded || Math.abs(previous.y - waypoint.y) > 1e-4 || this.nearDrop(previous) || this.nearDrop(waypoint)
    const { speed, aim } = careful ? { speed: Math.min(CAREFUL_SPEED, d * BRAKE_RATE), aim: waypoint } : this.speedProfile(p, d)
    const da = distance(p, aim)
    const fluid = this.world.terrain.waterPhysicsAt({ ...p, y: p.y - EYE_HEIGHT })
    const damping = fluid ? .8 : this.grounded ? GROUND_DAMPING : .91
    const factor = fluid ? .0196 : this.grounded ? GROUND_FACTOR : .0196
    const limit = factor * (careful ? CAREFUL_INPUT_LIMIT : 1)
    let ax = (da > .0001 ? (aim.x - p.x) / da * speed : 0) - this.velocity.x * damping
    let az = (da > .0001 ? (aim.z - p.z) / da * speed : 0) - this.velocity.z * damping
    const acceleration = Math.hypot(ax, az)
    if (acceleration > limit) { ax *= limit / acceleration; az *= limit / acceleration }
    const velocity = { x: this.velocity.x * damping + ax, z: this.velocity.z * damping + az }
    this.yaw = Math.atan2(-ax, az) * 180 / Math.PI
    const needsJump = !water && this.grounded && d <= 1.01 && waypoint.y > p.y - EYE_HEIGHT + STEP_HEIGHT + .0001 &&
      this.world.terrain.transition({ x: p.x, y: p.y - EYE_HEIGHT, z: p.z }, waypoint.x, waypoint.z) === null
    if (needsJump && !this.world.terrain.jumpTransition({ x: p.x, y: p.y - EYE_HEIGHT, z: p.z }, waypoint.x, waypoint.z)) return this.replan('Sprungbahn oder Landefläche ist nicht mehr frei.')
    if (!this.move(send, velocity.x, velocity.z, Math.hypot(ax, az) / factor, needsJump)) this.replan('Nächster Schritt oder Landebereich ist nicht sicher begehbar.')
  }

  private sendInput (send: Send, position: Position, velocity: Position, input: number, grounded: boolean, jump = false,
    look: { pitch?: number; flags?: string[]; fields?: Record<string, unknown>; ascend?: boolean } = {}) {
    const pitch = look.pitch ?? 0
    // Only turns of at least YAW_LOG_STEP degrees are logged, so walking straight stays quiet.
    if (DEBUG_YAW && (this.loggedYaw === null || Math.abs(((this.yaw - this.loggedYaw) % 360 + 540) % 360 - 180) >= YAW_LOG_STEP)) {
      log(`yaw sent ${fixed(this.yaw)} pitch ${fixed(pitch)} by ${this.yawSource} at ${fixed(position.x)} ${fixed(position.y)} ${fixed(position.z)}`)
      this.loggedYaw = this.yaw
    }
    this.yawSource = 'walk'
    this.world.yaw = this.yaw
    this.world.pitch = pitch
    this.inputActive = input > 0
    const yaw = this.yaw * Math.PI / 180
    // A jump is a one-tick press; release on the next input prevents repeated jumps.
    const held = jump || look.ascend === true
    const flags: string[] = held ? ['jump_down', 'jumping'] : []
    if (input > 0) flags.push('up')
    if (jump) flags.push('start_jumping')
    if (this.teleportPending) { flags.push('handled_teleport'); this.teleportPending = false }
    if (grounded) flags.push('vertical_collision')
    if (!held && this.jumpReleased) flags.push('jump_released_raw')
    if (held) {
      flags.push('jump_current_raw')
      if (!this.jumpReleased) flags.push('jump_pressed_raw')
    }
    this.jumpReleased = held
    if (look.flags) flags.push(...look.flags)
    const clockTick = this.tickBase + BigInt(this.world.tick)
    this.tick = clockTick > this.tick ? clockTick : this.tick + 1n
    send('player_auth_input', {
      pitch, yaw: this.yaw, head_yaw: this.yaw, position: { ...position },
      move_vector: { x: 0, z: input }, analogue_move_vector: { x: 0, z: input }, raw_move_vector: { x: 0, z: input },
      input_data: flags,
      input_mode: 'game_pad', play_mode: 'normal', interaction_model: 'crosshair', interact_rotation: { x: pitch, z: this.yaw },
      tick: this.tick, delta: { ...velocity },
      transaction: undefined, item_stack_request: undefined, block_action: undefined, vehicle_rotation: undefined, predicted_vehicle: undefined,
      camera_orientation: { x: -Math.sin(yaw), y: 0, z: Math.cos(yaw) },
      ...look.fields
    })
  }
}
