import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, text, config, committedMessages, reconstructProjectedRequest } from './fixtures/history.mjs'

const body = '交付报告：测试样本。'.repeat(50)
const match = { op: 'match', source: 'copy', text: '交付报告' }

function local(id, events = [], inherited = 0) {
  const f = fixture(structuredClone(events))
  f.session.header.id = id
  f.session.inheritedEventCount = inherited
  f.session.isOwnSeq = seq => seq >= inherited && seq < f.session.seq
  return f
}

function deliver(f, id = 'same-id', kind = 'subagent-settled') {
  const ref = f.user(id, body, kind)
  f.events[ref].data.source.senderSessionId = 'origin'
  return ref
}

test('43 settled deliveries are discoverable and editable alongside 14 other rows without paging first', async () => {
  const f = local('A')
  for (let i = 0; i < 14; i++) f.user('human-' + i, '必须保留这条指令。')
  const refs = Array.from({ length: 43 }, (_, i) => deliver(f, 'delivery-' + i))
  const original = structuredClone(f.session.deriveMessages())
  let before, rows = []
  do {
    const page = f.run({ op: 'list', ...(before != null && { before }) })
    rows.push(...page.receipts)
    before = page.before
  } while (before != null)
  assert.equal(rows.length, 57)
  const copies = rows.filter(r => r.source === 'copy')
  assert.deepEqual(copies.map(r => r.ref).reverse(), refs)
  assert.ok(copies.every(r => r.kind === 'subagent-settled' && r.editable && !r.requiresExpired))
  assert.doesNotMatch(JSON.stringify(rows), /origin|交付报告/)
  const result = await f.run(match)
  assert.equal(result.count, refs.length)
  assert.deepEqual(new Set(result.refs), new Set(refs))
  const submitted = await f.build()
  assert.deepEqual(submitted.slice(0, 14), original.slice(0, 14))
  assert.deepEqual(submitted.slice(14).map(m => m.content[0].text), refs.map(ref => '[AIOS folded #' + ref + ' · op:read]'))
  assert.deepEqual(reconstructProjectedRequest(f.events, f.events.length - 1).messages, submitted)
  const cold = local('A', f.events)
  assert.deepEqual(committedMessages(cold.agent), submitted)
  cold.run({ op: 'restore', refs })
  assert.deepEqual(await cold.build(), original)
})

test('a multi-part delivery is matched, read and restored as one local message', async () => {
  const f = local('A'), ref = deliver(f, 'parts', 'agent-message')
  f.events[ref].data.content.push(...text('补投编号 123'))
  const original = structuredClone(f.session.deriveMessages())
  const result = await f.run({ ...match, text: '补投编号' })
  assert.deepEqual(result.refs, [ref])
  assert.equal(f.run({ op: 'read', refs: [ref] }).text, body + '\n补投编号 123')
  const submitted = await f.build()
  assert.deepEqual(reconstructProjectedRequest(f.events, f.events.length - 1).messages, submitted)
  const cold = local('A', f.events)
  cold.run({ op: 'restore', refs: [ref] })
  assert.deepEqual(await cold.build(), original)
})

test('same id, ref, source and text in A, B and C remain independent across restore', async () => {
  const [a, b, c] = ['A', 'B', 'C'].map(id => local(id))
  const refs = [deliver(a)]
  for (const f of [b, c]) assert.equal(deliver(f), refs[0])
  const original = structuredClone(a.session.deriveMessages())
  a.run({ op: 'remove', refs })
  const edit = structuredClone(a.events.at(-1))
  const removed = await a.build()
  assert.notDeepEqual(removed, original)
  assert.deepEqual(committedMessages(local('C', [...c.events, edit]).agent), original)
  b.run({ op: 'summarize', refs, text: '简报' })
  const summary = await b.build()
  assert.equal(summary[1].role, 'assistant')
  assert.doesNotMatch(summary[0].content[0].text, /简报/)
  assert.throws(() => c.run({ op: 'restore', refs }))
  assert.deepEqual(await c.build(), original)
  a.run({ op: 'restore', refs })
  assert.deepEqual(await a.build(), original)
  assert.deepEqual(committedMessages(b.agent), summary)
  b.run({ op: 'restore', refs })
  assert.deepEqual(await b.build(), original)
  assert.deepEqual(committedMessages(local('A', a.events).agent), original)
})

test('inherited deliveries, receipts and parent edits are excluded from child operations', async () => {
  const parent = local('A'), ref = deliver(parent), { result } = parent.receipt()
  parent.run({ op: 'remove', refs: [ref] })
  const child = local('B', parent.events, parent.events.length)
  const own = deliver(child, 'local')
  assert.deepEqual(child.run({ op: 'list' }).receipts.map(row => row.ref), [own])
  assert.deepEqual(child.run({ op: 'search', text: '交付报告' }).hits.map(h => h.ref), [own])
  for (const op of ['read', 'remove', 'restore']) for (const target of [ref, result]) {
    assert.throws(() => child.run({ op, refs: [target] }))
  }
  assert.deepEqual((await child.run(match)).refs, [own])
  const shown = await child.build()
  assert.equal(shown[0].content[0].text, body)
  assert.deepEqual(reconstructProjectedRequest(child.events, child.events.length - 1).messages, shown)
  assert.notEqual(committedMessages(parent.agent)[0].content[0].text, body)
})

test('a changed delivery kind invalidates the entire saved batch on cold replay', () => {
  const f = local('A'), first = deliver(f), second = deliver(f, 'second')
  f.run({ op: 'fold', refs: [first, second] })
  for (const kind of ['agent-message', 'user']) {
    const cold = local('A', f.events)
    cold.events[second].data.source.kind = kind
    assert.deepEqual(committedMessages(cold.agent), cold.session.deriveMessages())
  }
})

test('foreign selectors cannot redirect reads, matches or restore', async () => {
  const f = local('A'), refs = [deliver(f)]
  f.run({ op: 'remove', refs })
  const count = f.events.length
  for (const key of ['session', 'sessionId', 'session_id', 'senderSessionId', 'owner', 'agent']) {
    for (const input of [{ op: 'read', refs }, { op: 'list' }, match, { op: 'restore', refs }]) {
      await assert.rejects(async () => f.run({ ...input, [key]: 'B' }))
    }
  }
  assert.equal(f.events.length, count)
})

test('signed prefixes, protocol sources, non-text and annotated delivery blocks stay protected', () => {
  const f = local('A'), signed = deliver(f)
  f.assistant('opaque', text('reply'), { kind: 'model', ...config, replayState: { signature: 'opaque' } })
  const mixed = deliver(f, 'mixed'), extra = deliver(f, 'extra')
  f.events[mixed].data.content.push({ type: 'image', id: 'opaque' })
  f.events[extra].data.content[0].signature = 'opaque'
  for (const ref of [mixed, extra, ...['runtime-context', 'compact-checkpoint', 'goal', 'schedule'].map(k => f.user(k, body, k))]) {
    assert.throws(() => f.run({ op: 'read', refs: [ref] }))
  }
  assert.throws(() => f.run({ op: 'remove', refs: [signed], expired: true }))
  assert.deepEqual(committedMessages(f.agent), f.session.deriveMessages())
})
