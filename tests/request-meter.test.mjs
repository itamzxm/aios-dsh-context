import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const base = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../', import.meta.url)
const lib = file => import(new URL('lib/' + file + '.js', base))
const { measureRequest, recordProjectedCost } = await lib('request-meter')
const { createRequestMaintenance, registerRuntimeContextRequestPruning } = await lib('request-maintenance')
const { requestProjectionRecord } = await lib('request-audit')

const header = { config: { provider: 'a', model: 'long' } }
const tool = (id, length) => ({
  id, role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'x'.repeat(length) }],
})
const full = [tool('first', 400), tool('second', 200)]
const folded = [tool('first', 10), full[1]]
const both = [folded[0], tool('second', 10)]
const usage = { inputTokens: 200, cacheReadTokens: 585, cacheWriteTokens: 10, outputTokens: 55, totalTokens: 850 }
const position = step => ({ turn: 1, step })

function fixture() {
  const log = [], warnings = []
  const session = {
    surface: { nodes: [0, 1], contentGeneration: 1 }, id: 'test',
    get seq() { return log.length },
    eventAt: seq => log[seq],
    deriveMessages: () => full,
    deriveEventMessage: event => event.data.message,
    toolHistory: () => [],
    snapshotEvents: () => { throw Error('no cold replay') },
  }
  const append = (type, data) => log.push({ seq: log.length, type, data, ignorable: type === requestProjectionRecord }) - 1
  for (const message of full) append('tool/result', { ...position(1), message })
  append('request/header', { header })
  const meter = {
    ctx: { logger: { warn: warning => warnings.push(warning) } },
    estimateMessage: m => m.content[0].text.length,
    measure: () => ({
      baseline: { kind: 'usage', tokens: 850, usage }, surfaceDeltaTokens: 3, totalTokens: 853,
      nodes: full.map((message, seq) => ({ seq, tokens: meter.estimateMessage(message) })),
    }),
  }
  const measure = (messages, config = header) => measureRequest(meter, session, config, messages, {
    baseMessages: full, baseGeneration: 1, baseNodeCount: 2,
  })
  function submit(messages, step = 1) {
    const result = measure(messages)
    const seq = append(requestProjectionRecord, { ...position(step) })
    recordProjectedCost(session, log[seq], messages)
    return result
  }
  const accept = (step = 1) => append('assistant/message', { ...position(step), usage })
  return { session, append, meter, submit, accept, measure, warnings }
}

test('first fold, repeated fold, more folds, and restoration change only the projected difference', () => {
  const { submit, accept, measure, warnings } = fixture()
  assert.equal(submit(folded).totalTokens, 463)
  accept()
  assert.equal(measure(folded).totalTokens, 853)
  assert.equal(measure(both).totalTokens, 663)
  assert.deepEqual(measure(both).nodes.map(n => n.tokens), [10, 10])
  assert.equal(measure(full).totalTokens, 1243)
  assert.equal(measure([]).totalTokens, 643)
  assert.deepEqual(warnings, [])
})

test('the last accepted view survives an unsent proposal and a failed retry', () => {
  const { append, submit, accept, measure } = fixture()
  submit(folded)
  accept()
  append('step/start', position(2))
  measure(full)
  submit(both, 2)
  append('assistant/attempt', position(2))
  assert.equal(measure(folded).totalTokens, 853)
  // Retry with no projection; the failed proposal must not follow the new baseline.
  accept(2)
  assert.equal(measure(folded).totalTokens, 463)
})

test('a new model or a different tool envelope cannot borrow the old anchor', () => {
  const { submit, accept, measure, meter } = fixture()
  submit(folded)
  accept()
  const original = meter.measure()
  meter.measure = () => ({ ...original, totalTokens: 1100, baseline: { kind: 'estimated', tokens: 0 }, surfaceDeltaTokens: 1100 })
  assert.equal(measure(folded, { config: { ...header.config, model: 'short' } }).totalTokens, 710)
  assert.equal(measure(folded, { ...header, tools: [{ name: 'new' }] }).totalTokens, 710)
})

test('compare usage to the projected estimate and preserve a higher host safety floor', () => {
  const { submit, accept, measure, meter } = fixture()
  submit(folded)
  accept()
  const original = meter.measure()
  let estimate = 1000
  meter.measure = () => ({ ...original, baseline: { kind: 'estimated', tokens: estimate }, totalTokens: estimate + 3 })
  assert.equal(measure(folded).totalTokens, 853)
  estimate = 1600
  assert.equal(measure(folded).totalTokens, 1213)
})

test('an unreplayable previous record cannot cause another debit or a repeated recovery scan', () => {
  const { append, accept, measure, warnings } = fixture()
  append(requestProjectionRecord, position(1))
  accept()
  assert.equal(measure(folded).totalTokens, 853)
  assert.equal(measure(folded).totalTokens, 853)
  assert.equal(warnings.length, 1)
})

test('a new usage anchor replaces the old projection and reads only the appended events', () => {
  const { session, submit, accept, append, measure } = fixture()
  submit(folded)
  accept()
  const read = session.eventAt, seen = []
  session.eventAt = i => { seen.push(i); return read(i) }
  assert.equal(measure(folded).totalTokens, 853)
  seen.length = 0
  assert.equal(measure(both).totalTokens, 663)
  assert.deepEqual(seen, [])
  const step = append('step/start', position(2))
  const reply = accept(2)
  assert.equal(measure(folded).totalTokens, 463)
  assert.deepEqual(seen, [step, reply])
})

test('caching a submitted proposal needs no second read of the committed event', () => {
  const { session, append, measure } = fixture()
  measure(folded)
  const seq = append(requestProjectionRecord, position(1))
  const event = session.eventAt(seq)
  session.eventAt = () => { throw Error('read unavailable') }
  assert.doesNotThrow(() => recordProjectedCost(session, event, folded))
})

test('request maintenance binds the meter to the submitted projection, with no history rebuild', async () => {
  const { session, append, accept, measure, meter, warnings } = fixture()
  const agent = { session, frozenMessages: new WeakSet() }
  append(requestProjectionRecord, { version: 3, ...position(1), attempt: 0, omittedMessageIds: [],
    drainEpoch: { ...position(1), number: 1 }, foldedMessages: [{ id: 'first', text: 'x'.repeat(10) }] })
  append('step/start', position(2))
  const dispose = registerRuntimeContextRequestPruning(agent, () => true, data => append(requestProjectionRecord, data))
  try {
    const maintenance = createRequestMaintenance(agent, position(2), new AbortController().signal, {}, {
      scopedCompaction: () => ({ compactBeforeRequest: (_, req) => measureRequest(meter, session, req.header, req.messages, req) }),
      markRequest: request => request, freezeMessage: Object.freeze,
    })
    const request = await maintenance.build({}, () => ({ header, startsSeries: true, contextWindow: 1000 }))
    assert.equal(meter.estimateMessage(request.messages[0]), 10)
    maintenance.submitted(request, { ...position(2), attempt: 0 })
    accept(2)
    maintenance.accepted(request)
    assert.equal(measure(folded).totalTokens, 853)
    assert.deepEqual(warnings, [])
  } finally { dispose() }
})
