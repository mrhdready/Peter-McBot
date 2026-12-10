const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

test('pin dialog shows full fingerprints, keeps newer challenges and cancels on Escape', async () => {
  const elements = new Map()
  const byId = id => {
    if (!elements.has(id)) elements.set(id, {
      textContent: '', disabled: false, open: false,
      showModal () { this.open = true }, close () { this.open = false }
    })
    return elements.get(id)
  }
  let finish
  const requests = []
  const browser = vm.createContext({ byId, fetch: (url, options) => {
    requests.push({url, ...JSON.parse(options.body)})
    return new Promise(resolve => { finish = resolve })
  } })
  const source = fs.readFileSync(require('node:path').join(__dirname, '../src/ui/app.js'), 'utf8')
  vm.runInContext(source.slice(source.indexOf('// A decision always names'), source.indexOf('// The skin is sent at login only:')), browser)
  const first = {id:'first', server:'example.test:19132', oldPin:null, newPin:'b'.repeat(64)}
  browser.challenge = first
  vm.runInContext('showServerKey(challenge)', browser)
  assert.equal(byId('server-key-dialog').open, true)
  assert.equal(byId('server-key-address').textContent, first.server)
  assert.equal(byId('server-key-old').textContent, 'Kein Pin gespeichert')
  assert.equal(byId('server-key-new').textContent, first.newPin)
  const approving = byId('server-key-accept').onclick()
  assert.equal(requests[0].accept, true)
  assert.equal(requests[0].id, first.id)
  assert.equal(requests[0].url, '/api/server-key')
  assert.equal(byId('server-key-cancel').disabled, true)
  const second = {...first, id:'second', oldPin:first.newPin, newPin:'c'.repeat(64)}
  browser.challenge = second
  vm.runInContext('showServerKey(challenge)', browser)
  finish({ok:true, json:async () => ({message:'Server-Pin übernommen.'})})
  await approving
  assert.equal(byId('server-key-dialog').open, true, 'An old response must not close a newer challenge')
  assert.equal(byId('server-key-old').textContent, first.newPin)
  assert.equal(byId('server-key-new').textContent, second.newPin)
  let prevented = false
  byId('server-key-dialog').oncancel({preventDefault () { prevented = true }})
  assert.equal(prevented, true)
  assert.equal(requests.at(-1).accept, false)
  assert.equal(requests.at(-1).id, second.id)
  finish({ok:true, json:async () => ({message:'Verbindungsversuch abgebrochen.'})})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(byId('server-key-dialog').open, false)
  assert.equal(byId('feedback').textContent, 'Verbindungsversuch abgebrochen.')
  browser.challenge = first
  vm.runInContext('showServerKey(challenge)', browser)
  const failing = byId('server-key-accept').onclick()
  finish({ok:false, status:500, json:async () => ({message:'Speichern fehlgeschlagen.'})})
  await failing
  assert.equal(byId('server-key-dialog').open, true)
  assert.equal(byId('server-key-feedback').textContent, 'Speichern fehlgeschlagen.')
  assert.equal(byId('server-key-accept').disabled, false)
})
