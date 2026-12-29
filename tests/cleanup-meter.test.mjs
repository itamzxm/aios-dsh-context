import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerStepMeter } from '../lib/step-meter.js'

function hook(cleanupTools) {
  let handler
  registerStepMeter({ on(name, fn, options) {
    assert.equal(name, 'agent/pre-step')
    assert.equal(options.global, true)
    handler = fn
  } }, { config: { enabled: true }, cleanupTools, createUserMessage: input => ({ role: 'user', ...input }) })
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
test('the meter offers only available actions, once, and stays numeric with both off', async () => {
  for (const history of [false, true]) for (const trim of [false, true]) {
    const f = fixture('lead', hook(() => ({ history, trim })))
    await f.at(400)
    f.sample(401)
    f.dispatch('pwsh', { command: 'npm test' })
    const text = await f.run()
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
  assert.match(await f.run(), /^\[meter\].*left$/)
  assert.match(await f.at(400), notice)
  for (const total of [520, 220, 390, 400, 399, 400, 479]) assert.doesNotMatch(await f.at(total), notice)
  assert.match(await f.at(480), notice)
  assert.doesNotMatch(await f.at(679), notice)
  assert.match(await f.at(680), notice)
})

test('replaying a legacy notice below 40% still allows the first review at 40%', async () => {
  const f = fixture()
  f.sample(350)
  f.append('user/message', { role: 'user', source: { kind: 'aios-meter', summary: 'step meter · context review' } })
  assert.match(await f.at(400), notice)
  f.sample(399)
  f.dispatch('edit', {})
  assert.doesNotMatch(await f.run(), notice)
  assert.doesNotMatch(await f.at(400), notice)
})

test('one deep reminder at 80%, merged with nested successful phase changes and growth', async () => {
  const f = fixture()
  assert.match(await f.at(600), notice)
  assert.doesNotMatch(await f.at(799), notice)
  f.sample(800)
  f.dispatch('aios_guide', { guide: 'delivery' })
  const text = await f.run()
  assert.match(text, /交付阶段.*深入检查.*与当前任务无关.*有效需求、关键证据和未完事项.*可跳过.*aios_context_history.*预览/)
  assert.equal(text.match(/内部提醒/g).length, 1)
  assert.doesNotMatch(await f.at(799), notice)
  assert.doesNotMatch(await f.at(800), notice)
  assert.doesNotMatch(await f.at(998), notice)
  assert.match(await f.at(999), /深入检查/)
  const g = fixture()
  assert.match(await g.at(799), notice)
  assert.match(await g.at(800), /深入检查/)
  assert.doesNotMatch(await g.at(250), notice)
  assert.match(await g.at(790), notice)
  assert.match(await g.at(800), /深入检查/)
  assert.doesNotMatch(await g.at(799), notice)
  assert.doesNotMatch(await g.at(800), notice)
})

test('deep reminder rearms at exactly 70%, not one token above it', async () => {
  const f = fixture()
  assert.match(await f.at(800), /深入检查/)
  assert.doesNotMatch(await f.at(701), notice)
  assert.doesNotMatch(await f.at(800), notice)
  assert.doesNotMatch(await f.at(700), notice)
  assert.match(await f.at(800), /深入检查/)
})

test('run_code child signals ignore failures, chatter and repeated phases, including after reload', async () => {
  const f = fixture()
  await f.at(400)
  f.sample(401)
  f.dispatch('edit', {}, true)
  f.dispatch('read', { file_path: 'execute' })
  assert.doesNotMatch(await f.run(), notice)
  f.sample(402)
  f.dispatch('aios_guide', { guide: 'team-lead-execute' })
  f.dispatch('subagent', {})
  assert.match(await f.run(), /执行阶段/)
  f.sample(403)
  f.dispatch('apply_patch', {})
  assert.doesNotMatch(await f.run(hook()), notice)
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
  assert.doesNotMatch(await f.at(201), notice)
  assert.doesNotMatch(await f.at(300), notice)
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
