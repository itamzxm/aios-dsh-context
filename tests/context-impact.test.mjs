import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, sample, text, committedMessages } from './fixtures/history.mjs'
import { cleanupUsage } from '../lib/working-history.js'
import { registerStepMeter } from '../lib/step-meter.js'

const tokens = messages => messages.flatMap(m => m.content).reduce((n, p) => n + (p.type === 'text' ? Math.ceil(p.text.length / 4) : 0), 0)

function compare(f, input) {
  const before = structuredClone(committedMessages(f.agent))
  const status = f.run({ op: 'status' }), log = structuredClone(f.events)
  const preview = f.run({ ...input, preview: true })
  assert.deepEqual(f.events, log)
  assert.deepEqual(f.run({ op: 'status' }), status)
  assert.deepEqual(committedMessages(f.agent), before)
  const result = f.run(input)
  assert.deepEqual(result.refs, preview.refs)
  assert.equal(result.cacheImpact, undefined)
  assert.equal(result.samples, undefined)
  const after = committedMessages(f.agent)
  assert.doesNotMatch(JSON.stringify(preview), /cache|prefix|recalc|advice|earliestIndex|缓存|前缀|重算/i)
  const bytes = list => list.flatMap(m => m.content).reduce((n, p) => n + (p.type === 'text' ? Buffer.byteLength(p.text) : 0), 0)
  const { feedback } = preview
  assert.deepEqual(feedback.before, { bytes: bytes(before), estimatedTokens: tokens(before) })
  assert.deepEqual(feedback.after, { bytes: bytes(after), estimatedTokens: tokens(after) })
  assert.equal(feedback.estimatedTokensReleased, tokens(before) - tokens(after))
  assert.equal(feedback.releasedBytes, bytes(before) - bytes(after))
  if (result.feedback) assert.deepEqual(feedback, result.feedback)
  else assert.deepEqual([feedback.estimatedTokensReleased, feedback.releasedBytes], [result.estimatedTokensReleased, result.releasedBytes])
  return preview
}

test('projection removes and restores paired calls while retaining assistant text', () => {
  for (const mixed of [false, true]) {
    const f = sample()
    if (mixed) f.events[f.callRef].data.message.content.unshift(...text('surviving text'))
    const refs = [f.result]
    const original = structuredClone(committedMessages(f.agent))
    compare(f, { op: 'remove', refs })
    const retained = committedMessages(f.agent).find(m => m.id === 'call')
    assert.deepEqual(retained?.content, mixed ? text('surviving text') : undefined)
    assert.ok(compare(f, { op: 'restore', refs }).feedback.estimatedTokensReleased < 0)
    assert.deepEqual(committedMessages(f.agent), original)
    compare(f, { op: 'fold', refs })
    assert.deepEqual(committedMessages(f.agent).find(m => m.id === 'call'), original[1])
    compare(f, { op: 'match', action: 'summarize', summary: 'one', refs: [f.reply, f.old, f.result], expired: true })
  }
})

test('changing only the cache split leaves task review, selection, preview and recovery identical', async () => {
  async function review(cacheReadTokens) {
    const f = fixture()
    const stale = '上次聚餐地址已定。'.repeat(40)
    const evidence = '试验编号和原始温度须保留。'.repeat(100)
    const old = f.assistant('dinner', text(stale))
    const active = f.assistant('lab', text(evidence))
    f.user('latest', '请继续整理试验记录，保留原始温度。')
    f.events.push({ type: 'request/context', data: { model: 'deepseek-v4.1-flash', contextWindow: 10000 } })
    const usage = { totalTokens: 5000, outputTokens: 100, inputTokens: 4900 - cacheReadTokens, cacheReadTokens }
    f.events.push({ type: 'assistant/message', data: { turn: 2, step: 1, usage, message: { role: 'assistant', content: [] } } })
    let handler
    registerStepMeter({ on(_, fn) { handler = fn } }, { config: { enabled: true }, createUserMessage: m => ({ role: 'user', ...m }),
      usageHint: agent => cleanupUsage(agent.session, committedMessages(agent)) })
    const notice = await handler({ agent: f.agent }, async () => ({ kind: 'enter', messages: [] }))
    const reminder = notice.messages[0].content[0].text
    assert.match(reminder, /与当前任务无关/)
    const stats = f.run({ op: 'stats' })
    const list = f.run({ op: 'list', source: 'assistant' })
    assert.deepEqual(list.receipts.map(row => row.ref), [active, old])
    const input = { op: 'remove', refs: [old] }
    const preview = compare(f, input)
    assert.equal(preview.samples[0].snippet, stale.slice(0, 80))
    assert.deepEqual((await f.build()).map(m => m.id), ['lab', 'latest'])
    const cold = f.reopen()
    assert.equal(cold.run({ op: 'read', refs: [old] }).text, stale)
    cold.run({ op: 'restore', refs: [old] })
    assert.deepEqual((await cold.build()).slice(0, 2).map(m => m.content), [text(stale), text(evidence)])
    assert.equal(usage.cacheReadTokens, cacheReadTokens)
    return { reminder, stats, list, preview }
  }
  assert.deepEqual(await review(0), await review(4800))
})

test('archived recovery uses the inserted public wrapper and never exposes reasoning', () => {
  const f = fixture()
  const old = f.assistant('archive', [{ type: 'reasoning', text: 'secret' }, ...text('old data '.repeat(50))])
  const seq = f.events.length
  f.events.push({ seq, type: 'compaction/summary', data: { compactionId: 'c', shadowedSeqs: [old] } })
  const checkpoint = f.user('checkpoint', 'handoff', 'compact-checkpoint')
  f.events[checkpoint].data.source.compactionId = 'c'
  f.events[checkpoint].sourceEventSeqs = [seq, old]
  f.session.surface.nodes.shift()
  f.user('human', 'current task')
  const eventAt = f.session.eventAt
  let reads = 0
  committedMessages(f.agent)
  f.session.eventAt = ref => { if (ref === old) reads++; return eventAt(ref) }
  assert.equal(cleanupUsage(f.session, f.session.deriveMessages()), '')
  assert.equal(reads, 0)
  const preview = compare(f, { op: 'restore', refs: [old] })
  assert.match(cleanupUsage(f.session, committedMessages(f.agent)), /assistant/)
  assert.ok(preview.feedback.estimatedTokensReleased < -100)
  assert.doesNotMatch(JSON.stringify(preview), /secret/)
})

test('bounded samples, full-batch estimates, protected misses, user expiry and invalid summaries', () => {
  const f = sample()
  assert.equal(f.run({ op: 'remove', refs: [f.latest], preview: true }).feedback, undefined)
  assert.equal(f.run({ op: 'fold', source: 'user', preview: true }).requiresExpired, true)
  assert.throws(() => f.run({ op: 'fold', source: 'user' }), /expired/)
  assert.throws(() => f.run({ op: 'summarize', refs: [f.reply], summary: 'x'.repeat(1000), preview: true }), /shorter/)
  const refs = Array.from({ length: 135 }, (_, i) => f.assistant('bulk' + i, text('spaces\n\tC ' + '𠮷'.repeat(90))))
  const result = compare(f, { op: 'remove', refs })
  assert.equal(result.count, 135)
  assert.equal(result.samples.length, 10)
  assert.deepEqual(result.samples.map(s => s.ref), result.refs.slice(0, 10))
  assert.equal(result.samples[0].snippet, 'spaces C ' + '𠮷'.repeat(71))
  assert.equal(result.samples[0].estimatedTokens, 48)
})

test('explicit mixed refs flag a rejected batch and copy summaries count under the actionable ref', () => {
  const f = sample()
  const input = { op: 'remove', refs: [f.reply, f.latest] }
  const preview = f.run({ ...input, preview: true })
  assert.match(preview.blocked, /Narrow refs/)
  assert.deepEqual(preview.refs, [f.reply])
  assert.throws(() => f.run(input), /Protected/)
  const ref = f.user('delivery', 'a'.repeat(6000), 'agent-message')
  f.run({ op: 'summarize', refs: [ref], summary: 'b'.repeat(1000) })
  const hint = cleanupUsage(f.session, committedMessages(f.agent))
  const { feedback } = compare(f, { op: 'remove', refs: [ref] })
  assert.ok(hint.includes('copy ' + feedback.estimatedTokensReleased + ' / tool'))
})

test('source counts partition projected content and edit counts follow mode changes', () => {
  const f = sample()
  f.user('copy1', 'hello', 'agent-message')
  f.user('copy2', 'world', 'subagent-settled')
  f.user('meter', 'ctx', 'aios-meter')
  f.user('extra', 'misc', 'custom')
  const stats = f.run({ op: 'stats' })
  assert.equal(stats.roles.user.count, 6)
  assert.deepEqual(Object.values(stats.bySource).map(row => row.count), [1, 2, 2, 2, 1, 1])
  assert.equal(stats.bySource.copy.estimatedTokens, 4)
  assert.equal(Object.values(stats.bySource).reduce((n, row) => n + row.contentBytes, 0),
    Object.values(stats.roles).reduce((n, row) => n + row.contentBytes, 0))
  f.run({ op: 'fold', refs: [f.result] })
  f.run({ op: 'summarize', refs: [f.old, f.reply], expired: true, summary: 'joint' })
  assert.deepEqual(f.run({ op: 'stats' }).edited, { fold: 1, remove: 1, summarize: 1 })
  f.run({ op: 'restore', refs: [f.result] })
  assert.equal(f.run({ op: 'stats' }).edited.fold, 0)
})

test('only emitted cleanup notices scan projected history and rank visible eligible sources', async () => {
  const f = sample()
  f.user('copy', 'c'.repeat(800), 'agent-message')
  f.user('human', 'h'.repeat(8000))
  const pinned = f.assistant('pin', text('p'.repeat(16000)))
  f.run({ op: 'pin', refs: [pinned] })
  let handler, scans = 0
  const derive = f.session.deriveMessages
  f.session.deriveMessages = () => { scans++; return derive() }
  registerStepMeter({ on(_, fn) { handler = fn } }, { config: { enabled: true }, createUserMessage: m => ({ role: 'user', ...m }),
    usageHint: agent => cleanupUsage(agent.session, committedMessages(agent)) })
  f.events.push({ type: 'request/context', data: { model: 'script', contextWindow: 1000 } })
  const step = async totalTokens => {
    if (totalTokens) f.events.push({ type: 'assistant/message', data: { turn: 2, step: f.events.length, usage: { totalTokens }, message: { role: 'assistant', content: [] } } })
    const seq = f.session.seq
    const result = await handler({ agent: f.agent }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(f.session.seq, seq)
    return result.messages[0]?.content[0].text ?? ''
  }
  assert.doesNotMatch(await step(399), /待核对的可编辑/)
  assert.equal(scans, 0)
  assert.match(await step(400), /待核对的可编辑文本约 copy 200 \/ tool 120 tokens。$/)
  const first = scans
  assert.ok(first > 0)
  for (const n of [undefined, 401, 480, 599]) assert.doesNotMatch(await step(n), /待核对的可编辑/)
  assert.equal(scans, first)
  f.run({ op: 'remove', refs: [f.result] })
  assert.match(await step(600), /copy 200 \/ assistant 55 tokens。$/)
})
