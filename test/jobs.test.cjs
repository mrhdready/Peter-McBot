const { test } = require('node:test')
const assert = require('node:assert/strict')
const { JobScheduler, HOLD_MS, SETTLE_MS, jobResult } = require('../dist/jobs.js')

function fakeMode () {
  return {
    on: false, busy: false, calls: [], onEnded: null,
    off (reason, code) {
      if (!this.on) return false
      this.on = false; this.calls.push(['off', reason, code]); this.onEnded(jobResult(code ?? 'manual', 'aus')); return true
    },
    suspend (reason) { this.calls.push(['suspend', reason]) },
    resume (reason) { this.calls.push(['resume', reason]) },
    interruptible () { return !this.busy },
    acceptsNavigation () { return true },
    navigationEnded () {}
  }
}

function setup () {
  let now = 1000; let sleeping = false
  const interrupts = []; const ended = []; const started = []
  const modes = { farm: fakeMode(), lumberjack: fakeMode(), collect: fakeMode(), cook: fakeMode(), breed: fakeMode(), shepherd: fakeMode() }
  const jobs = new JobScheduler(modes, () => now, {
    sleepActive: () => sleeping, interruptSleep: () => interrupts.push(now),
    inventoryBusy: () => Object.values(modes).some(mode => mode.busy),
    started: (id, player, label) => started.push({ id, player, ...(label ? { label } : {}) }),
    ended: (id, result, player) => ended.push({ id, ...result, player })
  })
  return { jobs, modes, ended, started, interrupts, now: () => now, advance (ms) { now += ms; jobs.update() }, sleeping (value) { sleeping = value } }
}

test('jobResult derives the status from the reason', () => {
  assert.equal(jobResult('finished', 'x').status, 'done')
  assert.equal(jobResult('stopped', 'x').status, 'cancelled')
  assert.equal(jobResult('replaced', 'x').status, 'cancelled')
  assert.equal(jobResult('preempted', 'x').status, 'preempted')
  assert.deepEqual(jobResult('unreachable', 'weg', { moved: 2 }), { status: 'failed', reason: 'unreachable', message: 'weg', data: { moved: 2 } })
})

test('a command suspends the mode, which resumes HOLD_MS after the command ended', () => {
  const s = setup()
  s.modes.farm.on = true
  const token = s.jobs.beginCommand('navigate', 'Alex')
  assert.deepEqual(s.modes.farm.calls, [['suspend', 'command']])
  assert.equal(s.jobs.holding, true)
  assert.equal(s.jobs.holdDeadline(), null, 'no deadline while the command runs')
  s.advance(60000)
  assert.equal(s.modes.farm.calls.length, 1, 'a running command keeps the mode suspended')
  s.jobs.finishCommand(token, jobResult('finished', 'Angekommen bei Alex.'))
  assert.deepEqual(s.ended.at(-1), { id: 'navigate', status: 'done', reason: 'finished', message: 'Angekommen bei Alex.', player: 'Alex' })
  assert.equal(s.jobs.holdDeadline(), s.now() + HOLD_MS)
  s.advance(HOLD_MS - 50)
  assert.equal(s.modes.farm.calls.length, 1)
  s.advance(50)
  assert.deepEqual(s.modes.farm.calls.at(-1), ['resume', 'command'])
  assert.equal(s.jobs.holding, false)
})

test('a new command replaces the running one and restarts the hold time', () => {
  const s = setup()
  const first = s.jobs.beginCommand('navigate', 'Alex')
  const second = s.jobs.beginCommand('put', 'Bea')
  assert.equal(s.ended.at(-1).id, 'navigate')
  assert.equal(s.ended.at(-1).reason, 'replaced')
  assert.equal(s.ended.at(-1).player, 'Alex')
  s.jobs.finishCommand(first, jobResult('finished', 'zu spät'))
  assert.equal(s.ended.length, 1, 'a replaced command cannot end twice')
  assert.equal(s.jobs.holding, true)
  s.jobs.finishCommand(second, jobResult('finished', '3 dirt abgelegt.'))
  s.advance(20000)
  const third = s.jobs.beginCommand('navigate', 'Alex')
  s.jobs.finishCommand(third, jobResult('finished', 'da'))
  s.advance(20000)
  assert.equal(s.jobs.holding, true, 'the hold time counts from the last command')
  s.advance(10000)
  assert.equal(s.jobs.holding, false)
  assert.deepEqual(s.modes.farm.calls, [['suspend', 'command'], ['resume', 'command']], 'the mode stayed suspended across both commands')
})

test('starting a mode switches the other one off and ends a waiting hold time', () => {
  const s = setup()
  s.modes.cook.on = true
  s.jobs.finishCommand(s.jobs.beginCommand('navigate', 'Alex'), jobResult('finished', 'da'))
  assert.equal(s.jobs.holding, true)
  s.modes.farm.on = true
  s.jobs.activate('farm')
  assert.deepEqual(s.modes.cook.calls.find(call => call[0] === 'off'), ['off', 'Farming gestartet', 'replaced'])
  assert.deepEqual(s.ended.at(-1), { id: 'cook', status: 'cancelled', reason: 'replaced', message: 'aus', player: null })
  assert.equal(s.jobs.holding, false)
  assert.deepEqual(s.modes.farm.calls.at(-1), ['resume', 'command'])
  assert.equal(s.jobs.activeMode(), 'farm')
})

test('a mode started while a command runs waits for it', () => {
  const s = setup()
  const token = s.jobs.beginCommand('get', 'Alex')
  s.modes.collect.on = true
  s.jobs.activate('collect')
  assert.equal(s.jobs.holding, true)
  assert.equal(s.modes.collect.calls.some(call => call[0] === 'resume'), false)
  s.jobs.finishCommand(token, jobResult('finished', 'geholt'))
  s.advance(HOLD_MS)
  assert.deepEqual(s.modes.collect.calls.at(-1), ['resume', 'command'])
})

test('stop ends command and mode and drops the hold time', () => {
  const s = setup()
  s.modes.breed.on = true
  s.jobs.beginCommand('navigate', 'Web-UI')
  s.jobs.stop()
  assert.deepEqual(s.ended.map(entry => [entry.id, entry.reason]), [['navigate', 'stopped'], ['breed', 'stopped']])
  assert.equal(s.jobs.holding, false)
  assert.deepEqual(s.modes.breed.calls.at(-1), ['resume', 'command'])
})

test('a lost connection fails the command without hold time; its late end is ignored', () => {
  const s = setup()
  s.modes.farm.on = true
  const token = s.jobs.beginCommand('give', 'Alex')
  s.jobs.disconnected()
  assert.equal(s.ended.at(-1).status, 'failed')
  assert.equal(s.ended.at(-1).reason, 'disconnected')
  s.jobs.finishCommand(token, jobResult('stopped', 'Abgebrochen.'))
  assert.equal(s.ended.length, 1)
  assert.equal(s.jobs.holding, false)
  assert.equal(s.modes.farm.on, true, 'the mode stays on')
  assert.deepEqual(s.modes.farm.calls.at(-1), ['resume', 'command'])
})

test('a command interrupts sleep; sleep suspends and resumes the modes on its own', () => {
  const s = setup()
  s.jobs.beginCommand('navigate', 'Alex')
  assert.deepEqual(s.interrupts, [], 'nothing to wake while awake')
  s.sleeping(true)
  s.jobs.beginCommand('navigate', 'Bea')
  assert.equal(s.interrupts.length, 1)
  s.jobs.suspendModes('sleep')
  s.jobs.resumeModes('sleep')
  assert.deepEqual(s.modes.farm.calls.slice(-2), [['suspend', 'sleep'], ['resume', 'sleep']])
})

test('settling waits for a safe point, but at most SETTLE_MS in a row', () => {
  const s = setup()
  assert.equal(s.jobs.settling(), false)
  s.modes.cook.busy = true
  assert.equal(s.jobs.settling(), true)
  s.advance(SETTLE_MS - 50)
  assert.equal(s.jobs.settling(), true)
  s.advance(50)
  assert.equal(s.jobs.settling(), false, 'the preemption is forced after SETTLE_MS')
  s.modes.cook.busy = false
  assert.equal(s.jobs.settling(), false)
  s.modes.cook.busy = true
  assert.equal(s.jobs.settling(), true, 'a new busy phase gets its own SETTLE_MS')
})

test('the snapshot names what works, what waits and the end of the hold time', () => {
  const s = setup()
  s.modes.farm.on = true
  assert.deepEqual(s.jobs.snapshot(), { active: 'farm', command: null, suspended: [], holdUntil: null })
  const token = s.jobs.beginCommand('navigate', 'Alex')
  assert.deepEqual(s.jobs.snapshot(), { active: 'navigate', command: { id: 'navigate', player: 'Alex' }, suspended: ['farm'], holdUntil: null })
  s.jobs.finishCommand(token, jobResult('finished', 'da'))
  assert.deepEqual(s.jobs.snapshot(), { active: null, command: null, suspended: ['farm'], holdUntil: s.now() + HOLD_MS })
  s.advance(HOLD_MS)
  s.sleeping(true)
  assert.deepEqual(s.jobs.snapshot(), { active: 'sleep', command: null, suspended: ['farm'], holdUntil: null })
})

test('mode starts and command begins are reported with player and label; the command end carries the label', () => {
  const s = setup()
  s.modes.farm.on = true
  s.jobs.activate('farm')
  const token = s.jobs.beginCommand('navigate', 'Alex', 'Haus')
  s.jobs.finishCommand(token, jobResult('finished', 'Angekommen bei Haus.'))
  s.jobs.beginCommand('drop', 'Web-UI')
  assert.deepEqual(s.started, [{ id: 'farm', player: null }, { id: 'navigate', player: 'Alex', label: 'Haus' }, { id: 'drop', player: 'Web-UI' }])
  assert.equal(s.ended[0].id, 'navigate')
})
