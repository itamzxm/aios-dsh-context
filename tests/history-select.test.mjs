import assert from 'node:assert/strict'
import test from 'node:test'
import { sample, fixture, text, committedMessages, reconstructProjectedRequest } from './fixtures/history.mjs'

test('search and list share scoped regex and literal filters, with resumable public excerpts', async () => {
  const f = fixture()
  const refs = Array.from({ length: 13 }, (_, i) => f.assistant('a' + i, [
    { type: 'reasoning', text: 'PRIVATE' }, ...text('😀样本' + i),
  ]))
  const user = f.user('latest', '样本13')
  const snapshot = structuredClone(f.events)
  const filters = { refs: [...refs, user], from: refs[1], before: refs.at(-1), except: [refs[3]], source: 'assistant' }
  const expected = refs.slice(1, -1).filter(ref => ref !== refs[3]).reverse()
  for (const pattern of [{ text: '样本' }, { regex: '样本[0-9]+$' }]) {
    const recent = await f.run({ op: 'search', from: refs.at(-1), ...pattern })
    assert.deepEqual(recent.hits.map(h => h.ref), [user, refs.at(-1)])
    const query = { ...filters, ...pattern }
    assert.deepEqual((await f.run({ op: 'list', ...query })).receipts.map(r => r.ref), expected)
    const first = await f.run({ op: 'search', ...query })
    assert.equal(first.hits.length, 8)
    assert.equal(first.before, first.hits.at(-1).ref)
    const last = await f.run({ op: 'search', ...query, before: first.before })
    assert.equal(last.before, null)
    assert.deepEqual([...first.hits, ...last.hits], expected.map(ref =>
      ({ ref, index: 2, excerpt: '😀样本' + refs.indexOf(ref) })))
  }
  assert.deepEqual((await f.run({ op: 'search', regex: 'PRIVATE' })).hits, [])
  assert.deepEqual((await f.run({ op: 'search', source: 'user', regex: '样本' })).hits.map(h => h.ref), [user])
  assert.deepEqual(f.events, snapshot)
})

test('read batches apply offset once, share a UTF-16 budget and resume without skipping a surrogate pair', () => {
  const f = fixture()
  const bodies = ['head' + 'a'.repeat(4095), '😀编号', '三', '四', '五']
  const refs = bodies.map((body, i) => f.assistant('row' + i, [{ type: 'reasoning', text: 'PRIVATE' }, ...text(body)]))
  const snapshot = structuredClone(f.events)
  const page = f.run({ op: 'read', refs, offset: 4, limit: 4096 })
  assert.deepEqual(page.items, [{ ref: refs[0], text: bodies[0].slice(4) }])
  assert.deepEqual(page.next, { op: 'read', refs: refs.slice(1), offset: 0, limit: 4096 })
  assert.deepEqual(f.run(page.next), { items: refs.slice(1).map((ref, i) => ({ ref, text: bodies[i + 1] })), next: null })
  const pair = f.run({ op: 'read', refs: [refs[1], refs[0]], offset: 2, limit: 4096 })
  assert.equal(pair.items[0].text, '编号')
  assert.equal(pair.items[1].text, bodies[0].slice(0, 4094))
  assert.deepEqual(pair.next, { op: 'read', refs: [refs[0]], offset: 4094, limit: 4096 })
  assert.deepEqual(f.run(pair.next), { ref: refs[0], text: bodies[0].slice(4094), nextOffset: null })
  assert.deepEqual(f.events, snapshot)
})

test('read defaults to a compact page and accepts larger targeted reads and safe continuation', () => {
  const f = fixture()
  const body = 'A'.repeat(1023) + '😀needle' + 'B'.repeat(5000)
  const ref = f.assistant('a', text(body)), second = f.assistant('b', text('😀tail'))
  const first = f.run({ op: 'read', refs: [ref] })
  assert.equal(first.nextOffset, 1023)
  const hit = f.run({ op: 'search', text: 'needle' }).hits[0]
  assert.equal(f.run({ op: 'read', refs: [ref], offset: hit.index, limit: 6 }).text, 'needle')
  const large = f.run({ op: 'read', refs: [ref], offset: first.nextOffset, limit: 4096 })
  assert.equal(large.text.length, 4096)
  const last = f.run({ op: 'read', refs: [ref], offset: large.nextOffset })
  assert.equal(last.nextOffset, null)
  assert.equal(first.text + large.text + last.text, body)
  const batch = f.run({ op: 'read', refs: [ref, second], offset: body.length - 1024 })
  assert.equal(batch.items[0].text.length, 1024)
  assert.deepEqual(batch.next, { op: 'read', refs: [second] })
  assert.equal(f.run(batch.next).text, '😀tail')
  const small = f.run({ op: 'read', refs: [ref, second], offset: body.length - 1, limit: 2 })
  assert.equal(small.next.limit, 2)
  assert.deepEqual(f.run(small.next), { ref: second, text: '😀', nextOffset: 2 })
  assert.equal(f.run({ op: 'read', refs: [ref], limit: 4097 }).text.length, 4096)
  for (const limit of [0, 1, 2.5, -1]) assert.throws(() => f.run({ op: 'read', refs: [ref], limit }), /limit/)
})

test('limits page status but cannot truncate a history edit or authorize unscoped writes', () => {
  const f = sample(), refs = [f.reply, f.result]
  f.run({ op: 'fold', refs })
  const snapshot = structuredClone(f.events)
  const first = f.run({ op: 'status', limit: 1 })
  assert.equal(first.items.length, 1)
  const last = f.run({ op: 'status', limit: 1, before: first.before })
  assert.deepEqual([...first.items, ...last.items].map(row => row.ref), refs)
  assert.equal(last.before, null)
  for (const op of ['list', 'search', 'status']) assert.throws(() => f.run({ op, limit: 0 }), /limit/)
  for (const op of ['remove', 'restore', 'pin', 'match']) assert.throws(() => f.run({ op, refs, limit: 1 }))
  assert.deepEqual(f.events, snapshot)
})

test('invalid selectors and mixed unavailable batches fail without exposing or changing local history', async () => {
  const f = sample(), snapshot = structuredClone(f.events)
  for (const query of [{}, { text: 'x', regex: 'y' }, { regex: '[' }, { regex: '.*' },
    { text: 'x', from: 2, before: 1 }, { regex: 'x', offset: 0 }, { text: 'x', expired: true }]) {
    await assert.rejects(async () => f.run({ op: 'search', ...query }), /search|regex|history/)
  }
  for (const refs of [[], [f.reply, f.reply], Array.from({ length: 11 }, (_, i) => i)])
    assert.throws(() => f.run({ op: 'read', refs }), /1–10 distinct/)
  f.session.inheritedEventCount = f.old + 1
  assert.throws(() => f.run({ op: 'read', refs: [f.reply, f.old] }), /Unavailable receipt/)
  assert.deepEqual((await f.run({ op: 'search', regex: '样本甲' })).hits, [])
  const pending = f.run({ op: 'search', regex: '样本乙' })
  f.agent.session = fixture().session
  await assert.rejects(pending, /History changed/)
  assert.deepEqual(f.events, snapshot)
})

test('current turn: combine source/range/exceptions and regex, drop and cold-restore a 164-message batch', async () => {
  const f = fixture()
  f.user('request', '保留任务')
  const refs = Array.from({ length: 167 }, (_, i) => f.assistant('a' + i, text('温度' + i)))
  const copy = f.user('copy', '温度1', 'agent-message')
  const query = { from: refs[1], before: refs.at(-1), except: [refs[75]], source: 'assistant', regex: '^温度[0-9]+$' }
  const original = structuredClone(f.session.deriveMessages())
  const check = await f.run({ ...query, op: 'list', refs: [copy, refs[1], refs[75]] })
  assert.deepEqual(check.receipts.map(row => row.ref), [refs[1]])
  const prev = await f.run({ ...query, op: 'remove', preview: true })
  assert.equal(prev.count, 164)
  const start = f.events.length
  const result = await f.run({ ...query, op: 'match', action: 'remove' })
  assert.equal(result.count, 164)
  assert.equal(result.truncated, true)
  assert.equal(f.events.length, start + 1)
  assert.equal(f.events.at(-1).data.proof.length, 164)
  const submitted = await f.build()
  assert.deepEqual(submitted.map(m => m.id), ['request', 'a0', 'a75', 'a166', 'copy'])
  assert.deepEqual(reconstructProjectedRequest(f.events, f.events.length - 1).messages, submitted)
  assert.deepEqual(f.session.deriveMessages(), original)
  const cold = f.reopen()
  assert.equal(cold.run({ op: 'read', refs: [refs[100]] }).text, '温度100')
  await cold.run({ op: 'restore', ...query })
  assert.deepEqual(await cold.reopen().build(), original)
})

test('short body can be folded, removed, read, folded again, then restored', async () => {
  const f = fixture()
  f.user('u', '保留任务')
  const ref = f.assistant('a', text('X'))
  const refs = [ref]
  f.run({ op: 'fold', refs })
  const folded = await f.build()
  assert.match(folded.at(-1).content[0].text, /folded/)
  f.run({ op: 'remove', source: 'assistant', text: 'X' })
  assert.deepEqual((await f.build()).map(m => m.id), ['u'])
  assert.equal(f.run({ op: 'read', refs }).text, 'X')
  f.run({ op: 'fold', refs })
  assert.deepEqual(await f.build(), folded)
  f.run({ op: 'restore', refs })
  assert.deepEqual(await f.build(), f.session.deriveMessages())
})

test('summary appears once, members remain accessible in either order', async () => {
  for (const primaryFirst of [true, false]) {
    const f = sample(), refs = [f.old, f.reply]
    f.run({ op: 'summarize', text: '水温', summary: '共同摘要', expired: true, refs })
    const messages = await f.build()
    assert.equal(JSON.stringify(messages).split('共同摘要').length, 2)
    if (!primaryFirst) refs.reverse()
    f.run({ op: 'restore', refs: [refs[0]] })
    const cold = f.reopen()
    const next = await cold.build()
    assert.ok(next.some(m => m.id === (primaryFirst ? 'archive' : 'reply')))
    assert.match(cold.run({ op: 'read', refs: [refs[1]] }).text, /水温/)
    cold.run({ op: 'restore', refs: [refs[1]] })
    assert.deepEqual(await cold.reopen().build(), f.before)
  }
})

test('unscoped writes fail, zero matches and protected matches remain distinct', () => {
  const f = sample(), start = f.events.length
  assert.throws(() => f.run({ op: 'remove', refs: [f.reply, f.session.seq] }), /Unavailable/)
  assert.throws(() => f.run({ op: 'match', action: 'summarize', source: 'assistant', text: '甲' }))
  for (const op of ['remove', 'fold', 'restore', 'summarize', 'match']) {
    assert.throws(() => f.run({ op, except: [f.old], ...(op === 'summarize' && { summary: 'x' }) }))
  }
  const miss = f.run({ op: 'remove', text: 'missing' })
  assert.equal(miss.count, 0)
  assert.equal(miss.skipped, undefined)
  const protectedHit = f.run({ op: 'remove', from: f.latest, expired: true })
  assert.equal(protectedHit.count, 0)
  assert.deepEqual(Object.values(protectedHit.skipped), [1])
  assert.equal(f.events.length, start)
})

test('multiple regex worker pages are committed as one batch and a summary can be revised', async () => {
  const f = fixture()
  f.user('keep', '当前要求')
  const refs = [0, 1].map(i => f.assistant('large' + i, text('X'.repeat(2_000_001) + '结束')))
  const input = { op: 'match', action: 'summarize', regex: '结束$', source: 'assistant' }
  const before = f.events.length
  assert.equal((await f.run({ ...input, summary: '原摘要' })).count, 2)
  assert.equal(f.events.length, before + 1)
  f.run({ op: 'summarize', refs, summary: '新摘要' })
  const current = await f.build()
  assert.equal(current.length, 2)
  assert.match(current[1].content[0].text, /新摘要/)
  f.run({ op: 'summarize', refs, summary: '原摘要' })
  assert.match((await f.reopen().build())[1].content[0].text, /原摘要/)
})

test('v3 event captured from the frozen package retains marker semantics and supports v4 upgrade/restore', async () => {
  const f = sample()
  f.events.push({ seq: 11, type: 'plugin:aios-dsh-context/working-history', ignorable: true, data: {
    version: 3, owner: 'history-edit', input: { op: 'remove', refs: [9] },
    proof: [{ ref: 9, id: 'reply', role: 'assistant', sha256: 'f24595b1b4a272e0a8096ae658514ce5043cdad0774de0e4cb91271e80668cbd' }],
    checksum: '08fcf5aa487bb523c3d0eddc794e7d841a362d38fa0e1e48d551b5f948118598',
  } })
  const cold = f.reopen()
  const old = committedMessages(cold.agent)
  assert.equal(old.find(m => m.id === 'reply').content[0].text, '[AIOS removed #9]')
  cold.run({ op: 'remove', refs: [f.reply] })
  assert.ok(!(await cold.build()).some(m => m.id === 'reply'))
  cold.run({ op: 'restore', refs: [f.reply] })
  assert.deepEqual(await cold.reopen().build(), f.before)
})

test('restore after compaction restores public text on the rebuilt surface and survives cold replay', () => {
  const f = fixture()
  f.user('u', '当前任务')
  const ref = f.assistant('old', [{ type: 'reasoning', text: 'PRIVATE' }, ...text('public-original')])
  f.run({ op: 'remove', refs: [ref] })
  const seq = f.events.length
  f.events.push({ seq, type: 'compaction/summary', data: { compactionId: 'c', shadowedSeqs: [ref] } })
  const checkpoint = f.user('checkpoint', 'compact', 'compact-checkpoint')
  f.events[checkpoint].data.source.compactionId = 'c'
  f.events[checkpoint].sourceEventSeqs = [seq]
  const reopen = () => {
    const cold = f.reopen()
    const nodes = cold.session.surface.nodes
    nodes.splice(nodes.indexOf(ref), 1)
    return cold
  }
  f.session.surface.nodes.splice(f.session.surface.nodes.indexOf(ref), 1)
  const overview = f.run({ op: 'list' }).receipts.find(row => row.ref === ref)
  const detail = f.run({ op: 'list', refs: [ref] }).receipts[0]
  assert.ok(overview.archived && overview.keepOnly)
  assert.equal(overview.source, 'assistant')
  assert.equal(detail.role, 'assistant')
  assert.ok(JSON.stringify(overview).length < JSON.stringify(detail).length)
  assert.equal(f.run({ op: 'read', refs: [ref] }).text, 'public-original')
  f.run({ op: 'restore', refs: [ref] })
  const shown = committedMessages(reopen().agent)
  assert.match(JSON.stringify(shown), /public-original/)
  assert.doesNotMatch(JSON.stringify(shown), /PRIVATE|tool-call/)
  f.events.at(-1).data.proof[0].sha256 = 'corrupt'
  assert.doesNotMatch(JSON.stringify(committedMessages(reopen().agent)), /public-original/)
})

test('restore after a checkpoint recovers an omitted tool receipt as data without replaying its call', async () => {
  const f = sample()
  f.run({ op: 'remove', refs: [f.result] })
  await f.build()
  const seq = f.events.length
  f.events.push({ seq, type: 'compaction/summary', data: { compactionId: 'a', shadowedSeqs: [f.callRef, f.result] } })
  const cp = f.user('cp', 'checkpoint', 'compact-checkpoint')
  f.events[cp].sourceEventSeqs = [seq]
  f.events[cp].data.source.compactionId = 'a'
  f.session.surface.nodes.pop()
  f.session.surface.nodes.splice(1, 2, cp)
  f.run({ op: 'restore', refs: [f.result] })
  const messages = await f.build()
  const recovery = messages.filter(m => m.source?.model === 'history-restored')
  assert.equal(recovery.length, 1)
  assert.match(recovery[0].content[0].text, /sample data/)
  assert.doesNotMatch(JSON.stringify(messages), /tool-call|outer-read/)
  const status = f.run({ op: 'status' })
  assert.ok(status.items.some(i => i.ref === f.result && i.restored && i.visible))
})
