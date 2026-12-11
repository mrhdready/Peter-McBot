import { expect, test } from 'vitest'
import { MAX_SIZE, tileRegions, viewAround, viewSize, zoomView } from './view'

test('der Ausschnitt folgt dem Seitenverhältnis, die lange Seite bleibt begrenzt', () => {
  expect(viewAround(0, 0, 112, 1)).toEqual({ x: -56, z: -56, width: 112, height: 112 })
  expect(viewAround(0, 0, 100, 2)).toEqual({ x: -100, z: -50, width: 200, height: 100 })
  expect(viewAround(0, 0, 100, 0.5)).toEqual({ x: -50, z: -100, width: 100, height: 200 })
  const tall = viewAround(0, 0, 400, 0.5)
  expect(Math.max(tall.width, tall.height)).toBe(MAX_SIZE)
  expect(viewSize(tall)).toBe(224)
})

test('Zoomen hält die Mitte oder den Ankerpunkt fest und bleibt in den Grenzen', () => {
  const view = viewAround(0, 0, 112, 1)
  expect(zoomView(view, 0.5, 1)).toEqual({ x: -28, z: -28, width: 56, height: 56 })
  // The block under the anchor (left edge) stays under it.
  expect(zoomView(view, 0.5, 1, 0, 0)).toEqual({ x: -56, z: -56, width: 56, height: 56 })
  expect(zoomView(viewAround(0, 0, 16, 1), 0.5, 1)).toBeNull()
  expect(zoomView(view, 100, 1)).toEqual({ x: -224, z: -224, width: MAX_SIZE, height: MAX_SIZE })
})

test('die Kachelanfragen decken den Ausschnitt in höchstens 8 × 8 Kacheln ab', () => {
  expect(tileRegions({ x: -56, z: -56, width: 112, height: 112 }, 0)).toEqual([{ dimension: 0, x: -4, z: -4, width: 8, height: 8 }])
  const regions = tileRegions({ x: 0, z: 0, width: 200, height: 16 }, 1)
  expect(regions).toEqual([{ dimension: 1, x: 0, z: 0, width: 8, height: 1 }, { dimension: 1, x: 8, z: 0, width: 5, height: 1 }])
})
