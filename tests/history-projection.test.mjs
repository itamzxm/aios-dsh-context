import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, sample, text, config, reconstructProjectedRequest, committedMessages } from './fixtures/history.mjs'
import { registerSelfTrimTool, selfTrimTool } from '../lib/self-trim.js'
import { drainMetadata, projectEpoch } from '../lib/epoch-drain.js'
import { registryFixture, defineTool } from './fixtures/rc1-tools.mjs'
import { meterMessage, meterTextFor } from '../lib/step-meter.js'
import { createRequestMaintenance, projectionDropIds, registerRuntimeContextRequestPruning } from '../lib/request-maintenance.js'
import { requestProjectionRecord, sourceUnits } from '../lib/receipt-contract.js'

test('frozen v3 mixed tool and assistant fold reconstructs exactly', async () => {
  // Captured from baseline sample().run({ op: fold, refs: [7, 9] }) and build().
  const f = sample()
  f.events.push(
    { seq: 11, type: 'plugin:aios-dsh-context/working-history', ignorable: true, data: {
      version: 3, owner: 'history-edit', input: { op: 'fold', refs: [7, 9] }, proof: [
        { ref: 7, id: 'result', callId: 'outer-read', sha256: 'd0e85f436c4ac71dde53e704ab73682a505b7bb458986044dcf34b7fa2fe228a' },
        { ref: 9, id: 'reply', role: 'assistant', sha256: 'f24595b1b4a272e0a8096ae658514ce5043cdad0774de0e4cb91271e80668cbd' },
      ], checksum: '4a666356fb9ffd48d4821d097b6ff3b7b06066e3c3b12bfbb0dcfcb8547ef9af',
    } },
    { seq: 12, type: 'step/start', data: { turn: 2, step: 13 } },
    { seq: 13, type: 'plugin:session-inspector/runtime-context-request', ignorable: true, data: {
      version: 4, turn: 2, step: 13, attempt: 0, omittedMessageIds: [], workingReceipts: [
        { id: 'result', text: '[AIOS folded #7 · op:read]' },
        { id: 'reply', ref: 9, owner: 'history-edit', text: '[AIOS folded #9 · op:read]' },
      ],
    } })
  const submitted = structuredClone(f.before)
  submitted[2].content = text('[AIOS folded #7 · op:read]')
  submitted[3].content = text('[AIOS folded #9 · op:read]')
  const seq = 13
  assert.deepEqual(reconstructProjectedRequest(f.events, seq).messages, submitted)
  f.events[seq].data.workingReceipts[0].text = 'tampered'
  assert.throws(() => reconstructProjectedRequest(f.events, seq))
})

test('v4 tool decisions cannot be downgraded to bare id/text or retargeted', async () => {
  const f = sample()
  f.run({ op: 'fold', refs: [f.result, f.reply] })
  await f.build()
  const entries = f.events.at(-1).data.workingReceipts
  const { id, text } = entries[0]
  entries[0] = { id, text }
  assert.throws(() => reconstructProjectedRequest(f.events, f.events.length - 1))
})

test('parallel Responses calls, failed results and public text edit independently without leaking hidden blocks', async () => {
  const f = fixture()
  f.user('user', 'live instruction')
  const { result, callRef } = f.receipt()
  const parent = f.events[callRef].data.message
  parent.content.unshift({ type: 'reasoning', text: 'secret-sentinel' }, ...text('public progress'))
  parent.content.push({ type: 'tool-call', id: 'other', name: 'aios_context_history', arguments: '{}' })
  parent.source.replayState = {
    response: { kind: 'pi-ai', version: 2, api: 'openai-responses', ...config, stopReason: 'toolUse' },
    blocks: [
      { type: 'reasoning', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_1', encrypted_content: 'hidden' }) },
      { type: 'text', textSignature: JSON.stringify({ v: 1, id: 'msg_1', phase: 'commentary' }) },
      { type: 'tool-call' }, { type: 'tool-call', namespace: 'tools' },
    ],
  }
  const first = f.events[result].data.message
  first.isError = true
  first.content = text('failed')
  assert.throws(() => f.run({ op: 'remove', refs: [callRef] }), /pending/)
  const ref = f.events.length
  f.events.push({ seq: ref, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 2, message: {
    id: 'other-result', role: 'tool', isError: false, toolCallId: 'other', content: text('ok'),
  } } })
  f.session.surface.nodes.push(ref)
  const original = structuredClone(f.session.deriveMessages())
  assert.equal(f.run({ op: 'read', refs: [callRef] }).text, 'public progress')
  assert.deepEqual(f.run({ op: 'search', text: 'secret-sentinel' }).hits, [])
  f.run({ op: 'remove', refs: [result] })
  const messages = await f.build()
  assert.deepEqual(reconstructProjectedRequest(f.events, f.events.length - 1).messages, messages)
  assert.deepEqual(messages.map(m => m.id), ['user', 'call', 'other-result'])
  assert.deepEqual(messages[1].content, parent.content.toSpliced(2, 1))
  assert.deepEqual(messages[1].source.replayState.blocks, parent.source.replayState.blocks.toSpliced(2, 1))
  f.run({ op: 'remove', refs: [callRef] })
  const next = await f.build()
  assert.deepEqual(next[1].content.map(b => b.type), ['reasoning', 'tool-call'])
  assert.equal(next[1].content[1].id, next[2].toolCallId)
  f.run({ op: 'remove', refs: [ref] })
  assert.deepEqual(await f.build(), [original[0]])
  const cold = f.reopen()
  cold.run({ op: 'restore', refs: [result, callRef, ref] })
  assert.deepEqual(await cold.build(), original)
})

test('fold and combined summary after archived restore project once, survive audit and do not resurrect hidden data', async () => {
  const f = fixture()
  const old = f.assistant('archive', [{ type: 'reasoning', text: 'never public' }, ...text('old data '.repeat(50))])
  const seq = f.events.length
  f.events.push({ seq, type: 'compaction/summary', data: { compactionId: 'c', shadowedSeqs: [old] } })
  const checkpoint = f.user('checkpoint', 'handoff', 'compact-checkpoint')
  const event = f.events[checkpoint]
  event.data.source.compactionId = 'c'
  event.sourceEventSeqs = [seq, old]
  event.surfaceOp = { op: 'replace', startSeq: old, endSeq: old }
  f.session.surface.nodes.shift()
  f.user('human', 'current task')
  const second = f.assistant('other', text('other data '.repeat(20)))
  f.run({ op: 'restore', refs: [old] })
  assert.match(JSON.stringify(await f.build()), /old data/)
  f.run({ op: 'fold', refs: [old] })
  const folded = await f.build()
  assert.match(JSON.stringify(folded), /AIOS folded/)
  assert.doesNotMatch(JSON.stringify(folded), /old data|never public/)
  assert.equal(f.run({ op: 'status' }).items[0].applied, true)
  f.run({ op: 'summarize', refs: [old, second], summary: 'joint summary' })
  const combined = await f.build()
  assert.equal(JSON.stringify(combined).split('joint summary').length, 2)
  assert.doesNotMatch(JSON.stringify(combined), /old data|never public|other data/)
  assert.deepEqual(reconstructProjectedRequest(f.events, f.events.length - 1).messages, combined)
  f.run({ op: 'restore', refs: [second] })
  f.run({ op: 'fold', refs: [old] })
  assert.deepEqual(committedMessages(f.agent), folded)
  f.assistant('pending-editor', [{ type: 'tool-call', id: 'pending', name: 'aios_context_history', arguments: '{}' }])
  const status = f.run({ op: 'status' }).items.find(item => item.ref === old)
  assert.equal(status.visible, true)
  assert.equal(status.applied, true)
})

test('overflow after a concurrent history change rebuilds before attempting compaction', async () => {
  const f = sample()
  const controller = createRequestMaintenance(f.agent, { turn: 2, step: 1 }, new AbortController().signal, undefined, {
    scopedCompaction: () => ({ compactBeforeRequest() {}, compactIfNeeded: () => assert.fail() }),
    isOverflow: () => true, freezeMessage: Object.freeze, markRequest: req => req, headersEqual: () => true,
  })
  const build = () => controller.build(undefined, () => ({ header: { config }, contextWindow: 272000 }))
  const first = await build()
  f.run({ op: 'remove', refs: [f.result] })
  assert.equal(await controller.recoverOverflow({}, first), true)
  assert.deepEqual((await build()).messages.map(m => m.id), ['archive', 'reply', 'latest'])
})

test('complete runtime updates replace stale snapshots across routes and retries without changing originals', async () => {
  const f = fixture()
  f.user('human', 'keep task')
  const snapshot = (id, names, form = 'snapshot') => {
    const ref = f.user(id, id, 'runtime-context')
    Object.assign(f.events[ref].data.source, { form, sections: names.map(name => ({ name, text: id })) })
    return ref
  }
  const prior = snapshot('prior', ['cwd'])
  snapshot('other', ['cwd', 'permissions'])
  const meter = f.user('old-meter', 'step 1', 'aios-meter')
  const mark = { form: 'notice', version: 1, summary: 'step meter' }
  Object.assign(f.events[meter].data.source, mark)
  const build = async (attempt, provider = config.provider) => {
    const controller = createRequestMaintenance(f.agent, { turn: 2, step: 1 }, new AbortController().signal, undefined, {
      scopedCompaction: () => undefined, freezeMessage: Object.freeze, markRequest: req => req, headersEqual: () => true,
    })
    const prepare = () => ({ header: { config: { ...config, provider } }, contextWindow: 272000 })
    const request = await controller.build({}, prepare)
    controller.submitted(request, { turn: 2, step: 1, attempt })
    const retry = await controller.build({}, prepare)
    assert.strictEqual(retry.messages, request.messages)
    controller.accepted(request)
    return request.messages
  }
  f.events.push({ seq: f.session.seq, type: 'step/start', data: { turn: 2, step: 1 } })
  const initial = await build(0)
  assert.deepEqual(initial.map(m => m.id), ['human', 'other', 'old-meter'])
  const delta = snapshot('delta', ['cwd'], 'delta')
  const partial = await build(1)
  assert.ok(!partial.includes(f.events[prior].data))
  assert.ok(partial.includes(f.events[delta].data))
  snapshot('new', ['cwd'])
  const recent = f.user('new-meter', 'step 2', 'aios-meter')
  Object.assign(f.events[recent].data.source, mark)
  const updated = await build(2, 'route-b')
  assert.deepEqual(updated.map(m => m.id), ['human', 'other', 'old-meter', 'delta', 'new', 'new-meter'])
  assert.ok(updated.includes(f.events[delta].data))
  assert.deepEqual(reconstructProjectedRequest(f.events, f.session.seq - 1).messages, updated)
  assert.deepEqual(committedMessages(f.reopen().agent), updated)
  assert.deepEqual(await build(3), updated)
  assert.equal(f.session.deriveMessages().length, 7)
  f.assistant('opaque', text('answer'), { kind: 'model', ...config, replayState: { signature: 'x' } })
  const cold = f.reopen()
  assert.deepEqual(committedMessages(cold.agent).slice(0, -1), updated)
})

function appendMeter(f, id, turn, step, reminder) {
  const observation = { turn, step, contextWindow: 1000000, usage: { totalTokens: 410000 + step } }
  // Older sessions can contain standalone numeric notices between reviews.
  const notice = reminder ? meterMessage(observation, m => m, reminder) : {
    source: { kind: 'aios-meter', form: 'notice', summary: 'step meter', version: 1 },
    content: text(meterTextFor(observation)),
  }
  const ref = f.user(id, notice.content[0].text, notice.source.kind)
  f.events[ref].data.source = notice.source
}

test('ordinary readings and review reminders append across steps, turns and reopen', async () => {
  let f = fixture(), previous = []
  for (const turn of [1, 2]) {
    f.user('task-' + turn, 'current instruction')
    for (const step of [1, 21, 41, 61, 81]) {
      const id = turn + '-' + step
      appendMeter(f, 'meter-' + id, turn, step, step === 21 || step === 41 ? 'review context' : undefined)
      const location = { turn, step: step + 1 }
      const messages = await f.build(location)
      assert.deepEqual(messages.slice(0, previous.length), previous)
      assert.deepEqual(messages, f.session.deriveMessages())
      assert.equal(f.events.at(-1).type, 'step/start', 'append-only readings need no projection record')
      previous = structuredClone(messages)
      f.assistant('answer-' + id, text('progress'), undefined, location)
    }
    f = f.reopen()
    assert.deepEqual(committedMessages(f.agent), f.session.deriveMessages())
  }
})

test('an explicit trim retires old readings, protects a review, and survives another append', async () => {
  const f = fixture()
  f.user('task', 'keep')
  await f.build({ turn: 1, step: 1 })
  appendMeter(f, 'first', 1, 1)
  appendMeter(f, 'review', 1, 21, 'review context')
  appendMeter(f, 'latest', 1, 41)
  const messages = await f.build({ turn: 1, step: 42 })
  assert.deepEqual(messages, f.session.deriveMessages())
  const owner = registryFixture()
  registerSelfTrimTool(owner.ctx, defineTool, {
    enabled: true, projectEpoch, drainMetadata, omitSafe: projectionDropIds, committedMessages,
    appendPluginRecord: (session, type, data) => f.events.push({ seq: session.seq, type, data, ignorable: true }),
  })
  owner.refresh(f.agent)
  const trim = owner.tools.get(selfTrimTool, f.agent)
  assert.match(await trim.execute({}, { agent: f.agent, signal: new AbortController().signal }), /^Cleaned 1 /)
  const cold = f.reopen()
  appendMeter(cold, 'next', 2, 1, 'review again')
  const request = await cold.build({ turn: 2, step: 2 })
  assert.deepEqual(request.map(m => m.id), ['task', 'review', 'latest', 'next'])
  assert.deepEqual(reconstructProjectedRequest(cold.events, cold.session.seq - 1).messages, request)
  assert.deepEqual(committedMessages(cold.reopen().agent), request)
})

test('legacy omissions remain hidden after a later reading and a cold replay', async () => {
  const f = fixture()
  f.user('task', 'keep')
  appendMeter(f, 'first', 1, 1)
  appendMeter(f, 'review', 1, 21, 'review context')
  appendMeter(f, 'latest', 1, 41, 'review context')
  f.events.push({ seq: f.session.seq, type: 'step/start', data: { turn: 1, step: 42 } })
  f.events.push({ seq: f.session.seq, type: requestProjectionRecord, ignorable: true, data: {
    version: 1, turn: 1, step: 42, attempt: 0, omittedMessageIds: ['first', 'review'],
  } })
  const original = reconstructProjectedRequest(f.events, f.session.seq - 1).messages
  const cold = f.reopen()
  assert.deepEqual(committedMessages(cold.agent), original)
  appendMeter(cold, 'next', 2, 1)
  const request = await cold.build()
  assert.deepEqual(request.map(m => m.id), ['task', 'latest', 'next'])
  assert.deepEqual(reconstructProjectedRequest(cold.events, cold.session.seq - 1).messages, request)
  assert.deepEqual(committedMessages(cold.reopen().agent), request)
})

test('no replacement leaves the request untouched, and new edits never cross opaque replay', async () => {
  const f = fixture()
  f.user('task', 'keep')
  const before = f.user('before', 'step 1', 'aios-meter')
  f.assistant('opaque', text('answer'), { kind: 'model', ...config, replayState: { signature: 'x' } })
  f.user('new', 'step 2', 'aios-meter')
  const original = f.session.deriveMessages()
  const projected = await f.build()
  assert.deepEqual(projected, original)
  assert.strictEqual(projected[1], f.events[before].data)
  assert.equal(f.events.at(-1).type, 'step/start')
})

test('a replacement prevents 100 low-pressure repeats without evicting active state or changing the archived parent', async () => {
  const parent = fixture()
  parent.user('task', 'keep this requirement')
  const old = parent.user('prior-state', 'former-state '.repeat(200), 'runtime-context')
  parent.events[old].data.source = { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'cwd', text: 'former-state' }] }
  parent.user('prior-meter', 'step 0', 'aios-meter')
  const original = structuredClone(parent.session.deriveMessages())
  const f = parent.reopen()
  f.session.header.id = 'child'
  f.session.inheritedEventCount = f.session.seq
  f.user('current', 'current task')
  const ref = f.user('state', 'new state', 'runtime-context')
  f.events[ref].data.source = { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'cwd', text: 'new state' }] }
  f.user('meter', 'step 1', 'aios-meter')
  let previous = []
  for (let turn = 1; turn <= 100; turn++) {
    f.assistant('a' + turn, text('finished ' + turn))
    f.user('u' + turn, 'continue ' + turn)
    const messages = await f.build()
    assert.deepEqual(messages.slice(0, previous.length), previous)
    assert.deepEqual(messages.slice(0, 5).map(m => m.id), ['task', 'prior-meter', 'current', 'state', 'meter'])
    assert.equal(messages.length, 5 + 2 * turn)
    if (turn === 10 || turn === 100) assert.deepEqual(reconstructProjectedRequest(f.events, f.session.seq - 1).messages, messages)
    previous = messages
  }
  assert.deepEqual(parent.session.deriveMessages(), original)
  assert.deepEqual(f.session.deriveMessages().slice(0, original.length), original)
})

test('low-pressure background cleanup crosses an existing fold only for an exact repeated read', async () => {
  const f = fixture()
  f.user('request', 'keep the task')
  const first = f.receipt()
  const body = 'sample data '.repeat(1000)
  f.events[first.result].data.message.content = text(body)
  function additionalRead(id, value) {
    const { callRef, result } = f.receipt()
    const call = f.events[callRef].data.message
    call.id = 'call-' + id
    call.content[0].id = id
    f.events[callRef + 1].data.callId = id
    for (const offset of [2, 3]) Object.assign(f.events[callRef + offset].data, { rootCallId: id, parentCallId: id, subCallId: 'child-' + id })
    const message = f.events[result].data.message
    Object.assign(message, { id: 'result-' + id, toolCallId: id, content: text(value) })
    return message
  }
  const unrelated = additionalRead('unrelated', 'different data '.repeat(400))
  const newer = additionalRead('newer', body)
  const floor = additionalRead('later', 'prior fold original')
  const { session, events } = f
  const append = (type, data, ignorable = false) => events.push({ type, data, seq: events.length, ignorable })
  append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  append(requestProjectionRecord, { version: 3, turn: 1, step: 40, attempt: 0, omittedMessageIds: [],
    drainEpoch: { turn: 1, step: 40, number: 1 }, foldedMessages: [{ id: floor.id, text: 'prior fold' }] }, true)
  const agent = { session, frozenMessages: new WeakSet() }, saved = []
  registerRuntimeContextRequestPruning(agent, () => true, audit => append(requestProjectionRecord, audit, true), {
    canRecover: () => true, saveSource(item) {
      saved.push(item.text)
      return { sourceId: 99, first: 1, last: sourceUnits(item.text, item.unit, false).length, unit: item.unit }
    },
  })
  const host = { scopedCompaction: () => undefined, freezeMessage: Object.freeze, markRequest: request => request }
  for (let turn = 2; turn <= 101; turn++) {
    const position = { turn, step: 1 }
    append('step/start', position)
    const controller = createRequestMaintenance(agent, position, new AbortController().signal, undefined, host)
    const request = await controller.build({}, () => ({ header: { config }, contextWindow: 272000 }))
    controller.submitted(request, { ...position, attempt: 0 })
    const byId = new Map(request.messages.map(m => [m.id, m]))
    assert.deepEqual(byId.get(unrelated.id), unrelated)
    assert.deepEqual(byId.get(newer.id), newer)
    assert.equal(byId.get(floor.id).content[0].text, 'prior fold')
    assert.match(byId.get('result').content[0].text, /aios_read_tool_output/)
    assert.deepEqual(saved, [body])
    if (turn === 2 || turn === 101) assert.deepEqual(reconstructProjectedRequest(events, session.seq - 1).messages, request.messages)
    append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  assert.equal(events[first.result].data.message.content[0].text, body)
  // The automatic fold is already committed. Explicit edits still select the original.
  const cold = f.reopen(), refs = [first.result]
  assert.match(cold.run({ op: 'read', refs }).text, /^sample data/)
  cold.run({ op: 'remove', refs })
  const removed = committedMessages(cold.agent)
  assert.ok(!removed.some(m => m.id === 'result' || m.id === 'call'))
  assert.ok(removed.some(m => m.id === newer.id))
  cold.run({ op: 'restore', refs })
  assert.equal(committedMessages(cold.reopen().agent).find(m => m.id === 'result').content[0].text, body)
})
