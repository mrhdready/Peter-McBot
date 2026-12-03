const { test } = require('node:test')
const assert = require('node:assert/strict')
const { CoarsePlanner, coarseKey } = require('../dist/coarse-planner.js')
const { NAV_WALK, NAV_WATER, NAV_HAZARD } = require('../dist/world.js')

// Fake knowledge: `cell(x, z)` gives the raster cell, `trail` lists [x, y, z, links] nodes; loads are counted.
function source (cell, trail = []) {
  const loads = []
  return {
    loads,
    async chunk (dimension, x, z) {
      loads.push(x + ':' + z)
      const cells = []
      for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) cells.push(cell(x * 16 + lx, z * 16 + lz))
      return { dimension, x, z, observedAt: null, cells, trail: trail.filter(([nx, , nz]) => Math.floor(nx / 16) === x && Math.floor(nz / 16) === z) }
    }
  }
}
async function run (planner) {
  for (let i = 0; i < 10000; i++) {
    const path = planner.step(0)
    if (path) return path
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail('Coarse planner did not finish')
}
const flat = () => [NAV_WALK, 64]

test('coarse route crosses unloaded chunks on demand and follows the raster', async () => {
  const knowledge = source(flat)
  const path = await run(new CoarsePlanner(knowledge, 0, { x: 0, y: 64, z: 0 }, { x: 40, z: 0 }, new Set(), 0))
  assert.deepEqual(path[0], { x: 0, y: 64, z: 0 })
  assert.deepEqual(path.at(-1), { x: 40, y: 64, z: 0 })
  assert.equal(path.length, 41)
  assert.ok(knowledge.loads.includes('2:0'), 'Chunks beyond the start are loaded lazily')
})

test('walls, hazards, unknown columns and steps above one block are avoided; water is crossed when needed', async () => {
  // A wall at x = 5 except a gap at z = 4; hazards and a two-block step make other gaps useless.
  const cell = (x, z) => x === 5 && z === 4 ? [NAV_WALK, 64] : x === 5 && z === -2 ? [NAV_WALK | NAV_HAZARD, 64]
    : x === 5 && z === 0 ? [NAV_WALK, 66] : x === 5 && z === 2 ? null : x === 5 ? [0, 65] : flat()
  const path = await run(new CoarsePlanner(source(cell), 0, { x: 0, y: 64, z: 0 }, { x: 10, z: 0 }, new Set(), 0))
  assert.ok(path.some(p => p.x === 5 && p.z === 4), 'Only the free gap is used')
  const water = (x, z) => x === 5 ? [NAV_WATER, 63] : flat()
  const swim = await run(new CoarsePlanner(source(water), 0, { x: 0, y: 64, z: 0 }, { x: 10, z: 0 }, new Set(), 0))
  assert.ok(swim.some(p => p.x === 5 && p.y === 63))
})

test('trail edges reach levels the raster does not know and are preferred over raster detours', async () => {
  // Upper floor at y 70 reached by a trail staircase from the raster at (2, 64, 0); the target column is a roof in the raster.
  const trail = [
    [2, 64, 0, [[1, 1, 0]]], [3, 65, 0, [[-1, -1, 0], [1, 1, 0]]], [4, 66, 0, [[-1, -1, 0], [1, 1, 0]]], [5, 67, 0, [[-1, -1, 0], [1, 1, 0]]],
    [6, 68, 0, [[-1, -1, 0], [1, 1, 0]]], [7, 69, 0, [[-1, -1, 0], [1, 1, 0]]], [8, 70, 0, [[-1, -1, 0], [1, 0, 1]]], [9, 70, 1, [[-1, 0, -1]]]
  ]
  // Bounded knowledge, so an impossible search ends quickly.
  const cell = (x, z) => Math.abs(x) > 12 || Math.abs(z) > 4 ? null : x >= 3 && x <= 9 && z >= -1 && z <= 2 ? [NAV_WALK, 75] : flat()
  const path = await run(new CoarsePlanner(source(cell, trail), 0, { x: 0, y: 64, z: 0 }, { x: 9, z: 1, y: 70 }, new Set(), 0))
  assert.deepEqual(path.at(-1), { x: 9, y: 70, z: 1 })
  assert.ok(path.some(p => p.x === 9 && p.y === 70 && p.z === 1) && path.some(p => p.x === 8 && p.z === 0 && p.y === 70), 'Diagonal trail step on the upper floor')
  // A dangling link (neighbour missing) is ignored.
  const broken = trail.map(n => n[0] === 9 ? [9, 70, 1, []] : n).filter(n => n[0] !== 5)
  await assert.rejects(run(new CoarsePlanner(source(cell, broken), 0, { x: 0, y: 64, z: 0 }, { x: 9, z: 1, y: 70 }, new Set(), 0)), /Kein Grobpfad/)
})

test('blocked nodes, unknown targets and limits end the search with a message', async () => {
  const line = (x, z) => z === 0 && x >= 0 && x <= 10 ? [NAV_WALK, 64] : null
  await assert.rejects(run(new CoarsePlanner(source(line), 0, { x: 0, y: 64, z: 0 }, { x: 10, z: 0 }, new Set([coarseKey({ x: 5, y: 64, z: 0 })]), 0)), /Kein Grobpfad/)
  await assert.rejects(run(new CoarsePlanner(source(line), 0, { x: 0, y: 64, z: 0 }, { x: 10, z: 5 }, new Set(), 0)), /Ziel ist im Weltwissen unbekannt/)
  const planner = new CoarsePlanner(source(flat), 0, { x: 0, y: 64, z: 0 }, { x: 10, z: 0 }, new Set(), 0)
  assert.throws(() => planner.step(10001), /Zeitlimit der Grobplanung/)
  const failing = { async chunk () { throw new Error('Invalid navigation chunk: 0/nav/0,0') } }
  await assert.rejects(run(new CoarsePlanner(failing, 0, { x: 0, y: 64, z: 0 }, { x: 10, z: 0 }, new Set(), 0)), /Invalid navigation chunk/)
})
