const { test } = require('node:test')
const assert = require('node:assert/strict')
const THREE = require('three')
const { createMapLayer, installMapInput } = require('../src/ui/viewer-map')

function layerHarness (t, height = 1) {
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(60, 1, .1, 1000)
  const block = new THREE.Mesh(new THREE.BoxGeometry(1, height, 1), new THREE.MeshBasicMaterial())
  block.position.set(.5, 64 - height / 2, .5)
  const world = { sectionMeshs: { section: block }, loadedChunks: { '0,0': true } }
  scene.add(block)
  const picks = []; const notices = []
  const layer = createMapLayer({ scene, camera, world }, () => {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial())
    sprite.scale.set(2, 1, 1)
    return sprite
  }, value => picks.push(value), text => notices.push(text))
  t.after(() => { layer.dispose(); block.geometry.dispose(); block.material.dispose() })
  const data = (extra = {}) => ({ session: 1, enabled: true, feetY: 64, markers: [], route: null, ...extra })
  layer.setData(data()); layer.reset(1); layer.update(0, 600)
  const look = (x, y, z, target = new THREE.Vector3(.5, 63.5, .5)) => {
    camera.position.set(x, y, z); camera.lookAt(target); camera.updateMatrixWorld(true)
    layer.update(300, 600)
  }
  return { layer, scene, camera, world, data, picks, notices, look }
}

test('3D selection preserves block-top feet height and rejects walls, ceilings and unloaded terrain', t => {
  const h = layerHarness(t)
  h.look(.5, 70, .5)
  h.layer.pick(0, 0, 40, 50)
  assert.deepEqual(h.picks.at(-1), { x: 0, z: 0, y: 64, label: '📌 Ziel', kind: 'surface', left: 40, top: 50, session: 1 })
  h.look(.5, 63.5, 5)
  h.layer.pick(0, 0, 40, 50)
  assert.equal(h.picks.at(-1), null)
  assert.match(h.notices.at(-1), /Wände und Decken/)
  h.look(.5, 60, .5)
  h.layer.pick(0, 0, 40, 50)
  assert.equal(h.picks.at(-1), null)
  delete h.world.sectionMeshs.section
  delete h.world.loadedChunks['0,0']
  h.layer.pick(0, 0, 40, 50)
  assert.equal(h.picks.at(-1), null)
  assert.match(h.notices.at(-1), /Keine geladene/)
})

test('fractional surfaces, such as slabs, keep their exact height', t => {
  const h = layerHarness(t, .5)
  h.world.sectionMeshs.section.position.y = 63.25
  h.look(.5, 70, .5)
  h.layer.pick(0, 0, 0, 0)
  assert.equal(h.picks.at(-1).y, 63.5)
})

test('the visible detected block opens its marker menu from any face without confusing stacked or occluded places', t => {
  const h = layerHarness(t)
  const storage = [{ kind: 'storage', x: 0, y: 63, z: 0 }]
  h.layer.setData(h.data({ markers: [
    { kind: 'world', x: 0, y: 68, z: 0, label: 'Lager oben' },
    { kind: 'world', x: 0, y: 64, z: 0, label: 'Lager unten', storage }
  ] }))
  for (const [x, y, z] of [[.5, 63.5, 5], [5, 63.5, .5], [.5, 60, .5], [.5, 65, .5]]) {
    h.look(x, y, z)
    assert.match(h.layer.title(0, 0), /Lager unten/)
    h.layer.pick(0, 0, 10, 20)
    assert.equal(h.picks.at(-1).label, 'Lager unten')
    assert.deepEqual(h.picks.at(-1).storage, storage)
    assert.equal(h.picks.at(-1).y, 64, 'side clicks use the known block top, never the clicked face height')
  }
  const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial())
  wall.position.set(.5, 63.5, 2.5)
  h.world.sectionMeshs.wall = wall
  t.after(() => { wall.geometry.dispose(); wall.material.dispose() })
  h.look(.5, 63.5, 5)
  h.layer.pick(0, 0, 10, 20)
  assert.equal(h.picks.at(-1), null, 'a wall in front does not select the storage block behind it')
  assert.match(h.notices.at(-1), /Wände und Decken/)
})

test('detected-place labels sit on the block top while saved-place labels keep floating', t => {
  const h = layerHarness(t, .5)
  h.world.sectionMeshs.section.position.y = 63.25
  h.layer.setData(h.data({ markers: [
    { kind: 'world', x: 0, z: 0, y: 64, label: 'Lager' },
    { kind: 'place', x: 0, z: 0, y: 64, label: 'Basis' }
  ] }))
  h.look(.5, 70, .5)
  const [dimWorld, world, dimPlace, place] = h.scene.children.find(child => child.type === 'Object3D').children
  assert.equal(world.position.y, 63.53, 'the label rests just above the actual partial-block top')
  assert.equal(world.center.y, 0, 'the lower label edge anchors to the surface')
  assert.equal(dimWorld.position.y, world.position.y)
  assert.equal(dimWorld.center.y, world.center.y)
  assert.equal(place.position.y, 64.65)
  assert.equal(place.center.y, .5)
  assert.equal(dimPlace.position.y, place.position.y)
  assert.equal(world.userData.marker.y, 64, 'display anchoring does not change target selection')
})

test('hover highlights the selectable detected block and clears on leave, obstruction, camera movement and session changes', t => {
  const h = layerHarness(t)
  const data = h.data({ markers: [{ kind: 'world', x: 0, y: 64, z: 0, label: 'Lager' }] })
  h.layer.setData(data)
  h.look(.5, 63.5, 5)
  const highlight = h.scene.children.find(child => child.type === 'Box3Helper')
  assert.equal(highlight.visible, false)
  h.layer.title(0, 0)
  assert.equal(highlight.visible, true)
  assert.deepEqual(highlight.box.min.toArray(), [-.005, 62.995, -.005])
  assert.deepEqual(highlight.box.max.toArray(), [1.005, 64.005, 1.005])
  assert.equal(highlight.material.depthWrite, false)
  assert.equal(highlight.material.depthTest, true, 'the frame does not shine through unrelated terrain')
  assert.equal(h.picks.filter(Boolean).length, 0, 'hover never selects a target')
  h.layer.clearHover()
  assert.equal(highlight.visible, false)
  h.layer.title(0, 0)
  h.camera.lookAt(new THREE.Vector3(50, 63.5, 5))
  h.layer.update(600, 600)
  assert.equal(highlight.visible, false, 'a stationary pointer tracks camera movement')
  h.look(.5, 63.5, 5)
  h.layer.title(0, 0)
  assert.equal(highlight.visible, true)
  h.layer.setData(h.data())
  assert.equal(highlight.visible, false, 'removing the detected marker clears its frame immediately')
  h.layer.setData(data)
  h.layer.update(900, 600)
  h.layer.title(0, 0)
  const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial())
  wall.position.set(.5, 63.5, 2.5)
  h.world.sectionMeshs.wall = wall
  t.after(() => { wall.geometry.dispose(); wall.material.dispose() })
  h.layer.update(1200, 600)
  assert.equal(highlight.visible, false, 'unmarked terrain in front cannot highlight the block behind it')
  h.layer.reset(2)
  assert.equal(highlight.visible, false)
})

test('the highlight renders after transparent viewer terrain, while retaining terrain occlusion', t => {
  const { WebGLRenderLists } = require('three/src/renderers/webgl/WebGLRenderLists.js')
  const h = layerHarness(t)
  h.layer.setData(h.data({ markers: [{ kind: 'world', x: 0, y: 64, z: 0, label: 'Lager' }] }))
  h.look(.5, 63.5, 5)
  h.layer.title(0, 0)
  const highlight = h.scene.children.find(child => child.type === 'Box3Helper')
  const terrain = h.world.sectionMeshs.section
  // Prismarine's world material is transparent even for solid blocks.
  terrain.material.transparent = true
  const lists = new WebGLRenderLists({ get: () => ({}) })
  const list = lists.get(h.scene, 0)
  list.init()
  for (const object of [highlight, terrain]) list.push(object, object.geometry, object.material, 0, 1, null)
  list.sort()
  const order = [...list.opaque, ...list.transparent].map(item => item.object)
  assert.ok(order.indexOf(highlight) > order.indexOf(terrain), 'the terrain must not paint over the frame, regardless of renderOrder across queues')
  assert.equal(highlight.material.depthTest, true, 'nearer terrain still hides the back edges')
  assert.equal(highlight.material.depthWrite, false)
})

test('the menu keeps the original block highlighted through blur, pointer movement and data refresh until closed', t => {
  const h = layerHarness(t, .5)
  h.world.sectionMeshs.section.position.y = 63.25
  const data = h.data({ markers: [{ kind: 'world', x: 0, y: 64, z: 0, label: 'Lager' }] })
  h.layer.setData(data)
  h.look(.5, 63.25, 5, new THREE.Vector3(.5, 63.25, .5))
  h.layer.pick(0, 0, 10, 20)
  const highlight = h.scene.children.find(child => child.type === 'Box3Helper')
  assert.equal(h.picks.at(-1).y, 63.5)
  assert.equal(highlight.visible, true)
  assert.equal(highlight.box.min.y, 62.995, 'the block anchor is independent of the selected partial-surface height')
  h.layer.clearHover()
  assert.equal(highlight.visible, true, 'moving onto the menu and focusing its buttons keeps the frame')
  h.layer.title(1, 1)
  assert.equal(highlight.visible, true, 'hovering elsewhere cannot replace the menu block')
  h.layer.setData({ ...data })
  assert.equal(highlight.visible, true)
  h.layer.update(600, 600)
  assert.equal(highlight.visible, true, 'rebuilding annotations keeps the menu frame')
  h.layer.setMenuOpen(false)
  assert.equal(highlight.visible, false)
  h.layer.pick(0, 0, 10, 20)
  assert.equal(highlight.visible, true)
  h.layer.setData(h.data())
  assert.equal(highlight.visible, false, 'a removed block cannot retain its frame')
  h.layer.setData(data)
  h.layer.update(900, 600)
  h.layer.pick(0, 0, 10, 20)
  assert.equal(highlight.visible, true)
  h.layer.reset(2)
  assert.equal(highlight.visible, false)
})

test('annotations and dashed routes have a dim occluded pass; sessions and streamed chunks bound their lifetime', t => {
  const h = layerHarness(t)
  const marker = { kind: 'world', x: 0, z: 0, y: 64, label: '📦 Lager', storage: [{ x: 0, y: 63, z: 0, kind: 'storage' }] }
  h.layer.setData(h.data({ markers: [marker, { ...marker, x: 32 }], route: { session: 1, dashed: true, path: [{ x: .5, y: 64, z: .5 }, { x: 1.5, y: 64, z: .5 }] } }))
  h.look(.5, 70, .5)
  const annotations = h.scene.children.find(child => child.type === 'Object3D')
  assert.equal(annotations.children.length, 4, 'one loaded marker and one route, each with two passes')
  const [dim, bright, dimRoute, route] = annotations.children
  assert.equal(dim.material.depthFunc, THREE.GreaterDepth)
  assert.ok(dim.material.opacity < bright.material.opacity)
  assert.equal(dimRoute.material.depthFunc, THREE.GreaterDepth)
  assert.equal(route.material.type, 'LineDashedMaterial')
  assert.equal(route.material.depthWrite, false)
  h.layer.pick(0, 0, 10, 10)
  assert.equal(h.picks.at(-1).storage[0].kind, 'storage')
  assert.equal(h.picks.at(-1).y, 64, 'the display offset never becomes the destination height')
  h.layer.setData(h.data({ markers: [{ ...marker, y: 68 }] }))
  h.layer.update(600, 600)
  h.layer.pick(0, 0, 10, 10)
  assert.equal(h.picks.at(-1), null, 'an unloaded marker surface cannot silently resolve to a floor below it')
  h.layer.reset(2)
  assert.equal(annotations.children.length, 0)
  h.layer.setData(h.data())
  h.layer.pick(0, 0, 10, 10)
  assert.equal(h.picks.at(-1), null, 'old SSE data cannot select a target in the new viewer session')
})

test('right click and keyboard open the menu; long press cancels on movement, release and disposal', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const canvas = new EventTarget()
  canvas.getBoundingClientRect = () => ({ left: 20, top: 30, width: 800, height: 600 })
  const opened = []; let stopped = 0
  const abort = new AbortController()
  const cancel = installMapInput(canvas, { clientWidth: 800, clientHeight: 600 },
    (target, type, fn) => target.addEventListener(type, fn, { signal: abort.signal }), (...args) => opened.push(args), () => stopped++)
  t.after(() => { cancel(); abort.abort() })
  const send = (type, extra = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { clientX: 420, clientY: 330, pointerType: 'touch', pointerId: 1, button: 0, ...extra })
    canvas.dispatchEvent(event)
    return event
  }
  assert.equal(send('contextmenu').defaultPrevented, true)
  assert.deepEqual(opened.pop(), [0, 0, 400, 300])
  send('keydown', { key: 'F10', shiftKey: true })
  assert.deepEqual(opened.pop(), [0, 0, 400, 300])
  send('pointerdown'); t.mock.timers.tick(549)
  assert.equal(opened.length, 0)
  t.mock.timers.tick(1)
  assert.equal(opened.length, 1)
  send('contextmenu')
  assert.equal(opened.length, 1, 'native touch contextmenu cannot open the menu twice')
  for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
    send('pointerdown'); send(type, { clientX: 440 }); t.mock.timers.tick(600)
    assert.equal(opened.length, 1, type)
  }
  send('pointerdown'); cancel(); t.mock.timers.tick(600)
  assert.equal(opened.length, 1)
  assert.equal(stopped, 3, 'each menu opening stops camera input without moving the bot')
})
