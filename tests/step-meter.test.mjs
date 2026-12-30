import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatCount, formatMeterLine, formatMoney, formatSeconds, priceFor, stepCost } from '../lib/meter-format.js'
import {
  createSessionLedger, isMeterMessage, latestMeterDetails, meterMessage, meterSourceKind,
  meterTextFor, observeSession, registerStepMeter,
} from '../lib/step-meter.js'
import { createSwitches } from '../lib/switches.js'
import { isMeter, isSnapshot, isSnapshotKind, isTrackedKind, latestSnapshots, selectDrain } from '../lib/epoch-drain.js'
import { projectionDropIds } from '../lib/request-maintenance.js'

// The first assistant/message usage of the study set's 6266fab9 session, verbatim.
const realUsage = { inputTokens: 6576, outputTokens: 481, totalTokens: 42001, cacheReadTokens: 34944 }
const window = 1_000_000

test('daily meter only shows measured context and remaining room across models', () => {
  const observation = { step: 1, usage: realUsage, contextWindow: window, elapsedMs: 1200 }
  for (const model of ['deepseek-v4.1-flash', 'deepseek-v4.1-pro', 'unknown']) {
    assert.equal(meterTextFor({ ...observation, model }), '[meter] step 1 | ctx 42,001/1,000,000 (4%) 957,999 left')
  }
  assert.equal(meterTextFor({ ...observation, contextWindow: undefined }), '[meter] step 1 | ctx 42,001')
  assert.equal(meterTextFor({ ...observation, usage: { inputTokens: 12, outputTokens: 10 } }), '[meter] step 1 | ctx ?')
  assert.equal(meterTextFor({ ...observation, usage: { totalTokens: 100 }, contextWindow: 90 }), '[meter] step 1 | ctx 100/90 (111%) 0 left')
  assert.equal(stepCost({ inputTokens: 1, outputTokens: 2 }, priceFor('deepseek-v4.1-flash')), undefined)
})

const userMessage = input => ({ role: 'user', ...input, id: 'm' + Math.random().toString(16).slice(2) })

// --- format -------------------------------------------------------------------------

test('a meter line reports the real counters of one step', () => {
  const line = formatMeterLine({ turn: 1, step: 12, usage: realUsage, contextWindow: window,
    elapsedMs: 71_234, price: priceFor('deepseek-v4.1-flash') })
  assert.equal(line, '[meter] step 12 | ctx 42,001/1,000,000 (4%) | in 6,576 (cached 34,944) out 481 | 71.2s | ¥0.0184')
})

test('turn 1 drops the turn segment so a single-turn session reads as steps', () => {
  const line = formatMeterLine({ turn: 1, step: 7, usage: realUsage, contextWindow: window })
  assert.match(line, /^\[meter\] step 7 \|/)
  assert.doesNotMatch(line, /turn/)
})

test('a later turn keeps both positions', () => {
  assert.match(formatMeterLine({ turn: 3, step: 4, usage: realUsage }), /^\[meter\] turn 3 step 4/)
})

test('the line never carries an instruction, a verdict, or a suggestion', () => {
  const line = formatMeterLine({ turn: 2, step: 99, usage: realUsage, contextWindow: window, elapsedMs: 1000,
    price: priceFor('deepseek-v4.1-flash') })
  for (const banned of ['should', 'consider', 'recommend', 'compact now', '压缩', '建议', '警告', 'warning', '!']) {
    assert.equal(line.includes(banned), false, 'meter line must not contain ' + banned)
  }
  // Only digits, separators, units and the fixed vocabulary appear.
  assert.match(line, /^\[meter\] [\d,.%/¥|() a-z]+$/)
})

test('missing inputs drop their segment instead of inventing one', () => {
  assert.equal(formatMeterLine({ step: 3, usage: { outputTokens: 12 } }), '[meter] step 3 | out 12')
  // realUsage carries totalTokens, so the watermark stays; only its window is unknown.
  assert.equal(formatMeterLine({ step: 3, usage: realUsage }), '[meter] step 3 | ctx 42,001 | in 6,576 (cached 34,944) out 481')
  assert.equal(formatMeterLine({ usage: realUsage }), '[meter] ctx 42,001 | in 6,576 (cached 34,944) out 481')
  assert.equal(formatMeterLine({ usage: { outputTokens: 3 } }), '[meter] out 3')
  assert.equal(formatMeterLine({}), '[meter]')
})

test('an unknown model yields no cost segment rather than a guessed price', () => {
  assert.equal(priceFor('some-unknown-model'), undefined)
  assert.equal(priceFor(undefined), undefined)
  const line = formatMeterLine({ step: 1, usage: realUsage, price: priceFor('some-unknown-model') })
  assert.doesNotMatch(line, /¥/)
})

test('cost uses the peak-band input/cache/output rates', () => {
  const price = priceFor('deepseek-v4.1-flash')
  assert.deepEqual(price, { currency: 'CNY', input: 2, cacheRead: 0.04, output: 8 })
  // 6,576*2 + 34,944*0.04 + 481*8 = 13,152 + 1,397.76 + 3,848 = 18,397.76 -> 0.01839776
  assert.ok(Math.abs(stepCost(realUsage, price) - 0.01839776) < 1e-9)
  assert.equal(formatMoney(0.01839776), '¥0.0184')
  assert.equal(formatMoney(1.5), '¥1.50')
  assert.equal(formatMoney(undefined), undefined)
})

test('counts and durations format without a locale dependency', () => {
  assert.equal(formatCount(1000000), '1,000,000')
  assert.equal(formatCount(42001), '42,001')
  assert.equal(formatCount(999), '999')
  assert.equal(formatCount(undefined), undefined)
  assert.equal(formatSeconds(71_234), '71.2s')
  assert.equal(formatSeconds(900), '0.9s')
  assert.equal(formatSeconds(undefined), undefined)
})

// --- observation --------------------------------------------------------------------

function fakeSession(events) {
  return {
    get seq() { return events.length },
    eventAt: index => events[index],
    requestContext: () => ({ model: 'deepseek-v4.1-flash', contextWindow: window }),
  }
}

test('the ledger reads only what is new and remembers the last step', () => {
  const events = [
    { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 5500, data: { turn: 1, step: 1, usage: realUsage } },
  ]
  const session = fakeSession(events)
  const ledger = createSessionLedger()
  const first = observeSession(session, ledger)
  assert.equal(first.stepIndex, 1)
  assert.equal(first.step, 1)
  assert.equal(first.elapsedMs, 4500)
  assert.equal(first.contextWindow, window)
  assert.equal(first.model, 'deepseek-v4.1-flash')

  events.push({ type: 'step/start', time: 6000, data: { turn: 1, step: 2 } })
  events.push({ type: 'assistant/message', time: 7000, data: { turn: 1, step: 2, usage: { ...realUsage, totalTokens: 50000 } } })
  const second = observeSession(session, ledger)
  assert.equal(second.stepIndex, 2)
  assert.equal(second.usage.totalTokens, 50000)
  assert.equal(ledger.next, 4, 'cursor advanced past every read event')
})

test('a model change cannot lend a different context window to the measured step', () => {
  const session = fakeSession([
    { type: 'request/context', data: { model: 'prior', contextWindow: 50000 } },
    { type: 'assistant/message', data: { turn: 1, step: 1, usage: realUsage, message: { source: { model: 'other' } } } },
  ])
  assert.equal(meterTextFor(observeSession(session)), '[meter] step 1 | ctx 42,001')
})

test('a session with no usage yet yields no observation', () => {
  const session = fakeSession([{ type: 'step/start', time: 1, data: { turn: 1, step: 1 } }])
  assert.equal(observeSession(session, createSessionLedger()), undefined)
})

test('a message without usage is skipped, not counted as a step', () => {
  const session = fakeSession([
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 3, data: { turn: 1, step: 2, usage: realUsage } },
  ])
  assert.equal(observeSession(session, createSessionLedger()).stepIndex, 1)
})

test('the model context falls back to the durable event when no live header exists', () => {
  const session = { seq: 2, eventAt: i => [
    { type: 'request/context', data: { model: 'deepseek-v4.1-pro', contextWindow: 500_000 } },
    { type: 'assistant/message', time: 5, data: { turn: 1, step: 1, usage: realUsage } },
  ][i] }
  const observation = observeSession(session, createSessionLedger())
  assert.equal(observation.model, 'deepseek-v4.1-pro')
  assert.equal(observation.contextWindow, 500_000)
})

// --- message shape ------------------------------------------------------------------

test('the meter message carries its own source kind, not runtime-context', () => {
  const message = meterMessage({ turn: 1, step: 2, usage: realUsage, contextWindow: 100000 }, userMessage, 'review context')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, meterSourceKind)
  assert.notEqual(message.source.kind, 'runtime-context')
  assert.equal(isMeterMessage(message), true)
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.match(message.content[0].text, /^\[meter\] /)
})

test('a review includes the same measured line as an explicit query and cannot omit its reminder', () => {
  const observation = { turn: 2, step: 5, usage: realUsage, contextWindow: 100000, model: 'deepseek-v4.1-flash' }
  assert.equal(meterMessage(observation, userMessage), undefined)
  assert.equal(meterMessage(observation, userMessage, 'review').content[0].text, meterTextFor(observation) + '\nreview')
})

// --- reclamation -------------------------------------------------------------------

const meterAt = (step, total) => ({ role: 'user', id: 'meter' + step, source: { kind: meterSourceKind, form: 'notice', version: 1 },
  content: [{ type: 'text', text: '[meter] step ' + step + ' | ctx ' + total }] })

test('a meter line is not a snapshot, so the snapshot rules stay untouched', () => {
  const meter = meterAt(1, 40000)
  assert.equal(isSnapshot(meter), false)
  assert.equal(isSnapshotKind(meterSourceKind), false)
  assert.equal(isTrackedKind(meterSourceKind), true)
})

test('latestSnapshots keeps the newest meter line per kind', () => {
  const old = meterAt(1, 40000)
  const fresh = meterAt(11, 90000)
  const latest = latestSnapshots([old, { role: 'assistant', id: 'a', source: { kind: 'model' }, content: [] }, fresh])
  assert.equal(latest.get(meterSourceKind), fresh)
  assert.equal(latest.has('runtime-context'), false, 'adding a kind must not invent a runtime-context entry')
})

test('a meter line is a notice: it never anchors a user turn for reclamation', () => {
  // The reclamation rule is that only a non-latest snapshot/meter joins the group and
  // only a real user turn anchors it. These tests exercise the predicates it uses.
  const meter = meterAt(1, 40000)
  assert.equal(isMeter(meter), true)
  assert.equal(isMeter({ role: 'user', source: { kind: meterSourceKind }, content: [{ type: 'text', text: 'x' }, { type: 'text', text: 'y' }] }),
    false, 'a two-block meter-shaped message is not a meter line')
  assert.equal(isMeter({ role: 'tool', source: { kind: meterSourceKind }, content: [{ type: 'text', text: 'x' }] }), false)
})

test('a stale meter line behind a real user turn is reclaimable, the newest one is not', () => {
  const userTurn = { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'do the thing' }] }
  const first = meterAt(1, 40000)
  const second = meterAt(11, 90000)
  const messages = [userTurn, first, second]
  const latest = latestSnapshots(messages)
  const removable = projectionDropIds(messages, latest)
  assert.equal(removable.has(first.id), true, 'older meter lines are droppable')
  assert.equal(removable.has(second.id), false, 'the newest meter line stays')
  assert.equal(removable.has(userTurn.id), false)
})

test('a meter line riding inside a user turn does not stop that turn being anchored', () => {
  const userTurn = { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
  const first = meterAt(1, 40000)
  const second = meterAt(11, 90000)
  // Meter -> real user turn -> meter: the group between assistant messages is anchored
  // by the user turn, so both stale marks stay droppable and the turn is never dropped.
  const messages = [first, userTurn, second]
  const removable = projectionDropIds(messages, latestSnapshots(messages))
  assert.equal(removable.has(userTurn.id), false)
  assert.equal(removable.has(second.id), false, 'newest meter is always kept')
})

test('a meter line alone never anchors a group, so it cannot protect anything', () => {
  // Meter-only group: no real user turn, so nothing in it may be dropped either (the
  // existing rule keeps unanchored groups). The point of the test is the opposite of
  // the previous one: a meter never turns an unanchored group into an anchored one.
  const only = meterAt(1, 40000)
  const assistant = { role: 'assistant', id: 'a1', source: { kind: 'model' }, content: [{ type: 'text', text: 'x' }] }
  const removable = projectionDropIds([{ ...only, role: 'user' }, assistant], latestSnapshots([only, assistant]))
  assert.equal(removable.size, 0, 'nothing is droppable without a real user turn to anchor it')
})

test('the epoch drain treats an old meter line as a snapshot-shaped candidate', () => {
  const userTurn = { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(400) }] }
  const old = meterAt(1, 40000)
  const fresh = meterAt(11, 90000)
  const messages = [userTurn, old, fresh]
  const selection = selectDrain({
    messages,
    metadata: message => (message === userTurn ? undefined : { turn: 1, step: 1 }),
    position: { turn: 1, step: 30 },
    epoch: undefined,
    entries: new Map(),
    estimate: () => 40_000,
    omitSafe: latest => projectionDropIds(messages, latest),
    hasStore: true,
    limits: { trigger: 1, minimum: 1, share: 0, protectedSteps: 8, cooldown: 0, maxPerTurn: 2 },
  })
  assert.ok(selection, 'a drain decision is produced once the trigger is passed')
  const dropped = selection.candidates.map(item => item.message.id)
  assert.deepEqual(dropped, [old.id], 'only the stale meter line is a candidate')
})

// --- default on  --------------------------------------------------------------------

function fakeCtx() {
  const handlers = []
  return {
    handlers,
    logger: { warn: () => {}, info: () => {} },
    on(event, handler) { if (event === 'agent/pre-step') handlers.push(handler) },
    effect() {},
    get() {},
  }
}

const decisionWith = (messages = []) => ({ kind: 'enter', messages })
const agentWith = session => ({ session, options: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' } })

test('a small context stays silent across first use, 5-point swings and more than 20 steps', async () => {
  const ctx = fakeCtx(), events = [], session = fakeSession(events)
  let calls = 0, scans = 0
  const { stats } = registerStepMeter(ctx, { createUserMessage: stub, usageHint: () => { scans++; return '' } })
  for (let step = 1; step <= 45; step++) {
    const usage = step === 1 ? realUsage : { totalTokens: step % 2 ? 399999 : 50000 }
    events.push({ type: 'assistant/message', data: { turn: 1, step, usage } })
    const result = await ctx.handlers[0]({ agent: agentWith(session) }, async () => { calls++; return decisionWith() })
    assert.deepEqual(result.messages, [])
    if (step === 1) {
      assert.match(latestMeterDetails(session).details, /42,001/)
      assert.equal(latestMeterDetails(session, true).estimatedCost.currency, 'CNY')
    }
  }
  assert.equal(calls, 45)
  assert.equal(scans, 0)
  assert.equal(stats.steps, 45)
  assert.equal(stats.emitted, 0)
})

test('the live meter switch can disable a review without disabling explicit queries', async () => {
  const ctx = fakeCtx()
  const config = { meter: false }
  registerStepMeter(ctx, { switches: createSwitches(config), createUserMessage: stub })
  const session = fakeSession([
    { type: 'assistant/message', data: { turn: 1, step: 1, usage: { totalTokens: 400000 } } },
  ])
  const run = () => ctx.handlers[0]({ agent: agentWith(session) }, async () => decisionWith())
  assert.deepEqual((await run()).messages, [])
  assert.match(latestMeterDetails(session).details, /40%/)
  config.meter = true
  assert.equal((await run()).messages.length, 1)
})

test('a rejected or aborted step never reaches the meter', async () => {
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { createUserMessage: stub })
  const session = fakeSession([
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1, usage: { totalTokens: 400000 } } },
  ])
  const rejected = await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: false } }, async () => ({ kind: 'reject' }))
  assert.equal(rejected.kind, 'reject')
  const aborted = await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: true } }, async () => decisionWith())
  assert.equal(aborted.kind, 'enter')
  assert.equal(stats.emitted, 0)
})

const stub = input => ({ id: 'meter-msg', role: 'user', ...input })

test('the default meter appends a single combined review at the tail, never twice on retry', async () => {
  const events = [
    { type: 'request/context', data: { model: 'deepseek-v4.1-flash', contextWindow: window } },
    { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 3000, data: { turn: 1, step: 1, usage: { totalTokens: 400000 } } },
  ]
  const session = fakeSession(events)
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { createUserMessage: stub })
  const agent = agentWith(session)
  const input = userMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })
  const decision = await ctx.handlers[0]({ agent, signal: { aborted: false } }, async () => decisionWith([input]))
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0], input, 'the host messages keep their order and identity')
  const appended = decision.messages[1]
  assert.equal(appended.source.kind, meterSourceKind)
  assert.match(appended.content[0].text, /^\[meter\] step 1 \| ctx 400,000\/1,000,000 \(40%\).*\n\[内部提醒\]/)
  assert.equal(stats.emitted, 1)

  // The same step re-entering pre-step (a retry) must not append a second line.
  const again = await ctx.handlers[0]({ agent, signal: { aborted: false } }, async () => decisionWith([input, appended]))
  assert.equal(again.messages.length, 2)
  assert.equal(stats.emitted, 1)

  events.push({ type: 'user/message', data: appended })
  for (let step = 2; step <= 42; step++) {
    events.push({ type: 'assistant/message', data: { turn: 1, step, usage: { totalTokens: step < 42 ? 450000 : 600000 } } })
    const result = await ctx.handlers[0]({ agent }, async () => decisionWith([input, appended]))
    assert.equal(result.messages.length, step < 42 ? 2 : 3)
    assert.equal(result.messages[1], appended)
  }
  assert.equal(stats.emitted, 2)
})

test('a disabled route is not metered', async () => {
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { createUserMessage: stub, permit: () => false })
  const session = fakeSession([
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1, usage: { totalTokens: 400000 } } },
  ])
  await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: false } }, async () => decisionWith())
  assert.equal(stats.emitted, 0)
})
