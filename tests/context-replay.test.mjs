import { registryFixture, defineTool } from './fixtures/rc1-tools.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const source = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../', import.meta.url)
const lib = file => import(new URL('lib/' + file + '.js', source))
const { registerSelfTrimTool, selfTrimRecord } = await lib('self-trim')
const { projectEpoch, drainMetadata, estimateMessage } = await lib('epoch-drain')
const { projectionDropIds, linkSummaryReceipts, registerRuntimeContextRequestPruning } = await lib('request-maintenance')
const { requestProjectionRecord, receiptWindow, sourceUnits } = await lib('receipt-contract')
const { priceFor } = await lib('meter-format')
const { observeSession, createSessionLedger } = await lib('step-meter')
const { quoteInventory, packCheckpoint } = await lib('compaction-history')

const text = value => [{ type: 'text', text: value }]
function history(id) {
  const events = [], messages = []
  const append = (type, data, extra) => events.push({ seq: events.length, type, data, ...extra }) - 1
  function snapshot(label) {
    const data = { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
      id: id + label, content: text(label.repeat(200_000)) }
    append('user/message', data)
    messages.push(data)
  }
  const step = step => append('step/start', { turn: 1, step })
  const session = {
    header: { id }, get seq() { return events.length }, eventAt: seq => events[seq], deriveMessages: () => messages,
    append, snapshot, events, messages, step,
  }
  messages.push({ role: 'user', source: { kind: 'user' }, id, content: text('go') })
  step(1)
  snapshot('a')
  snapshot('b')
  snapshot('c')
  step(40)
  return session
}

function trimTool(extra = {}) {
  const { ctx, tools } = registryFixture()
  registerSelfTrimTool(ctx, defineTool, {
    enabled: true, projectEpoch, drainMetadata, omitSafe: projectionDropIds,
    appendPluginRecord: (session, type, data) => session.append(type, data, { ignorable: true }),
    ...extra,
  })
  const [tool] = tools.getAll()
  return session => tool.execute({}, { agent: { session }, signal: new AbortController().signal })
}

test('same-step trims in distinct sessions have separate cooldowns and records', async () => {
  const a = history('A'), b = history('B')
  b.append('unrelated', {})
  const trim = trimTool()
  assert.match(await trim(a), /^Cleaned 2/)
  assert.match(await trim(b), /^Cleaned 2/)
  assert.deepEqual(b.events.at(-1).data.folds.map(entry => entry.id), ['Ba', 'Bb'])
})

test('manual trim crosses a replayed automatic fold and counts only new savings after restart', async () => {
  const s = history('A')
  s.append(requestProjectionRecord, {
    version: 3, turn: 1, step: 10, attempt: 1, omittedMessageIds: [],
    drainEpoch: { turn: 1, step: 10, number: 1 }, foldedMessages: [{ id: 'Ab', text: null }],
  }, { ignorable: true })
  const trim = trimTool()
  assert.match(await trim(s), /^Cleaned 1/)
  assert.deepEqual(s.events.at(-1).data.folds.map(entry => entry.id), ['Aa'])
  assert.equal(s.events.at(-1).data.number, 2)
  const reopened = history('A')
  reopened.events.push(...structuredClone(s.events.slice(-2)))
  assert.match(await trim(reopened), /Released 0 tokens/)
  reopened.snapshot('d')
  reopened.step(41)
  const before = reopened.messages.filter(m => !['Aa', 'Ab'].includes(m.id)).reduce((n, m) => n + estimateMessage(m), 0)
  const result = await trim(reopened)
  assert.match(result, /^Cleaned 1/)
  assert.ok(result.includes(before + ' tokens before'))
  assert.equal(reopened.events.at(-1).data.number, 2)
  assert.deepEqual(reopened.events.at(-1).data.folds.map(entry => entry.id), ['Ac'])
})

test('active tool results can be saved using actual tool and call identifiers', async () => {
  const s = history('R')
  s.messages.length = 1
  const call = s.append('tool/call', { callId: 'r1', name: 'bash', arguments: '{}' })
  const message = { role: 'tool', id: 'r', toolCallId: 'r1', source: { kind: 'tool' }, content: text('a'.repeat(280000)) }
  s.append('tool/result', { turn: 1, step: 1, message }, { sourceEventSeqs: [call] })
  s.messages.push({ role: 'assistant', id: 'a', content: [{ type: 'tool-call', id: 'r1', name: 'bash', arguments: '{}' }] }, message)
  let seen
  const trim = trimTool({ saveSource: item => {
    seen = item
    if (!item.toolName || !item.callId) return
    return { sourceId: 4, unit: item.unit, first: 1, last: sourceUnits(item.text, item.unit, false).length }
  } })
  const result = await trim(s)
  assert.deepEqual([seen?.toolName, seen?.callId], ['bash', 'r1'])
  assert.match(result, /^Cleaned 1/)
  assert.match(s.events.at(-1).data.folds[0].text, /aios_read_tool_output/)
})

test('two manual trims report only newly reclaimed context', async () => {
  const s = history('A')
  const trim = trimTool()
  assert.match(await trim(s), /^Cleaned 2/)
  s.snapshot('d')
  s.step(50)
  const line = await trim(s)
  assert.match(line, /^Cleaned 1/)
  assert.ok(line.includes(estimateMessage(s.messages[3]) + ' fewer'))
})

test('simultaneous manual trims never double-count the same messages', async () => {
  const s = history('A')
  const trim = trimTool()
  const lines = await Promise.all([trim(s), trim(s)])
  assert.equal(lines.filter(line => /^Cleaned/.test(line)).length, 1)
  assert.equal(s.events.filter(e => e.type === selfTrimRecord).length, 1)
})

test('session meter follows recorded route changes and reads only appended events', () => {
  const s = history('M'), ledger = createSessionLedger()
  let reads = 0
  s.eventAt = seq => { reads++; return s.events[seq] }
  for (const model of ['first', 'second']) {
    s.append('request/context', { model, contextWindow: 100 })
    s.append('assistant/message', { turn: 1, step: 40, usage: { totalTokens: 42 } })
    assert.equal(observeSession(s, ledger).model, model)
  }
  assert.equal(reads, s.seq)
})

test('repeat compaction retains the active human messages exactly once, in order', () => {
  const events = [
    { type: 'user/message', data: { source: { kind: 'user' }, content: text('first') } },
    { type: 'compaction/summary', data: { compactionId: 'x', shadowedSeqs: [0] } },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: 'x' } }, sourceEventSeqs: [1, 0] },
    { type: 'user/message', data: { source: { kind: 'user' }, content: text('second') } },
  ]
  const retained = quoteInventory({ eventAt: i => events[i] }, [0, 2, 3]).items
  assert.deepEqual(retained.map(r => r.seq), [0, 3])
  assert.deepEqual(packCheckpoint(retained, text('handoff')).filter(b => /^(first|second|handoff)$/.test(b.text))
    .map(b => b.text), ['first', 'second', 'handoff'])
})

test('receipt coordinates retain CRLF, blank lines, Unicode and long unbroken data', () => {
  for (const raw of ['甲\r\n\r\n乙🙂', '甲\r\n', '甲\r乙', '🙂'.repeat(3005), 'x'.repeat(4096)]) {
    const window = receiptWindow(raw)
    assert.equal(window.units.join(''), raw)
    assert.deepEqual(window.units, sourceUnits(raw, window.unit, false))
    assert.ok(window.units.every(unit => unit.isWellFormed()))
  }
})

test('meter resolves both V4 Pro aliases to the same existing Pro band', () => {
  assert.deepEqual(priceFor('deepseek-v4.1-pro'), priceFor('deepseek-v4-pro'))
  assert.notDeepEqual(priceFor('deepseek-v4.1-pro'), priceFor('deepseek-v4.1-flash'))
})

test('unsupported and malformed replay records cannot reset a prior valid epoch', async () => {
  for (const version of [1, 5, 3]) {
    const s = history('A')
    const data = { version: 3, turn: 1, step: 10, attempt: 1, omittedMessageIds: [],
      drainEpoch: { turn: 1, step: 10, number: 1 }, foldedMessages: [{ id: 'Ab', text: null }] }
    s.append(requestProjectionRecord, data, { ignorable: true })
    s.append(requestProjectionRecord, { ...data, version, omittedMessageIds: ['other'], foldedMessages: [] }, { ignorable: true })
    assert.match(await trimTool()(s), /^Cleaned 1/)
    assert.deepEqual(s.events.at(-1).data.folds.map(entry => entry.id), ['Aa'])
    assert.equal(s.events.at(-1).data.number, 2)
  }
})

test('summary uses only current, verified sources beyond the signed prefix', async () => {
  const session = history('R')
  const path = 'C:/path/out.txt'
  const footer = '(Omitted 17 bytes. Full formatted result stored at: ' + path + '. Use read with offset/limit, or grep this path to search within it.)'
  const source = { version: 1, owner: 'R', key: 'k', callId: 'r1', unit: 'line', first: 1, last: 42,
    sha256: 'a'.repeat(64), size: 100, spillPath: path, targetKey: 'a', spillVersion: '1', storage: 'host-utf8' }
  const sourceId = session.append('plugin:aios-dsh-context/receipt-source', source, { ignorable: true })
  session.append('plugin:aios-dsh-context/spill-presentation',
    { version: 1, callId: 'r1', footer, omitted: '17', sourceId, unit: 'line' }, { ignorable: true })
  const agent = { session }
  let usable = true
  let checks = 0
  const dispose = registerRuntimeContextRequestPruning(agent, () => true, () => {}, {
    canRotateSource: async ({ scope, sourceId: ref }) => {
      checks++
      assert.equal(scope, agent)
      assert.equal(ref, sourceId)
      return usable
    },
  })
  try {
    const signal = new AbortController().signal
    const tool = Object.freeze({ role: 'tool', toolCallId: 'r1', content: text(footer) })
    const signed = { role: 'assistant', source: { replayState: { signature: 'opaque' } } }
    const summary = [tool, signed, tool]
    await linkSummaryReceipts(agent, {}, summary, signal)
    assert.equal(summary[0], tool)
    assert.ok(summary[2].content[0].text.includes('aios_read_tool_output({sourceId:' + sourceId + '})'))
    assert.equal(checks, 1)
    for (const changes of [{ owner: 'other' }, { owner: 'R', callId: 'wrong' }, { callId: 'r1', spillPath: 'elsewhere' }]) {
      Object.assign(source, changes)
      const unlinked = [tool]
      await linkSummaryReceipts(agent, {}, unlinked, signal)
      assert.equal(unlinked[0], tool)
    }
    assert.equal(checks, 1)
    source.spillPath = path
    usable = false
    const unlinked = [tool]
    await linkSummaryReceipts(agent, {}, unlinked, signal)
    assert.equal(unlinked[0], tool)
    assert.equal(checks, 2)
  } finally {
    dispose()
  }
})
