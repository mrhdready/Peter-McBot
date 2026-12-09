const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { WoodSettings } = require('../dist/wood-settings.js')

function settingsFile (t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spruce-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'woods.json')
}

test('wood settings migrate both older file formats with spruce disabled and preserve selected woods', t => {
  const file = settingsFile(t)
  for (const saved of [{ bamboo: false }, { bamboo: true, birch: true }, { bamboo: false, birch: false }]) {
    writeFileSync(file, JSON.stringify(saved))
    assert.deepEqual(new WoodSettings(file).woods, { bamboo: saved.bamboo, birch: saved.birch ?? false, spruce: false })
  }
})

test('wood settings persist spruce independently and reject missing, nonboolean or extra switches', t => {
  const file = settingsFile(t)
  const settings = new WoodSettings(file)
  assert.deepEqual(settings.woods, { bamboo: true, birch: false, spruce: false })
  const woods = { bamboo: false, birch: true, spruce: true }
  settings.update(woods)
  assert.deepEqual(new WoodSettings(file).woods, woods)
  for (const bad of [null, [], {}, { bamboo: true, birch: false }, { ...woods, spruce: 'yes' }, { ...woods, oak: false }]) {
    assert.throws(() => settings.update(bad), /boolean/)
    assert.deepEqual(settings.woods, woods)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), woods)
  }
})

test('wood settings migration still rejects corrupt or unknown settings', t => {
  const file = settingsFile(t)
  for (const saved of [{ bamboo: 'yes' }, { bamboo: true, oak: true }, { birch: true }, []]) {
    writeFileSync(file, JSON.stringify(saved))
    assert.throws(() => new WoodSettings(file), /boolean/)
  }
})
