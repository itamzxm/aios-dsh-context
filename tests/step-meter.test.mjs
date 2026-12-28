import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatCount, formatMeterLine, formatMoney, formatSeconds, priceFor, stepCost } from '../lib/meter-format.js'
import {
  createSessionLedger, isMeterDue, isMeterMessage, meterDefaults, meterMessage, meterSourceKind,
  meterTextFor, observeSession, registerStepMeter, resolveMeterConfig,
} from '../lib/step-meter.js'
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

// --- gate ---------------------------------------------------------------------------

test('the first step always emits, so a reader gets a baseline', () => {
  assert.equal(isMeterDue({ stepIndex: 1, watermark: 40_000, contextWindow: window }), true)
})

test('a step index that did not advance is never due', () => {
  const last = { stepIndex: 12, watermark: 40_000 }
  assert.equal(isMeterDue({ stepIndex: 12, watermark: 900_000, contextWindow: window, last }, meterDefaults), false)
  assert.equal(isMeterDue({ stepIndex: 11, watermark: 900_000, contextWindow: window, last }, meterDefaults), false)
})

test('the step gap alone opens the gate, at the shipped 20-step default', () => {
  const last = { stepIndex: 1, watermark: 40_000 }
  assert.equal(meterDefaults.minStepGap, 20)
  assert.equal(isMeterDue({ stepIndex: 20, watermark: 40_000, contextWindow: window, last }, meterDefaults), false)
  assert.equal(isMeterDue({ stepIndex: 21, watermark: 40_000, contextWindow: window, last }, meterDefaults), true)
})

test('a watermark jump opens the gate early, and only in proportion to the window', () => {
  const last = { stepIndex: 1, watermark: 40_000 }
  // 5% of a 1M window is 50,000 tokens.
  assert.equal(isMeterDue({ stepIndex: 2, watermark: 89_999, contextWindow: window, last }, meterDefaults), false)
  assert.equal(isMeterDue({ stepIndex: 2, watermark: 90_000, contextWindow: window, last }, meterDefaults), true)
  // The same absolute jump on a small window is a much bigger fraction.
  assert.equal(isMeterDue({ stepIndex: 2, watermark: 90_000, contextWindow: 200_000, last }, meterDefaults), true)
})

test('a watermark that moves backwards also counts as movement', () => {
  const last = { stepIndex: 1, watermark: 100_000 }
  assert.equal(isMeterDue({ stepIndex: 2, watermark: 49_000, contextWindow: window, last }, meterDefaults), true)
})

test('a missing window or watermark disables only the delta arm', () => {
  const last = { stepIndex: 1, watermark: undefined }
  assert.equal(isMeterDue({ stepIndex: 2, watermark: 999_999, contextWindow: window, last }, meterDefaults), false)
  assert.equal(isMeterDue({ stepIndex: 21, watermark: 999_999, contextWindow: window, last }, meterDefaults), true)
  assert.equal(isMeterDue({ stepIndex: 2, watermark: 999_999, contextWindow: undefined, last: { stepIndex: 1, watermark: 0 } }, meterDefaults), false)
})

test('config is normalized and never throws on junk', () => {
  assert.deepEqual(resolveMeterConfig(undefined), { enabled: false, minStepGap: 20, minWaterMarkDelta: 0.05 })
  assert.deepEqual(resolveMeterConfig({ enabled: true, minStepGap: 3, minWaterMarkDelta: 0.1 }),
    { enabled: true, minStepGap: 3, minWaterMarkDelta: 0.1 })
  assert.deepEqual(resolveMeterConfig({ enabled: 'yes', minStepGap: -2, minWaterMarkDelta: 9 }),
    { enabled: false, minStepGap: 20, minWaterMarkDelta: 0.05 })
  assert.equal(resolveMeterConfig('nonsense').enabled, false)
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
  const message = meterMessage({ turn: 1, step: 2, usage: realUsage, contextWindow: window }, userMessage)
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, meterSourceKind)
  assert.notEqual(message.source.kind, 'runtime-context')
  assert.equal(isMeterMessage(message), true)
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.match(message.content[0].text, /^\[meter\] /)
})

test('meterTextFor is the single source of the rendered line', () => {
  const observation = { turn: 2, step: 5, usage: realUsage, contextWindow: window, model: 'deepseek-v4.1-flash' }
  assert.equal(meterTextFor(observation), meterMessage(observation, userMessage).content[0].text)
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

// --- default off --------------------------------------------------------------------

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

test('with no config at all the meter appends nothing and calls next once', async () => {
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { config: () => undefined })
  const session = fakeSession([
    { type: 'step/start', time: 1, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1, usage: realUsage } },
  ])
  const before = [userMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })]
  let calls = 0
  const decision = await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: false } },
    async () => { calls++; return decisionWith(before) })
  assert.equal(calls, 1)
  assert.equal(decision.messages.length, 1)
  assert.equal(decision.messages[0], before[0], 'the host decision is passed through unchanged')
  assert.equal(stats.emitted, 0)
})

test('meter.enabled false is off even when the knobs are set', async () => {
  const ctx = fakeCtx()
  registerStepMeter(ctx, { config: () => ({ enabled: false, minStepGap: 1, minWaterMarkDelta: 0.0001 }) })
  const session = fakeSession([
    { type: 'step/start', time: 1, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1, usage: realUsage } },
  ])
  const decision = await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: false } }, async () => decisionWith())
  assert.deepEqual(decision.messages, [])
})

test('a rejected or aborted step never reaches the meter', async () => {
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { config: () => ({ enabled: true }) })
  const session = fakeSession([
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1, usage: realUsage } },
  ])
  const rejected = await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: false } }, async () => ({ kind: 'reject' }))
  assert.equal(rejected.kind, 'reject')
  const aborted = await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: true } }, async () => decisionWith())
  assert.equal(aborted.kind, 'enter')
  assert.equal(stats.emitted, 0)
})

const stub = input => ({ id: 'meter-msg', role: 'user', ...input })

test('an enabled meter appends exactly one line per gate opening, at the tail', async () => {
  const events = [
    { type: 'request/context', data: { model: 'deepseek-v4.1-flash', contextWindow: window } },
    { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 3000, data: { turn: 1, step: 1, usage: realUsage } },
  ]
  const session = fakeSession(events)
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { config: () => ({ enabled: true }), createUserMessage: stub })
  const agent = agentWith(session)
  const input = userMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })
  const decision = await ctx.handlers[0]({ agent, signal: { aborted: false } }, async () => decisionWith([input]))
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0], input, 'the host messages keep their order and identity')
  const appended = decision.messages[1]
  assert.equal(appended.source.kind, meterSourceKind)
  assert.match(appended.content[0].text, /^\[meter\] step 1 \| ctx 42,001\/1,000,000 \(4%\)/)
  assert.equal(stats.emitted, 1)

  // The same step re-entering pre-step (a retry) must not append a second line.
  const again = await ctx.handlers[0]({ agent, signal: { aborted: false } }, async () => decisionWith([input, appended]))
  assert.equal(again.messages.length, 2)
  assert.equal(stats.emitted, 1)

  // Steps 2..20 stay inside the 20-step gap; step 21 opens it. The watermark only
  // creeps, so the delta arm never fires and the grid alone is under test.
  for (let step = 2; step <= 20; step++) {
    events.push({ type: 'step/start', time: 3000 + step * 1000, data: { turn: 1, step } })
    events.push({ type: 'assistant/message', time: 3400 + step * 1000, data: { turn: 1, step, usage: { ...realUsage, totalTokens: 42_000 + step * 100 } } })
  }
  const quiet = await ctx.handlers[0]({ agent, signal: { aborted: false } }, async () => decisionWith([input]))
  assert.equal(quiet.messages.length, 1, 'step 20 is still inside the gap')
  events.push({ type: 'step/start', time: 25000, data: { turn: 1, step: 21 } })
  events.push({ type: 'assistant/message', time: 25400, data: { turn: 1, step: 21, usage: { ...realUsage, totalTokens: 50_000 } } })
  const loud = await ctx.handlers[0]({ agent, signal: { aborted: false } }, async () => decisionWith([input]))
  assert.equal(loud.messages.length, 2, 'step 21 crosses the gap')
  assert.match(loud.messages[1].content[0].text, /^\[meter\] step 21 /)
  assert.equal(stats.emitted, 2)
})

test('a disabled route is not metered', async () => {
  const ctx = fakeCtx()
  const { stats } = registerStepMeter(ctx, { config: () => ({ enabled: true }), permit: () => false })
  const session = fakeSession([
    { type: 'assistant/message', time: 2, data: { turn: 1, step: 1, usage: realUsage } },
  ])
  await ctx.handlers[0]({ agent: agentWith(session), signal: { aborted: false } }, async () => decisionWith())
  assert.equal(stats.emitted, 0)
})
