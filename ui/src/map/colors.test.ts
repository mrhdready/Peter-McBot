import { expect, test } from 'vitest'
import { blockColor, dimensionNumber, navText, playerAnimal, shade } from './colors'

test('Blockfarben: bekannte Blöcke, Farbstoffe, Varianten und Muster', () => {
  expect(blockColor('minecraft:grass_block')).toBe('#6d9930')
  expect(blockColor('minecraft:red_wool')).toBe('#832c2c')
  expect(blockColor('minecraft:oak_stairs')).toBe('#7b6640')
  expect(blockColor('minecraft:deepslate_iron_ore')).toBe('#858b92')
  expect(blockColor('minecraft:something_new')).toMatch(/^hsl\(/)
})

test('Höhentönung und Relief gegen den nördlichen Nachbarn', () => {
  expect(shade(['minecraft:stone', 128, true], null, 0, null)).toBeCloseTo(1)
  expect(shade(['minecraft:stone', 128, true], ['minecraft:stone', 124, true], 0, null)).toBeCloseTo(1.12)
  expect(shade(['minecraft:stone', 128, true], ['minecraft:stone', 131, true], 0, null)).toBeCloseTo(0.8)
  expect(shade(['minecraft:water', 60, true], ['minecraft:stone', 70, true], 0, null)).toBe(1)
})

test('Navigationstext, Dimensionen und Spielertiere', () => {
  expect(navText([1, 64])).toBe('Begehbar, Y: 64.')
  expect(navText([6, 62])).toBe('Gefahr, Y: 62.')
  expect(navText([0, 70])).toBe('Nicht passierbar, Y: 70.')
  expect(navText(null)).toBe('Unbekannt.')
  expect([dimensionNumber('nether'), dimensionNumber(2), dimensionNumber(null), dimensionNumber('moon')]).toEqual([1, 2, null, null])
  expect(playerAnimal('Steve')).toBe(playerAnimal('Steve'))
})
