import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const source = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../', import.meta.url)
const lib = file => import(new URL('lib/' + file + '.js', source))
const { createRequestMaintenance, committedMessages, registerRuntimeContextRequestPruning } = await lib('request-maintenance')
const { requestProjectionRecord, decisionOf } = await lib('request-audit')
const { planSelfTrim, readEpoch } = await lib('self-trim')
const { drainMetadata, selectDrain } = await lib('epoch-drain')
const { sourceUnits } = await lib('receipt-contract')
const { protectedWorkingReceiptSeqs } = await lib('working-history')
const { canSuggestRetire } = await lib('critical-history')
const { renderPtcJson } = await lib('path-groups')

const text = value => [{ type: 'text', text: value }]
const pathA = resolve('archive.js'), pathB = resolve('table.txt')
const read = file => ({ name: 'read', arguments: { file_path: file }, meta: { path: file } })
const pressure = { measurement: { totalTokens: 10200 }, limits: { threshold: 10000 } }
const hintType = 'plugin:aios-dsh-context/working-history'

function change(events, ref, state) {
  const message = events[ref].data.message
  return { ref, id: message.id, state,
    sha256: createHash('sha256').update(JSON.stringify(message.content)).digest('hex') }
}

function mark(h, ref, state) {
  h.plugin(hintType, { owner: h.session.header.id, version: 2, changes: [change(h.session.events, ref, state)] })
}

function history({ children = [read(pathA), read(pathB)], body = 'const x = 1\n'.repeat(900),
  steps = 8, user = 'continue', signed, complete = true, priorFold, protectedRead = true, proposal, supersede,
  older, spacer = 0, sameTurn, unfinishedStep, reuse, snapshot } = {}) {
  const events = [], messages = []
  const append = (type, data, extra) => events.push({ seq: events.length, type, data, ...extra }) - 1
  const plugin = (type, data) => append(type, data, { ignorable: true })
  const turn = 1, step = 1, callId = 'batch'
  const add = message => (messages.push(message), message)
  const start = { turn, step }
  append('step/start', start)
  let earlier
  if (snapshot) {
    append('user/message', add({ role: 'user', id: 'lead', source: { kind: 'user' }, content: text('begin') }))
    append('user/message', add({ role: 'user', id: 'timer1', source: { kind: 'aios-meter' }, content: text('old') }))
  }
  if (older) {
    const prior = { callId: 'older', name: 'run_code', arguments: '{}' }
    append('assistant/message', { ...start, message: add({ role: 'assistant', id: 'oldAssistant', source: { model: 'test' },
      content: [{ type: 'tool-call', name: prior.name, id: prior.callId, arguments: prior.arguments }] }) })
    const first = append('tool/call', prior)
    const child = { rootCallId: prior.callId, parentCallId: prior.callId, subCallId: 'prior-read', ...read(resolve('first.txt')) }
    append('tool/ptc-dispatch-start', child)
    append('tool/ptc-dispatch', { ...child, isError: false })
    const message = add({ role: 'tool', id: 'first', toolCallId: prior.callId, content: text('old'.repeat(3500)) })
    earlier = append('tool/result', { ...start, message }, { sourceEventSeqs: [first] })
  }
  if (spacer) append('assistant/message', { ...start, message: add({ role: 'assistant', id: 'important', source: { model: 'test' },
    content: text('a'.repeat(spacer)) }) })
  const call = { callId, name: children.length ? 'run_code' : 'bash', arguments: JSON.stringify({ file_path: pathA }) }
  const assistant = { id: 'assistant', role: 'assistant', source: { model: 'test' },
    content: [{ type: 'tool-call', id: callId, name: call.name, arguments: call.arguments }] }
  append('assistant/message', { ...start, message: add(assistant) })
  const first = append('tool/call', call)
  for (const [index, child] of children.entries()) {
    const detail = { rootCallId: callId, parentCallId: callId, subCallId: 'child' + index, ...child }
    if (child.mark) detail.arguments = { keep: [earlier] }
    append('tool/ptc-dispatch-start', detail)
    if (child.mark) plugin(hintType, { version: 2, owner: 'test', callId: child.mark === 'wrong' ? 'wrong' : detail.subCallId,
      rootCallId: callId, changes: [change(events, earlier, 'keep')] })
    if (!child.unfinished) append('tool/ptc-dispatch', { isError: false, ...detail })
  }
  if (children.length && protectedRead) plugin('plugin:aios-dsh-context/protected-receipt', { callId })
  const message = add({ id: 'receipt', role: 'tool', source: { kind: 'tool' }, toolCallId: callId, content: text(body) })
  const ref = append('tool/result', { ...start, message }, { sourceEventSeqs: [first] })
  if (proposal) {
    const say = (id, content) => append('assistant/message', { ...start,
      message: add({ id, role: 'assistant', source: { model: 'test' }, content }) })
    say('proposal', text(proposal.replace('$ref', ref)))
    if (supersede) say('replacement', text('New topic'))
    append('user/message', add({ role: 'user', id: 'notice', source: { kind: 'runtime-context' }, content: text('ok') }))
    say('nonverbal', [{ type: 'reasoning', text: 'not a proposal' }])
  }
  if (signed) append('assistant/message', { ...start, message: add({ role: 'assistant', id: 'signed',
    source: { replayState: { signature: 'preserve' } }, content: text('done') }) })
  if (priorFold) {
    const prior = add({ id: 'prior', role: 'tool', toolCallId: 'older', content: text('must stay folded') })
    append('tool/result', { ...start, message: prior })
    plugin(requestProjectionRecord, { version: 3, ...start, attempt: 0, omittedMessageIds: [],
      drainEpoch: { ...start, number: 2 }, foldedMessages: [{ id: 'prior', text: 'committed' }] })
  }
  if (!unfinishedStep) append('step/end', start)
  if (complete && !sameTurn) append('turn/end', { turn, reason: { kind: 'completed' } })
  append('user/message', add({ role: 'user', id: 'next', source: { kind: 'user' }, content: text(user.replace('$ref', ref)) }))
  const position = { turn: sameTurn ? 1 : 2, step: sameTurn ? steps + 1 : steps }
  for (let i = 1; i <= steps; i++) append('step/start', { turn: position.turn, step: sameTurn ? i + 1 : i })
  if (snapshot) append('user/message', add({ role: 'user', id: 'timer2', source: { kind: 'aios-meter' }, content: text('new') }))
  if (reuse) append('assistant/message', { ...position, message: add({ role: 'assistant', id: 'newer-call',
    source: { model: 'test' }, content: [{ type: 'tool-call', id: 'reuse', name: 'run_code', arguments: call.arguments }] }) })
  const session = { events, get seq() { return events.length }, eventAt: i => events[i], header: { id: 'test' },
    toolHistory: () => [], deriveMessages: () => messages, surface: { contentGeneration: 1, nodes: messages.map(m => m.id) } }
  return { session, position, plugin, messages, body, ref, earlier }
}

function controller(sample, options = {}) {
  const { session, position, plugin } = sample
  const agent = { session, frozenMessages: new WeakSet() }, saved = []
  registerRuntimeContextRequestPruning(agent, () => true, d => plugin(requestProjectionRecord, d), {
    canRecover: () => true, canRotateSource: () => true, saveSource: item => {
      saved.push(item)
      return { sourceId: 10, unit: item.unit, first: 1, last: sourceUnits(item.text, item.unit, false).length }
    }, ...options,
  })
  const engine = { compactBeforeRequest: (_agent, req) => req.prune?.(pressure) }
  const host = { scopedCompaction: () => engine, isOverflow: () => true,
    headersEqual: isDeepStrictEqual, freezeMessage() {}, markRequest: x => x }
  const ctl = createRequestMaintenance(agent, position, new AbortController().signal, undefined, host)
  const build = () => ctl.build({}, () => ({ header: { config: { provider: 'local', model: 'stub' } }, contextWindow: 11000 }))
  return { agent, saved, build, engine, ctl }
}
const result = rows => rows.find(m => m.id === 'receipt').content[0].text

test('pressure crosses a cache-only floor once, retains prior folds and replays only submitted data', async () => {
  const h = history({ priorFold: true })
  const { agent, build, saved, ctl } = controller(h)
  const req = await build()
  assert.deepEqual(saved.map(item => item.readPaths), [[pathA, pathB]])
  assert.equal(saved[0].text, h.body)
  assert.match(result(req.messages), /回执 #\d+ "archive\.js" 等2份.*aios_read_tool_output/)
  assert.equal(result(committedMessages(agent)), h.body)
  assert.equal(result(h.session.deriveMessages()), h.body)
  assert.equal(req.messages.find(m => m.id === 'prior').content[0].text, 'committed')
  ctl.submitted(req, { ...h.position, attempt: 0 })
  const audit = decisionOf(h.session.events.at(-1))
  assert.equal(audit.drainEpoch.pressure, true)
  assert.equal(audit.foldedMessages.length, 2)
  assert.deepEqual(committedMessages({ session: { ...h.session } }), req.messages)
  assert.deepEqual((await build()).messages, req.messages)
  assert.equal(saved.length, 1)
})

test('incomplete, mixed, failed, live, explicitly cited and signed PTC evidence never leaves the request', async () => {
  for (const settings of [
    { children: [read(pathA), { name: 'edit' }] }, { children: [read(pathA), { name: 'pwsh' }] },
    { children: [read(pathA), { ...read(pathB), isError: true }] },
    { children: [read(pathA), { ...read(pathB), unfinished: true }] },
    { children: [read(pathA), { ...read(pathB), parentCallId: 'nested' }] },
    { children: [read(resolve('SKILL.md'))] }, { children: [read('relative')] },
    { body: '12: 必须保留\n' + 'a'.repeat(5000) }, { body: 'WARN: ambiguous\n' + 'a'.repeat(5000) },
    { body: 'a'.repeat(5000) + '\n[AIOS output: original]' }, { user: '回执 #$ref' },
    { user: 'compare table.txt' }, { steps: 1 }, { steps: 7 }, { complete: false }, { signed: true },
  ]) {
    const h = history(settings), { build, saved } = controller(h)
    assert.deepEqual((await build()).messages, h.messages)
    assert.equal(saved.length, 0)
  }
})

test('manual trims keep citations and current-step evidence while automatic drains retain their hot window', () => {
  for (const [steps, user, expected] of [[1, 'go', false], [8, '回执 #$ref', false], [9, 'Receipt #$ref', false], [9, 'go', true]]) {
    const { messages, position, session } = history({ steps, user, children: [], body: 'a'.repeat(650000) })
    const input = { entries: new Map(), messages, position, metadata: drainMetadata(session, position), hasStore: true }
    assert.equal(Boolean(selectDrain(input)?.candidates.length), expected)
    assert.equal(planSelfTrim(input).status === 'trimmed', user === 'go')
  }
})

test('overflow retries retain the proposed source only if it can still be recovered', async () => {
  for (const allowed of [true, false]) {
    const h = history(), { ctl, build, engine } = controller(h, { canRotateSource: () => allowed })
    engine.compactBeforeRequest = () => null
    engine.compactIfNeeded = async (_a, trigger, _s, messages, prune, window) => {
      assert.equal(trigger, 'context-overflow')
      assert.equal(window, 11000)
      assert.equal(result(messages), h.body)
      return Boolean(await prune(pressure))
    }
    const request = await build()
    ctl.submitted(request, { ...h.position, attempt: 0 })
    assert.equal(await ctl.recoverOverflow({}, request), true)
    assert.equal(readEpoch(h.session).entries.size, 0)
    const retry = await build()
    assert.equal(result(retry.messages) !== h.body, allowed)
    ctl.submitted(retry, { ...h.position, attempt: 1 })
    assert.equal(readEpoch(h.session).entries.size, Number(allowed))
  }
})

test('the evidence behind an approval, refusal or correction is shared across all drain paths', async () => {
  const proposal = '建议按回执 #$ref 的原始数据执行'
  for (const user of ['按你推荐来吧', '不行，否决', '这个错了，改为另一条', 'Reject that option']) {
    const hot = history({ proposal, user })
    assert.deepEqual(protectedWorkingReceiptSeqs(hot.session), new Set([hot.ref]))
    assert.deepEqual((await controller(hot).build()).messages, hot.messages)
    const { messages, session, position } = history({ proposal, user, children: [], body: 'a'.repeat(650000) })
    const input = { messages, entries: new Map(), metadata: drainMetadata(session, position), position, hasStore: true }
    assert.equal(selectDrain(input).candidates.length, 0)
    assert.equal(planSelfTrim(input).status, 'empty')
  }
  for (const settings of [{ user: 'new topic' }, { user: '按你推荐来吧', supersede: true }]) {
    const h = history({ proposal, ...settings })
    assert.equal(protectedWorkingReceiptSeqs(h.session).size, 0)
    assert.match(result((await controller(h).build()).messages), /aios_read_tool_output/)
  }
})

test('a late confirmation adds verified citations incrementally and survives restart', () => {
  const { session, ref } = history({ proposal: '建议采用 Receipt ＃$ref', user: 'new topic' })
  const reads = [], lookup = session.eventAt
  session.eventAt = seq => { reads.push(seq); return lookup(seq) }
  assert.equal(protectedWorkingReceiptSeqs(session).size, 0)
  reads.length = 0
  const seq = session.seq
  session.events.push({ seq, type: 'user/message', data: { role: 'user', content: text('按你推荐来吧') } })
  assert.deepEqual(protectedWorkingReceiptSeqs(session), new Set([ref]))
  assert.deepEqual(reads, [seq])
  assert.deepEqual(protectedWorkingReceiptSeqs({ ...session }), new Set([ref]))
})

test('fallback summary and rebuilt request use the same retained projection without reviving folded bytes', async () => {
  const h = history(), { ctl, build, engine } = controller(h)
  let projected, checked = false
  engine.compactBeforeRequest = async (_agent, req) => {
    if (req.recheck) {
      checked = true
      assert.equal(req.prune, undefined)
      assert.deepEqual(req.messages, projected)
      return
    }
    projected = await req.prune(pressure)
    assert.match(result(projected), /aios_read_tool_output/)
    h.session.surface.contentGeneration++
  }
  const request = await build()
  assert.ok(checked)
  assert.deepEqual(request.messages, projected)
  ctl.submitted(request, { ...h.position, attempt: 0 })
  assert.equal(readEpoch(h.session).entries.size, 1)
})

test('publish a small verified net gain but never a disabled, nonpositive or unverified result', async () => {
  for (const options of [{ drainEnabled: () => false }, { canRecover: () => false },
    { saveSource: () => undefined }, { saveSource: () => ({ sourceId: 1, unit: 'line', first: 1, last: 3 }) }]) {
    const h = history()
    assert.deepEqual((await controller(h, options).build()).messages, h.messages)
  }
  for (const length of [8, 800]) {
    const h = history({ body: 'a'.repeat(length) }), { build, saved } = controller(h)
    const projected = result((await build()).messages)
    assert.equal(saved.length, length === 8 ? 0 : 1)
    if (length === 8) assert.equal(projected, h.body)
    else assert.ok(projected.length < h.body.length && projected.includes('aios_read_tool_output'))
  }
})

test('pressure reclaims the entire cold batch while preserving explicit keep decisions', async () => {
  for (const [states, spacer, chosen] of [
    [[], 0, ['batch', 'older']], [['retire'], 0, ['batch', 'older']], [['retire', 'clear'], 0, ['batch', 'older']],
    [['retire', 'keep'], 0, ['batch']], [['retire'], 360000, ['batch', 'older']],
  ]) {
    const h = history({ older: true, spacer, snapshot: true })
    for (const state of states) mark(h, h.earlier, state)
    const { saved, build } = controller(h)
    const req = await build()
    assert.deepEqual(saved.map(item => item.callId), chosen)
    assert.ok(!req.messages.some(m => m.id === 'timer1'))
    assert.ok(req.messages.some(m => m.id === 'timer2'))
  }
  const h = history({ older: true })
  mark(h, h.ref, 'keep')
  const run = controller(h)
  await run.build()
  assert.deepEqual(run.saved.map(item => item.callId), ['older'])
})

test('a higher net saving beats a long cache prefix even when either receipt alone is enough', async () => {
  const h = history({ older: true, spacer: 60000, body: 'a'.repeat(5800) })
  const { saved, build } = controller(h)
  const request = await build()
  assert.deepEqual(saved.map(item => item.callId), ['older', 'batch'])
  assert.match(result(request.messages), /aios_read_tool_output/)
})

test('only a retired finished step in the current turn may leave after the hot window', async () => {
  for (const [settings, allowed] of [[{}, true], [{ steps: 7 }, false], [{ unfinishedStep: true }, false],
    [{ reuse: true }, false], [{ user: '请保留 archive.js' }, false], [{ user: '看回执 #$ref' }, false],
    [{ signed: true }, false], [{ children: [read(pathA), { name: 'write' }] }, false]]) {
    const h = history({ sameTurn: true, ...settings })
    mark(h, h.ref, 'retire')
    const { build } = controller(h)
    assert.equal(result((await build()).messages) !== h.body, allowed)
  }
  const h = history({ sameTurn: true })
  const run = controller(h)
  assert.equal(result((await run.build()).messages), h.body)
  mark(h, h.ref, 'retire')
  assert.notEqual(result((await run.build()).messages), h.body)
  mark(h, h.ref, 'clear')
  assert.equal(result((await run.build()).messages), h.body)
  mark(h, h.ref, 'retire')
  assert.equal(result((await controller(h, { hintsEnabled: () => false }).build()).messages), h.body)
  const normal = controller(h)
  normal.engine.compactBeforeRequest = () => null
  assert.equal(result((await normal.build()).messages), h.body)
})

test('a large cache gap never blocks a cold receipt and live material remains verbatim', async () => {
  for (const state of ['retire', 'keep', 'clear']) {
    for (const length of [11776, 11780]) {
      const h = history({ older: true, spacer: 360000, body: 'a'.repeat(length) })
      mark(h, h.earlier, state)
      const { engine, build, saved } = controller(h)
      engine.compactBeforeRequest = (_, req) => req.prune({ measurement: { totalTokens: 101000 }, limits: { threshold: 100000 } })
      const req = await build()
      assert.deepEqual(saved.map(item => item.callId), state === 'keep' ? ['batch'] : ['batch', 'older'])
      assert.deepEqual(req.messages.find(m => m.id === 'important'), h.messages.find(m => m.id === 'important'))
    }
  }
  // Reclaim both verified receipts even if the first suffices.
  for (const [threshold, totalTokens] of [[100000, 102912], [145601, 146601]]) {
    const h = history({ older: true, spacer: 360000, body: 'a'.repeat(11776) })
    const { engine, build, saved } = controller(h)
    engine.compactBeforeRequest = (_, req) => req.prune({ measurement: { totalTokens }, limits: { threshold } })
    await build()
    assert.equal(saved.length, 2)
  }
})

test('a mixed history query, verified mark and read can retire only a proven read result', async () => {
  const body = 'receipt data\n'.repeat(800)
  const file = { ...read(pathA), content: text(body) }
  const query = { name: 'aios_context_history', arguments: {}, content: text('{"receipts":[],"before":null}') }
  const hint = { name: 'aios_context_history', mark: true }
  for (const [children, output, allowed] of [
    [[hint, file], body, true], [[query, hint, file], body, true],
    [[query, hint, file], query.content[0].text + body, false],
    [[query, { ...hint, mark: 'wrong' }, file], body, false],
    [[query, { ...hint, isError: true }, file], body, false],
    [[query, hint, file, { name: 'edit' }], body, false],
    [[query, hint, file], body + 'additional information', false],
    [[query, hint], body, false], [[query, { ...hint, unfinished: true }, file], body, false],
  ]) {
    const h = history({ older: true, body: output, children })
    const meta = drainMetadata(h.session, h.position)(h.session.eventAt(h.ref).data.message)
    assert.equal(canSuggestRetire(h.session, meta), allowed)
    assert.equal(result((await controller(h).build()).messages) !== output, allowed)
  }
})

test('nested JSON and transformed outer results cannot hide protected content in a read child', async () => {
  for (const lead of ['必须保留当前报价', 'WARNING: missing field', 'Error: upstream', '@@ -1,2 +1,3 @@', 'ordinary line']) {
    for (const part of ['both', 'content', 'meta']) {
      const tail = 'a'.repeat(4096)
      const value = { path: pathA, offset: 1, totalLines: 2,
        lines: [{ number: 1, text: part === 'content' ? 'ordinary line' : lead }, { number: 2, text: tail }] }
      const file = { ...read(pathA), meta: value,
        content: text('1: ' + (part === 'meta' ? 'ordinary line' : lead) + '\n2: ' + tail) }
      const h = history({ older: true, sameTurn: true, children: [{ name: 'aios_context_history', mark: true }, file],
        body: renderPtcJson(value) })
      const receipt = h.session.eventAt(h.ref).data
      receipt.value = { result: value, logs: [] }
      mark(h, h.ref, 'retire')
      const allowed = lead === 'ordinary line'
      assert.equal(canSuggestRetire(h.session, drainMetadata(h.session, h.position)(receipt.message)), allowed)
      assert.equal(result((await controller(h).build()).messages) !== h.body, allowed)
    }
  }
})

test('a user reactivating a file before overflow retry cancels the unsubmitted projection', async () => {
  const h = history({ sameTurn: true })
  mark(h, h.ref, 'retire')
  const { ctl, build, engine } = controller(h)
  engine.compactBeforeRequest = () => null
  engine.compactIfNeeded = async (_a, _trigger, _signal, _messages, prune) => Boolean(await prune(pressure))
  const initial = await build()
  ctl.submitted(initial, { ...h.position, attempt: 0 })
  assert.equal(await ctl.recoverOverflow({}, initial), true)
  const message = { role: 'user', id: 'restore', source: { kind: 'user' }, content: text('请对照 archive.js 原文继续') }
  h.session.events.push({ type: 'user/message', seq: h.session.seq, data: message })
  h.session.surface.nodes.push(message.id)
  h.session.deriveMessages = () => [...h.messages, message]
  const retry = await build()
  assert.equal(result(retry.messages), h.body)
  assert.deepEqual(retry.messages, (await controller(h).build()).messages)
  ctl.submitted(retry, { ...h.position, attempt: 1 })
  assert.equal(readEpoch(h.session).entries.size, 0)
})

test('low pressure reclaims a proven repeated read before an old fold and leaves the only copy live across 100 requests', async () => {
  const h = history({ priorFold: true, steps: 1, children: [read(pathA)] })
  const { session, messages, body } = h
  const append = (type, data, extra) => session.events.push({ type, data, ...extra, seq: session.seq }) - 1
  function repeat(id, path) {
    const callId = 'call-' + id, args = JSON.stringify({ file_path: path })
    const assistant = { role: 'assistant', id: 'assistant-' + id, content: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: args }] }
    const message = { role: 'tool', id, toolCallId: callId, content: text(body) }
    append('assistant/message', { ...h.position, message: assistant })
    const call = append('tool/call', { callId, name: 'run_code', arguments: args })
    const child = { ...read(path), rootCallId: callId, parentCallId: callId, subCallId: id }
    append('tool/ptc-dispatch-start', child)
    append('tool/ptc-dispatch', { ...child, isError: false })
    append('tool/result', { ...h.position, message }, { sourceEventSeqs: [call] })
    messages.push(assistant, message)
    session.surface.nodes.push(assistant.id, id)
  }
  let estimates = 0
  const { build, engine, saved, ctl } = controller(h, { estimate: m => { estimates++; return JSON.stringify(m).length } })
  engine.compactBeforeRequest = () => null
  const submit = async () => {
    const request = await build()
    ctl.submitted(request, { ...h.position, attempt: 0 })
    return request.messages
  }
  repeat('other', pathB)
  assert.equal(result(await submit()), body)
  repeat('second', pathA)
  h.position.step++; append('step/start', { ...h.position })
  const first = await submit()
  assert.match(result(first), /aios_read_tool_output/)
  assert.deepEqual(saved.map(item => item.callId), ['batch'])
  const measured = estimates
  for (let turn = 1; turn <= 100; turn++) {
    h.position.turn++; h.position.step = 1; append('step/start', { ...h.position })
    const next = await submit()
    if (turn === 10 || turn === 100) {
      assert.equal(estimates, measured)
      assert.equal(saved.length, 1)
      assert.deepEqual(next, first)
    }
  }
  repeat('third', pathA)
  h.position.step++; append('step/start', { ...h.position })
  const next = await submit()
  assert.deepEqual(saved.map(item => item.callId), ['batch', 'call-second'])
  assert.equal(next.find(m => m.id === 'third').content[0].text, body)
  assert.equal(next.find(m => m.id === 'other').content[0].text, body)
})
