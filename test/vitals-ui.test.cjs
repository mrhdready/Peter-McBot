const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

test('vitals show server maxima, fractional icons, zero level, slot counts and unknown resets', () => {
  const elements = new Map()
  const byId = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '' })
    return elements.get(id)
  }
  const browser = vm.createContext({ byId })
  const source = fs.readFileSync(path.join(__dirname, '../src/ui/app.js'), 'utf8')
  vm.runInContext(source.slice(source.indexOf('// Vitals share'), source.indexOf('const statusLabels')), browser)
  browser.state = { health: 35, maxHealth: 40, hunger: 0, maxHunger: 20, airSupply: 150, maxAirSupply: 300,
    armor: 6, experienceLevel: 0, inventorySlots: { occupied: 12, free: 24, total: 36 } }
  vm.runInContext('renderVitals(state)', browser)
  assert.equal(byId('vital-health-value').textContent, '35/40')
  const fills = () => [...byId('vital-health-icons').innerHTML.matchAll(/--fill:([\d.]+)%/g)].map(match => match[1])
  assert.equal(fills().length, 10)
  assert.equal(fills()[8], '75')
  assert.equal(fills()[9], '0')
  assert.equal(byId('vital-hunger-value').textContent, '0/20')
  assert.equal(byId('vital-air').ariaLabel, 'Luft: 150/300 (Ticks)')
  assert.equal(byId('vital-level-value').textContent, '0')
  assert.equal(byId('vital-inventory-value').textContent, '12 belegt · 24 frei')
  browser.state.health = 80
  vm.runInContext('renderVitals(state)', browser)
  assert.ok(fills().every(fill => fill === '100'), 'Icons clamp without hiding the numeric server value')
  browser.state = {}
  vm.runInContext('renderVitals(state)', browser)
  for (const [id, element] of elements) if (id.endsWith('-value')) assert.equal(element.textContent, '–')
  assert.ok(fills().every(fill => fill === '0'))
  assert.equal(fills().length, 10)
})
