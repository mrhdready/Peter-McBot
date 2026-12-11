// Viewport arithmetic of the 2D map: pure functions, so they are testable without a canvas.

/** The shown area in blocks; one canvas pixel is one block. */
export interface View { x: number, z: number, width: number, height: number }

const LIMIT = 30000000
export const DEFAULT_SIZE = 112
export const MIN_SIZE = 16
export const MAX_SIZE = 448

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

export function clampView (view: View): View {
  return { ...view, x: clamp(view.x, -LIMIT, LIMIT - view.width), z: clamp(view.z, -LIMIT, LIMIT - view.height) }
}

/** Blocks across the shorter side of the view, the zoom level. */
export const viewSize = (view: View) => Math.min(view.width, view.height)

/**
 * A view of `size` blocks across the shorter side, stretched to the frame's aspect ratio (width / height),
 * so the map fills a phone screen. The longer side stays at most MAX_SIZE blocks to bound the tile requests.
 */
export function viewAround (centerX: number, centerZ: number, size: number, aspect: number): View {
  let width = aspect >= 1 ? Math.round(size * aspect) : size
  let height = aspect >= 1 ? size : Math.round(size / aspect)
  const longer = Math.max(width, height)
  if (longer > MAX_SIZE) {
    width = Math.max(1, Math.round(width * MAX_SIZE / longer))
    height = Math.max(1, Math.round(height * MAX_SIZE / longer))
  }
  return clampView({ x: Math.floor(centerX - width / 2), z: Math.floor(centerZ - height / 2), width, height })
}

/**
 * Zooms by `factor` (< 1 zooms in) and keeps the block at the relative position (`anchorX`, `anchorZ`, 0–1) in place;
 * the centre by default. Returns null when the zoom level would not change.
 */
export function zoomView (view: View, factor: number, aspect: number, anchorX = 0.5, anchorZ = 0.5): View | null {
  const size = clamp(Math.round(viewSize(view) * factor), MIN_SIZE, MAX_SIZE)
  if (size === viewSize(view)) return null
  const next = viewAround(0, 0, size, aspect)
  const worldX = view.x + anchorX * view.width
  const worldZ = view.z + anchorZ * view.height
  return clampView({ ...next, x: Math.floor(worldX - anchorX * next.width), z: Math.floor(worldZ - anchorZ * next.height) })
}

/** The tile manifest requests (at most 8 × 8 tiles each) covering a view. */
export function tileRegions (view: View, dimension: number) {
  const x = Math.floor(view.x / 16)
  const z = Math.floor(view.z / 16)
  const width = Math.ceil((view.x + view.width) / 16) - x
  const height = Math.ceil((view.z + view.height) / 16) - z
  const regions: { dimension: number, x: number, z: number, width: number, height: number }[] = []
  for (let dz = 0; dz < height; dz += 8) for (let dx = 0; dx < width; dx += 8) {
    regions.push({ dimension, x: x + dx, z: z + dz, width: Math.min(8, width - dx), height: Math.min(8, height - dz) })
  }
  return regions
}
