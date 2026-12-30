import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerStepMeter } from '../lib/step-meter.js'
import { createSwitches } from '../lib/switches.js'

function hook(cleanupTools, config = {}) {
  let handler
  registerStepMeter({ on(name, fn, options) {
    assert.equal(name, 'agent/pre-step')
    assert.equal(options.global, true)
    handler = fn
  } }, { switches: createSwitches(config), cleanupTools, createUserMessage: input => ({ role: 'user', ...input }) })
  return handler
}

function fixture(role = 'lead', handler = hook()) {
  const events = []
  const append = (type, data, extra) => events.push({ type, data, ...extra }) - 1
  append('request/context', { model: 'mock', contextWindow: 1000 })
  const session = { get seq() { return events.length }, eventAt: i => events[i] }
  const agent = { session, role }
  let step = 0
  const sample = totalTokens => append('assistant/message', { turn: 1, step: ++step, usage: { totalTokens } })
  const dispatch = (name, args, isError = false) => {
    const child = { rootCallId: 'outer' + step, parentCallId: 'outer' + step, subCallId: 'child' + events.length, name, arguments: args }
    append('tool/ptc-dispatch-start', child)
    append('tool/ptc-dispatch', { ...child, isError })
  }
  async function run(next = handler, aborted = false) {
    const input = { role: 'tool' }
    const { messages } = await next({ agent, signal: { aborted } }, async () => ({ kind: 'enter', messages: [input] }))
    assert.equal(messages[0], input)
    assert.ok(messages.length <= 2)
    const message = messages[1]
    if (!message) return ''
    assert.equal(message.source.kind, 'aios-meter')
    assert.equal(message.source.form, 'notice')
    assert.equal(message.content.length, 1)
    append('user/message', message)
    return message.content[0].text
  }
  return { append, sample, run, dispatch, async at(total) { sample(total); return run() } }
}

const notice = /内部提醒/
test('the meter offers only available actions, once, and stays silent with both off', async () => {
  for (const history of [false, true]) for (const trim of [false, true]) {
    const f = fixture('lead', hook(() => ({ history, trim })))
    const first = await f.at(400)
    assert.equal(first.includes('[meter]'), history || trim)
    assert.equal(first.includes('内部提醒'), history || trim)
    f.sample(401)
    f.dispatch('pwsh', { command: 'npm test' })
    const text = await f.run()
    assert.equal(text.includes('[meter]'), history || trim)
    assert.equal(text.includes('aios_trim_context'), trim)
    assert.equal(text.includes('aios_context_history'), history)
    assert.equal(text.includes('验证阶段'), history || trim)
    assert.equal(text.includes('与当前任务无关'), history || trim)
    assert.doesNotMatch(text, /缓存|前缀|重算|cache/i)
    assert.equal(text.match(/内部提醒/g)?.length ?? 0, Number(history || trim))
  }
})
test('exact 40% threshold, pause below it, no duplicate crossing, accumulated increases survive cleanup', async () => {
  const f = fixture()
  f.sample(399)
  f.dispatch('aios_guide', { guide: 'research' })
  assert.equal(await f.run(), '')
  assert.match(await f.at(400), notice)
  for (const total of [520, 220, 390, 400, 399, 400, 479]) assert.equal(await f.at(total), '')
  assert.match(await f.at(480), notice)
  assert.equal(await f.at(679), '')
  assert.match(await f.at(680), notice)
})

test('custom percentages gate each trigger and merge coincident checks', async () => {
  const config = { meterStartPercent: 55, meterGrowthPercent: 8, meterDeepPercent: 71, meterOnPhase: false }
  const f = fixture('lead', hook(undefined, config))
  assert.equal(await f.at(549), '')
  assert.match(await f.at(550), notice)
  f.sample(551)
  f.dispatch('edit', {})
  assert.equal(await f.run(), '')
  assert.equal(await f.at(629), '')
  assert.match(await f.at(630), notice)
  assert.equal(await f.at(709), '')
  const combined = await f.at(710)
  assert.match(combined, /深入检查/)
  assert.equal(combined.match(/内部提醒/g).length, 1)
  assert.equal(await f.run(hook(undefined, config)), '')
})

test('custom deep threshold rearms ten points below it with a one-percent floor', async () => {
  for (const [start, deep, rearm] of [[40, 75, 65], [1, 2, 1]]) {
    const config = { meterStartPercent: start, meterGrowthPercent: 100, meterDeepPercent: deep }
    const f = fixture('lead', hook(undefined, config))
    assert.match(await f.at(deep * 10), /深入检查/)
    assert.equal(await f.at(rearm * 10 + 1), '')
    assert.equal(await f.at(deep * 10), '')
    assert.equal(await f.at(rearm * 10), '')
    assert.match(await f.at(deep * 10), /深入检查/)
  }
})

test('changing rules live uses the same history as reopening and never repeats a review', async () => {
  const config = { meterStartPercent: 60, meterGrowthPercent: 20 }
  const f = fixture('lead', hook(undefined, config))
  assert.equal(await f.at(500), '')
  config.meterStartPercent = 50
  assert.match(await f.run(), notice)
  assert.equal(await f.at(550), '')
  config.meterGrowthPercent = 5
  assert.match(await f.run(), notice)
  config.meterGrowthPercent = 100
  assert.equal(await f.run(), '')
  assert.equal(await f.run(hook(undefined, config)), '')
  assert.equal(await f.at(700), '')
  config.meterDeepPercent = 70
  assert.match(await f.run(), /深入检查/)
  assert.equal(await f.run(hook(undefined, config)), '')
  config.meterOnPhase = false
  f.sample(701)
  f.dispatch('edit', {})
  assert.equal(await f.run(), '')
  config.meterOnPhase = true
  f.sample(702)
  f.dispatch('pwsh', { command: 'npm test' })
  assert.match(await f.run(), /验证阶段/)
  config.meterStartPercent = 65
  f.sample(649)
  f.dispatch('aios_guide', { guide: 'delivery' })
  assert.equal(await f.run(), '')
})

test('missing or invalid usage never reuses a high sample, including on reload', async () => {
  const f = fixture()
  f.sample(900)
  f.append('assistant/message', { turn: 1, step: 2 })
  assert.equal(await f.run(), '')
  assert.equal(await f.run(hook()), '')

  const g = fixture()
  for (const total of [undefined, null, NaN, -1, Infinity]) assert.equal(await g.at(total), '')
  for (const contextWindow of [undefined, 0, -1, Infinity]) {
    g.append('request/context', { model: 'mock', contextWindow })
    assert.equal(await g.at(900), '')
  }
  g.append('request/context', { model: 'mock', contextWindow: 1000 })
  assert.match(await g.at(400), notice)
  assert.equal(await g.run(hook()), '')
})

test('a standalone legacy reading is recognized but does not count as a review', async () => {
  const f = fixture()
  f.sample(400)
  f.append('user/message', { role: 'user', source: { kind: 'aios-meter', summary: 'step meter' } })
  assert.equal(await f.run(hook()), '')
  f.sample(401)
  assert.match(await f.run(hook()), notice)
  assert.equal(await f.run(hook()), '')
})

test('replaying a legacy notice below 40% still allows the first review at 40%', async () => {
  const f = fixture()
  f.sample(350)
  f.append('user/message', { role: 'user', source: { kind: 'aios-meter', summary: 'step meter · context review' } })
  assert.match(await f.at(400), notice)
  f.sample(399)
  f.dispatch('edit', {})
  assert.equal(await f.run(), '')
  assert.equal(await f.at(400), '')
})

test('one deep reminder at 80%, merged with nested successful phase changes and growth', async () => {
  const f = fixture()
  assert.match(await f.at(600), notice)
  assert.equal(await f.at(799), '')
  f.sample(800)
  f.dispatch('aios_guide', { guide: 'delivery' })
  const text = await f.run()
  assert.match(text, /交付阶段.*深入检查.*与当前任务无关.*有效需求、关键证据和未完事项.*可跳过.*aios_context_history.*预览/)
  assert.equal(text.match(/内部提醒/g).length, 1)
  assert.equal(await f.at(799), '')
  assert.equal(await f.at(800), '')
  assert.equal(await f.at(998), '')
  assert.match(await f.at(999), /深入检查/)
  const g = fixture()
  assert.match(await g.at(799), notice)
  assert.match(await g.at(800), /深入检查/)
  assert.equal(await g.at(250), '')
  assert.match(await g.at(790), notice)
  assert.match(await g.at(800), /深入检查/)
  assert.equal(await g.at(799), '')
  assert.equal(await g.at(800), '')
})

test('deep reminder rearms at exactly 70%, not one token above it', async () => {
  const f = fixture()
  assert.match(await f.at(800), /深入检查/)
  assert.equal(await f.at(701), '')
  assert.equal(await f.at(800), '')
  assert.equal(await f.at(700), '')
  assert.match(await f.at(800), /深入检查/)
})

test('run_code child signals ignore failures, chatter and repeated phases, including after reload', async () => {
  const f = fixture()
  await f.at(400)
  f.sample(401)
  f.dispatch('edit', {}, true)
  f.dispatch('read', { file_path: 'execute' })
  assert.equal(await f.run(), '')
  f.sample(402)
  f.dispatch('aios_guide', { guide: 'team-lead-execute' })
  f.dispatch('subagent', {})
  assert.match(await f.run(), /执行阶段/)
  f.sample(403)
  f.dispatch('apply_patch', {})
  assert.equal(await f.run(hook()), '')
  f.sample(404)
  f.dispatch('fastsh_run', { cmd: 'node --test tests/example.mjs' })
  assert.match(await f.run(), /验证阶段/)
  f.sample(405)
  const seq = f.append('tool/call', { name: 'aios_guide', callId: 'direct', arguments: JSON.stringify({ guide: 'closeout' }) })
  f.append('tool/result', { message: { toolCallId: 'direct' } }, { sourceEventSeqs: [seq] })
  assert.match(await f.run(), /收尾阶段/)
})

test('desktop test command via nested dispatch is a verification phase', async () => {
  const f = fixture()
  await f.at(401)
  f.sample(402)
  f.dispatch('fastsh_run', { cmd: 'ELECTRON_RUN_AS_NODE=1 "C:/Apps/DeepSeek Harness.exe" --test tests/example.mjs' })
  assert.match(await f.run(), /验证阶段/)
})

test('changing context window cannot manufacture a growth reminder', async () => {
  const f = fixture()
  await f.at(400)
  await f.at(470)
  f.append('request/context', { model: 'smaller', contextWindow: 500 })
  assert.equal(await f.at(201), '')
  assert.equal(await f.at(300), '')
  assert.match(await f.at(301), notice)
})

test('retries, interrupted usage, abort, reload and per-session isolation for all agent roles', async () => {
  const handler = hook()
  const agents = ['lead', 'team-lead', 'subagent'].map(role => fixture(role, handler))
  for (const f of agents) {
    f.sample(400)
    assert.equal(await f.run(handler, true), '')
    assert.match(await f.run(), notice)
    f.append('assistant/attempt', { turn: 1, step: 2 })
    f.append('assistant/message', { turn: 1, step: 2, interrupted: true, usage: { totalTokens: 900 } })
    assert.equal(await f.run(), '')
    assert.equal(await f.run(hook()), '')
    f.sample(500)
    f.sample(440)
    f.sample(540)
    assert.match(await f.run(hook()), notice)
  }
})
