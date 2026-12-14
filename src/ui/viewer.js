const THREE = require('three');
const { Viewer } = require('prismarine-viewer/viewer/lib/viewer');
const { io } = require('socket.io-client');
const { createMapLayer, installMapInput } = require('./viewer-map');

const EYE_HEIGHT = 1.62;
const BOT_COLOR = 0x3b82f6;
const MOB_COLORS = { passive: 0x4caf50, hostile: 0xe53935, other: 0x9e9e9e };
// Dropped items: BoxGeometry face order with Minecraft's fixed face shading, and the inventory green for tinted faces.
const ITEM_SIDES = ['east', 'west', 'up', 'down', 'south', 'north'];
const ITEM_SHADES = [.6, .6, 1, .5, .8, .8];
const ITEM_TINT = [0x91 / 255, 0xbd / 255, 0x59 / 255];
const ITEM_BLOCK_SIZE = .25;
const ITEM_FALLBACK_SIZE = .2;
// Flat items lie on the ground at half a block like vanilla's ground display.
const ITEM_SPRITE_SIZE = .5;
// Vanilla arm swing: 6 ticks.
const SWING_SECONDS = .3;

// Same FNV-1a hash as the map's animal emoji, so a player keeps the colour across sessions.
function nameHue (name) {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619);
  return ((hash >>> 0) % 360) / 360;
}

// Entity models (docs/viewer-entities.md, P4). Bedrock geometry is mirrored on X into the viewer's right-handed space,
// where models face -Z like the placeholders. Each face lists its unit-cube corners [x, y, z, s, t] as seen from
// outside (s to the right, t downwards on the texture) and its region in the standard box-UV layout.
const DEGREES = Math.PI / 180;
const MODEL_FACES = [
  { dir: [0, 0, -1], region: (w, h, d) => [d, d, w, h], corners: [[1, 1, 0, 0, 0], [0, 1, 0, 1, 0], [1, 0, 0, 0, 1], [0, 0, 0, 1, 1]] },
  { dir: [0, 0, 1], region: (w, h, d) => [2 * d + w, d, w, h], corners: [[0, 1, 1, 0, 0], [1, 1, 1, 1, 0], [0, 0, 1, 0, 1], [1, 0, 1, 1, 1]] },
  { dir: [1, 0, 0], side: 'east', region: (w, h, d) => [0, d, d, h], corners: [[1, 1, 1, 0, 0], [1, 1, 0, 1, 0], [1, 0, 1, 0, 1], [1, 0, 0, 1, 1]] },
  { dir: [-1, 0, 0], side: 'west', region: (w, h, d) => [d + w, d, d, h], corners: [[0, 1, 0, 0, 0], [0, 1, 1, 1, 0], [0, 0, 0, 0, 1], [0, 0, 1, 1, 1]] },
  { dir: [0, 1, 0], region: (w, h, d) => [d, 0, w, d], corners: [[1, 1, 1, 0, 0], [0, 1, 1, 1, 0], [1, 1, 0, 0, 1], [0, 1, 0, 1, 1]] },
  { dir: [0, -1, 0], region: (w, h, d) => [d + w, 0, w, d], corners: [[1, 0, 0, 0, 0], [0, 0, 0, 1, 0], [1, 0, 1, 0, 1], [0, 0, 1, 1, 1]] }
];
// Walk swing per bone, as a multiple of the leg swing (Java: legs 1.4, arms 1.0 and opposite to the leg on their side).
const MODEL_SWING = { leg0: 1, leg1: -1, leg2: -1, leg3: 1, rightLeg: 1, leftLeg: -1, rightArm: -1 / 1.4, leftArm: 1 / 1.4, backLegL: 1, backLegR: -1, frontLegL: -1, frontLegR: 1 };
const flipX = p => [-p[0], p[1], p[2]];
const bedrockEuler = r => new THREE.Euler(-r[0] * DEGREES, -r[1] * DEGREES, r[2] * DEGREES, 'ZYX');

/**
 * One BufferGeometry per bone and layer, in pixels relative to the bone pivot, with the bone's bind pose and the
 * cubes' own rotations baked in. UVs are normalised by the real texture size, so Java textures that are taller than
 * the Bedrock layout (zombie 64x64) still line up; `offset` moves the UVs (sheep wool).
 */
function entityGeometry (bone, size, offset = [0, 0]) {
  if (!bone.cubes.length) return null;
  const positions = []; const normals = []; const uvs = []; const indices = [];
  const pivot = new THREE.Vector3(...flipX(bone.pivot));
  const bind = bone.bind ? bedrockEuler(bone.bind) : null;
  for (const cube of bone.cubes) {
    const [w, h, d] = cube.size; const grow = cube.inflate ?? 0;
    const from = [-(cube.origin[0] + w) - grow, cube.origin[1] - grow, cube.origin[2] - grow];
    const extent = [w + 2 * grow, h + 2 * grow, d + 2 * grow];
    const rotation = cube.rotation ? bedrockEuler(cube.rotation) : null;
    const center = new THREE.Vector3(...(cube.pivot ? flipX(cube.pivot) : [from[0] + extent[0] / 2, from[1] + extent[1] / 2, from[2] + extent[2] / 2]));
    const mirror = cube.mirror ?? bone.mirror ?? false;
    for (const face of MODEL_FACES) {
      const side = mirror && face.side ? MODEL_FACES.find(other => other.side && other.side !== face.side) : face;
      const [ru, rv, rw, rh] = side.region(w, h, d);
      const base = positions.length / 3;
      for (const [x, y, z, s, t] of face.corners) {
        const point = new THREE.Vector3(from[0] + x * extent[0], from[1] + y * extent[1], from[2] + z * extent[2]);
        if (rotation) point.sub(center).applyEuler(rotation).add(center);
        if (bind) point.sub(pivot).applyEuler(bind).add(pivot);
        point.sub(pivot);
        const normal = new THREE.Vector3(...face.dir);
        if (rotation) normal.applyEuler(rotation);
        if (bind) normal.applyEuler(bind);
        positions.push(point.x, point.y, point.z);
        normals.push(normal.x, normal.y, normal.z);
        uvs.push((cube.uv[0] + offset[0] + ru + (mirror ? 1 - s : s) * rw) / size[0], (cube.uv[1] + offset[1] + rv + t * rh) / size[1]);
      }
      indices.push(base, base + 2, base + 1, base + 2, base + 3, base + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * Bone groups of one model instance: each bone sits at its pivot (relative to the parent's), keeps its static
 * rotation (Bedrock `rotation` or the table's rest pose) in userData and holds one mesh per drawn layer.
 * `geometries[layer]` maps bone names to shared geometries; `materials[layer]` is the layer's material.
 */
function buildEntityModel (definition, geometries, materials) {
  const root = new THREE.Group();
  const bones = new Map();
  const layers = [];
  definition.layers.forEach((layer, index) => {
    const groups = new Map();
    const meshes = [];
    for (const bone of layer.bones) {
      const group = new THREE.Group();
      group.name = bone.name;
      const base = bone.rest ?? bone.rotation;
      if (base) group.rotation.copy(bedrockEuler(base));
      group.userData.base = group.rotation.clone();
      groups.set(bone.name, { group, bone });
      const geometry = geometries[index].get(bone.name);
      if (geometry) { const mesh = new THREE.Mesh(geometry, materials[index]); group.add(mesh); meshes.push(mesh); }
      if (!bones.has(bone.name)) bones.set(bone.name, []);
      bones.get(bone.name).push(group);
    }
    for (const { group, bone } of groups.values()) {
      const parent = bone.parent && groups.get(bone.parent);
      const pivot = flipX(bone.pivot); const offset = parent ? flipX(parent.bone.pivot) : [0, 0, 0];
      group.position.set(pivot[0] - offset[0], pivot[1] - offset[1], pivot[2] - offset[2]);
      group.userData.position = group.position.clone();
      (parent ? parent.group : root).add(group);
    }
    layers.push(meshes);
  });
  return { root, bones, layers, pose: definition.pose, legs: !bones.has('leg4'), swing: 0, amount: 0, last: null };
}

/**
 * Per-frame model pose: head look relative to the body, a vanilla-like walk swing from the damped speed (cos(swing ·
 * 0.6662) · 1.4 · amount), zombie arms held forward and the Java sneak pose (body tilted 0.5 rad, upper body 3.2 px
 * lower, legs 4 px back). `speed` is blocks per second; lying figures pass 0.
 */
function poseEntityModel (model, headYaw, pitch, speed, elapsed, sneaking, swing = 0) {
  model.amount += (Math.min(1, speed * .2) - model.amount) * Math.min(1, elapsed * 10);
  model.swing += model.amount * elapsed * 20;
  const angle = Math.cos(model.swing * .6662) * 1.4 * model.amount;
  for (const [name, groups] of model.bones) {
    for (const group of groups) {
      const base = group.userData.base;
      let x = 0;
      if (model.legs && MODEL_SWING[name] !== undefined) x = angle * MODEL_SWING[name];
      if (model.pose === 'armsForward' && (name === 'rightArm' || name === 'leftArm')) x = Math.PI / 2 + x * .3;
      // Java's attack animation lifts the right arm forward (its xRot sign is the opposite of the viewer's).
      if (swing > 0 && name === 'rightArm') x += Math.sin((1 - (1 - swing) ** 4) * Math.PI) * 1.2 + Math.sin(swing * Math.PI) * .5;
      group.position.copy(group.userData.position);
      if (name === 'head') group.rotation.set(base.x + pitch + (sneaking ? .5 : 0), base.y + headYaw, base.z, 'YXZ');
      else if (sneaking && name === 'body') group.rotation.set(base.x - .5, base.y, base.z, base.order);
      else group.rotation.set(base.x + x, base.y, base.z, base.order);
      if (sneaking && name === 'waist') group.position.y -= 3.2;
      if (sneaking && (name === 'rightLeg' || name === 'leftLeg')) group.position.z += 4;
    }
  }
}

/**
 * A flat item extruded like vanilla (P5): front and back cover the whole 16-px tile (the alphaTest cuts the outline),
 * and every solid pixel gets a side face where its neighbour is see-through, sampled at that pixel. `tile` is
 * [left, top, mask] from /viewer/items.json (mask: 16 rows of 4 hex digits, left pixel in the highest bit), `atlas`
 * the atlas size in pixels and `size` the item's width in blocks. Centred, facing +Z, one pixel thick.
 */
function itemSpriteGeometry (tile, atlas, size) {
  const [left, top, mask] = tile;
  const rows = Array.from({ length: 16 }, (_, y) => parseInt(mask.slice(y * 4, y * 4 + 4), 16) || 0);
  const solid = (x, y) => x >= 0 && x < 16 && y >= 0 && y < 16 && (rows[y] & (0x8000 >> x)) !== 0;
  const scale = size / 16;
  const positions = []; const uvs = []; const colors = []; const indices = [];
  // Corners top-left, top-right, bottom-left, bottom-right as seen from outside; uv as atlas pixels.
  const quad = (corners, uv, shade) => {
    const base = positions.length / 3;
    corners.forEach((corner, i) => {
      positions.push(corner[0] * scale, corner[1] * scale, corner[2] * scale);
      uvs.push(uv[i][0] / atlas[0], uv[i][1] / atlas[1]);
      colors.push(shade, shade, shade);
    });
    indices.push(base, base + 2, base + 1, base + 2, base + 3, base + 1);
  };
  const [u0, v0, u1, v1] = [left, top, left + 16, top + 16];
  quad([[-8, 8, .5], [8, 8, .5], [-8, -8, .5], [8, -8, .5]], [[u0, v0], [u1, v0], [u0, v1], [u1, v1]], 1);
  quad([[8, 8, -.5], [-8, 8, -.5], [8, -8, -.5], [-8, -8, -.5]], [[u1, v0], [u0, v0], [u1, v1], [u0, v1]], .8);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      if (!solid(x, y)) continue;
      const pixel = Array(4).fill([left + x + .5, top + y + .5]);
      const [x0, x1, yt, yb] = [x - 8, x - 7, 8 - y, 7 - y];
      if (!solid(x, y - 1)) quad([[x0, yt, -.5], [x1, yt, -.5], [x0, yt, .5], [x1, yt, .5]], pixel, 1);
      if (!solid(x, y + 1)) quad([[x0, yb, .5], [x1, yb, .5], [x0, yb, -.5], [x1, yb, -.5]], pixel, .5);
      if (!solid(x - 1, y)) quad([[x0, yt, -.5], [x0, yt, .5], [x0, yb, -.5], [x0, yb, .5]], pixel, .6);
      if (!solid(x + 1, y)) quad([[x1, yt, .5], [x1, yt, -.5], [x1, yb, .5], [x1, yb, -.5]], pixel, .6);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * Vanilla's first-person swing at progress `t` (0–1) for the right hand: the hand moves left, up and forward and
 * turns down around the hand (ItemInHandRenderer: `offset` moves, then `pivot`, which sits at the hand, turns
 * Y(45 − 20·sin(t²π)), Z(−20·sin(√tπ)), X(−80·sin(√tπ)), Y(−45)). The empty arm swings like renderPlayerArm
 * instead: it jabs forward and turns about the vertical axis, Y(70·sin(√tπ)) · Y(45) · Z(−20·sin(t²π)) · Y(−45),
 * without the item's downward tilt, which would swing the shoulder around the hand. At t = 0 both are at rest.
 */
function firstPersonSwing (t, offset, pivot, arm = false) {
  const root = Math.sin(Math.sqrt(t) * Math.PI);
  const square = Math.sin(t * t * Math.PI);
  const turn = (axis, degrees) => new THREE.Quaternion().setFromAxisAngle(axis, degrees * DEGREES);
  const [X, Y, Z] = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
  if (arm) {
    offset.position.set(-.3 * root, .4 * Math.sin(Math.sqrt(t) * Math.PI * 2), -.4 * Math.sin(t * Math.PI));
    pivot.quaternion.copy(turn(Y, 70 * root)).multiply(turn(Y, 45)).multiply(turn(Z, -20 * square)).multiply(turn(Y, -45));
    return;
  }
  offset.position.set(-.4 * root, .2 * Math.sin(Math.sqrt(t) * Math.PI * 2), -.2 * Math.sin(t * Math.PI));
  pivot.quaternion.copy(turn(Y, 45 - square * 20)).multiply(turn(Z, -root * 20)).multiply(turn(X, -root * 80)).multiply(turn(Y, -45));
}

window.createBotViewer = async function (container, report, signal, playerLabel = () => '', mapCallbacks = {}, access = null) {
  const assets = await fetch('/viewer/blocksStates.json', { signal });
  if (!assets.ok) throw new Error('Java-Blockmodelle konnten nicht geladen werden.');
  const blockStates = await assets.json();
  // Entity models need the bundled geometry and the texture list of the Mojang cache; without either, placeholders stay.
  let entityModels = {}; let entityTextures = {}; let woolColors = [];
  try {
    const [models, textures] = await Promise.all([fetch('/viewer/entity-models.json', { signal }), fetch('/viewer/entities.json', { signal })]);
    if (models.ok && textures.ok) {
      const data = await models.json();
      entityModels = data.models ?? {}; woolColors = data.woolColors ?? []; entityTextures = await textures.json();
    }
  } catch (error) { if (signal?.aborted) throw error; }
  // Flat item textures (P5) also come only with the Mojang cache; without them items stay mini blocks and cubes.
  let itemIndex = null; let itemImage = null;
  try {
    const response = await fetch('/viewer/items.json', { signal });
    const data = response.ok ? await response.json() : null;
    if (data?.items && data.width && data.height) {
      itemImage = new Image();
      itemImage.src = '/viewer/items.png';
      await itemImage.decode();
      itemIndex = data;
    }
  } catch (error) { if (signal?.aborted) throw error; itemIndex = null; }
  const atlas = new Image();
  atlas.src = '/viewer/atlas.png';
  await atlas.decode();
  signal?.throwIfAborted();
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(container.clientWidth, container.clientHeight);
  let viewer;
  try { viewer = new Viewer(renderer); }
  catch (error) { renderer.dispose(); renderer.forceContextLoss(); throw error; }
  viewer.world.blockStatesData = blockStates;
  viewer.world.texturesDataUrl = '/viewer/atlas.png';
  viewer.playerHeight = 0; // Bot positions already contain eye height.
  container.append(renderer.domElement);
  renderer.domElement.tabIndex = 0;
  renderer.domElement.setAttribute('aria-label', '3D-Umgebung. Ziehen zum Umsehen, WASD zum Bewegen, Q/E abwärts/aufwärts. Rechtsklick, langes Drücken oder Umschalt+F10 öffnet das Zielmenü.');
  let disposed = false;
  let frame = 0;
  let session = null;
  let pose = null;
  let mode = 'free';
  let invertX = false;
  let invertY = false;
  let centered = false;
  let yaw = 0;
  let pitch = 0;
  let drag = null;
  let lastTime = performance.now();
  const keys = new Set();
  const abort = new AbortController();
  const listen = (target, name, fn) => target.addEventListener(name, fn, { signal: abort.signal });
  const home = () => {
    if (!pose?.position) return;
    viewer.camera.position.copy(pose.position);
    yaw = pose.yaw; pitch = pose.pitch;
    centered = true;
  };
  // Placeholder figures: body box, head with a light face marker on the -Z (forward) side, name tag above.
  const geometry = { body: new THREE.BoxGeometry(.6, 1.35, .3), head: new THREE.BoxGeometry(.5, .5, .5), face: new THREE.BoxGeometry(.3, .1, .02), unit: new THREE.BoxGeometry(1, 1, 1), arm: new THREE.BoxGeometry(.25, .75, .25).translate(0, -.375, 0) };
  const faceMaterial = new THREE.MeshLambertMaterial({ color: 0xf5f5f5 });
  const players = new Map();
  const mobs = new Map();
  const items = new Map();
  const itemShapes = new Map();
  const atlasTexture = new THREE.Texture(atlas);
  atlasTexture.flipY = false;
  atlasTexture.magFilter = atlasTexture.minFilter = THREE.NearestFilter;
  atlasTexture.needsUpdate = true;
  const itemMaterial = new THREE.MeshBasicMaterial({ map: atlasTexture, vertexColors: true, alphaTest: .1 });
  const spriteTexture = itemImage ? new THREE.Texture(itemImage) : null;
  if (spriteTexture) { spriteTexture.flipY = false; spriteTexture.magFilter = spriteTexture.minFilter = THREE.NearestFilter; spriteTexture.needsUpdate = true; }
  const spriteMaterial = spriteTexture ? new THREE.MeshBasicMaterial({ map: spriteTexture, vertexColors: true, alphaTest: .1 }) : null;
  // First-person hand (P5): its own scene, drawn after the world with a cleared depth buffer so it never sinks into
  // blocks. The holder follows the camera; `swing` carries vanilla's swing and holds the arm or the item.
  renderer.autoClear = false;
  const handScene = new THREE.Scene();
  handScene.add(new THREE.AmbientLight(0xcccccc), new THREE.DirectionalLight(0xffffff, .5));
  const hand = { root: new THREE.Group(), swing: new THREE.Group(), pivot: new THREE.Group(), key: null, content: null };
  hand.pivot.position.set(.56, -.52, -.72); // vanilla's right-hand position in camera space
  hand.swing.add(hand.pivot);
  hand.root.add(hand.swing);
  handScene.add(hand.root);
  let swings = null;
  let swingAt = -Infinity;
  const raycaster = new THREE.Raycaster();
  let botFigure = null;
  let botInfo = null;
  // Entity model resources, shared by all instances and released on dispose.
  const modelTextures = new Map();
  const modelMaterials = new Map();
  const modelGeometries = new Map();
  const modelTexture = url => {
    let texture = modelTextures.get(url);
    if (!texture) {
      const image = new Image();
      image.src = url;
      texture = new THREE.Texture(image);
      texture.flipY = false;
      texture.magFilter = texture.minFilter = THREE.NearestFilter;
      image.decode().then(() => { if (!disposed) texture.needsUpdate = true; }).catch(() => {});
      modelTextures.set(url, texture);
    }
    return texture;
  };
  const modelMaterial = (url, tint) => {
    const key = url + '|' + (tint ?? '');
    let material = modelMaterials.get(key);
    if (!material) {
      material = new THREE.MeshLambertMaterial({ map: modelTexture(url), alphaTest: .1, ...(tint !== undefined ? { color: tint } : {}) });
      modelMaterials.set(key, material);
    }
    return material;
  };
  // The model and texture of an entity type, or null while either is missing (no Mojang cache, type not modelled).
  // A bot with a custom skin uses it with classic or slim arms instead of Steve.
  const modelSpec = (type, skin) => {
    const key = type === 'player' && skin?.slim ? 'player_slim' : type;
    const definition = entityModels[key];
    if (!definition) return null;
    const textures = definition.layers.map(layer => {
      if (layer.texture === 'player' && skin) return { url: '/viewer/skin.png?h=' + encodeURIComponent(skin.id) + (access ? '&access=' + encodeURIComponent(access) : ''), size: [64, 64] };
      const texture = entityTextures[layer.texture];
      return texture ? { url: '/viewer/entity/' + layer.texture + '.png', size: [texture.width, texture.height] } : null;
    });
    return textures.every(Boolean) ? { key, definition, textures } : null;
  };
  // `entity.color`/`entity.sheared` tint or hide the sheep's wool layer.
  const createModel = (spec, entity = {}) => {
    const geometryKey = spec.key + '|' + spec.textures.map(texture => texture.size.join('x')).join(',');
    let geometries = modelGeometries.get(geometryKey);
    if (!geometries) {
      geometries = spec.definition.layers.map((layer, index) => new Map(layer.bones.map(bone => [bone.name, entityGeometry(bone, spec.textures[index].size, layer.uvOffset)]).filter(([, geometry]) => geometry)));
      modelGeometries.set(geometryKey, geometries);
    }
    const materials = spec.definition.layers.map((layer, index) => modelMaterial(spec.textures[index].url, layer.tint === 'wool' ? woolColors[entity.color] ?? woolColors[0] : undefined));
    const model = buildEntityModel(spec.definition, geometries, materials);
    spec.definition.layers.forEach((layer, index) => { if (layer.tint === 'wool' && entity.sheared) for (const mesh of model.layers[index]) mesh.visible = false; });
    model.root.scale.setScalar(spec.definition.scale / 16);
    model.scale = spec.definition.scale;
    return model;
  };
  // Horizontal speed in blocks per second from the damped root position, for the walk swing.
  const modelSpeed = (model, position, elapsed) => {
    const last = model.last;
    model.last = position.clone();
    return last && elapsed > 0 ? Math.hypot(position.x - last.x, position.z - last.z) / elapsed : 0;
  };
  const nameTag = text => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    context.font = '28px sans-serif';
    canvas.width = Math.ceil(context.measureText(text).width) + 16; canvas.height = 40;
    context.font = '28px sans-serif';
    context.fillStyle = 'rgba(0,0,0,.45)'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#fff'; context.textBaseline = 'middle'; context.fillText(text, 8, canvas.height / 2);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), transparent: true }));
    sprite.scale.set(canvas.width / canvas.height * .3, .3, 1);
    sprite.position.y = 2.15;
    return sprite;
  };
  const mapLayer = createMapLayer(viewer, nameTag, mapCallbacks.pick, mapCallbacks.notice);
  const cancelMapInput = installMapInput(renderer.domElement, container, listen, (...args) => mapLayer.pick(...args), () => {
    keys.clear(); drag = null;
  });
  // With a model spec the placeholder parts stay hidden behind the real player model.
  const createFigure = (color, label, spec = null) => {
    const root = new THREE.Group();
    const model = new THREE.Group();
    const material = new THREE.MeshLambertMaterial({ color });
    const body = new THREE.Mesh(geometry.body, material);
    body.position.y = .675;
    const head = new THREE.Group();
    head.position.y = 1.6;
    head.add(new THREE.Mesh(geometry.head, material));
    const face = new THREE.Mesh(geometry.face, faceMaterial);
    face.position.set(0, .05, -.26);
    head.add(face);
    model.add(body, head);
    const entityModel = spec ? createModel(spec) : null;
    if (entityModel) { body.visible = head.visible = false; model.add(entityModel.root); }
    const tag = nameTag(label);
    root.add(model, tag);
    viewer.scene.add(root);
    return { label, root, model, head, material, tag, entityModel, yaw: 0, pitch: 0, placed: false };
  };
  const removeFigure = figure => {
    viewer.scene.remove(figure.root);
    figure.material.dispose();
    figure.tag.material.map.dispose();
    figure.tag.material.dispose();
  };
  // Mobs: a hitbox-sized body box in the category colour with a head cube at the top front edge,
  // turned by the head yaw. Only named mobs carry a name tag; hovering shows the type.
  const createMob = entity => {
    const root = new THREE.Group();
    const model = new THREE.Group();
    const material = new THREE.MeshLambertMaterial({ color: MOB_COLORS[entity.category] ?? MOB_COLORS.other });
    const body = new THREE.Mesh(geometry.unit, material);
    const head = new THREE.Group();
    const headBox = new THREE.Mesh(geometry.unit, material);
    const face = new THREE.Mesh(geometry.face, faceMaterial);
    head.add(headBox, face);
    model.add(body, head);
    // A real model hides the box, which stays the (invisible) hover target.
    const spec = modelSpec(entity.type);
    const entityModel = spec ? createModel(spec, entity) : null;
    if (entityModel) { body.visible = headBox.visible = face.visible = false; model.add(entityModel.root); }
    root.add(model);
    const tag = entity.name ? nameTag(entity.name) : null;
    if (tag) root.add(tag);
    viewer.scene.add(root);
    return { key: mobKey(entity), root, model, body, head, headBox, face, material, tag, entityModel, yaw: 0, headYaw: 0, pitch: 0, placed: false };
  };
  // Changes that need a rebuild: category colour, name tag and the sheep's wool.
  const mobKey = entity => [entity.category, entity.name, entity.type === 'sheep' ? entity.color + (entity.sheared ? 's' : '') : ''].join('|');
  const shapeMob = (mob, entity) => {
    const w = entity.width; const h = entity.height; const s = Math.max(.2, Math.min(w, h) * .5);
    mob.body.scale.set(w, h, w); mob.body.position.y = h / 2;
    mob.headBox.scale.set(s, s, s);
    mob.head.position.set(0, h, -w / 2);
    mob.face.scale.setScalar(s / .5); mob.face.position.set(0, s * .1, -s / 2 - .011);
    if (mob.tag) mob.tag.position.y = h + s / 2 + .35;
    mob.body.userData.type = mob.headBox.userData.type = entity.type;
    if (mob.entityModel) mob.entityModel.root.scale.setScalar(mob.entityModel.scale * (entity.scale ?? 1) / 16);
  };
  const removeMob = mob => {
    viewer.scene.remove(mob.root);
    mob.material.dispose();
    if (mob.tag) { mob.tag.material.map.dispose(); mob.tag.material.dispose(); }
  };
  const turnToward = (from, to, blend) => from + Math.atan2(Math.sin(to - from), Math.cos(to - from)) * blend;
  // Positions are feet; same damping and snapping as the players.
  const followMob = (mob, target, blend, elapsed) => {
    if (!mob.placed || mob.root.position.distanceToSquared(target.position) > 64) {
      mob.root.position.copy(target.position);
      mob.yaw = target.yaw; mob.headYaw = target.headYaw; mob.pitch = target.pitch; mob.placed = true;
    } else {
      mob.root.position.lerp(target.position, blend);
      mob.yaw = turnToward(mob.yaw, target.yaw, blend);
      mob.headYaw = turnToward(mob.headYaw, target.headYaw, blend);
      mob.pitch += (target.pitch - mob.pitch) * blend;
    }
    mob.model.rotation.set(0, mob.yaw, 0, 'YXZ');
    mob.head.rotation.set(mob.pitch, mob.headYaw - mob.yaw, 0, 'YXZ');
    if (mob.entityModel) poseEntityModel(mob.entityModel, mob.headYaw - mob.yaw, mob.pitch, modelSpeed(mob.entityModel, mob.root.position, elapsed), elapsed, false);
  };
  // A block item whose default variant (axis=y for logs) is made of full cubes only; anything else (crops like
  // `wheat`, doors, slabs, flat items) is not a block and gets the fallback cube. Grass blocks add a full-cube overlay.
  const blockElements = name => {
    const variants = blockStates[name]?.variants;
    if (!variants) return null;
    const elements = (variants[''] ?? variants['axis=y'] ?? Object.values(variants)[0])?.model?.elements;
    const full = element => element.from.every(value => value === 0) && element.to.every(value => value === 16);
    return elements?.length && elements.every(full) ? elements : null;
  };
  const itemShape = name => {
    let shape = itemShapes.get(name);
    if (shape) return shape;
    const elements = blockElements(name);
    if (elements) {
      // Later elements (overlays) sit a hair outside the earlier ones instead of z-fighting with them.
      const geometries = elements.map((element, layer) => {
        const size = ITEM_BLOCK_SIZE * (1 + layer * .01);
        const box = new THREE.BoxGeometry(size, size, size);
        const uv = box.attributes.uv; const colors = []; const index = [];
        ITEM_SIDES.forEach((side, face) => {
          const texture = element.faces[side]?.texture;
          const tint = element.faces[side]?.tintindex !== undefined ? ITEM_TINT : [1, 1, 1];
          for (let i = face * 4; i < face * 4 + 4; i++) {
            if (texture) uv.setXY(i, texture.u + uv.getX(i) * texture.su, texture.v + (1 - uv.getY(i)) * texture.sv);
            colors.push(...tint.map(value => value * ITEM_SHADES[face]));
          }
          if (texture) index.push(...box.index.array.slice(face * 6, face * 6 + 6));
        });
        box.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        box.setIndex(index);
        return box;
      });
      shape = { geometries, material: itemMaterial, size: ITEM_BLOCK_SIZE, kind: 'block' };
    } else if (spriteMaterial && Object.hasOwn(itemIndex.items, name)) {
      shape = { geometries: [itemSpriteGeometry(itemIndex.items[name], [itemIndex.width, itemIndex.height], ITEM_SPRITE_SIZE)], material: spriteMaterial, size: ITEM_SPRITE_SIZE, kind: 'sprite' };
    } else {
      const box = new THREE.BoxGeometry(ITEM_FALLBACK_SIZE, ITEM_FALLBACK_SIZE, ITEM_FALLBACK_SIZE);
      box.setAttribute('color', new THREE.Float32BufferAttribute(ITEM_SHADES.flatMap(shade => Array(12).fill(shade)), 3));
      const material = new THREE.MeshBasicMaterial({ color: new THREE.Color().setHSL(nameHue(name), .55, .55), vertexColors: true });
      shape = { geometries: [box], material, size: ITEM_FALLBACK_SIZE, kind: 'cube', own: true };
    }
    itemShapes.set(name, shape);
    return shape;
  };
  const createItem = item => {
    const shape = itemShape(item.name);
    const root = new THREE.Group();
    const model = new THREE.Group();
    const meshes = shape.geometries.map(box => new THREE.Mesh(box, shape.material));
    model.add(...meshes);
    root.add(model);
    viewer.scene.add(root);
    // Vanilla gives each drop a random spin and bob phase.
    return { name: item.name, root, model, meshes, size: shape.size, phase: Math.random() * Math.PI * 2, placed: false };
  };
  const removeItem = item => viewer.scene.remove(item.root);
  // Positions are feet; damped like the mobs. Spins at 1 rad/s and bobs 0.1 above and below like vanilla.
  const followItem = (item, target, blend, seconds) => {
    if (!item.placed || item.root.position.distanceToSquared(target.position) > 64) {
      item.root.position.copy(target.position); item.placed = true;
    } else item.root.position.lerp(target.position, blend);
    item.model.rotation.y = seconds + item.phase;
    item.model.position.y = item.size / 2 + .1 + Math.sin(seconds * 2 + item.phase) * .1;
  };
  // A held item: the shared item geometry scaled to the size (blocks) its kind gets in `sizes`.
  const heldItem = (name, sizes) => {
    const shape = itemShape(name);
    const group = new THREE.Group();
    group.add(...shape.geometries.map(box => new THREE.Mesh(box, shape.material)));
    group.scale.setScalar(sizes[shape.kind] / shape.size);
    return { group, kind: shape.kind };
  };
  // First person, relative to the hand: flat items edge-on toward the screen centre and tilted (vanilla
  // firstperson_righthand: Y −90°, Z 25°, 0.68), blocks turned 45° at 0.4 blocks.
  const firstPersonItem = name => {
    const { group, kind } = heldItem(name, { sprite: .68, block: .4, cube: .4 });
    if (kind === 'sprite') { group.position.set(.07, .2, .07); group.rotation.set(0, -Math.PI / 2, 25 * DEGREES); }
    else group.rotation.set(0, Math.PI / 4, 0);
    return group;
  };
  // The bot's right arm reaching from below the screen toward the hand: its skin, Steve, or a plain box without models.
  const firstPersonArm = skin => {
    const holder = new THREE.Group();
    const spec = modelSpec('player', skin);
    const model = spec ? createModel(spec) : null;
    const arm = model?.bones.get('rightArm')?.[0];
    if (arm) {
      arm.parent.remove(arm);
      arm.position.set(0, 0, 0);
      holder.scale.setScalar(spec.definition.scale / 16);
      holder.add(arm);
    } else {
      const box = new THREE.Mesh(geometry.arm, new THREE.MeshLambertMaterial({ color: BOT_COLOR }));
      holder.userData.material = box.material;
      holder.add(box);
    }
    // Shoulder behind and right of the hand; the arm (hanging along −Y) turned forward, slightly up and inward.
    holder.position.set(.17, -.12, .67);
    holder.rotation.set(1.75, .25, 0, 'YXZ');
    return holder;
  };
  // The hand shows the held item, or the arm when the hand is empty (vanilla hides the arm behind an item).
  const updateHand = () => {
    const held = botInfo?.held?.name ?? null;
    const key = held ? 'item|' + held : 'arm|' + (botInfo?.skin?.id ?? '') + '|' + (botInfo?.skin?.slim === true);
    if (hand.key === key) return;
    hand.key = key;
    if (hand.content) { hand.pivot.remove(hand.content); hand.content.userData.material?.dispose(); }
    hand.content = held ? firstPersonItem(held) : firstPersonArm(botInfo?.skin);
    hand.pivot.add(hand.content);
  };
  // Third person: the held item at the bot model's rightItem bone (pixels; the model root scales them), flat items
  // pointing forward and up with their face outward. Without a model the placeholder figure holds nothing.
  const attachHeld = figure => {
    const name = botInfo?.held?.name ?? null;
    if (figure.heldName === name) return;
    figure.held?.parent?.remove(figure.held);
    figure.held = null; figure.heldName = name;
    const anchor = figure.entityModel?.bones.get('rightItem')?.[0];
    if (!name || !anchor) return;
    const { group, kind } = heldItem(name, { sprite: .55, block: .375, cube: .3 });
    group.scale.multiplyScalar(16 / figure.entityModel.scale);
    if (kind === 'sprite') { group.position.set(0, -2, -3); group.rotation.set(-Math.PI / 4, Math.PI / 2, 0); }
    else { group.position.set(0, -3, -2); group.rotation.set(0, Math.PI / 4, 0); }
    anchor.add(group);
    figure.held = group;
  };
  // Swing progress 0–1 at `time` (ms), 0 when no swing runs.
  const swingProgress = time => {
    const t = (time - swingAt) / 1000 / SWING_SECONDS;
    return t >= 0 && t < 1 ? t : 0;
  };
  const clearFigures = () => {
    for (const item of items.values()) removeItem(item);
    items.clear();
    for (const mob of mobs.values()) removeMob(mob);
    mobs.clear();
    for (const figure of players.values()) removeFigure(figure);
    players.clear();
    if (botFigure) removeFigure(botFigure);
    botFigure = null; botInfo = null;
  };
  // Damped like the bot camera; jumps over eight blocks snap. Lying figures rest on their back. On a known bed
  // (`target.bed`: head piece mattress top and yaw toward it) the head top reaches the bed's head end and the back lies
  // on the mattress; the server position of a sleeper is not an eye position. Without a bed they lie along their look.
  const follow = (figure, target, lying, blend, elapsed, swing = 0) => {
    const bed = lying ? target.bed : null;
    const yaw = bed ? bed.yaw : target.yaw;
    const feet = bed
      ? { x: bed.x + Math.sin(yaw) * 1.375, y: bed.y + .12, z: bed.z + Math.cos(yaw) * 1.375 }
      : { x: target.position.x, y: target.position.y - EYE_HEIGHT + (lying ? .2 : 0), z: target.position.z };
    // The name tag hangs over the body while lying, not over the feet.
    figure.tag.position.set(lying ? -Math.sin(yaw) * .9 : 0, lying ? 1 : 2.15, lying ? -Math.cos(yaw) * .9 : 0);
    if (!figure.placed || figure.root.position.distanceToSquared(feet) > 64) {
      figure.root.position.copy(feet); figure.yaw = yaw; figure.pitch = target.pitch; figure.placed = true;
    } else {
      figure.root.position.lerp(feet, blend);
      figure.yaw += Math.atan2(Math.sin(yaw - figure.yaw), Math.cos(yaw - figure.yaw)) * blend;
      figure.pitch += (target.pitch - figure.pitch) * blend;
    }
    figure.model.rotation.set(lying ? Math.PI / 2 : 0, figure.yaw + (lying ? Math.PI : 0), 0, 'YXZ');
    figure.head.rotation.x = lying ? 0 : figure.pitch;
    if (figure.entityModel) {
      const speed = modelSpeed(figure.entityModel, figure.root.position, elapsed);
      poseEntityModel(figure.entityModel, 0, lying ? 0 : figure.pitch, lying ? 0 : speed, elapsed, !lying && target.sneaking === true, lying ? 0 : swing);
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    socket.disconnect();
    cancelAnimationFrame(frame);
    observer.disconnect();
    abort.abort();
    cancelMapInput();
    mapLayer.dispose();
    keys.clear();
    clearFigures();
    for (const shared of Object.values(geometry)) shared.dispose();
    faceMaterial.dispose();
    hand.content?.userData.material?.dispose();
    for (const shape of itemShapes.values()) {
      for (const box of shape.geometries) box.dispose();
      if (shape.own) shape.material.dispose();
    }
    itemShapes.clear();
    itemMaterial.dispose();
    spriteMaterial?.dispose();
    spriteTexture?.dispose();
    for (const layers of modelGeometries.values()) for (const bones of layers) for (const shape of bones.values()) shape.dispose();
    for (const material of modelMaterials.values()) material.dispose();
    for (const texture of modelTextures.values()) texture.dispose();
    modelGeometries.clear(); modelMaterials.clear(); modelTextures.clear();
    atlasTexture.dispose();
    viewer.resetAll();
    for (const worker of viewer.world.workers) worker.terminate();
    viewer.world.material.map?.dispose();
    viewer.world.material.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  };
  const socket = io({ path: '/api/viewer/socket', transports: ['websocket'], autoConnect: false, reconnection: false, ...(access ? { query: { access } } : {}) });
  const fail = message => { if (!disposed) { report(message, true); dispose(); } };
  socket.on('reset', data => {
    if (disposed) return;
    session = data.session;
    mapLayer.reset(session);
    pose = null; centered = false;
    keys.clear();
    clearFigures();
    viewer.resetAll();
    if (!viewer.setVersion(data.version)) fail('Nicht unterstützte Java-Viewer-Version.');
  });
  socket.on('loadChunk', (data, ack) => {
    try { if (!disposed && data.session === session) viewer.addColumn(data.x, data.z, data.chunk); }
    catch (error) { fail('3D-Chunk konnte nicht geladen werden: ' + error.message); }
    if (typeof ack === 'function') ack();
  });
  socket.on('unloadChunk', data => { if (!disposed && data.session === session) viewer.removeColumn(data.x, data.z); });
  socket.on('position', data => {
    if (disposed || data.session !== session) return;
    pose = data;
    if (!centered) home();
    const c = data.coverage;
    report(`Live-Radius ${c.radius} Chunks · ${c.knownSubchunks}/${c.totalSubchunks} Abschnitte geladen. ` +
      (data.status !== 'spawned' ? 'Bot nicht verbunden. ' : '') +
      (c.error ? c.error + ' ' : '') + 'Leere Bereiche können ungeladen sein. Magenta: Block ohne Java-Zuordnung.');
    if (data.players) updateEntities(data);
  });
  const updateEntities = data => {
    botInfo = data.self;
    const label = '🤖 ' + botInfo.name;
    const skin = botInfo.skin?.id ?? '';
    if (botFigure?.label !== label || botFigure.skin !== skin) {
      if (botFigure) removeFigure(botFigure);
      botFigure = createFigure(BOT_COLOR, label, modelSpec('player', botInfo.skin));
      botFigure.skin = skin;
    }
    attachHeld(botFigure);
    updateHand();
    // The counter survives dropped volatile packets; every increase starts one swing.
    const count = Number.isFinite(botInfo.swings) ? botInfo.swings : 0;
    if (swings !== null && count > swings) swingAt = performance.now();
    swings = count;
    const seen = new Set();
    for (const player of data.players) {
      if (!player.position) continue;
      seen.add(player.id);
      let figure = players.get(player.id);
      const tag = (playerLabel(player.name) + ' ' + player.name).trim();
      if (figure?.label !== tag) {
        if (figure) removeFigure(figure);
        figure = createFigure(new THREE.Color().setHSL(nameHue(player.name), .55, .55), tag, modelSpec('player'));
        players.set(player.id, figure);
      }
      figure.target = player;
    }
    for (const [id, figure] of players) if (!seen.has(id)) { removeFigure(figure); players.delete(id); }
    const seenMobs = new Set();
    for (const entity of data.entities ?? []) {
      if (!entity.position) continue;
      seenMobs.add(entity.id);
      let mob = mobs.get(entity.id);
      if (mob?.key !== mobKey(entity)) {
        if (mob) removeMob(mob);
        mob = createMob(entity);
        mobs.set(entity.id, mob);
      }
      shapeMob(mob, entity);
      mob.target = entity;
    }
    for (const [id, mob] of mobs) if (!seenMobs.has(id)) { removeMob(mob); mobs.delete(id); }
    const seenItems = new Set();
    for (const drop of data.items ?? []) {
      if (!drop.position) continue;
      seenItems.add(drop.id);
      let item = items.get(drop.id);
      if (item?.name !== drop.name) {
        if (item) removeItem(item);
        item = createItem(drop);
        items.set(drop.id, item);
      }
      for (const mesh of item.meshes) mesh.userData.type = drop.name + ' ×' + drop.count;
      item.target = drop;
    }
    for (const [id, item] of items) if (!seenItems.has(id)) { removeItem(item); items.delete(id); }
  };
  socket.on('connect_error', () => fail('3D-Verbindung fehlgeschlagen. Karte bleibt verfügbar.'));
  socket.on('disconnect', () => { if (!disposed) fail('3D-Verbindung beendet. Bitte erneut auswählen.'); });
  socket.on('viewerError', message => fail('3D: ' + message));
  for (const worker of viewer.world.workers) listen(worker, 'error', () => fail('3D-Worker fehlgeschlagen.'));
  listen(renderer.domElement, 'webglcontextlost', event => { event.preventDefault(); fail('WebGL-Kontext verloren.'); });
  const observer = new ResizeObserver(() => {
    if (disposed) return;
    const width = container.clientWidth; const height = container.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height);
    viewer.camera.aspect = width / height;
    viewer.camera.updateProjectionMatrix();
  });
  observer.observe(container);
  signal?.addEventListener('abort', dispose, { once: true });
  listen(renderer.domElement, 'pointerdown', event => {
    mapLayer.clearHover();
    if (mode !== 'free' || event.button !== 0) return;
    renderer.domElement.focus();
    renderer.domElement.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, y: event.clientY };
  });
  listen(renderer.domElement, 'pointermove', event => {
    if (!drag && event.pointerType !== 'touch') {
      // Hover tooltip with the mob type or the item name and count under the pointer.
      const u = event.offsetX / container.clientWidth * 2 - 1; const v = 1 - event.offsetY / container.clientHeight * 2;
      raycaster.setFromCamera(new THREE.Vector2(u, v), viewer.camera);
      const parts = [...mobs.values()].flatMap(mob => [mob.body, mob.headBox]).concat([...items.values()].flatMap(item => item.meshes));
      renderer.domElement.title = mapLayer.title(u, v) || (raycaster.intersectObjects(parts, false)[0]?.object.userData.type ?? '');
    }
    if (!drag || mode !== 'free') return;
    yaw -= (event.clientX - drag.x) * .004 * (invertX ? -1 : 1);
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch - (event.clientY - drag.y) * .004 * (invertY ? -1 : 1)));
    drag = { x: event.clientX, y: event.clientY };
  });
  listen(renderer.domElement, 'pointerup', () => { drag = null; });
  listen(renderer.domElement, 'pointercancel', () => { drag = null; mapLayer.clearHover(); });
  listen(renderer.domElement, 'pointerleave', () => { mapLayer.clearHover(); renderer.domElement.title = ''; });
  listen(renderer.domElement, 'lostpointercapture', () => { drag = null; });
  listen(renderer.domElement, 'keydown', event => {
    if (mode === 'free' && ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE'].includes(event.code)) {
      event.preventDefault(); keys.add(event.code);
    }
  });
  listen(window, 'keyup', event => keys.delete(event.code));
  listen(window, 'blur', () => { keys.clear(); drag = null; cancelMapInput(); mapLayer.clearHover(); });
  listen(renderer.domElement, 'blur', () => { keys.clear(); mapLayer.clearHover(); });
  const animate = time => {
    if (disposed) return;
    const elapsed = Math.max(0, (time - lastTime) / 1000);
    const step = Math.min(elapsed, .05) * 12;
    lastTime = time;
    const blend = 1 - Math.exp(-elapsed / .06);
    for (const figure of players.values()) follow(figure, figure.target, figure.target.sleeping === true, blend, elapsed);
    for (const mob of mobs.values()) followMob(mob, mob.target, blend, elapsed);
    for (const item of items.values()) followItem(item, item.target, blend, time / 1000);
    if (botFigure) {
      // The bot's own figure would sit inside the bot-view camera, and inside a free camera that starts at the bot's eyes.
      botFigure.root.visible = mode === 'free' && !!pose?.position && viewer.camera.position.distanceToSquared(pose.position) > 2.25;
      if (pose?.position) follow(botFigure, { ...pose, bed: botInfo?.bed }, botInfo?.sleeping === true, blend, elapsed, swingProgress(time));
    }
    const showHand = mode === 'bot' && !!pose?.position && !!botInfo && botInfo.sleeping !== true;
    if (mode === 'bot' && pose?.position) {
      // Snap teleports; damp normal movement between 10-Hz poses without restarting tweens.
      if (viewer.camera.position.distanceToSquared(pose.position) > 64) home();
      viewer.camera.position.lerp(pose.position, blend);
      yaw += Math.atan2(Math.sin(pose.yaw - yaw), Math.cos(pose.yaw - yaw)) * blend;
      pitch += (pose.pitch - pitch) * blend;
      viewer.setFirstPersonCamera(null, yaw, pitch);
    } else {
      viewer.camera.rotation.set(pitch, yaw, 0, 'YXZ');
      const forward = Number(keys.has('KeyW')) - Number(keys.has('KeyS'));
      const right = Number(keys.has('KeyD')) - Number(keys.has('KeyA'));
      viewer.camera.position.x += (-Math.sin(yaw) * forward + Math.cos(yaw) * right) * step;
      viewer.camera.position.z += (-Math.cos(yaw) * forward - Math.sin(yaw) * right) * step;
      viewer.camera.position.y += (Number(keys.has('KeyE')) - Number(keys.has('KeyQ'))) * step;
    }
    try {
      viewer.update();
      mapLayer.update(time, container.clientHeight);
      renderer.clear();
      renderer.render(viewer.scene, viewer.camera);
      hand.root.visible = showHand;
      if (showHand) {
        hand.root.position.copy(viewer.camera.position);
        hand.root.quaternion.copy(viewer.camera.quaternion);
        firstPersonSwing(swingProgress(time), hand.swing, hand.pivot, hand.key?.startsWith('arm|') === true);
        renderer.clearDepth();
        renderer.render(handScene, viewer.camera);
      }
    } catch (error) { fail('3D-Rendering fehlgeschlagen: ' + error.message); return; }
    frame = requestAnimationFrame(animate);
  };
  frame = requestAnimationFrame(animate);
  socket.connect();
  return {
    dispose, home,
    setMap (data) { mapLayer.setData(data); },
    setMenuOpen (open) { mapLayer.setMenuOpen(open); },
    setMode (value) { mode = value; keys.clear(); drag = null; mapLayer.clearHover(); home(); },
    setMouseInversion (horizontal, vertical) { invertX = horizontal; invertY = vertical; }
  };
};
