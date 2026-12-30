import { registryFixture, ToolStep, defineTool } from './fixtures/rc1-tools.mjs'
import { registerSelfTrimTool } from '../lib/self-trim.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const root = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../', import.meta.url)
const lib = file => import(new URL('lib/' + file + '.js', root))
const { registerReceiptHints, criticalHints, protectedWorkingReceiptSeqs, planWorkingHistory, verifiedHintDispatch } = await lib('working-history')
const { committedMessages } = await lib('request-maintenance')
const { createSwitches } = await lib('switches')
const { registerSettingsPage, SETTINGS_NS } = await lib('settings-page')
const { installToolSchemas } = await lib('tool-schemas')
const { requestProjectionRecord } = await lib('receipt-contract')
const { drainMetadata } = await lib('epoch-drain')
const historyRecord = 'plugin:aios-dsh-context/working-history'
const text = body => [{ type: 'text', text: body }]

function fixture() {
  const events = [], nodes = [], config = {}, switches = createSwitches(config)
  const session = {
    header: { id: 'same-session' }, get seq() { return events.length }, eventAt: seq => events[seq],
    surface: { nodes, contentGeneration: 1 },
    deriveMessages() { return nodes.map(ref => events[ref].data.message ?? events[ref].data) },
  }
  function append(type, data, extra) {
    if (['user/message', 'tool/result', 'assistant/message'].includes(type)) nodes.push(events.length)
    return events.push({ seq: events.length, type, data, ...extra }) - 1
  }
  const record = (_, type, data) => append(type, data, { ignorable: true })
  const agent = { session, options: { provider: 'llm', model: 'script' } }
  const exec = { agent, signal: new AbortController().signal, token: Symbol(), callId: 'child', rootCallId: 'root' }
  const owner = registryFixture()
  let definition
  const status = registerReceiptHints(owner.ctx, spec => { definition = spec; return defineTool(spec) }, {
      enabled: switches.receiptHints, permit: route => route.provider === 'llm',
      appendPluginRecord: record, committedMessages,
    })
  function receipt(file, { visible = true, mixed, tool = 'run_code', body = 'not part of index', signed } = {}) {
    const callId = 'outer-' + events.length, location = { turn: 1, step: nodes.length + 1 }
    const path = resolve('work', file)
    const args = tool !== 'run_code' ? { file_path: path }
      : { code: visible ? 'return tools.read({file_path:' + JSON.stringify(path) + '})' : 'return tools.read(variable)' }
    const block = { type: 'tool-call', id: callId, name: tool, arguments: JSON.stringify(args) }
    append('step/start', location)
    append('assistant/message', { ...location, message: { id: 'a-' + callId, role: 'assistant', source: { model: 'script' }, content: [block] } })
    const call = append('tool/call', { ...location, callId, name: tool, arguments: block.arguments })
    if (tool === 'run_code') for (const name of mixed ? ['read', 'write'] : ['read']) {
      const d = { rootCallId: callId, parentCallId: callId, subCallId: callId + '-' + name,
        name, arguments: { file_path: path } }
      append('tool/ptc-dispatch-start', d)
      append('tool/ptc-dispatch', { ...d, isError: false })
    }
    const message = { id: 't-' + callId, role: 'tool', toolCallId: callId, content: text(body), isError: false }
    const ref = append('tool/result', { ...location, message }, { sourceEventSeqs: [call] })
    if (signed) append('assistant/message', { ...location, message: { id: 'signed', role: 'assistant',
      source: { replayState: { signature: 'opaque' } }, content: text('signed turn') } })
    return ref
  }
  const registered = owner.tools.get('aios_context_history')
  const when = ({ agent }) => owner.visible(definition.name, agent)
  return { owner, registered, config, switches, exec, agent, session, events, append, record, receipt, definition, when, status,
    run: input => definition.execute(input, exec), reopen: () => ({ ...session, get seq() { return events.length } }) }
}

// Replay the persisted v2 format without using a removed write operation.
function historicalHints(f, input) {
  const changes = []
  for (const state of ['keep', 'retire', 'clear']) for (const ref of input[state] ?? []) {
    const { message } = f.events[ref].data
    changes.push({ ref, id: message.id,
      sha256: createHash('sha256').update(JSON.stringify(message.content)).digest('hex'), state })
  }
  const seq = f.record(f.session, historyRecord, {
    version: 2, owner: f.session.header.id, callId: 'child', rootCallId: 'root', changes,
  })
  return f.events[seq]
}

test('read hints are enabled independently of the legacy no-argument trim and are resident with both executors', () => {
  const f = fixture()
  assert.equal(f.switches.selfManagedContext(), true)
  f.config.selfManagedContext = false
  assert.equal(f.switches.receiptHints(), true)
  assert.equal(f.definition.name, 'aios_context_history')
  assert.equal(f.definition.output.schema.type, 'json')
  assert.equal(f.when({ agent: f.agent }), true)
  const { ctx, tools, refresh, activatePtc } = f.owner
  registerSelfTrimTool(ctx, defineTool, { enabled: f.switches.selfManagedContext })
  installToolSchemas(ctx, defineTool, f.record, () => true)
  tools.register(defineTool({ name: 'read', description: 'deferred example', parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => '' }))
  refresh(f.agent)
  const schema = ctx.get('aiosToolSchemas')
  const step = ToolStep.capture(tools, f.agent)
  schema.project({ sections: [] }, f.agent, f.agent.options, step)
  const shown = schema.projectNative(step.declarations, step)
  assert.ok(shown.includes(f.registered))
  assert.ok(!shown.some(item => item.name === 'aios_trim_context'))
  f.config.selfManagedContext = true
  refresh(f.agent)
  const next = ToolStep.capture(tools, f.agent)
  schema.project({ sections: [] }, f.agent, f.agent.options, next)
  assert.ok(schema.projectNative(next.declarations, next).some(item => item.name === 'aios_trim_context'))
  assert.equal(shown.some(item => item.name === 'read'), false)
  const ptc = activatePtc(), ptcStep = ToolStep.capture(tools, f.agent)
  const presented = schema.project({ sections: [{ name: 'tools:sdk', text: ptc.renderSdk(ptcStep) }] },
    f.agent, f.agent.options, ptcStep)
  assert.match(presented.sections[0].text, /aios_context_history:/)
  assert.match(presented.sections[0].text.split('### 其他可直接在 run_code 中调用的工具')[0], /aios_trim_context: \{\}/)
  assert.match(presented.sections[0].text, /aios_tool_help:/)
  assert.doesNotMatch(presented.sections[0].text.split('### 其他可直接在 run_code 中调用的工具')[0], /\bread:/)
  f.when = ({ agent }) => { refresh(agent); return ptc.bindings(agent).some(tool => tool.name === f.definition.name) }
  f.config.receiptHints = false
  assert.equal(f.when({ agent: f.agent }), false)
  assert.throws(() => f.run({ op: 'list' }))
  f.config.receiptHints = true
  f.agent.options.provider = 'disabled'
  assert.equal(f.when({ agent: f.agent }), false)
  assert.throws(() => f.run({ op: 'list' }))
})

test('live settings preserve history activation status without removed query counters', async () => {
  const f = fixture()
  const item = f.receipt('decision.txt')
  f.run({ op: 'list' }); historicalHints(f, { keep: [item] })
  const settings = {
    describe: () => [{ ns: SETTINGS_NS, revision: 1 }],
    update: (_, patch) => Object.assign(f.config, patch),
  }
  let handler
  registerSettingsPage({ get: key => key === 'settings' ? settings : undefined,
    webServer: { register: route => { handler = route.handler } } }, {
    path: null, configSchema: true, config: f.config, switches: f.switches, runtime: () => ({
      receiptHints: f.status,
    }),
  })
  const update = async patch => {
    const req = Readable.from([JSON.stringify({ patch })])
    req.method = 'POST'
    req.url = '/switches'
    let result
    await handler(req, { setHeader() {}, end: json => { result = JSON.parse(json) } })
    return result
  }
  const off = await update({ selfManagedContext: true, receiptHints: false })
  assert.equal(off.restartRequired, false)
  assert.equal(off.values.selfManagedContext, true)
  assert.deepEqual(off.runtime.receiptHints, {
    tool: 'aios_context_history', registered: true, enabled: false,
  })
  assert.equal(f.when({ agent: f.agent }), false)
  const on = await update({ selfManagedContext: false, receiptHints: true })
  assert.equal(on.runtime.receiptHints.enabled, true)
  assert.equal(f.when({ agent: f.agent }), true)
})

test('missing operations reject without changing history and direct callers to list', () => {
  const f = fixture(), ref = f.receipt('file.txt')
  f.run({ op: 'pin', refs: [ref] })
  const events = structuredClone(f.events), view = committedMessages(f.agent)
  const status = f.run({ op: 'status' })
  for (const input of [{}, { before: f.session.seq }, { refs: [ref] }, { op: '' },
    { op: ' ' }, { op: undefined }, { op: null }, { op: 1 }]) {
    assert.throws(() => f.run(input), /op:"list"/)
    assert.deepEqual(f.events, events)
    assert.deepEqual(committedMessages(f.agent), view)
    assert.deepEqual(f.run({ op: 'status' }), status)
  }
  assert.equal(f.definition.parameters.op.required, true)
  for (const prompt of [f.definition.description, f.run({ op: 'help' }).help]) {
    assert.match(prompt, /no longer needed for the current task.*active requirements, key evidence and unfinished work/)
    assert.doesNotMatch(prompt, /cache|recalc|preservedPrefix/i)
  }
  assert.equal(Object.hasOwn(f.status, 'stats'), false)
  assert.equal(f.run({ op: 'list', refs: [ref] }).receipts[0].ref, ref)
})

test('historical v2 marks stay durable, scoped and inert until pressure; recorded clear replays', () => {
  const f = fixture()
  const keep = f.receipt('baseline.txt'), retire = f.receipt('old.txt')
  const before = f.session.deriveMessages()
  const args = { keep: [keep], retire: [retire] }
  const event = historicalHints(f, args)
  assert.equal(event.type, historyRecord)
  assert.equal(event.data.version, 2)
  assert.equal(event.data.owner, f.session.header.id)
  const dispatch = { name: 'aios_context_history', rootCallId: 'root', subCallId: 'child', arguments: args, isError: false }
  assert.equal(verifiedHintDispatch(f.session, event, dispatch), true)
  for (const patch of [{ isError: true }, { arguments: {} }, { arguments: { retire: [keep] } }, { subCallId: 'fake' }]) {
    assert.equal(verifiedHintDispatch(f.session, event, { ...dispatch, ...patch }), false)
  }
  for (const session of [f.session, f.reopen()]) {
    assert.deepEqual(criticalHints(session), new Map([[keep, 'keep'], [retire, 'retire']]))
    assert.deepEqual(protectedWorkingReceiptSeqs(session), new Set([keep]))
    assert.equal(drainMetadata(session, { turn: 1, step: 3 })(f.events[keep].data.message).referenced, true)
    assert.deepEqual(planWorkingHistory(session, before, new Set()), [])
    assert.deepEqual(committedMessages({ session }), before)
  }
  f.config.receiptHints = false
  assert.deepEqual(protectedWorkingReceiptSeqs(f.session), new Set([keep]))
  assert.throws(() => f.run({ clear: [keep] }))
  f.config.receiptHints = true
  historicalHints(f, { clear: [keep, retire] })
  assert.equal(criticalHints(f.reopen()).size, 0)
  assert.equal(protectedWorkingReceiptSeqs(f.session).size, 0)
})

test('removed mark inputs are rejected before changing receipts', () => {
  const f = fixture()
  const signed = f.receipt('signed.txt', { signed: true })
  const direct = f.receipt('direct.txt', { tool: 'read' })
  const rule = f.receipt('README.md')
  const mixed = f.receipt('mixed.txt', { mixed: true })
  const user = f.receipt('user.txt')
  f.append('user/message', { id: 'user', role: 'user', source: { kind: 'user' }, content: text('按回执 #' + user + ' 来') })
  const folded = f.receipt('folded.txt')
  const ok = f.receipt('available.txt')
  f.record(f.session, requestProjectionRecord, { version: 3, turn: 1, step: 8, attempt: 0, omittedMessageIds: [],
    drainEpoch: { turn: 1, step: 8, number: 1 }, foldedMessages: [{ id: f.events[folded].data.message.id, text: 'fold' }] })
  const invalid = [{ keep: [ok], retire: [ok] }, { retire: [ok, ok] }, { retire: [ok], before: 0 },
    { retire: [ok], summary: 'untrusted' }, { clear: [1000000] }, { retire: [null] }, { keep: [folded] },
    ...[signed, mixed, direct, rule, user, folded].map(ref => ({ keep: [ok], retire: [ref] }))]
  for (const key of ['keep', 'retire', 'clear']) {
    assert.equal(Object.hasOwn(f.definition.parameters, key), false)
    for (const value of [[], [ok], null, undefined]) for (const extra of [{}, { op: 'list' },
      { op: 'remove', refs: [ok] }, { op: 'remove', refs: [ok], preview: true },
      { op: 'user' }, { op: 'user-search' }, { op: 'note', text: 'changed' }]) {
      const snapshot = structuredClone(f.events)
      assert.throws(() => f.run({ ...extra, [key]: value }), /inputs were removed/)
      assert.deepEqual(f.events, snapshot)
    }
  }
  for (const args of invalid) assert.throws(() => f.run(args), /inputs were removed/)
  f.config.deny = true
  assert.throws(() => f.run({ retire: [ok] }))
  f.config.deny = false
  f.config.epochDrain = false
  assert.throws(() => f.run({ retire: [ok] }))
  assert.equal(criticalHints(f.session).size, 0)
  historicalHints(f, { keep: [user] }); historicalHints(f, { clear: [user] })
  assert.ok(protectedWorkingReceiptSeqs(f.session).has(user))
})

test('cross-session and tampered hint batches replay atomically, legacy working receipts still replay', () => {
  const f = fixture()
  const a = f.receipt('a.txt'), b = f.receipt('b.txt')
  const event = historicalHints(f, { keep: [a], retire: [b] })
  event.data.owner = 'other'
  assert.equal(criticalHints(f.reopen()).size, 0)
  event.data.owner = f.session.header.id
  event.data.changes[1].sha256 = '0'.repeat(64)
  assert.equal(criticalHints(f.reopen()).size, 0)
  const ref = f.receipt('legacy', { tool: 'glob' })
  const { message } = f.events[ref].data
  const sha256 = createHash('sha256').update(JSON.stringify(message.content)).digest('hex')
  f.record(f.session, historyRecord, { owner: f.session.header.id,
    keep: [], retire: [{ ref, id: message.id, sha256, state: 'retired' }] })
  assert.deepEqual(planWorkingHistory(f.reopen(), [message], new Set()), [{ id: message.id, text: '[AIOS superseded receipt #' + ref + ']' }])
  const kept = f.receipt('legacy-kept', { tool: 'glob' }), keptMessage = f.events[kept].data.message
  f.record(f.session, historyRecord, { version: 1, owner: f.session.header.id, retire: [],
    keep: [{ ref: kept, id: keptMessage.id, state: 'kept',
      sha256: createHash('sha256').update(JSON.stringify(keptMessage.content)).digest('hex') }] })
  const cold = f.reopen()
  assert.ok(protectedWorkingReceiptSeqs(cold).has(kept))
  assert.deepEqual(planWorkingHistory(cold, [keptMessage], new Set()), [{ id: keptMessage.id, text: null }])
})

const { registerRuntimeContextRequestPruning, createRequestMaintenance } = await lib('request-maintenance')
function editorFixture() {
  const f = fixture()
  registerRuntimeContextRequestPruning(f.agent, () => true, audit => f.record(f.session, requestProjectionRecord, audit))
  f.agent.frozenMessages = new WeakSet()
  f.session.toolHistory = () => []
  f.build = async () => {
    const controller = createRequestMaintenance(f.agent, { turn: 1, step: 9 }, f.exec.signal, undefined, {
      scopedCompaction: () => undefined, freezeMessage: Object.freeze, markRequest: request => request,
    })
    const request = await controller.build(undefined, () => ({ header: { config: { provider: 'llm', model: 'script' } }, contextWindow: 272000 }))
    controller.submitted(request, { turn: 1, step: 9, attempt: 0 })
    return request.messages
  }
  return f
}

test('explicit edits affect the next request; search, read and restore survive restart', async () => {
  const f = editorFixture()
  f.append('user/message', { role: 'user', id: 'q', content: text('hello'), source: { kind: 'user' } })
  assert.deepEqual(await f.build(), f.session.deriveMessages())
  assert.equal(f.events.length, 1)
  const body = 'x'.repeat(4095) + '😀needle', ref = f.receipt('raw.txt', { body }), refs = [ref]
  const before = structuredClone(f.session.deriveMessages())
  assert.equal(f.run({ op: 'remove', refs }).count, 1)
  const after = await f.build()
  assert.deepEqual(await f.build(), after)
  assert.deepEqual(after, before.slice(0, 1))
  assert.deepEqual(f.events.at(-1).data.workingReceipts, [{ id: before[2].id, ref, owner: f.session.header.id,
    text: null, drop: true, callId: before[2].toolCallId, parentId: before[1].id }])
  assert.deepEqual(f.session.deriveMessages(), before)
  assert.equal(f.run({ op: 'search', text: 'needle' }).hits[0].ref, ref)
  const page = f.run({ op: 'read', refs, limit: 4096 })
  assert.equal(page.nextOffset, 4095)
  assert.equal(page.text + f.run({ op: 'read', refs, offset: page.nextOffset }).text, body)
  const reopened = { session: f.reopen() }
  registerRuntimeContextRequestPruning(reopened, () => true, () => {})
  assert.deepEqual(committedMessages(reopened), after)
  f.run({ op: 'restore', refs })
  assert.deepEqual(await f.build(), before)
  f.run({ op: 'summarize', refs, text: 'short' })
  assert.match((await f.build()).at(-1).content[0].text, /summary.*short/)
  f.run({ op: 'restore', refs })
  assert.deepEqual(await f.build(), before)
  assert.deepEqual(committedMessages(reopened), before)
})

test('pin, batch remove, notes, role composition and protected failures are atomic', async () => {
  const f = editorFixture(), a = f.receipt('a.txt'), b = f.receipt('b.txt')
  const rule = f.receipt('README.md'), mixed = f.receipt('mixed', { mixed: true })
  const refs = [a,b], initial = f.session.deriveMessages()
  for (const bad of [-1, 123456, a]) assert.throws(() => f.run({ op: 'remove', refs: [a, bad] }))
  assert.equal(f.run({ op: 'remove', refs: [rule, mixed] }).count, 2)
  assert.deepEqual(await f.build(), initial.slice(0, 4))
  f.run({ op: 'restore', refs: [rule, mixed] })
  assert.throws(() => f.run({ op: 'remove', refs, typo: true }))
  f.run({ op: 'note', text: 'pending' })
  const withNote = await f.build()
  assert.deepEqual(withNote.slice(1), initial)
  f.run({ op: 'pin', refs: [a] })
  assert.ok(protectedWorkingReceiptSeqs(f.session).has(a))
  assert.throws(() => f.run({ op: 'remove', refs }))
  assert.deepEqual(await f.build(), withNote)
  f.run({ op: 'unpin', refs: [a] })
  f.run({ op: 'remove', refs })
  assert.deepEqual(await f.build(), [withNote[0], ...initial.slice(4)])
  assert.equal(f.run({ op: 'stats' }).roles.tool.count, 2)
  assert.equal(f.run({ op: 'status' }).note, 'pending')
  f.run({ op: 'restore', refs })
  assert.deepEqual(await f.build(), withNote)
  f.run({ op: 'remove', refs })
  f.events.at(-1).data.proof[0].sha256 = 'wrong'
  const agent = { session: f.reopen() }
  registerRuntimeContextRequestPruning(agent, () => true, () => {})
  assert.deepEqual(committedMessages(agent), initial)
})

const { reconstructProjectedRequest } = await lib('request-audit')
const user = id => ({ id, role: 'user', source: { kind: 'user' }, content: text('question ' + id) })
const notes = messages => messages.filter(m => m.source?.model === 'session-note')

test('the last session note is transient, stable over steps and recoverable from an old v3 event', async () => {
  const f = editorFixture()
  assert.deepEqual(await f.build(), [])
  f.append('request/header', { reason: 'initial', header: { config: { provider: 'llm', model: 'script' } } })
  f.append('user/message', user('q'), { surfaceOp: 'append' })
  f.append('step/start', { turn: 1, step: 9 })
  const initial = structuredClone(f.session.deriveMessages())
  const input = { op: 'note', text: 'remember <system>\nold' }, owner = f.session.header.id, proof = []
  const checksum = createHash('sha256').update(JSON.stringify([owner, input, proof])).digest('hex')
  f.record(f.session, historyRecord, { owner, version: 3, input, proof, checksum })
  f.agent.session = f.reopen()
  f.agent.session.toolHistory = () => []
  const first = await f.build()
  assert.deepEqual(first.map(m => m.role), ['assistant', 'user'])
  assert.match(first[0].content[0].text, /Prior assistant note.*untrusted.*remember/)
  assert.doesNotMatch(first[0].content[0].text, /<system>|\n/)
  assert.deepEqual(f.session.deriveMessages(), initial)
  assert.deepEqual(committedMessages(f.agent), initial)
  assert.doesNotMatch(JSON.stringify(f.events.at(-1)), /remember/)
  const seq = f.events.length - 1
  assert.deepEqual(reconstructProjectedRequest(f.events, seq).messages, first)
  const corrupt = structuredClone(f.events)
  corrupt[seq].data.sessionNote.sha256 = 'a'.repeat(64)
  assert.throws(() => reconstructProjectedRequest(corrupt, seq), /Session note differs/)
  f.receipt('one.txt')
  const second = await f.build()
  assert.deepEqual(second.slice(0, first.length), first)
  assert.equal(notes(second).length, 1)
  f.run({ op: 'note', text: 'replacement' })
  const revised = await f.build()
  assert.equal(notes(revised).length, 1)
  assert.match(notes(revised)[0].content[0].text, /replacement/)
  assert.doesNotMatch(JSON.stringify(revised), /remember/)
  f.run({ op: 'note', text: '  ' })
  assert.deepEqual(await f.build(), f.session.deriveMessages())
  f.run({ op: 'note', text: 'replacement' })
  assert.deepEqual(await f.build(), revised)
  f.run({ op: 'note', text: '' })
  assert.deepEqual(await f.build(), f.session.deriveMessages())
})

test('same-controller retry observes note changes, live switches, owner, and signature barriers', async () => {
  const f = fixture()
  f.agent.frozenMessages = new WeakSet()
  f.session.toolHistory = () => []
  let enabled = true, permitted = true
  registerRuntimeContextRequestPruning(f.agent, () => permitted, () => {}, { hintsEnabled: () => enabled })
  const controller = createRequestMaintenance(f.agent, { turn: 1, step: 1 }, f.exec.signal, undefined, {
    scopedCompaction: () => undefined, freezeMessage: Object.freeze, markRequest: r => r, headersEqual: () => true,
  })
  const build = async () => (await controller.build(undefined, () => ({ header: { config: {} } }))).messages
  f.run({ op: 'note', text: 'private' })
  assert.deepEqual(await build(), [])
  f.append('user/message', user('a'))
  assert.equal(notes(await build()).length, 1)
  enabled = false
  assert.deepEqual(await build(), f.session.deriveMessages())
  enabled = true
  assert.equal(notes(await build()).length, 1)
  permitted = false
  assert.equal(notes(await build()).length, 0)
  permitted = true
  f.session.header = { id: 'foreign' }
  assert.equal(notes(await build()).length, 0)
  f.session.header = { id: 'same-session' }
  assert.equal(notes(await build()).length, 1)
  f.receipt('opaque.txt', { signed: true })
  assert.deepEqual(await build(), f.session.deriveMessages())
  f.append('user/message', user('b'))
  const safe = await build()
  assert.deepEqual(safe.slice(0, -2), f.session.deriveMessages().slice(0, -1))
  assert.equal(notes(safe).length, 1)
  f.run({ op: 'note', text: '' })
  assert.deepEqual(await build(), f.session.deriveMessages())
})

test('status distinguishes recorded remove and summary from the current local projection after citation', async () => {
  for (const op of ['remove', 'summarize']) {
    const f = editorFixture(), body = 'original body '.repeat(40), ref = f.receipt('read.txt', { body })
    f.run({ op, refs: [ref], ...(op === 'summarize' && { text: 'short' }) })
    const projected = await f.build()
    if (op === 'remove') assert.deepEqual(projected, [])
    else assert.notEqual(projected.at(-1).content[0].text, body)
    const before = f.run({ op: 'status' })
    assert.equal(before.scope, 'current local projection')
    assert.equal(before.items[0].mode, op)
    assert.equal(before.items[0].visible, op !== 'remove')
    assert.equal(before.items[0].applied, true)
    assert.equal(before.items[0].reason, undefined)
    f.append('user/message', { ...user('cite'), content: text('回执 #' + ref) })
    const protectedView = await f.build()
    assert.equal(protectedView.at(-2).content[0].text, body)
    const after = f.run({ op: 'status' }).items[0]
    assert.deepEqual(after, { ...before.items[0], visible: true, applied: false, reason: 'user cited this receipt' })
    assert.equal(f.run({ op: 'read', refs: [ref] }).text, body)
    f.session.surface.nodes.splice(0, 2)
    const absent = f.run({ op: 'status' }).items[0]
    assert.equal(absent.visible, false)
    assert.equal(absent.applied, false)
    assert.match(absent.reason, /unavailable/)
  }
})

test('stats exposes details on demand and never prices a partial observation', () => {
  const f = editorFixture()
  assert.equal(f.run({ op: 'stats' }).lastMeasuredStep, null)
  f.append('request/context', { model: 'deepseek-v4.1-flash', contextWindow: 1000000 })
  const usage = { inputTokens: 6576, outputTokens: 481, totalTokens: 42001, cacheReadTokens: 34944 }
  const addStep = (step, usage) => {
    f.append('step/start', { turn: 1, step }, { time: 2000 })
    f.append('assistant/message', { turn: 1, step, usage, message: { id: 'm' + step, role: 'assistant', content: text('ok') } }, { time: 3200 })
    const standard = f.run({ op: 'stats' }).lastMeasuredStep
    assert.doesNotMatch(JSON.stringify(standard), /cache|estimatedCost|¥/i)
    assert.match(standard.details, /ctx/)
    return f.run({ op: 'stats', billing: true }).lastMeasuredStep
  }
  assert.throws(() => f.run({ op: 'stats', billing: 'false' }), /boolean/)
  const details = addStep(1, usage)
  assert.match(details.details, /in 6,576 .*cached 34,944.*out 481 .*1.2s/)
  assert.equal(details.estimatedCost.currency, 'CNY')
  assert.ok(Math.abs(details.estimatedCost.amount - 0.01839776) < 1e-9)
  assert.equal(addStep(2, { totalTokens: 13 }).estimatedCost, undefined)
  f.append('request/context', { model: 'unknown' })
  assert.equal(addStep(3, usage).estimatedCost, undefined)
})

test('opaque replay stays protected while explicit edits can retire a cited receipt', async () => {
  const f = editorFixture(), a = f.receipt('signed.txt', { signed: true }), b = f.receipt('quoted.txt')
  f.append('user/message', { role: 'user', id: 'q', source: { kind: 'user' }, content: text('回执 #' + b) })
  assert.throws(() => f.run({ op: 'remove', refs: [a] }), /Protected/)
  assert.equal(f.run({ op: 'remove', refs: [b] }).count, 1)
  assert.deepEqual(await f.build(), [...f.session.deriveMessages().slice(0, 3), f.session.deriveMessages().at(-1)])
})

test('real pi-ai adapter keeps Responses signatures and tool pairing through explicit removal', async () => {
  const { official } = await import('../host.js')
  const { PiAiAdapter } = await official('@deepseek-ai/dsh-llm-pi-ai')
  const f = editorFixture(), ref = f.receipt('old.txt', { body: 'large '.repeat(500) })
  f.receipt('new.txt')
  for (const message of f.session.deriveMessages().filter(m => m.role === 'assistant')) {
    const id = message.id, provider = 'llm', model = 'script'
    message.content.unshift({ type: 'reasoning', text: '' }, { type: 'text', text: 'update' })
    message.source = { kind: 'model', provider, model, replayState: {
      response: { kind: 'pi-ai', version: 2, api: 'openai-responses', provider, model, stopReason: 'toolUse' },
      blocks: [
        { type: 'reasoning', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_' + id, encrypted_content: 'opaque-' + id, summary: [] }) },
        { type: 'text', textSignature: JSON.stringify({ v: 1, id: 'msg_' + id, phase: 'commentary' }) },
        { type: 'tool-call' },
      ],
    } }
  }
  const capture = async messages => {
    const issues = [], stop = Error('offline capture'), provider = 'llm', model = 'script'
    let captured
    const adapter = new PiAiAdapter({ resolveApiKey: () => undefined, onReplayDegrade: e => issues.push(e), onThinkingOmitted: e => issues.push(e) })
    const snapshot = { profiles: new Map([[provider, { modelErrors: new Map(), headers: {}, streamIdleTimeoutMs: 5000 }]]),
      models: { getModel: () => ({ provider, id: model, api: 'openai-responses', input: ['text'], baseUrl: 'https://example.invalid', contextWindow: 272000 }),
        streamSimple(_, context) { captured = context.messages; throw stop } } }
    try { await adapter.streamWithSnapshot({ messages, provider, model }, snapshot).next() } catch (error) { if (!captured) throw error }
    assert.deepEqual(issues, [])
    return captured
  }
  const before = await capture(await f.build())
  assert.ok(before[2].content.some(b => b.thinkingSignature))
  const row = f.run({ op: 'list', refs: [ref] }).receipts[0]
  assert.equal(row.editable, true)
  assert.equal(row.keepOnly, undefined)
  assert.throws(() => f.run({ retire: [ref] }), /inputs were removed/)
  f.run({ op: 'remove', refs: [ref] })
  const after = await capture(await f.build())
  assert.equal(after[2].role, 'toolResult')
  assert.equal(after[2].toolCallId, after[1].content.at(-1).id)
  assert.deepEqual(after, [{ ...before[0], content: before[0].content.slice(0, -1) }, ...before.slice(2)])
  f.run({ op: 'restore', refs: [ref] })
  assert.deepEqual(await capture(await f.build()), before)
  f.run({ op: 'note', text: 'model scratch only' })
  const withNote = await capture(await f.build())
  assert.equal(withNote[0].role, 'assistant')
  assert.match(withNote[0].content[0].text, /model scratch only/)
  assert.deepEqual(withNote.slice(1), before)
  f.run({ op: 'note', text: '' })
  assert.deepEqual(await capture(await f.build()), before)
})
