export type Box = readonly [number, number, number, number, number, number]
export type Feet = { x: number; y: number; z: number }
export type CollisionCell = { boxes: readonly Box[]; support: boolean; water?: boolean; climbable?: boolean }
type Obstacle = { box: Box; support: boolean }
export type Motion = { position: Feet; onGround: boolean; velocityY: number; dx: number; dz: number; ascend?: boolean }
export const STEP_HEIGHT = .5625
export const MAX_DROP = 1
export const JUMP_SPEED = .42
// Largest horizontal move per tick accepted by `move`: vanilla walking is about .216, sprinting about .28.
export const MAX_HORIZONTAL_STEP = .3
const CLIMB_LIMIT = .15
// Bedrock slides 1 block per 6 ticks on a climbable (live: vine, 9 blocks; Java clamps to .15).
const CLIMB_SLIDE = 1 / 6
const CLIMB_SPEED = .2
// Input while walking from the exit into the shaft (about .03 per tick on the ground), released once the bot is in it (live-verified).
const CLIMB_ENTRY_INPUT = .15
const EPS = 1e-4
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const
export type Column = { x: number; z: number }
export type ClimbControl = { x: number; z: number; input: number; dirX: number; dirZ: number }
const playerBox = (p: Feet): Box => [p.x - .3, p.y, p.z - .3, p.x + .3, p.y + 1.8, p.z + .3]
const overlap = (a: Box, b: Box, axis: number) => a[axis + 3] > b[axis] + EPS && a[axis] < b[axis + 3] - EPS
const collides = (a: Box, b: Box) => [0, 1, 2].every(axis => overlap(a, b, axis))

export class Terrain {
  constructor (private read: (x: number, y: number, z: number) => CollisionCell | null) {}

  private collect (area: Box): Obstacle[] | null {
    const result: Obstacle[] = []
    for (let x = Math.floor(area[0] + EPS); x <= Math.floor(area[3] - EPS); x++) {
      for (let y = Math.floor(area[1]); y <= Math.floor(area[4] - EPS); y++) {
        for (let z = Math.floor(area[2] + EPS); z <= Math.floor(area[5] - EPS); z++) {
          const cell = this.read(x, y, z)
          if (!cell) return null
          for (const b of cell.boxes) result.push({ support: cell.support, box: [x + b[0], y + b[1], z + b[2], x + b[3], y + b[4], z + b[5]] })
        }
      }
    }
    return result
  }

  inWater (p: Feet) {
    const a = playerBox(p)
    for (let x = Math.floor(a[0] + EPS); x <= Math.floor(a[3] - EPS); x++) {
      for (let z = Math.floor(a[2] + EPS); z <= Math.floor(a[5] - EPS); z++) {
        for (let y = Math.floor(p.y + EPS); y <= Math.floor(p.y + 1.5); y++) {
          if (this.read(x, y, z)?.water) return true
        }
      }
    }
    return false
  }

  // Bedrock's fluid effect box is inset by .1 horizontally and .4 vertically; wet feet alone do not apply water physics.
  waterPhysicsAt (p: Feet) {
    for (let x = Math.floor(p.x - .2 + EPS); x <= Math.floor(p.x + .2 - EPS); x++) {
      for (let z = Math.floor(p.z - .2 + EPS); z <= Math.floor(p.z + .2 - EPS); z++) {
        for (let y = Math.floor(p.y + .4 + EPS); y <= Math.floor(p.y + 1.4 - EPS); y++) {
          if (this.read(x, y, z)?.water) return true
        }
      }
    }
    return false
  }

  // Canonical upright feet height: eyes stay above source water, without entering the sprint-swimming pose.
  swimFeetAt (x: number, z: number, y: number): number | null {
    const bx = Math.floor(x); const bz = Math.floor(z)
    let top = Math.floor(y)
    if (!this.read(bx, top, bz)?.water) {
      if (this.read(bx, top - 1, bz)?.water) top--
      else if (this.read(bx, top - 2, bz)?.water) top -= 2
      else if (this.read(bx, top + 1, bz)?.water) top++
      else return null
    }
    // Bound recovery to the world's maximum vertical span; unknown data always stops the scan.
    for (let i = 0; i < 384; i++, top++) {
      const above = this.read(bx, top + 1, bz)
      if (!above) return null
      if (above.water) continue
      let feet = top + 1 - .5
      const obstacles = this.collect([x - .3, feet, z - .3, x + .3, top + 2.8, z + .3])
      if (!obstacles) return null
      // Shallow water can have a supporting floor above the nominal floating feet height.
      for (const o of obstacles) if (o.support && o.box[4] > feet && o.box[4] <= top + 1 && overlap(playerBox({ x, y: feet, z }), o.box, 0) && overlap(playerBox({ x, y: feet, z }), o.box, 2)) feet = o.box[4]
      return obstacles.some(o => collides(playerBox({ x, y: feet, z }), o.box)) ? null : feet
    }
    return null
  }

  // Like vanilla, only the block at the feet position decides whether the player is on a ladder or vine.
  climbableAt (p: Feet) {
    return this.read(Math.floor(p.x), Math.floor(p.y + EPS), Math.floor(p.z))?.climbable === true
  }

  canFloatAt (x: number, z: number, y: number) {
    const feet = this.swimFeetAt(x, z, y)
    // Surface poses may bob, but even the lowest accepted eye position stays above the nominal water top.
    if (feet === null || y < feet - 1 || y > feet + .5 || !this.inWater({ x, y, z })) return false
    const box = playerBox({ x, y, z }); const obstacles = this.collect(box)
    return obstacles !== null && !obstacles.some(o => collides(box, o.box))
  }

  canNavigateAt (x: number, z: number, y: number) {
    return this.canStandAt(x, z, y) || this.canFloatAt(x, z, y)
  }

  canStandAt (x: number, z: number, y: number) {
    if (![x, y, z].every(Number.isFinite)) return false
    const box = playerBox({ x, y, z })
    const obstacles = this.collect([box[0], y - EPS, box[2], box[3], box[4], box[5]])
    return !this.inWater({ x, y, z }) && obstacles !== null && !obstacles.some(o => collides(box, o.box)) &&
      obstacles.some(o => o.support && Math.abs(o.box[4] - y) <= EPS && overlap(box, o.box, 0) && overlap(box, o.box, 2))
  }

  surfaceAt (x: number, z: number, maxY: number, minY: number): number | null {
    const candidates = new Set<number>()
    // Unknown blocks below a known surface do not invalidate that surface; canStandAt checks its actual body volume.
    for (let bx = Math.floor(x - .3 + EPS); bx <= Math.floor(x + .3 - EPS); bx++) {
      for (let bz = Math.floor(z - .3 + EPS); bz <= Math.floor(z + .3 - EPS); bz++) {
        for (let by = Math.ceil(minY) - 1; by <= Math.floor(maxY); by++) {
          const cell = this.read(bx, by, bz)
          if (!cell?.support) continue
          for (const b of cell.boxes) {
            const top = by + b[4]
            if (top >= minY - EPS && top <= maxY + EPS && x + .3 > bx + b[0] + EPS && x - .3 < bx + b[3] - EPS &&
              z + .3 > bz + b[2] + EPS && z - .3 < bz + b[5] - EPS) candidates.add(top)
          }
        }
      }
    }
    for (const y of [...candidates].sort((a, b) => b - a)) if (this.canStandAt(x, z, y)) return y
    return null
  }

  // True when walking from feet height y into block column (bx, bz) could drop the player by about one block or more,
  // or into unknown data. Walls and step-ups at body height are not drop hazards.
  dropHazard (bx: number, bz: number, y: number) {
    const foot = Math.floor(y + EPS)
    const body = this.read(bx, foot, bz)
    if (!body) return true
    if (body.boxes.some(b => foot + b[4] > y + EPS)) return false
    for (let by = foot; by >= Math.floor(y - STEP_HEIGHT); by--) {
      const cell = this.read(bx, by, bz)
      if (!cell) return true
      if (cell.support && cell.boxes.some(b => by + b[4] >= y - STEP_HEIGHT - EPS && by + b[4] <= y + EPS)) return false
    }
    return true
  }

  isKnownAt (x: number, z: number, y: number) {
    const box = playerBox({ x, y, z })
    return this.collect([box[0], y - EPS, box[2], box[3], box[4], box[5]]) !== null
  }

  private clip (obstacles: Obstacle[], p: Feet, amount: number, axis: number) {
    const a = playerBox(p)
    for (const { box: b } of obstacles) {
      if ([0, 1, 2].some(other => other !== axis && !overlap(a, b, other))) continue
      if (amount > 0 && a[axis + 3] <= b[axis] + EPS) amount = Math.min(amount, Math.max(0, b[axis] - a[axis + 3]))
      if (amount < 0 && a[axis] >= b[axis + 3] - EPS) amount = Math.max(amount, Math.min(0, b[axis + 3] - a[axis]))
    }
    return amount
  }

  move (from: Feet, dx: number, dz: number, velocityY: number, onGround: boolean, fallFrom: number): Motion | null {
    if (![from.x, from.y, from.z, dx, dz, velocityY, fallFrom].every(Number.isFinite) || Math.hypot(dx, dz) > MAX_HORIZONTAL_STEP || velocityY > JUMP_SPEED + EPS || velocityY < -1) return null
    const touchingWater = this.inWater(from)
    const water = this.waterPhysicsAt(from)
    const floatY = touchingWater ? this.swimFeetAt(from.x, from.z, from.y) : null
    // Keep Jump held throughout water contact; releasing at a predicted height can submerge the server's player.
    const ascend = touchingWater
    // Climbing: horizontal speed and fall speed are clamped to .15 (Java values, the fall speed fits the live slide), and the fall distance resets.
    const climbing = !water && this.climbableAt(from)
    const jumped = velocityY >= JUMP_SPEED - EPS
    if (climbing) {
      dx = Math.max(-CLIMB_LIMIT, Math.min(CLIMB_LIMIT, dx)); dz = Math.max(-CLIMB_LIMIT, Math.min(CLIMB_LIMIT, dz))
      velocityY = Math.max(velocityY, -CLIMB_SLIDE); fallFrom = Math.max(fallFrom, from.y)
    }
    if (water) velocityY += .04
    const a = playerBox(from)
    const obstacles = this.collect([a[0] + Math.min(0, dx), from.y + velocityY - EPS, a[2] + Math.min(0, dz),
      a[3] + Math.max(0, dx), a[4] + Math.max(velocityY, onGround ? STEP_HEIGHT : 0), a[5] + Math.max(0, dz)])
    if (!obstacles) return null
    const y = this.clip(obstacles, from, velocityY, 1)
    let p = { ...from, y: from.y + y }
    const x = this.clip(obstacles, p, dx, 0); p.x += x
    const z = this.clip(obstacles, p, dz, 2); p.z += z
    let grounded = velocityY < 0 && y > velocityY + EPS
    if (onGround && (Math.abs(x - dx) > EPS || Math.abs(z - dz) > EPS)) {
      const up = this.clip(obstacles, from, STEP_HEIGHT, 1)
      const raised = { ...from, y: from.y + up }
      raised.x += this.clip(obstacles, raised, dx, 0)
      raised.z += this.clip(obstacles, raised, dz, 2)
      raised.y += this.clip(obstacles, raised, -up, 1)
      if ((raised.x - from.x) ** 2 + (raised.z - from.z) ** 2 > x * x + z * z + EPS ** 2 &&
          raised.y > from.y + EPS && raised.y <= from.y + STEP_HEIGHT + EPS && this.canStandAt(raised.x, raised.z, raised.y)) {
        p = raised; grounded = true
      }
    }
    const landingWater = this.swimFeetAt(p.x, p.z, p.y)
    if ((!water && landingWater === null && p.y < fallFrom - MAX_DROP - EPS) || obstacles.some(o => collides(playerBox(p), o.box))) return null
    // Rising out of the top of a ladder or vine has no surface below yet; the wall top is reached a few ticks later.
    const climbingOut = p.y > from.y + EPS && (climbing || this.climbableAt({ ...from, y: from.y - 1 }))
    // A ladder or vine directly below the feet catches a fall at the clamped slide speed.
    const caught = this.climbableAt(p) || this.climbableAt({ ...p, y: p.y - 1 })
    if (!water && landingWater === null && !this.canStandAt(p.x, p.z, p.y) && !caught && !climbingOut && this.surfaceAt(p.x, p.z, p.y + EPS, fallFrom - MAX_DROP) === null) return null
    const clippedY = Math.abs(y - velocityY) > EPS
    if (water && floatY === null && ascend && clippedY && velocityY > 0) return null
    // shortcut: upright source-water physics is approximate, calibrate further before adding currents or swimming poses.
    let nextY = water ? (clippedY ? 0 : velocityY * .8 - .005) : grounded || clippedY ? -.0784 : (velocityY - .08) * .98
    // Vanilla water exit boost: rise along a bank only when the raised body volume is known and free.
    if (water && (Math.abs(x - dx) > EPS || Math.abs(z - dz) > EPS)) {
      const raised = playerBox({ x: from.x + dx, y: from.y + .6, z: from.z + dz })
      const exit = this.collect(raised)
      if (exit && !exit.some(o => collides(raised, o.box))) nextY = .3
    }
    // Pushing against a wall or jumping while climbing lifts the player by .2 in the next tick (Bedrock, live-measured; Java applies gravity first).
    if (climbing && (jumped || Math.abs(p.x - from.x - dx) > EPS || Math.abs(p.z - from.z - dz) > EPS)) nextY = CLIMB_SPEED
    return { position: p, onGround: grounded, velocityY: nextY, dx: p.x - from.x, dz: p.z - from.z, ascend }
  }

  // Whether side (dx, dz) of the shaft block at `level` stops the player: a box in the neighbouring block, or a box on that side
  // of the shaft block itself (a ladder panel).
  private blocksSide (shaft: Column, level: number, dx: number, dz: number) {
    if (this.read(shaft.x + dx, level, shaft.z + dz)?.boxes.length) return true
    return this.read(shaft.x, level, shaft.z)?.boxes.some(b => dx > 0 ? b[0] > .5 : dx < 0 ? b[3] < .5 : dz > 0 ? b[2] > .5 : b[5] < .5) === true
  }

  /**
   * The climbing controller shared by the planner's simulation and the navigator; returns the next horizontal velocity (same
   * input model as walking) and the input. Up: full input towards the exit side once it stops the player at the feet level (from
   * the top block on always), else towards another blocking side of the shaft, so the collision lifts the player. Down: slow input
   * from the exit into the shaft, none once the player hangs in it. Null when nothing blocks to push against (free-hanging).
   */
  climbControl (p: Feet, velocity: { x: number; z: number }, onGround: boolean, shaft: Column, exit: Feet, up: boolean): ClimbControl | null {
    const ex = Math.floor(exit.x) - shaft.x; const ez = Math.floor(exit.z) - shaft.z
    let dir: readonly [number, number]; let input = 1
    if (up) {
      const level = Math.floor(p.y + EPS)
      const side = level >= Math.floor(exit.y + EPS) - 1 || this.blocksSide(shaft, level, ex, ez) ? [ex, ez] as const
        : SIDES.find(([dx, dz]) => this.blocksSide(shaft, level, dx, dz))
      if (!side) return null
      dir = side
    } else {
      const entered = Math.floor(p.x) === shaft.x && Math.floor(p.z) === shaft.z && (!onGround || this.climbableAt(p))
      dir = [-ex, -ez]; input = entered ? 0 : CLIMB_ENTRY_INPUT
    }
    const damping = onGround ? .546 : .91; const factor = onGround ? .098 : .0196
    return { x: velocity.x * damping + dir[0] * factor * input, z: velocity.z * damping + dir[1] * factor * input, input, dirX: dir[0], dirZ: dir[1] }
  }

  /**
   * Simulates a climb edge between a node standing in a ladder or vine column and one on a neighbouring column at the height
   * above the column's top block (either way) with `climbControl`, then walks to the end centre. Returns the end feet or null.
   */
  climb (from: Feet, to: Feet): Feet | null {
    const up = to.y > from.y
    const low = up ? from : to
    const shaft = { x: Math.floor(low.x), z: Math.floor(low.z) }; const exit = up ? to : from
    let p = { ...from }; let velocity = { x: 0, z: 0 }; let vy = -.0784; let onGround = this.canStandAt(from.x, from.z, from.y); let fallFrom = from.y
    const limit = (Math.abs(to.y - from.y) + 4) * 20
    for (let i = 0; i < limit; i++) {
      if (i > 0 && onGround && Math.abs(p.y - to.y) < EPS) {
        const end = this.transition(p, to.x, to.z)
        return end && Math.abs(end.y - to.y) < EPS ? end : null
      }
      const control = this.climbControl(p, velocity, onGround, shaft, exit, up)
      if (!control) return null
      const next = this.move(p, control.x, control.z, vy, onGround, fallFrom)
      if (!next) return null
      p = next.position; velocity = { x: next.dx, z: next.dz }; vy = next.velocityY; onGround = next.onGround
      if (onGround || this.climbableAt(p)) fallFrom = p.y
    }
    return null
  }

  jumpTransition (from: Feet, x: number, z: number): Feet | null {
    const targetY = this.surfaceAt(x, z, from.y + 1, from.y + STEP_HEIGHT + EPS)
    if (targetY === null || Math.hypot(x - from.x, z - from.z) > 1.5 || !this.canStandAt(from.x, from.z, from.y)) return null
    let p = { ...from }; let onGround = false; let vy = JUMP_SPEED
    for (let i = 0; i < 50; i++) {
      const d = Math.hypot(x - p.x, z - p.z)
      if (d < EPS && onGround) return Math.abs(p.y - targetY) < EPS ? p : null
      const scale = d > EPS ? Math.min(.03, d) / d : 0
      const next = this.move(p, (x - p.x) * scale, (z - p.z) * scale, vy, onGround, from.y)
      if (!next || next.position.y > from.y + 1.26 || (next.onGround && next.position.y < targetY - EPS)) return null
      p = next.position; onGround = next.onGround; vy = next.velocityY
    }
    return null
  }

  transition (from: Feet, x: number, z: number): Feet | null {
    if (Math.hypot(x - from.x, z - from.z) > 1.5 || !this.canNavigateAt(from.x, from.z, from.y)) return null
    let p = { ...from }; let onGround = this.canStandAt(from.x, from.z, from.y); let vy = -.0784; let fallFrom = from.y
    for (let i = 0; i < 100; i++) {
      const d = Math.hypot(x - p.x, z - p.z)
      if (d < EPS && onGround && this.canStandAt(p.x, p.z, p.y)) return p
      if (d < EPS && this.canFloatAt(p.x, p.z, p.y)) return { ...p, y: this.swimFeetAt(p.x, p.z, p.y)! }
      const scale = d > EPS ? Math.min(.1, d) / d : 0
      const next = this.move(p, (x - p.x) * scale, (z - p.z) * scale, vy, onGround, fallFrom)
      // A walked step never climbs a ladder or vine higher than one block; larger rises need a jump.
      if (!next || (next.position.y > from.y + 1 + EPS && this.climbableAt(p)) || (next.position.y < from.y - MAX_DROP - EPS && this.swimFeetAt(next.position.x, next.position.z, next.position.y) === null)) return null
      if (d > EPS && Math.hypot(x - next.position.x, z - next.position.z) >= d - EPS && next.onGround) return null
      p = next.position; onGround = next.onGround; vy = next.velocityY
      if (onGround) fallFrom = p.y
    }
    return null
  }
}
