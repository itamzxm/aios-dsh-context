import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFastshClient } from '../lib/fastsh-bridge.js'

const FAKE = fileURLToPath(new URL('./fixtures/fake-fastsh.mjs', import.meta.url))

const client = (mode, extra = {}) => createFastshClient({
  binaryPath: process.execPath,
  argsPrefix: [FAKE],
  env: { FAKE_MODE: mode },
  logger: { warn: () => {} },
  ...extra,
})

async function call(c, args = { cmd: 'x' }) {
  try { return { ok: true, text: (await c.callTool('run', args)).text } }
  catch (error) { return { ok: false, message: String(error.message || error) } }
}

test('a successful initialize does not reset the crash counter', async () => {
  const c = client('crash-on-call')
  const seen = []
  for (let i = 0; i < 4; i++) { await call(c); seen.push(c.getStats().consecutiveCrashes) }
  assert.deepEqual(seen, [1, 2, 3, 3], 'crashes must accumulate past a healthy handshake')
  assert.equal(c.isHealthy(), false)
  c.dispose()
})

test('once quarantined, ensureStarted refuses without spawning again', async () => {
  const c = client('crash-on-call')
  for (let i = 0; i < 3; i++) await call(c)
  const spawnCount = c.getStats().spawnCount
  const refused = await call(c)
  assert.equal(refused.ok, false)
  assert.match(refused.message, /exceeded 3 consecutive crashes/)
  assert.equal(c.getStats().spawnCount, spawnCount, 'no respawn after quarantine')
  c.dispose()
})

test('a completed tools/call clears the counter (no false fail-open)', async t => {
  const failState = join(tmpdir(), 'fastsh-bridge-test-state-' + process.pid + '.json')
  t.after(() => rmSync(failState, { force: true }))
  const c = client('fail-first-n', {
    env: { FAKE_MODE: 'fail-first-n', FAKE_FAIL_CALLS: '2', FAKE_STATE: failState },
  })
  await call(c); await call(c)
  assert.equal(c.getStats().consecutiveCrashes, 2)
  assert.equal((await call(c)).ok, true)
  assert.equal(c.getStats().consecutiveCrashes, 0)
  assert.equal(c.isHealthy(), true)
  c.dispose()
})

// The client arms `nextStartNotBefore = Date.now() + backoffDelay()` in noteCrash and
// later sleeps for the remaining time, so every delay it hands sleepImpl is the planned
// backoff minus however many milliseconds elapsed in between. Measured over 40 runs at
// base 20 / max 80, all three slots drift: 19 or 20, 39 or 40, 79 or 80. Asserting the
// literal array therefore fails roughly one run in five, and the drift is in the clock,
// not in the schedule. The schedule is what this test is about, so the expected values
// are derived from the injected options and compared with a tolerance.
test('reconnects are spaced by capped exponential backoff', async () => {
  const base = 20
  const max = 80
  const delays = []
  const c = client('crash-on-call', {
    maxConsecutiveCrashes: 4,
    backoffBaseMs: base,
    backoffMaxMs: max,
    sleepImpl: async ms => { delays.push(ms) },
  })
  for (let i = 0; i < 5; i++) await call(c)
  const schedule = [base, base * 2, Math.min(base * 4, max)]
  assert.equal(delays.length, schedule.length, 'quarantine adds no further spawn after the capped reconnect')
  delays.forEach((delay, index) => {
    assert.ok(Math.abs(delay - schedule[index]) <= 5,
      'reconnect ' + (index + 1) + ' waited ' + delay + 'ms, expected about ' + schedule[index] + 'ms')
  })
  assert.deepEqual(schedule, [20, 40, 80], 'the schedule doubles from the base, then caps at backoffMaxMs')
  for (let i = 1; i < delays.length; i++) assert.ok(delays[i] > delays[i - 1], 'each reconnect waits longer than the last')
  assert.ok(delays.at(-1) <= max, 'no reconnect waits beyond backoffMaxMs')
  c.dispose()
})

test('an unresponsive tools/call is retired instead of hanging the caller', async () => {
  const c = client('hang-on-call', { callTimeoutMs: 200 })
  const startedAt = Date.now()
  const res = await call(c)
  assert.equal(res.ok, false)
  assert.match(res.message, /timed out after 200ms/)
  assert.ok(Date.now() - startedAt < 2000)
  assert.equal(c.getStats().lastCrashKind, 'timeout')
  c.dispose()
})

test('a crash during initialize counts once and leaves no live worker', async () => {
  const c = client('crash-on-initialize')
  await call(c)
  assert.equal(c.getStats().consecutiveCrashes, 1)
  assert.equal(c.getStats().running, false)
  c.dispose()
})
