const THREE = require('three');

/** Shared map annotations; only streamed terrain participates in picking and occlusion. */
function createMapLayer (viewer, nameTag, onPick = () => {}, notice = () => {}) {
  const root = new THREE.Object3D();
  viewer.scene.add(root);
  const ray = new THREE.Raycaster();
  const highlight = new THREE.Box3Helper(new THREE.Box3(new THREE.Vector3(), new THREE.Vector3()), 0xffdf55);
  // Terrain uses the transparent queue; the frame must join it to render afterwards.
  highlight.material.transparent = true;
  highlight.material.depthWrite = false;
  highlight.renderOrder = 1002;
  highlight.visible = false;
  viewer.scene.add(highlight);
  let pointer = null;
  let menuMarker = null;
  let session = null;
  let data = null;
  let key = '';
  let renderedKey = null;
  let meshes = [];
  let sprites = [];
  let lastCheck = -Infinity;
  const terrain = () => Object.values(viewer.world.sectionMeshs ?? {});
  const loaded = (x, z) => !!viewer.world.loadedChunks?.[`${Math.floor(x / 16) * 16},${Math.floor(z / 16) * 16}`];
  const surface = (x, z, from) => {
    ray.set(new THREE.Vector3(x + .5, from, z + .5), new THREE.Vector3(0, -1, 0));
    return ray.intersectObjects(meshes, false)[0];
  };
  const worldMarkerAt = hit => {
    if (!hit || !data || data.session !== session) return;
    const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    const inside = hit.point.clone().addScaledVector(normal, -.001);
    return data.markers.find(marker => marker.kind === 'world' && loaded(marker.x, marker.z) &&
      marker.x === Math.floor(inside.x) && marker.z === Math.floor(inside.z) && marker.y - 1 === Math.floor(inside.y));
  };
  const showHighlight = marker => {
    highlight.visible = marker?.kind === 'world' && data?.enabled === true && data.session === session && loaded(marker.x, marker.z) &&
      data.markers.some(current => current.kind === 'world' && current.x === marker.x && current.y === marker.y && current.z === marker.z);
    if (highlight.visible) {
      highlight.box.min.set(marker.x - .005, marker.y - 1.005, marker.z - .005);
      highlight.box.max.set(marker.x + 1.005, marker.y + .005, marker.z + 1.005);
    }
  };
  const clearHover = () => { pointer = null; showHighlight(menuMarker); };
  const hover = (u, v) => {
    viewer.camera.updateMatrixWorld(true);
    ray.setFromCamera(new THREE.Vector2(u, v), viewer.camera);
    const marker = ray.intersectObjects(sprites.filter(({ sprite }) => sprite.visible).map(({ sprite }) => sprite), false)[0]?.object.userData.marker ??
      worldMarkerAt(ray.intersectObjects(terrain(), false)[0]);
    showHighlight(menuMarker ?? marker);
    return marker ? `${marker.label}\nX: ${marker.x}, Y: ${marker.y}, Z: ${marker.z}` : '';
  };
  const addPair = (object, marker) => {
    object.material.depthWrite = false;
    object.material.transparent = true;
    object.material.opacity = .95;
    object.renderOrder = 1001;
    object.userData.marker = marker;
    const hidden = object.clone();
    hidden.material = object.material.clone();
    // Both passes share the texture/geometry; only the bright pass owns those resources.
    hidden.material.depthFunc = THREE.GreaterDepth;
    hidden.material.opacity = .22;
    hidden.renderOrder = 1000;
    root.add(hidden, object);
    return hidden;
  };
  const release = () => {
    highlight.visible = false;
    // Cloned passes share resources, so release each texture and geometry exactly once.
    const geometries = new Set(); const textures = new Set();
    for (const child of root.children) {
      if (child.geometry) geometries.add(child.geometry);
      if (child.material.map) textures.add(child.material.map);
      child.material.dispose();
    }
    for (const geometry of geometries) geometry.dispose();
    for (const texture of textures) texture.dispose();
    root.clear(); sprites = []; renderedKey = null;
  };
  const rebuild = () => {
    release();
    renderedKey = key;
    if (!data || data.session !== session) return;
    for (const marker of data.markers) {
      if (!loaded(marker.x, marker.z)) continue;
      const y = marker.y ?? surface(marker.x, marker.z, data.feetY + 32)?.point.y;
      if (!Number.isFinite(y)) continue;
      const sprite = nameTag(marker.label);
      const top = marker.kind === 'world' ? surface(marker.x, marker.z, y + .01)?.point.y : undefined;
      const displayY = marker.kind === 'world' ? (top !== undefined && top > y - 1 + .001 ? top : y) + .03 : y + .65;
      sprite.position.set(marker.x + .5, displayY, marker.z + .5);
      if (marker.kind === 'world') sprite.center.y = 0;
      // Pin height is display-only; target selection keeps the original feet height.
      const spec = { ...marker, y };
      const hidden = addPair(sprite, spec);
      sprites.push({ sprite, hidden, ratio: sprite.scale.x / sprite.scale.y });
    }
    const route = data.route;
    if (!route || route.session !== session) return;
    const points = route.origin ? [route.origin, ...route.path] : route.path;
    const vertices = [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]; const b = points[i];
      if (!loaded(a.x, a.z) || !loaded(b.x, b.z)) continue;
      vertices.push(a.x, a.y + .08, a.z, b.x, b.y + .08, b.z);
    }
    if (!vertices.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    const material = route.dashed
      ? new THREE.LineDashedMaterial({ color: 0xffdf55, dashSize: .35, gapSize: .2 })
      : new THREE.LineBasicMaterial({ color: 0x55ee88 });
    const line = new THREE.LineSegments(geometry, material);
    line.computeLineDistances();
    addPair(line);
  };
  return {
    setData (value) {
      data = value;
      key = JSON.stringify(value);
      showHighlight(menuMarker);
      if (value?.session !== session) onPick(null);
    },
    reset (value) { menuMarker = null; clearHover(); session = value; if (data?.session !== value) data = null; key = JSON.stringify(data); release(); onPick(null); },
    update (time, height) {
      const refreshHover = time - lastCheck > 200 || renderedKey !== key;
      if (refreshHover) {
        lastCheck = time;
        const next = terrain();
        const changed = next.length !== meshes.length || next.some((mesh, i) => mesh !== meshes[i]);
        meshes = next;
        for (const mesh of meshes) mesh.updateMatrixWorld(true);
        if (changed || renderedKey !== key) rebuild();
      }
      // Keep labels readable without letting distant pins cover the whole screen.
      for (const { sprite, hidden, ratio } of sprites) {
        const distance = sprite.position.distanceTo(viewer.camera.position);
        sprite.visible = hidden.visible = sprite.userData.marker.kind !== 'bot' || distance > 1.5;
        const size = Math.max(.15, distance * 2 * Math.tan(viewer.camera.fov * Math.PI / 360) * 22 / Math.max(1, height));
        sprite.scale.set(size * ratio, size, 1);
        hidden.scale.copy(sprite.scale);
      }
      root.updateMatrixWorld(true);
      if (refreshHover && pointer) hover(pointer.u, pointer.v);
      else if (menuMarker) showHighlight(menuMarker);
    },
    title (u, v) {
      pointer = { u, v };
      return hover(u, v);
    },
    clearHover,
    setMenuOpen (open) { if (!open) menuMarker = null; clearHover(); },
    pick (u, v, left, top) {
      menuMarker = null;
      clearHover();
      onPick(null);
      if (!data || data.session !== session || !data.enabled) { notice('Zielauswahl erst nach dem Laden der aktuellen Welt möglich.'); return; }
      viewer.camera.updateMatrixWorld(true);
      meshes = terrain();
      for (const mesh of meshes) mesh.updateMatrixWorld(true);
      ray.setFromCamera(new THREE.Vector2(u, v), viewer.camera);
      const pins = sprites.filter(({ sprite }) => sprite.visible).map(({ sprite }) => sprite);
      const marker = ray.intersectObjects(pins, false)[0]?.object.userData.marker ?? worldMarkerAt(ray.intersectObjects(meshes, false)[0]);
      if (marker && loaded(marker.x, marker.z)) {
        const hit = ['world', 'hit', 'item'].includes(marker.kind) ? surface(marker.x, marker.z, marker.y + .01) : null;
        if (['world', 'hit', 'item'].includes(marker.kind) && (!hit || hit.point.y <= marker.y - 1 + .001)) { notice('Standfläche dieser Markierung ist noch nicht geladen oder nicht begehbar.'); return; }
        menuMarker = marker.kind === 'world' ? marker : null;
        showHighlight(menuMarker);
        onPick({ ...marker, y: hit ? Math.round(hit.point.y * 16) / 16 : marker.y, left, top, session }); return;
      }
      const hit = ray.intersectObjects(meshes, false)[0];
      if (!hit) { notice('Keine geladene Blockoberseite getroffen.'); return; }
      const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
      if (normal.y < .99) { notice('Ziele nur auf Blockoberseiten wählen; Wände und Decken sind keine Standplätze.'); return; }
      // Move slightly inside the face so shared block edges select the block under the pointer.
      const inside = hit.point.clone().addScaledVector(normal, -.001);
      onPick({ x: Math.floor(inside.x), z: Math.floor(inside.z), y: Math.round(hit.point.y * 16) / 16, label: '📌 Ziel', kind: 'surface', left, top, session });
    },
    dispose () { menuMarker = null; clearHover(); release(); viewer.scene.remove(root, highlight); highlight.geometry.dispose(); highlight.material.dispose(); }
  };
}

/** Right click, keyboard menu and stationary long press share exactly one selection path. */
function installMapInput (canvas, container, listen, pick, beforeOpen = () => {}) {
  let touch = null;
  let timer = null;
  let lastTouchMenu = -Infinity;
  const cancel = () => { if (timer !== null) clearTimeout(timer); timer = null; touch = null; };
  const open = (x, y) => {
    beforeOpen();
    const bounds = canvas.getBoundingClientRect();
    pick((x - bounds.left) / bounds.width * 2 - 1, 1 - (y - bounds.top) / bounds.height * 2, x - bounds.left, y - bounds.top);
  };
  listen(canvas, 'contextmenu', event => {
    event.preventDefault();
    if (Date.now() - lastTouchMenu < 800) return;
    cancel(); open(event.clientX, event.clientY);
  });
  listen(canvas, 'pointerdown', event => {
    if (touch) { cancel(); return; }
    if (event.pointerType !== 'touch' || event.button !== 0) return;
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY };
    timer = setTimeout(() => {
      const point = touch;
      cancel(); lastTouchMenu = Date.now();
      if (point) open(point.x, point.y);
    }, 550);
  });
  listen(canvas, 'pointermove', event => {
    if (touch && (touch.id !== event.pointerId || Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 8)) cancel();
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) listen(canvas, type, cancel);
  listen(canvas, 'keydown', event => {
    if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
      event.preventDefault();
      const bounds = canvas.getBoundingClientRect();
      open(bounds.left + container.clientWidth / 2, bounds.top + container.clientHeight / 2);
    }
  });
  return cancel;
}

module.exports = { createMapLayer, installMapInput };
