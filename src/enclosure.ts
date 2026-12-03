import type { Position } from './state.js'
import type { CollisionCell } from './terrain.js'

type World = { collisionAt (x: number, y: number, z: number): CollisionCell | null }
export type EnclosureAnchor = Position & { dimension: number }
export type EnclosureResult = { outcome: 'closed' | 'open' | 'unknown'; message: string; points: Position[] }
const GRID = 4
const EPS = .001
const key = (p: Position) => `${Math.round(p.x * GRID)}:${Math.round(p.y * 16)}:${Math.round(p.z * GRID)}`

/** A conservative escape search: a smaller body and permissive jumps include routes a calf could use.
 * Unknown terrain, deep falls, fluids and the search limit never establish enclosure.
 */
export class EnclosureScan {
  private queue: Position[] = []
  private seen = new Set<string>()
  private cells = new Map<string, CollisionCell | null>()
  private cursor = 0
  result: EnclosureResult | null = null

  constructor (private world: World, readonly anchor: Position, private radius = 24) {
    const p = { x: Math.round(anchor.x * GRID) / GRID, y: anchor.y, z: Math.round(anchor.z * GRID) / GRID }
    if (this.free(p) !== true || !this.surfaces(p.x, p.z, p.y - .08, p.y + .08).some(y => Math.abs(y - p.y) < .08)) {
      this.finish('unknown', 'Anker hat keine bekannte trockene Standfläche.'); return
    }
    this.add(p)
  }

  step () {
    const began = performance.now()
    for (let budget = 0; !this.result && budget < 64 && performance.now() - began < 4; budget++) {
      const p = this.queue[this.cursor++]
      if (!p) {
        // A raised launch surface can carry a jump across intervening lower cells. The local search
        // cannot prove such trajectories safe near the boundary, so never certify these as enclosed.
        const columns = new Set(this.queue.map(p => `${Math.round(p.x * GRID)}:${Math.round(p.z * GRID)}`))
        const floor = Math.min(...this.queue.map(p => p.y))
        const uncertain = this.queue.some(p => {
          if (p.y <= floor + .1) return false
          for (let dx = -16; dx <= 16; dx++) for (let dz = -16; dz <= 16; dz++) {
            if (dx * dx + dz * dz <= 256 && !columns.has(`${Math.round(p.x * GRID) + dx}:${Math.round(p.z * GRID) + dz}`)) return true
          }
          return false
        })
        this.finish(uncertain ? 'unknown' : 'closed', uncertain ? 'Erhöhte Absprungfläche nahe der Grenze; Ausbruch nicht sicher ausgeschlossen.' : 'Gehege geschlossen')
        break
      }
      if (Math.max(Math.abs(p.x - this.anchor.x), Math.abs(p.z - this.anchor.z)) >= this.radius) {
        this.finish('open', 'Bereich offen oder größer als der Prüfradius.'); break
      }
      if (this.queue.length > 20000 || Math.abs(p.y - this.anchor.y) > 8) { this.finish('unknown', 'Gehege überschreitet das Prüflimit.'); break }
      for (const [dx, dz] of [[.25, 0], [-.25, 0], [0, .25], [0, -.25], [.25, .25], [.25, -.25], [-.25, .25], [-.25, -.25]]) {
        const x = p.x + dx; const z = p.z + dz
        const heights = this.surfaces(x, z, p.y - 2, p.y + 1.25)
        // Also probe an unsupported exit; a hole/deep drop cannot be used to certify a boundary.
        if (!heights.length) {
          const passage = this.passage(p, { x, y: p.y, z })
          if (passage !== false) { this.finish('unknown', 'Unbekannter Boden, Wasser oder tiefer Absatz am Gehege.'); break }
        }
        for (const y of heights) {
          const next = { x, y, z }
          if (this.seen.has(key(next))) continue
          const free = this.free(next)
          if (free === false) continue
          const passage = this.passage(p, next)
          if (passage === false) continue
          if (free === null || passage === null) { this.finish('unknown', 'Gehegegrenze noch nicht vollständig bekannt oder im Wasser.'); break }
          this.add(next)
        }
        if (this.result) break
      }
    }
    return this.result
  }

  private read (x: number, y: number, z: number) {
    const id = `${x}:${y}:${z}`
    if (!this.cells.has(id)) this.cells.set(id, this.world.collisionAt(x, y, z))
    return this.cells.get(id)!
  }

  private surfaces (x: number, z: number, min: number, max: number) {
    const ys = new Set<number>()
    for (let by = Math.floor(min) - 1; by <= Math.floor(max); by++) {
      const cell = this.read(Math.floor(x), by, Math.floor(z))
      if (!cell) continue
      // Fences are not support for the bot, but their tops can still provide animal escape routes.
      for (const b of cell.boxes) {
        const y = by + b[4]
        if (y >= min - EPS && y <= max + EPS && x >= Math.floor(x) + b[0] - EPS && x <= Math.floor(x) + b[3] + EPS &&
          z >= Math.floor(z) + b[2] - EPS && z <= Math.floor(z) + b[5] + EPS) ys.add(y)
      }
    }
    return [...ys]
  }

  private free (p: Position): boolean | null {
    let unknown = false
    // shortcut: the .002 × .5 probe deliberately overestimates calf mobility; upgrade before adding smaller animal species.
    for (let x = Math.floor(p.x - EPS); x <= Math.floor(p.x + EPS); x++) {
      for (let z = Math.floor(p.z - EPS); z <= Math.floor(p.z + EPS); z++) {
        // Shapes such as fences extend above their owning block.
        for (let y = Math.floor(p.y) - 1; y <= Math.floor(p.y + .5 - EPS); y++) {
          const cell = this.read(x, y, z)
          if (!cell || cell.water) { unknown = true; continue }
          if (cell.boxes.some(b => p.x + EPS > x + b[0] && p.x - EPS < x + b[3] &&
            p.z + EPS > z + b[2] && p.z - EPS < z + b[5] && p.y + .5 > y + b[1] + EPS && p.y < y + b[4] - EPS)) return false
        }
      }
    }
    return unknown ? null : true
  }

  private passage (a: Position, b: Position): boolean | null {
    let unknown = false
    // Include intermediate jump heights rather than assuming a wall is a boundary just because walking fails.
    for (let lift = 0; lift <= 1.25; lift += .25) {
      let blocked = false; let uncertain = false
      const y = Math.max(a.y, b.y) + lift
      for (let i = 0; i <= 8; i++) {
        const free = this.free({ x: a.x + (b.x - a.x) * i / 8, y, z: a.z + (b.z - a.z) * i / 8 })
        if (free === false) { blocked = true; break }
        if (free === null) uncertain = true
      }
      if (!blocked && !uncertain) return true
      unknown ||= !blocked && uncertain
    }
    return unknown ? null : false
  }
  private add (p: Position) { this.seen.add(key(p)); this.queue.push(p) }
  private finish (outcome: EnclosureResult['outcome'], message: string) { this.result = { outcome, message, points: outcome === 'closed' ? this.queue : [] } }
}

export class EnclosureArea {
  private levels = new Map<string, number[]>()
  constructor (readonly points: Position[]) {
    for (const p of points) {
      const id = `${Math.round(p.x * GRID)}:${Math.round(p.z * GRID)}`
      this.levels.set(id, [...(this.levels.get(id) ?? []), p.y])
    }
  }
  contains (p: Position, tolerance = .3) {
    return this.levels.get(`${Math.round(p.x * GRID)}:${Math.round(p.z * GRID)}`)?.some(y => Math.abs(p.y - y) <= tolerance) ?? false
  }
}
