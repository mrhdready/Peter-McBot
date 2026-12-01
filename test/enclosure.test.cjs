const {test} = require('node:test')
const assert = require('node:assert/strict')
const {EnclosureScan, EnclosureArea} = require('../dist/enclosure.js')

const air = {boxes:[], support:false}
function pen (change = () => undefined) {
  return {collisionAt (x, y, z) {
    const changed = change(x, y, z)
    if (changed !== undefined) return changed
    if (y === 0) return {boxes:[[0,0,0,1,1,1]], support:true}
    if (x >= -2 && x <= 3 && z >= -2 && z <= 3 && (x === -2 || x === 3 || z === -2 || z === 3)) {
      // Barn on the north side, fences elsewhere.
      if (z === -2 && (y === 1 || y === 2)) return {boxes:[[0,0,0,1,1,1]], support:true}
      if (y === 1) return {boxes:[[.375,0,0,.625,1.5,1],[0,0,.375,1,1.5,.625]], support:false}
    }
    return air
  }}
}
function scan (world, anchor = {x:.5, y:1, z:.5}) {
  const job = new EnclosureScan(world, anchor, 8)
  for (let i=0; !job.result && i<10000; i++) job.step()
  assert.ok(job.result)
  return job.result
}

test('fences and a barn wall form one enclosure, without moving the anchor', () => {
  const anchor = {x:.5,y:1,z:.5}
  const result = scan(pen(), anchor)
  assert.equal(result.outcome, 'closed')
  const area = new EnclosureArea(result.points)
  assert.equal(area.contains({x:1.5,y:1,z:1.5}),true)
  assert.equal(area.contains({x:5.5,y:1,z:1.5}),false)
  assert.equal(area.contains({x:1.5,y:5,z:1.5}),false)
  assert.deepEqual(anchor, {x:.5,y:1,z:.5})
})

test('an open gate, a missing fence, and a jumpable one-block wall cannot certify enclosure', () => {
  for (const change of [
    (x,y,z) => x===3 && z===1 && y===1 ? air : undefined,
    (x,y,z) => x===3 && z===1 && y===1 ? {boxes:[[0,0,0,1,1,1]],support:true} : undefined
  ]) assert.notEqual(scan(pen(change)).outcome,'closed')
})

test('unknown blocks, water and deep holes pause enclosure detection', () => {
  for (const change of [
    (x,y,z) => x===1 && z===1 && y===1 ? null : undefined,
    (x,y,z) => x===1 && z===1 && y===1 ? {boxes:[],support:false,water:true} : undefined,
    (x,y,z) => x===1 && z===1 && y===0 ? air : undefined
  ]) assert.equal(scan(pen(change)).outcome, 'unknown')
})

test('a block beside a fence is recognized as an escape step', () => {
  assert.notEqual(scan(pen((x,y,z) => x===2 && z===1 && y===1 ? {boxes:[[0,0,0,1,1,1]],support:true} : undefined)).outcome, 'closed')
})
