const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { EventEmitter } = require('node:events')
const THREE = require('three')

async function cameraHarness (t, blockStates = {}, entityData = { models: {}, textures: {} }) {
  let renders = []
  let time = 0
  let nextFrame
  let camera
  let viewer
  let positionTweens = 0
  const requireViewer = createRequire(require.resolve('prismarine-viewer/viewer/lib/viewer'))
  // Use the real viewer camera methods and tween implementation with a deterministic clock.
  const tween = {}
  vm.runInNewContext(fs.readFileSync(requireViewer.resolve('@tweenjs/tween.js'), 'utf8'), {
    exports: tween, performance: { now: () => time }
  })
  const viewerModule = { exports: {} }
  vm.runInNewContext(fs.readFileSync(requireViewer.resolve('./viewer'), 'utf8'), {
    module: viewerModule,
    require: name => {
      if (name === '@tweenjs/tween.js') return tween
      if (['./worldrenderer', './entities', './primitives'].includes(name)) return {}
      return requireViewer(name)
    }
  })
  const realViewer = viewerModule.exports.Viewer.prototype
  class Viewer {
    constructor () {
      viewer = this
      camera = this.camera = new THREE.PerspectiveCamera()
      this.world = { workers: [], material: { dispose () {} } }
      this.scene = new THREE.Scene()
    }
    resetAll () {}
    setVersion () { return true }
    setFirstPersonCamera (position, yaw, pitch) {
      if (position) positionTweens++
      return realViewer.setFirstPersonCamera.call(this, position, yaw, pitch)
    }
    update () { realViewer.update.call(this) }
  }
  class Canvas extends EventTarget {
    setAttribute () {}
    focus () {}
    setPointerCapture () {}
    remove () {}
  }
  const canvas = new Canvas()
  class Renderer {
    constructor () { this.domElement = canvas }
    setPixelRatio () {}
    setSize () {}
    render (scene) { renders.push(scene) }
    clear () {}
    clearDepth () { renders.push('clearDepth') }
    dispose () {}
    forceContextLoss () {}
  }
  const socket = new EventEmitter()
  socket.connect = () => {}
  socket.disconnect = () => {}
  const window = new EventTarget()
  const context = vm.createContext({
    require: name => {
      if (name === 'three') return { ...THREE, WebGLRenderer: Renderer }
      if (name === 'socket.io-client') return { io: () => socket }
      if (name === 'prismarine-viewer/viewer/lib/viewer') return { Viewer }
      if (name === './viewer-map') return require('../src/ui/viewer-map')
      throw new Error('Unexpected import: ' + name)
    },
    window, AbortController, performance: { now: () => time },
    document: { createElement: () => ({ getContext: () => ({ measureText: text => ({ width: text.length * 14 }), fillRect () {}, fillText () {} }) }) },
    fetch: async url => ({ ok: true, json: async () => url.endsWith('items.json') ? entityData.items ?? {} : url.endsWith('entity-models.json') ? { models: entityData.models, woolColors: entityData.woolColors } : url.endsWith('entities.json') ? entityData.textures : blockStates }),
    Image: class { async decode () {} },
    ResizeObserver: class { observe () {} disconnect () {} },
    requestAnimationFrame: callback => { nextFrame = callback; return 1 },
    cancelAnimationFrame: () => {}
  })
  vm.runInContext(fs.readFileSync(require.resolve('../src/ui/viewer.js'), 'utf8'), context)
  const reports = []
  const instance = await window.createBotViewer({ clientWidth: 800, clientHeight: 600, append () {} }, (...args) => reports.push(args), undefined, name => '[' + name[0] + ']')
  t.after(() => instance.dispose())
  socket.emit('reset', { session: 1, version: '1.21.4' })
  let lastPose = null
  return {
    instance, camera, reports,
    get positionTweens () { return positionTweens },
    frame (at) { time = at; renders = []; nextFrame(at) },
    get renders () { return renders },
    pose (position, yaw = 0, pitch = 0, session = 1) {
      if (session === 1) lastPose = { position, yaw, pitch }
      socket.emit('position', { position, yaw, pitch, session, status: 'spawned', coverage: { radius: 4 } })
    },
    pointer (type, x, y = 100) {
      canvas.dispatchEvent(Object.assign(new Event(type), { clientX: x, clientY: y, button: 0, pointerId: 1 }))
    },
    entities (players, self = { name: 'Peter', sleeping: false }, session = 1, entities = [], items = []) {
      socket.emit('position', { ...lastPose, session, status: 'spawned', coverage: { radius: 4 }, self, players, entities, items })
    },
    hover (x, y) {
      canvas.dispatchEvent(Object.assign(new Event('pointermove'), { offsetX: x, offsetY: y, button: 0, pointerId: 1 }))
      return canvas.title
    },
    reset (session) { socket.emit('reset', { session, version: '1.21.4' }) },
    figures () { return viewer.scene.children.filter(child => child.isGroup) }
  }
}

test('placeholder figures follow players, hide the bot in bot view and lie down while it sleeps', async t => {
  const h = await cameraHarness(t)
  const alex = position => ({ id: '20', name: 'Alex', position, yaw: 1, pitch: .3 })
  h.pose({ x: 0, y: 65.62, z: 0 }, .5)
  h.entities([alex({ x: 4, y: 65.62, z: 2 })])
  h.frame(16)
  assert.equal(h.figures().length, 2)
  const [bot, player] = h.figures()
  assert.equal(bot.visible, false, 'a free camera at the bot eyes hides the bot')
  h.camera.position.set(0, 66, 5)
  h.frame(24)
  assert.ok(Math.abs(player.position.y - 64) < 1e-9, 'figures stand on the feet below the eye position')
  assert.equal(player.position.x, 4)
  assert.equal(player.children[0].rotation.y, 1)
  assert.equal(bot.visible, true, 'the free camera shows the bot')
  assert.equal(bot.children[0].rotation.y, .5)
  h.instance.setMode('bot'); h.frame(32)
  assert.equal(bot.visible, false, 'the bot view hides the bot')
  h.entities([alex({ x: 6, y: 65.62, z: 2 })]); h.frame(48)
  assert.ok(player.position.x > 4 && player.position.x < 6, 'normal movement is damped')
  h.entities([alex({ x: 40, y: 65.62, z: 2 })]); h.frame(64)
  assert.equal(player.position.x, 40, 'jumps over eight blocks snap')
  h.instance.setMode('free')
  h.camera.position.set(0, 66, 5)
  h.entities([], { name: 'Peter', sleeping: true }); h.frame(80)
  assert.equal(bot.visible, true)
  assert.equal(bot.children[0].rotation.x, Math.PI / 2, 'sleepers lie on their back')
  assert.deepEqual(h.figures(), [bot], 'players missing from the list are removed')
  h.entities([alex({ x: 0, y: 65, z: 0 })], undefined, 0)
  assert.deepEqual(h.figures(), [bot], 'stale sessions are ignored')
  h.reset(2)
  assert.deepEqual(h.figures(), [], 'a session reset removes all figures')
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('mob boxes take hitbox size, category colour and head yaw, carry tags only when named and show the type on hover', async t => {
  const h = await cameraHarness(t)
  const horse = (position, extra = {}) => ({ id: '30', type: 'horse', category: 'passive', width: 1.4, height: 1.6, baby: false, name: '',
    position, yaw: 0, headYaw: .5, pitch: 0, ...extra })
  h.pose({ x: 0, y: 65.62, z: 10 })
  h.entities([], undefined, 1, [horse({ x: 0, y: 64, z: 0 }), horse({ x: 3, y: 64, z: 0 }, { id: '31', type: 'zombie', category: 'hostile', width: .6, height: 1.8, name: 'Bob' })])
  h.frame(16)
  const [, mob, zombie] = h.figures()
  assert.equal(h.figures().length, 3, 'bot and two mobs')
  assert.deepEqual(mob.position.toArray(), [0, 64, 0], 'mob positions are feet')
  const [model] = mob.children
  const [body, head] = model.children
  assert.deepEqual(body.scale.toArray(), [1.4, 1.6, 1.4])
  assert.equal(body.position.y, .8)
  assert.equal(body.material.color.getHex(), 0x4caf50)
  assert.equal(head.rotation.y, .5, 'the head turns by the head yaw relative to the body')
  assert.equal(mob.children.length, 1, 'unnamed mobs carry no tag')
  assert.equal(zombie.children.length, 2, 'named mobs carry a tag')
  assert.equal(zombie.children[0].children[0].material.color.getHex(), 0xe53935)
  // The camera at z=10 looks along -Z at the horse's body.
  h.camera.position.set(0, 64.8, 10); h.camera.rotation.set(0, 0, 0); h.camera.updateMatrixWorld()
  mob.updateMatrixWorld(true)
  assert.equal(h.hover(400, 300), 'horse')
  assert.equal(h.hover(0, 0), '')
  h.entities([], undefined, 1, [horse({ x: 0, y: 64, z: 0 }, { name: 'Fury' })])
  assert.equal(h.figures().length, 2, 'mobs missing from the list are removed')
  assert.equal(h.figures()[1].children.length, 2, 'a new name rebuilds the figure with a tag')
  h.reset(2)
  assert.deepEqual(h.figures(), [], 'a session reset removes the mobs')
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('dropped items are mini blocks for full-cube blocks, fallback cubes otherwise, spin, bob and show name and count on hover', async t => {
  const texture = { u: .5, v: .25, su: .25, sv: .25 }
  const cube = (faces, extra = {}) => ({ from: [0, 0, 0], to: [16, 16, 16], faces, ...extra })
  const all = Object.fromEntries(['down', 'up', 'north', 'south', 'west', 'east'].map(side => [side, { texture }]))
  const sides = Object.fromEntries(['north', 'south', 'west', 'east'].map(side => [side, { texture, tintindex: 0 }]))
  const h = await cameraHarness(t, {
    dirt: { variants: { '': { model: { elements: [cube(all)] } } } },
    oak_log: { variants: { 'axis=x': { model: { elements: [] } }, 'axis=y': { model: { elements: [cube(all)] } } } },
    grass_block: { variants: { 'snowy=false': { model: { elements: [cube(all), cube(sides)] } } } },
    // Bedrock's `wheat` item shares its name with the crop block, a cross model of partial elements.
    wheat: { variants: { 'age=0': { model: { elements: [{ from: [0.8, 0, 8], to: [15.2, 16, 8], faces: { north: { texture } } }] } } } },
    oak_slab: { variants: { 'type=bottom': { model: { elements: [{ from: [0, 0, 0], to: [16, 8, 16], faces: all }] } } } }
  })
  const drop = (id, name, x, extra = {}) => ({ id, name, count: 1, position: { x, y: 64, z: 0 }, ...extra })
  h.pose({ x: 0, y: 65.62, z: 10 })
  h.entities([], undefined, 1, [], [drop('1', 'dirt', 0, { count: 3 }), drop('2', 'oak_log', 1), drop('3', 'grass_block', 2), drop('4', 'wheat', 3), drop('5', 'oak_slab', 4), drop('6', '#999', 5)])
  h.frame(1000)
  const [, dirt, log, grass, wheat, slab, unknown] = h.figures()
  assert.equal(h.figures().length, 7, 'bot and six items')
  const meshes = item => item.children[0].children
  const [dirtMesh] = meshes(dirt)
  assert.equal(dirtMesh.geometry.parameters.width, .25, 'full-cube blocks are mini blocks')
  assert.ok(dirtMesh.material.map, 'mini blocks use the atlas')
  assert.deepEqual([...dirtMesh.geometry.attributes.uv.array.slice(0, 2)], [.5, .25], 'UVs point into the atlas tile')
  assert.equal(dirtMesh.geometry.index.count, 36)
  // East face (first in BoxGeometry order) is shaded 0.6, the top 1.0.
  assert.deepEqual([...dirtMesh.geometry.attributes.color.array.slice(0, 3)].map(v => +v.toFixed(3)), [.6, .6, .6])
  assert.deepEqual([...dirtMesh.geometry.attributes.color.array.slice(24, 27)], [1, 1, 1])
  assert.equal(meshes(log)[0].geometry.parameters.width, .25, 'logs use the axis=y variant')
  const [grassBase, grassOverlay] = meshes(grass)
  assert.ok(grassBase && grassOverlay, 'every full-cube element is drawn')
  assert.ok(grassOverlay.geometry.parameters.width > .25, 'overlays sit outside the base')
  assert.equal(grassOverlay.geometry.index.count, 24, 'faces missing in the model are left out')
  assert.ok(Math.abs(grassOverlay.geometry.attributes.color.array[1] - .6 * 0xbd / 255) < 1e-6, 'tinted faces are green')
  for (const fallback of [wheat, slab, unknown]) {
    const [mesh] = meshes(fallback)
    assert.equal(mesh.geometry.parameters.width, .2, 'everything else is a fallback cube')
    assert.equal(mesh.material.map, null)
  }
  assert.notEqual(meshes(wheat)[0].material.color.getHex(), meshes(slab)[0].material.color.getHex(), 'fallback colours come from the name')
  assert.deepEqual([dirt.position.x, dirt.position.y, dirt.position.z], [0, 64, 0], 'item positions are feet')
  const model = dirt.children[0]
  assert.ok(model.position.y >= .125 && model.position.y <= .325 + 1e-9, 'the item bobs above the ground')
  const [spin, bob] = [model.rotation.y, model.position.y]
  h.frame(1500)
  assert.ok(Math.abs(model.rotation.y - spin - .5) < 1e-9, 'items spin at one radian per second')
  assert.notEqual(model.position.y, bob)
  // The camera at z=10 looks along -Z at the dirt item.
  h.camera.position.set(0, 64 + model.position.y, 10); h.camera.rotation.set(0, 0, 0); h.camera.updateMatrixWorld()
  dirt.updateMatrixWorld(true)
  assert.equal(h.hover(400, 300), 'dirt ×3')
  h.entities([], undefined, 1, [], [drop('1', 'dirt', 0, { count: 7 })])
  assert.equal(h.figures().length, 2, 'items missing from the list are removed')
  assert.equal(h.figures()[1], dirt, 'a new count keeps the item')
  assert.equal(h.hover(400, 300), 'dirt ×7')
  h.entities([], undefined, 1, [], [drop('1', 'dirt', 0, { position: { x: 0.5, y: 64, z: 0 } })]); h.frame(1516)
  assert.ok(dirt.position.x > 0 && dirt.position.x < .5, 'movement is damped')
  h.reset(2)
  assert.deepEqual(h.figures(), [], 'a session reset removes the items')
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('bot camera follows streamed movement and height without restarting position tweens', async t => {
  const h = await cameraHarness(t)
  h.pose({ x: 0, y: 65.62, z: 0 })
  h.instance.setMode('bot')
  h.frame(16)
  h.pose({ x: 10, y: 66.62, z: -4 }, .8, -.2)
  for (let time = 32; time <= 192; time += 16) h.frame(time)
  assert.deepEqual(h.camera.position.toArray(), [10, 66.62, -4])
  assert.equal(h.camera.rotation.y, .8)
  assert.equal(h.camera.rotation.x, -.2)
  h.pose({ x: 20, y: -10, z: 9 }, -.4, .1)
  h.frame(208)
  assert.deepEqual(h.camera.position.toArray(), [20, -10, 9])
  h.pose({ x: 999, y: 999, z: 999 }, 0, 0, 0)
  h.frame(224)
  assert.deepEqual(h.camera.position.toArray(), [20, -10, 9], 'stale-session poses cannot move the camera')
  assert.equal(h.positionTweens, 0)
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('free camera uses the corrected horizontal drag direction and does not follow bot movement', async t => {
  const h = await cameraHarness(t)
  h.pose({ x: 1, y: 65.62, z: 2 })
  h.frame(16)
  h.pointer('pointerdown', 100)
  h.pointer('pointermove', 150)
  h.frame(32)
  assert.equal(h.camera.rotation.y, -.2, 'dragging right decreases yaw by default')
  h.pointer('pointermove', 50)
  h.frame(48)
  assert.equal(h.camera.rotation.y, .2, 'dragging left increases yaw by default')
  h.pointer('pointerup', 50)
  h.pose({ x: 20, y: 80, z: 30 })
  h.frame(64)
  assert.deepEqual(h.camera.position.toArray(), [1, 65.62, 2])
  h.instance.home()
  assert.deepEqual(h.camera.position.toArray(), [20, 80, 30])
})

test('mouse inversion switches control each axis independently without changing bot orientation', async t => {
  const h = await cameraHarness(t)
  h.pose({ x: 0, y: 65, z: 0 })
  for (const horizontal of [false, true]) for (const vertical of [false, true]) {
    h.instance.home()
    h.instance.setMouseInversion(horizontal, vertical)
    h.pointer('pointerdown', 100, 100)
    h.pointer('pointermove', 150, 150)
    h.frame(16)
    assert.equal(h.camera.rotation.y, horizontal ? .2 : -.2)
    assert.equal(h.camera.rotation.x, vertical ? .2 : -.2)
    h.pointer('pointerup', 150, 150)
  }
  h.pose({ x: 1, y: 65, z: 1 }, .5, -.3)
  h.instance.setMode('bot')
  h.frame(32)
  assert.equal(h.camera.rotation.y, .5)
  assert.equal(h.camera.rotation.x, -.3)
})

test('bot camera smooths position and look between updates and stops without overshooting', async t => {
  const h = await cameraHarness(t)
  h.pose({ x: 0, y: 65, z: 0 })
  h.instance.setMode('bot')
  h.frame(0)
  h.pose({ x: 2, y: 66, z: -1 }, .8, -.2)
  h.frame(16)
  assert.ok(h.camera.position.x > 0 && h.camera.position.x < 2)
  assert.ok(h.camera.rotation.y > 0 && h.camera.rotation.y < .8)
  const first = h.camera.position.x
  h.frame(32)
  assert.ok(h.camera.position.x > first && h.camera.position.x < 2)
  for (let time = 48; time <= 1008; time += 16) h.frame(time)
  assert.ok(Math.abs(h.camera.position.x - 2) < 1e-6)
  assert.ok(Math.abs(h.camera.position.y - 66) < 1e-6)
  assert.ok(Math.abs(h.camera.rotation.y - .8) < 1e-6)
  assert.ok(Math.abs(h.camera.rotation.x + .2) < 1e-6)
  assert.equal(h.positionTweens, 0)
})

test('bot camera smoothing is frame-rate independent and turns across the yaw boundary by the short route', async t => {
  const positions = []
  for (const fps of [30, 60, 120]) {
    const h = await cameraHarness(t)
    h.pose({ x: 0, y: 65, z: 0 }, Math.PI - .02)
    h.instance.setMode('bot')
    h.frame(0)
    h.pose({ x: 4, y: 65, z: 0 }, -Math.PI + .02)
    for (let frame = 1; frame <= fps / 5; frame++) h.frame(frame * 1000 / fps)
    positions.push(h.camera.position.x)
    assert.ok(h.camera.rotation.y > Math.PI - .02 && h.camera.rotation.y < Math.PI + .02)
  }
  assert.ok(Math.abs(positions[0] - positions[1]) < 1e-10)
  assert.ok(Math.abs(positions[1] - positions[2]) < 1e-10)
})

const MODEL_DATA = (() => {
  const box = (origin, size, uv, extra = {}) => ({ origin, size, uv, ...extra })
  const humanoid = [
    { name: 'root', pivot: [0, 0, 0], cubes: [] },
    { name: 'waist', parent: 'root', pivot: [0, 12, 0], cubes: [] },
    { name: 'body', parent: 'waist', pivot: [0, 24, 0], cubes: [box([-4, 12, -2], [8, 12, 4], [16, 16])] },
    { name: 'head', parent: 'body', pivot: [0, 24, 0], cubes: [box([-4, 24, -4], [8, 8, 8], [0, 0])] },
    { name: 'rightArm', parent: 'body', pivot: [-5, 22, 0], cubes: [box([-8, 12, -2], [4, 12, 4], [40, 16])] },
    { name: 'rightItem', parent: 'rightArm', pivot: [-6, 15, 1], cubes: [] },
    { name: 'leftArm', parent: 'body', pivot: [5, 22, 0], cubes: [box([4, 12, -2], [4, 12, 4], [32, 48])] },
    { name: 'rightLeg', parent: 'root', pivot: [-1.9, 12, 0], cubes: [box([-3.9, 0, -2], [4, 12, 4], [0, 16])] },
    { name: 'leftLeg', parent: 'root', pivot: [1.9, 12, 0], cubes: [box([-0.1, 0, -2], [4, 12, 4], [16, 48])] }
  ]
  const quadruped = [
    { name: 'body', pivot: [0, 19, 2], bind: [90, 0, 0], cubes: [box([-6, 11, -5], [12, 18, 10], [18, 4])] },
    { name: 'head', parent: 'body', pivot: [0, 20, -8], cubes: [box([-4, 16, -14], [8, 8, 6], [0, 0])] },
    { name: 'leg0', parent: 'body', pivot: [-4, 12, 7], cubes: [box([-6, 0, 5], [4, 12, 4], [0, 16])] },
    { name: 'leg1', parent: 'body', pivot: [4, 12, 7], mirror: true, cubes: [box([2, 0, 5], [4, 12, 4], [0, 16])] }
  ]
  return {
    models: {
      player: { scale: .9375, layers: [{ texture: 'player', bones: humanoid }] },
      player_slim: { scale: .9375, layers: [{ texture: 'player', bones: humanoid }] },
      cow: { scale: 1, layers: [{ texture: 'cow', bones: quadruped }] },
      sheep: { scale: 1, layers: [{ texture: 'sheep', bones: quadruped }, { texture: 'sheep_wool', tint: 'wool', uvOffset: [0, -32], bones: quadruped }] }
    },
    woolColors: [0xf9fffe, 0xf9801d],
    textures: { player: { width: 64, height: 64 }, cow: { width: 64, height: 32 }, sheep: { width: 64, height: 32 }, sheep_wool: { width: 64, height: 32 } }
  }
})()

const bone = (object, name) => {
  let found = null
  object.traverse(child => { if (!found && child.isGroup && child.name === name) found = child })
  return found
}
const meshOf = (object, name) => bone(object, name).children.find(child => child.isMesh)

test('entity models replace the boxes, bake bind poses and box UVs, walk, sneak and use the bot skin', async t => {
  const h = await cameraHarness(t, {}, MODEL_DATA)
  const cow = (position, extra = {}) => ({ id: '30', type: 'cow', category: 'passive', width: .9, height: 1.4, baby: false, name: '', scale: 1, position, yaw: 0, headYaw: .5, pitch: 0, ...extra })
  const sheep = { id: '31', type: 'sheep', category: 'passive', width: .9, height: 1.3, baby: true, name: '', scale: .5, color: 1, sheared: false, position: { x: 5, y: 64, z: 0 }, yaw: 0, headYaw: 0, pitch: 0 }
  const alex = { id: '20', name: 'Alex', position: { x: 2, y: 65.62, z: 2 }, yaw: 0, pitch: 0, sneaking: true, sleeping: false, bed: null }
  const self = { name: 'Peter', sleeping: false, skin: { id: 'abc', slim: true }, bed: null }
  h.pose({ x: 0, y: 65.62, z: 10 })
  h.entities([alex], self, 1, [cow({ x: 0, y: 64, z: 0 }), sheep])
  h.frame(16)
  const [bot, player, mob, lamb] = h.figures()
  const [model] = mob.children
  const [box, , cowModel] = model.children
  assert.equal(box.visible, false, 'the hitbox is hidden behind the model')
  assert.ok(Math.abs(cowModel.scale.x - 1 / 16) < 1e-9, 'pixels to blocks')

  // Bind pose [90, 0, 0] lays the body down along Z; X is mirrored into the viewer space.
  const body = meshOf(cowModel, 'body').geometry
  body.computeBoundingBox()
  const close = (a, b) => a.every((value, i) => Math.abs(value - b[i]) < 1e-6)
  assert.ok(close(body.boundingBox.min.toArray(), [-6, -7, -10]) && close(body.boundingBox.max.toArray(), [6, 3, 8]), 'body bounds ' + JSON.stringify(body.boundingBox))
  // The head's front face comes first: its top corner on the character's right side maps to the region (d, d).
  const head = meshOf(cowModel, 'head').geometry
  assert.ok(close([...head.attributes.position.array.slice(0, 3)], [4, 4, -6]))
  assert.ok(close([...head.attributes.uv.array.slice(0, 2)], [6 / 64, 6 / 32]))
  // A mirrored cube takes its east face from the west region (u + d + w) and flips it.
  const leg = meshOf(cowModel, 'leg1').geometry.attributes.uv.array
  assert.ok(close([leg[16], leg[17]], [(0 + 4 + 4 + 4) / 64, (16 + 4) / 32]), 'mirrored east face ' + [leg[16], leg[17]])
  assert.equal(bone(cowModel, 'head').rotation.y, .5, 'the head turns by the head yaw')

  // Walking swings opposite legs.
  for (let i = 1; i <= 6; i++) { h.entities([alex], self, 1, [cow({ x: i * .2, y: 64, z: 0 }), sheep]); h.frame(16 + i * 50) }
  const swing = [bone(cowModel, 'leg0').rotation.x, bone(cowModel, 'leg1').rotation.x]
  assert.notEqual(swing[0], 0)
  assert.ok(Math.abs(swing[0] + swing[1]) < 1e-9, 'legs swing in opposite directions')

  // Sheep: baby scale and dyed wool as the second layer.
  const lambModel = lamb.children[0].children[2]
  assert.ok(Math.abs(lambModel.scale.x - .5 / 16) < 1e-9)
  const wool = lambModel.children.filter(child => child.name === 'body').map(group => group.children[0].material)
  assert.equal(wool[1].color.getHex(), 0xf9801d)
  h.entities([alex], self, 1, [cow({ x: 1.2, y: 64, z: 0 }), { ...sheep, sheared: true }])
  const shorn = h.figures()[3].children[0].children[2]
  assert.deepEqual(shorn.children.filter(child => child.name === 'body').map(group => group.children[0].visible), [true, false], 'shearing hides the wool')

  // The other player is Steve and sneaks; the bot wears its connected slim skin.
  const steve = player.children[0].children[2]
  assert.equal(meshOf(steve, 'body').material.map.image.src, '/viewer/entity/player.png')
  assert.equal(bone(steve, 'body').rotation.x, -.5, 'sneaking tilts the body')
  assert.ok(Math.abs(bone(steve, 'waist').position.y - (12 - 3.2)) < 1e-9, 'and lowers the upper body')
  assert.equal(meshOf(bot.children[0].children[2], 'body').material.map.image.src, '/viewer/skin.png?h=abc')
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('sleepers lie on the mattress with the head top at the head end', async t => {
  const h = await cameraHarness(t)
  h.pose({ x: 0, y: 65.62, z: 10 })
  // A south-pointing bed (viewer yaw π): head piece centre at (4.5, 64.5625, 2.5), the head toward +Z.
  // The server position of a sleeper is ignored.
  const bed = { yaw: Math.PI, x: 4.5, y: 64 + 9 / 16, z: 2.5 }
  h.entities([{ id: '20', name: 'Alex', position: { x: 9, y: 70, z: 9 }, yaw: 0, pitch: 0, sneaking: false, sleeping: true, bed }])
  h.frame(16)
  const [, player] = h.figures()
  const close = (a, b) => Math.abs(a - b) < 1e-9
  assert.ok(close(player.position.x, 4.5) && close(player.position.z, 2.5 - 1.375) && close(player.position.y, 64 + 9 / 16 + .12), 'feet ' + player.position.toArray())
  const head = new THREE.Vector3(0, 1.8, 0).applyEuler(player.children[0].rotation)
  assert.ok(close(head.x, 0) && close(head.z, 1.8) && close(head.y, 0), 'the head points toward the head piece ' + head.toArray())
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('the bot view draws the arm or the held item over the world, swings on new swings and the bot model holds the item', async t => {
  // A stick with two solid pixels side by side in row 8, at tile (16, 0) of a 512x16 item atlas.
  const mask = Array.from({ length: 16 }, (_, y) => (y === 8 ? 0x0180 : 0).toString(16).padStart(4, '0')).join('')
  const h = await cameraHarness(t, {}, { ...MODEL_DATA, items: { width: 512, height: 16, items: { stick: [16, 0, mask] } } })
  const self = (extra = {}) => ({ name: 'Peter', sleeping: false, skin: null, bed: null, held: null, swings: 0, ...extra })
  h.pose({ x: 0, y: 65.62, z: 10 })
  h.entities([], self(), 1, [], [{ id: '1', name: 'stick', count: 1, position: { x: 0, y: 64, z: 0 } }])
  h.frame(16)

  // Dropped flat items are extruded: front, back and the open sides of both pixels (top, bottom and one end each).
  const [botFigure, drop] = h.figures()
  const sprite = drop.children[0].children[0]
  assert.equal(sprite.geometry.index.count, 8 * 6)
  assert.equal(sprite.material.map.image.src, '/viewer/items.png')
  assert.deepEqual([...sprite.geometry.attributes.uv.array.slice(0, 2)], [16 / 512, 0], 'the front starts at the tile corner')
  sprite.geometry.computeBoundingBox()
  assert.ok(Math.abs(sprite.geometry.boundingBox.max.x - .25) < 1e-9, 'flat drops are half a block wide')
  assert.equal(h.renders.length, 1, 'the free camera draws no hand')

  // Bot view, empty hand: the arm from the player model, drawn after the world with a cleared depth buffer.
  h.instance.setMode('bot'); h.frame(32)
  assert.equal(h.renders.length, 3)
  assert.equal(h.renders[1], 'clearDepth')
  const handScene = h.renders[2]
  assert.ok(bone(handScene, 'rightArm'), 'the empty hand shows the arm')
  const pivot = bone(handScene, 'rightArm').parent.parent
  assert.ok(Math.abs(pivot.quaternion.w - 1) < 1e-9, 'no swing at rest')

  // A new swing count starts one swing; the first packet only sets the counter.
  h.entities([], self({ held: { name: 'stick', count: 1 }, swings: 1 }))
  h.frame(132)
  assert.equal(bone(handScene, 'rightArm'), null, 'an item replaces the arm')
  const held = []
  handScene.traverse(child => { if (child.isMesh) held.push(child) })
  assert.equal(held.length, 1)
  assert.equal(held[0].geometry, sprite.geometry, 'the hand shares the item geometry')
  assert.ok(pivot.quaternion.w < .99, 'the hand turns during the swing')
  assert.ok(pivot.parent.position.x < 0, 'and moves toward the centre')
  const botModel = botFigure.children[0].children[2]
  assert.ok(bone(botModel, 'rightArm').rotation.x > .5, 'the bot model lifts its arm')
  const anchor = bone(botModel, 'rightItem')
  assert.equal(anchor.children.length, 1, 'the bot model holds the item')
  assert.equal(anchor.children[0].children[0].geometry, sprite.geometry)
  h.frame(500)
  assert.ok(Math.abs(pivot.quaternion.w - 1) < 1e-9 && Math.abs(pivot.parent.position.x) < 1e-9, 'the swing ends after 0.3 s')
  assert.ok(Math.abs(bone(botModel, 'rightArm').rotation.x) < 1e-9)

  h.entities([], self({ held: null, swings: 1 })); h.frame(516)
  assert.equal(anchor.children.length, 0, 'an empty hand holds nothing')
  assert.ok(bone(handScene, 'rightArm'), 'and shows the arm again')
  // The empty arm jabs and turns about the vertical axis instead of tilting forward around the hand like an item.
  h.entities([], self({ swings: 2 })); h.frame(616)
  assert.ok(pivot.quaternion.w < .9, 'the arm turns during the swing')
  assert.ok(Math.abs(pivot.quaternion.x) < .1, 'without the item tilt about X')
  assert.ok(pivot.parent.position.z < 0, 'and pushes forward')
  h.entities([], self({ sleeping: true, swings: 2 })); h.frame(632)
  assert.equal(h.renders.length, 1, 'a sleeping bot has no hand')
  assert.equal(h.reports.some(([, failed]) => failed), false)
})

test('bundled player models stand at full height with their feet on the ground', async t => {
  const { viewerEntityModelData } = require('../dist/viewer-entity-models.js')
  const { models } = viewerEntityModelData(require('prismarine-viewer/viewer/lib/entity/entities.json'))
  const h = await cameraHarness(t, {}, { models, textures: MODEL_DATA.textures })
  h.pose({ x: 0, y: 65.62, z: 10 })
  h.entities([{ id: '20', name: 'Alex', position: { x: 2, y: 65.62, z: 2 }, yaw: 0, pitch: 0 }])
  h.frame(16)
  for (const figure of h.figures()) {
    const model = figure.children[0].children[2]
    figure.updateMatrixWorld(true)
    const feet = new THREE.Box3().setFromObject(meshOf(model, 'rightLeg'))
    const head = new THREE.Box3().setFromObject(meshOf(model, 'head'))
    assert.ok(Math.abs(feet.min.y - 64) < 1e-6, 'feet at ground: ' + feet.min.y)
    assert.ok(Math.abs(head.max.y - 65.875) < 1e-6, 'head above body: ' + head.max.y)
  }
})
