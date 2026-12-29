import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fixture, sample, text, config, committedMessages } from './fixtures/history.mjs'

const match = (f, input) => f.run({ op: 'match', ...input })
async function rejectsUnchanged(f, input) {
  const before = structuredClone(f.events)
  await assert.rejects(async () => match(f, input), JSON.stringify(input))
  assert.deepEqual(f.events, before)
}

test('literal preview writes nothing and the same batch folds whole local messages with cold restore', async () => {
  const f = fixture(), other = fixture()
  other.session.header.id = 'other'
  const body = '水温数据。'.repeat(80) + 'A[1]' + '尾部记录。'.repeat(60)
  f.user('archive', body)
  const reply = f.assistant('reply', text(body))
  f.assistant('near', text(body.replace('A[1]', 'A1')))
  const copy = f.user('copy', body, 'agent-message')
  f.user('latest', body)
  other.assistant('reply', text(body))
  other.user('latest', '春天的花。')
  const original = structuredClone(f.session.deriveMessages())
  const events = structuredClone(f.events), untouched = structuredClone(other.events)
  const input = { text: 'A[1]' }
  const preview = await match(f, { ...input, preview: true })
  assert.deepEqual([...preview.refs].sort((a, b) => a - b), [reply, copy])
  assert.deepEqual(f.events, events)
  assert.deepEqual(committedMessages(f.agent), original)
  const result = await match(f, input)
  assert.deepEqual(result.refs, preview.refs)
  const projected = await f.build()
  let saved = 0
  assert.equal(projected.length, original.length)
  for (const [i, message] of original.entries()) {
    if (!['reply', 'copy'].includes(message.id)) { assert.deepEqual(projected[i], message); continue }
    const shown = projected[i].content[0].text
    assert.doesNotMatch(shown, /水温数据|A[1]|尾部记录/)
    assert.deepEqual(projected[i], { ...message, content: text(shown) })
    saved += Buffer.byteLength(body) - Buffer.byteLength(shown)
  }
  assert.ok(saved > 0)
  assert.equal(result.releasedBytes, saved)
  assert.deepEqual(f.session.deriveMessages(), original)
  assert.deepEqual(other.events, untouched)
  const cold = f.reopen()
  assert.deepEqual(committedMessages(cold.agent), projected)
  await cold.run({ op: 'restore', refs: result.refs })
  assert.deepEqual(await cold.reopen().build(), original)
})

test('regex source filters separate tool results, dialogue and inbox copies', async () => {
  const f = sample()
  const regex = 'sample +data|样本[甲乙]'
  for (const [source, ref] of [['tool', f.result], ['assistant', f.reply]]) {
    assert.deepEqual((await match(f, { source, regex, preview: true })).refs, [ref])
  }
  const copy = f.user('delivery', '样本乙。'.repeat(90), 'subagent-settled')
  assert.deepEqual((await match(f, { source: 'copy', regex })).refs, [copy])
  assert.deepEqual((await match(f, { source: 'tool', regex })).refs, [f.result])
  const shown = await f.build()
  assert.equal(shown[2].toolCallId, shown[1].content[0].id)
  assert.doesNotMatch(shown[2].content[0].text, /sample data/)
})

test('human text requires explicit expiry and user source while constraints and latest stay intact', async () => {
  const f = fixture(), body = '水温数据。'.repeat(80)
  const constraint = f.user('constraint', '必须保留原件。' + body)
  f.assistant('ack', text('已记录。'))
  const old = f.user('old', body)
  f.assistant('reply', text('已记录。'))
  f.user('latest', body)
  const input = { text: '水温数据', source: 'user' }
  await rejectsUnchanged(f, input)
  assert.deepEqual((await match(f, { ...input, expired: true, except: [constraint] })).refs, [old])
  const shown = await f.build()
  assert.deepEqual(shown[0], f.session.deriveMessages()[0])
  assert.deepEqual(shown.at(-1), f.session.deriveMessages().at(-1))
})

test('signed and already folded hits are skipped while short text remains selectable', async () => {
  const f = fixture(), body = '气温数据。'.repeat(80)
  f.assistant('signed', text(body), { kind: 'model', ...config, replayState: { signature: 'opaque' } })
  const old = f.assistant('old', text(body))
  const tiny = f.assistant('tiny', text('气温'))
  const fresh = f.assistant('fresh', text(body))
  f.user('latest', '请写一首描写秋天的短诗。')
  await f.run({ op: 'fold', refs: [old] })
  const before = await f.build()
  assert.deepEqual((await match(f, { text: '气温' })).refs, [fresh, tiny])
  assert.match((await f.build()).find(m => m.id === 'tiny').content[0].text, /folded/)
  await f.run({ op: 'restore', refs: [fresh, tiny] })
  assert.deepEqual(await f.build(), before)
})

test('invalid, empty and cross-session selectors fail without an edit', async () => {
  const f = sample()
  for (const input of [{}, { text: '' }, { text: '   ' }, { regex: '' }, { regex: '[' },
    { regex: '.*' }, { text: '样本', regex: '样本' }, { text: '样本', source: 'all' },
    { text: '样本', sessionId: 'other' }]) await rejectsUnchanged(f, input)
})

test('fold rejects misplaced action and summary with a dry-run correction and no write', () => {
  const f = sample(), events = structuredClone(f.events)
  const input = { op: 'fold', refs: [f.reply], preview: true }
  for (const extras of [{ action: 'fold' }, { summary: 'test' }, { action: 'fold', summary: 'test' }]) {
    assert.throws(() => f.run({ ...input, ...extras }), /omit both action and summary.*preview:true/)
  }
  assert.deepEqual(f.run(input).refs, [f.reply])
  assert.deepEqual(f.events, events)
})

test('inherited history is excluded and a session change invalidates pending regex hits', async () => {
  const f = sample(), before = structuredClone(f.events)
  f.session.inheritedEventCount = f.reply + 1
  assert.deepEqual((await match(f, { text: '样本乙' })).refs, [])
  f.session.inheritedEventCount = 0
  const pending = match(f, { regex: '样本乙' })
  f.session.header.id = 'other'
  await assert.rejects(pending)
  assert.deepEqual(f.events, before)
})

test('pathological regex fails without writing and cannot hang the test runner', () => {
  const fixtureUrl = new URL('./fixtures/history.mjs', import.meta.url).href
  const script = [
    `import { fixture, text } from '${fixtureUrl}'`,
    `import assert from 'node:assert/strict'`,
    `const f = fixture()`,
    `f.assistant('long', text('a'.repeat(4096) + '!'))`,
    `f.user('latest', '春天的花。')`,
    `const before = structuredClone(f.events)`,
    `await assert.rejects(async () => f.run({ op: 'match', regex: '^(a+)+$' }))`,
    `assert.deepEqual(f.events, before)`,
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000, encoding: 'utf8' })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
})
