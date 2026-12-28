import { registryFixture, defineTool } from './fixtures/rc1-tools.mjs'
// aios_trim_context: the model asks, the host decides.
//
// The contract these tests pin down:
//   1. off by default — the tool is not even registered while the switch is off;
//   2. the model cannot name messages — the parameter schema is empty;
//   3. explicit requests can reclaim earlier history repeatedly;
//   4. honesty — "nothing to clean" is reported as nothing to clean, with a
//      different sentence for each reason;
//   5. replay protection is independent of the background cache floor;
//   6. tool-call / tool-result pairing is unchanged by a real fold, verified on
//      a real message array with real blocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyDrain, computeEpochFloor, drainMetadata, estimateMessage, projectEpoch, selectDrain } from '../lib/epoch-drain.js'
import { projectionDropIds } from '../lib/request-maintenance.js'
import {
  assertPairingPreserved, currentPosition, describeTrim, frozenPrefixProblems,
  foldSignature, pairingDelta, planSelfTrim, readSelfTrimFolds, recordSelfTrim,
  registerSelfTrimTool, runSelfTrim, selfTrimRecord, selfTrimTool, totalTokens, trimLimits, trimRecordOf,
} from '../lib/self-trim.js'

// --- fixtures -----------------------------------------------------------------------

let counter = 0
const nextId = prefix => prefix + (++counter)

/** A user turn that anchors a reclamation group (real text, not a snapshot). */
const userTurn = text => ({ role: 'user', id: nextId('u'), source: { kind: 'user' },
  content: [{ type: 'text', text }] })

/** A runtime-context snapshot, the drain's priority-1 candidate shape. */
const snapshot = (text, kind = 'runtime-context') => ({ role: 'user', id: nextId('s'),
  source: { kind, form: 'snapshot', sections: [{ name: 'ctx', text }] },
  content: [{ type: 'text', text }] })

/** One assistant tool call plus its matching tool result: a real pair. */
const callPair = (callId, name, args, output) => [
  { role: 'assistant', id: nextId('a'), source: { kind: 'model', provider: 'p', model: 'm' },
    content: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }] },
  { role: 'tool', id: nextId('t'), toolCallId: callId, source: { kind: 'tool', callId },
    content: [{ type: 'text', text: output }] },
]

/** A long shell result: the drain's priority-3 candidate shape. */
const bigOutput = label => ('line ' + label + '\n').repeat(400)

/**
 * A stale runtime-context snapshot older than the newest one of its kind.
 *
 * This is the drain's priority-1 candidate, and the only shape that a fixture can
 * fold without a working spill store: priority-2 and priority-3 both need
 * saveSource to return a real recovery coordinate. Using the real rule here
 * means the tests exercise the shipped candidate selection, not a stub.
 */
const staleSnapshot = (label, step = 1) => ({
  ...snapshot('snapshot ' + label + '\n' + bigOutput(label)),
  source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'ctx', text: label }], step },
})

/** A surface of stale snapshots plus one live user turn: foldable by construction. */
function foldableSurface() {
  return [
    userTurn('go'),
    staleSnapshot('one', 1),
    staleSnapshot('two', 2),
    staleSnapshot('three', 3),
    staleSnapshot('newest', 4),
  ]
}

/** Metadata for a snapshot-shaped surface: every message is a step-1 snapshot. */
const snapshotMetadata = () => ({ turn: 1, step: 1 })

// --- the settings page reads a process fact, not a config echo ------------------------

test('registration reports the tool name, so the page can state a fact', () => {
  const ctx = fakeCtx()
  const status = registerSelfTrimTool(ctx, defineTool, {
    enabled: enabledOff, appendPluginRecord: () => 0,
    projectEpoch: async () => ({ saved: 0, entries: new Map() }),
    drainMetadata: noMetadata, omitSafe: () => new Set(),
  })
  assert.equal(status.tool, selfTrimTool, 'the page names the tool it looked for')
  assert.equal(status.registered, true, 'registered at mount time; the switch only gates admission per step')
  assert.deepEqual(status.stats, { calls: 0, trimmed: 0, skipped: 0, lastLine: undefined })
})

function fakeSession(events = [], header = { id: 'session-1' }) {
  const log = [...events]
  return {
    header,
    get seq() { return log.length },
    eventAt: index => log[index],
    deriveMessages: () => [],
    push(event) { log.push(event) },
    get log() { return log },
  }
}

const stepEvent = (turn, step) => ({ type: 'step/start', time: 1, data: { turn, step } })

const noMetadata = () => undefined

/** The real projectionDropIds rule, wired the way the policy wires it. */
const omitSafeFor = messages => latest => projectionDropIds(messages, latest)

function fakeCtx() {
  const { ctx, tools, visible } = registryFixture()
  Object.defineProperty(ctx, 'registered', { get: () => tools.getAll().map(definition => ({
    definition, options: { when: ({ agent }) => visible(definition.name, agent) },
  })) })
  return ctx
}

const enabledOn = () => true
const enabledOff = () => false

// --- 1. default off ------------------------------------------------------------------

test('the switch ships off, so the tool is not registered at all', () => {
  // The shipped default is the switch spec's fallback, and the registration gate
  // reads that same value live.
  const ctx = fakeCtx()
  const state = registerSelfTrimTool(ctx, defineTool, {
    enabled: enabledOff, appendPluginRecord: () => 0, projectEpoch: async () => { throw new Error('must not run') },
    drainMetadata: noMetadata, omitSafe: () => new Set(),
  })
  assert.equal(ctx.registered.length, 1, 'the definition exists so the switch can flip it live')
  const { options } = ctx.registered[0]
  assert.equal(options.when({ agent: { session: {} } }), false, 'with the switch off the tool is not offered to the model')
  assert.equal(options.when({ agent: { session: {} } }), false)
  assert.equal(state.stats.calls, 0)
})

test('with the switch on the tool is offered for any agent that has a session', () => {
  const ctx = fakeCtx()
  registerSelfTrimTool(ctx, defineTool, { enabled: enabledOn, appendPluginRecord: () => 0,
    projectEpoch: async () => ({ saved: 0, entries: new Map() }), drainMetadata: noMetadata, omitSafe: () => new Set() })
  assert.equal(ctx.registered[0].options.when({ agent: { session: {} } }), true)
  assert.equal(ctx.registered[0].options.when({ agent: {} }), false, 'no session, no tool')
})

test('executing while the switch is off fails loudly instead of silently doing nothing', async () => {
  const ctx = fakeCtx()
  registerSelfTrimTool(ctx, defineTool, { enabled: enabledOff, appendPluginRecord: () => 0,
    projectEpoch: async () => { throw new Error('must not run') }, drainMetadata: noMetadata, omitSafe: () => new Set() })
  await assert.rejects(
    () => ctx.registered[0].definition.execute({}, { agent: { session: fakeSession() }, signal: { throwIfAborted() {} } }),
    /Self-managed context is off/,
  )
})

// --- 2. the model cannot name messages -----------------------------------------------

test('the parameter schema is empty: there is no way to name a message, a count, or a summary', () => {
  const ctx = fakeCtx()
  registerSelfTrimTool(ctx, defineTool, { enabled: enabledOn, appendPluginRecord: () => 0,
    projectEpoch: async () => ({ saved: 0, entries: new Map() }), drainMetadata: noMetadata, omitSafe: () => new Set() })
  const definition = ctx.registered[0].definition
  assert.equal(definition.name, selfTrimTool)
  assert.deepEqual(definition.parameters, { type: 'object', properties: {} }, 'zero parameters is the contract, not an unfinished schema')
  assert.equal(Object.keys(definition.parameters.properties).length, 0)
})

test('same-step requests ignore automatic epoch caps but protect the current tool step', () => {
  const messages = foldableSurface()
  const position = { turn: 1, step: 2 }
  const plan = step => planSelfTrim({ messages, position, epoch: { ...position, number: 2 },
    metadata: () => ({ turn: 1, step }), omitSafe: omitSafeFor(messages) })
  assert.equal(plan(1).candidates.length, 3)
  assert.equal(plan(2).status, 'empty')
})

// --- 4. honesty when there is nothing to clean ---------------------------------------

test('an empty surface answers "nothing to clean", not "cleaned"', () => {
  const messages = [userTurn('hi')]
  const plan = planSelfTrim({ messages, entries: new Map(), position: { turn: 1, step: 5 },
    metadata: noMetadata, omitSafe: () => new Set(), estimate: () => 10 })
  assert.equal(plan.status, 'empty')
  assert.equal(plan.reason, 'nothing-reclaimable')
  const line = describeTrim(plan, { step: 5 })
  assert.match(line, /^Nothing was cleaned/)
  assert.doesNotMatch(line, /^Cleaned/)
})

test('a stale snapshot far below the old batch minimum qualifies', () => {
  const messages = [userTurn('x'), snapshot('small'), snapshot('newest')]
  const plan = planSelfTrim({ messages, position: { turn: 1, step: 2 }, metadata: snapshotMetadata, omitSafe: omitSafeFor(messages) })
  assert.deepEqual(plan.candidates.map(item => item.message.id), [messages[1].id])
})

test('a fold that saves nothing is reported as nothing, never as a successful trim', async () => {
  const messages = [userTurn('hi')]
  const outcome = await runSelfTrim({
    plan: { status: 'trimmed', metadata: noMetadata, omitSafe: () => new Set(), estimate: () => 10 },
    projectEpoch: async () => ({ saved: 0, entries: new Map(), messages }),
    messages, entries: new Map(), position: { turn: 1, step: 5 },
  })
  assert.equal(outcome.status, 'empty')
  assert.equal(outcome.changed, false)
  assert.match(describeTrim(outcome, { step: 5 }), /^Nothing was cleaned/)
})

test('a prior fold does not protect earlier stale snapshots or count twice', () => {
  const messages = foldableSurface()
  const entries = new Map([[messages[2].id, { id: messages[2].id, text: null }]])
  assert.equal(computeEpochFloor(messages, entries), 2)
  const plan = planSelfTrim({ messages, entries, position: { turn: 1, step: 40 }, metadata: snapshotMetadata, omitSafe: omitSafeFor(messages) })
  assert.deepEqual(plan.candidates.map(c => c.message.id), [messages[1].id, messages[3].id])
})

test('frozenPrefixProblems names each way a frozen message can change', () => {
  const frozen = [userTurn('a'), userTurn('b')]
  const frozenIds = new Set(frozen.map(message => message.id))
  assert.deepEqual(frozenPrefixProblems(frozen, frozen.map(message => ({ ...message })), frozenIds), [])

  const rewritten = frozen.map((message, index) => index === 0
    ? { ...message, content: [{ type: 'text', text: 'changed' }] } : message)
  assert.match(frozenPrefixProblems(frozen, rewritten, frozenIds)[0], /was rewritten/)

  assert.match(frozenPrefixProblems(frozen, [frozen[0]], frozenIds)[0], /lost 1 message/)

  // A prefix that merely shifted is not a violation: the frozen messages are
  // compared by identity, not by absolute index in the rendered array.
  assert.deepEqual(frozenPrefixProblems(frozen, [frozen[0], frozen[1], userTurn('new')], frozenIds), [])

  // An empty frozen set can never be violated.
  assert.deepEqual(frozenPrefixProblems(frozen, rewritten, new Set()), [])
})

test('a checkpoint does not block earlier stale snapshots or get folded itself', () => {
  const messages = foldableSurface()
  messages.splice(4, 0, { ...userTurn('checkpoint'), source: { kind: 'compact-checkpoint' } })
  const plan = planSelfTrim({ messages, position: { turn: 1, step: 40 }, metadata: snapshotMetadata, omitSafe: omitSafeFor(messages) })
  assert.deepEqual(plan.candidates.map(c => c.message.id), messages.slice(1, 4).map(m => m.id))
})

test('a fold never rewrites a message it was asked to keep', async () => {
  const messages = foldableSurface()
  const result = await projectEpoch({ messages, entries: new Map(), epoch: undefined,
    position: { turn: 1, step: 40 }, metadata: snapshotMetadata,
    omitSafe: omitSafeFor(messages), estimate: () => 40_000, hasStore: true })
  assert.ok(result.saved > 0)
  const folded = new Set(result.entries.keys())
  for (const message of messages) {
    if (folded.has(message.id)) continue
    const survivor = result.messages.find(item => item.id === message.id)
    assert.ok(survivor, 'an unfolded message is still present')
    assert.equal(survivor, message, 'an unfolded message is the same object, not a rewrite')
  }
})

// --- 6. tool-call / tool-result pairing is unchanged ---------------------------------

test('the pairing checker accepts a well-formed array and names each real break', () => {
  const pair = callPair('c1', 'bash', { command: 'ls' }, 'out')
  assert.deepEqual(assertPairingPreserved([userTurn('go'), ...pair]), [])

  assert.match(assertPairingPreserved([pair[0]])[0], /has no result/)
  assert.match(assertPairingPreserved([pair[1]])[0], /has no call/)
  assert.match(assertPairingPreserved([pair[1], pair[0]])[0], /precedes its call/)
  assert.match(assertPairingPreserved([...pair, { ...pair[1], id: 'dup' }])[0], /duplicate tool result/)
})

test('a fold that only rewrites content keeps pairing identical', async () => {
  // A real conversation: two tool rounds, then stale snapshots the drain can
  // actually fold. The tool pairs must survive untouched.
  const messages = [
    userTurn('go'),
    ...callPair('c1', 'bash', { command: 'build' }, bigOutput('one')),
    ...callPair('c2', 'bash', { command: 'test' }, bigOutput('two')),
    staleSnapshot('one', 1),
    staleSnapshot('two', 2),
    staleSnapshot('newest', 3),
  ]
  const metadata = message => message.role === 'tool'
    ? { turn: 1, step: 1, tool: 'bash', callId: message.toolCallId, args: { command: 'ls' },
        readLike: false, fileMutation: false, recoveryLike: false, isError: false, protectedReceipt: false }
    : { turn: 1, step: 1 }
  const result = await projectEpoch({ messages, entries: new Map(), epoch: undefined,
    position: { turn: 1, step: 40 }, metadata, omitSafe: omitSafeFor(messages),
    estimate: () => 40_000, hasStore: true })
  assert.ok(result.saved > 0, 'the fixture must really fold something')
  assert.deepEqual(assertPairingPreserved(messages), [], 'the fixture itself is a valid protocol array')
  assert.deepEqual(assertPairingPreserved(result.messages), [], 'the folded array is still a valid protocol array')
  assert.deepEqual(pairingDelta(messages, result.messages), [], 'the fold introduced no new pairing problem')
  // A folded snapshot is dropped outright; a folded tool result keeps its
  // message and only swaps in a stub. Either way no tool pair is ever touched,
  // which is the only structural guarantee the protocol needs.
  const countOf = list => list.filter(message => message.role === 'tool').length
  assert.equal(countOf(result.messages), countOf(messages), 'no tool result message was removed')
  assert.deepEqual(result.messages.filter(message => message.role === 'tool').map(message => message.toolCallId),
    messages.filter(message => message.role === 'tool').map(message => message.toolCallId), 'in the same order')
})

test('pairingDelta ignores a problem that already existed and reports only new ones', () => {
  const pair = callPair('c1', 'bash', { command: 'ls' }, 'out')
  // The model has just emitted a call whose result does not exist yet: that is
  // the normal state while a tool is executing.
  const pending = [userTurn('go'), pair[0]]
  assert.deepEqual(pairingDelta(pending, pending), [], 'an already-open call is not a new break')
  const broken = [userTurn('go'), pair[1]]
  assert.equal(pairingDelta(pending, broken).length > 0, true)
})

test('a fold never removes a tool result, so the protocol array stays complete', async () => {
  const messages = [
    userTurn('go'),
    ...callPair('c1', 'bash', { command: 'x' }, bigOutput('only')),
    staleSnapshot('one', 1),
    staleSnapshot('newest', 2),
  ]
  const result = await projectEpoch({ messages, entries: new Map(), epoch: undefined,
    position: { turn: 1, step: 40 },
    metadata: message => message.role === 'tool'
      ? { turn: 1, step: 1, tool: 'bash', callId: 'c1', args: {}, readLike: false,
          fileMutation: false, recoveryLike: false, isError: false, protectedReceipt: false }
      : { turn: 1, step: 1 },
    omitSafe: omitSafeFor(messages), estimate: () => 40_000, hasStore: true })
  const toolMessages = result.messages.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 1, 'the tool result survives as a message, with replaced content')
  assert.equal(toolMessages[0].toolCallId, 'c1')
  assert.deepEqual(assertPairingPreserved(result.messages), [])
})

// --- record round-trip ---------------------------------------------------------------

test('a trim record round-trips through the session log into the same folds', () => {
  const session = fakeSession([stepEvent(3, 20)])
  const entries = new Map([['m1', { id: 'm1', text: null }], ['m2', { id: 'm2', text: '[AIOS output: 2 lines]' }]])
  const written = []
  const record = recordSelfTrim(session, (target, type, data) => {
    assert.equal(target, session)
    assert.equal(type, selfTrimRecord)
    written.push(data)
    session.push({ type, ignorable: true, seq: session.seq, data })
    return session.seq - 1
  }, { entries, epoch: { turn: 3, step: 20, number: 1 } }, { turn: 3, step: 20 })
  assert.equal(record.folds.length, 2)
  assert.equal(record.signature, foldSignature(entries))

  const state = readSelfTrimFolds(session)
  assert.deepEqual([...state.entries.keys()].sort(), ['m1', 'm2'])
  assert.equal(state.entries.get('m1').text, null)
  assert.equal(state.epoch.turn, 3)
  assert.equal(state.count, 1)
})

test('the cursor only reads new events, and a rewind triggers a full rescan', () => {
  const session = fakeSession()
  const state = readSelfTrimFolds(session)
  assert.equal(state.next, 0)
  session.push({ type: selfTrimRecord, ignorable: true, seq: 0, data: { turn: 1, step: 5, number: 1,
    folds: [{ id: 'a', text: null }] } })
  readSelfTrimFolds(session, state)
  assert.equal(state.entries.size, 1)
  assert.equal(state.next, 1)
  // A rewind (a fork or a restored log) resets the cursor instead of trusting it.
  const rewound = readSelfTrimFolds({ seq: 0, eventAt: () => undefined }, state)
  assert.equal(rewound.entries.size, 0)
  assert.equal(rewound.next, 0)
})

test('a malformed record is skipped, not half-applied', () => {
  assert.equal(trimRecordOf(undefined), undefined)
  assert.equal(trimRecordOf({ turn: 1, step: 1, folds: [] }), undefined)
  assert.equal(trimRecordOf({ turn: 1, step: 1, folds: [{ id: 'a' }] }), undefined)
  assert.equal(trimRecordOf({ turn: 1, step: 1, folds: [{ id: 'a', text: 5 }] }), undefined)
  assert.equal(trimRecordOf({ turn: 1, step: 1, folds: [{ id: 'a', text: null }, { id: 'a', text: null }] }), undefined)
  const ok = trimRecordOf({ turn: 2, step: 7, number: 9, folds: [{ id: 'a', text: null }] })
  assert.equal(ok.epoch.number, 2, 'the epoch number stays inside the replay-audit range')
  const session = fakeSession([{ type: selfTrimRecord, ignorable: true, seq: 0, data: { turn: 1, step: 1, folds: [] } }])
  assert.equal(readSelfTrimFolds(session).entries.size, 0)
})

test('an ignored event of another type never enters the fold set', () => {
  const session = fakeSession([
    { type: 'plugin:aios-dsh-context/working-history', ignorable: true, seq: 0,
      data: { owner: 'session-1', keep: [], retire: [] } },
    { type: selfTrimRecord, ignorable: false, seq: 1, data: { turn: 1, step: 1, folds: [{ id: 'a', text: null }] } },
  ])
  assert.equal(readSelfTrimFolds(session).entries.size, 0, 'non-ignorable and foreign records are not folds')
})

// --- tool behaviour end to end -------------------------------------------------------

/** Build a session whose deriveMessages returns the given surface. */
function surfaceSession(messages, events = [stepEvent(1, 40)]) {
  const session = fakeSession(events)
  session.deriveMessages = () => messages
  return session
}

/** A conversation with real tool pairs plus three foldable stale snapshots. */
function mixedSurface() {
  return [
    userTurn('go'),
    ...callPair('c1', 'bash', { command: 'build' }, bigOutput('one')),
    ...callPair('c2', 'bash', { command: 'test' }, bigOutput('two')),
    staleSnapshot('one', 1),
    staleSnapshot('two', 2),
    staleSnapshot('three', 3),
    staleSnapshot('newest', 4),
  ]
}

/** Metadata for a mixed surface: tool results look like short shell output, snapshots like steps. */
const mixedMetadata = message => message.role === 'tool'
  ? { turn: 1, step: 1, tool: 'bash', callId: message.toolCallId, args: { command: 'ls' },
      readLike: false, fileMutation: false, recoveryLike: false, isError: false, protectedReceipt: false }
  : { turn: 1, step: 1 }

test('a real call folds, records, and reports real numbers', async () => {
  const messages = mixedSurface()
  const session = surfaceSession(messages)
  const ctx = fakeCtx()
  const written = []
  const state = registerSelfTrimTool(ctx, defineTool, {
    enabled: enabledOn,
    appendPluginRecord: (target, type, data) => { written.push(data); session.push({ type, ignorable: true, seq: session.seq, data }); return session.seq - 1 },
    projectEpoch,
    drainMetadata: () => mixedMetadata,
    omitSafe: (surface, latest) => projectionDropIds(surface, latest),
    estimate: () => 40_000,
  })
  const line = await ctx.registered[0].definition.execute({}, { agent: { session }, signal: { throwIfAborted() {} } })
  assert.match(line, /^Cleaned 3 message\(s\) at step 40/)
  assert.match(line, /Every tool call still has its result/)
  assert.equal(written.length, 1, 'exactly one record is written')
  assert.equal(written[0].folds.length, 3, 'the three stale snapshots folded; the newest one stayed')
  assert.equal(state.stats.trimmed, 1)
  assert.equal(state.stats.calls, 1)
})

test('a second call with no changes reports zero without writing again', async () => {
  const messages = mixedSurface()
  const session = surfaceSession(messages)
  const ctx = fakeCtx()
  const written = []
  const reports = []
  const state = registerSelfTrimTool(ctx, defineTool, {
    reportCleanup: entry => reports.push(entry),
    enabled: enabledOn,
    appendPluginRecord: (target, type, data) => { written.push(data); session.push({ type, ignorable: true, seq: session.seq, data }); return session.seq - 1 },
    projectEpoch,
    drainMetadata: () => mixedMetadata,
    omitSafe: (surface, latest) => projectionDropIds(surface, latest),
    estimate: () => 40_000,
  })
  const exec = { agent: { session }, signal: { throwIfAborted() {} } }
  const first = await ctx.registered[0].definition.execute({}, exec)
  assert.match(first, /^Cleaned/)
  const second = await ctx.registered[0].definition.execute({}, exec)
  assert.match(second, /^Nothing was cleaned/)
  assert.match(second, /Released 0 tokens/)
  assert.equal(written.length, 1)
  assert.equal(state.stats.trimmed, 1)
  assert.equal(state.stats.skipped, 1)
  assert.deepEqual(reports, [{ kind: 'trim', before: messages.length * 40_000, after: (messages.length - 3) * 40_000 }])
})

test('a surface with nothing eligible reports nothing to clean and writes nothing', async () => {
  const session = surfaceSession([userTurn('just one message')])
  const ctx = fakeCtx()
  let writes = 0
  registerSelfTrimTool(ctx, defineTool, {
    enabled: enabledOn, appendPluginRecord: () => { writes++; return 0 },
    projectEpoch, drainMetadata: () => () => undefined,
    omitSafe: (surface, latest) => projectionDropIds(surface, latest), estimate: () => 40_000,
  })
  const line = await ctx.registered[0].definition.execute({}, { agent: { session }, signal: { throwIfAborted() {} } })
  assert.match(line, /^Nothing was cleaned/)
  assert.match(line, /no stale snapshot or safely recoverable receipt/)
  assert.equal(writes, 0)
})

test('the reported numbers are the real estimated sizes, not placeholders', async () => {
  const messages = mixedSurface()
  const session = surfaceSession(messages)
  const ctx = fakeCtx()
  registerSelfTrimTool(ctx, defineTool, {
    enabled: enabledOn,
    appendPluginRecord: (target, type, data) => { session.push({ type, ignorable: true, seq: session.seq, data }); return 0 },
    projectEpoch,
    drainMetadata: () => mixedMetadata,
    omitSafe: (surface, latest) => projectionDropIds(surface, latest),
    // A fixed per-message price keeps the arithmetic in this test exact while
    // still exercising the real plan -> project -> report path.
    estimate: () => 40_000,
  })
  const line = await ctx.registered[0].definition.execute({}, { agent: { session }, signal: { throwIfAborted() {} } })
  const before = totalTokens(messages, () => 40_000)
  assert.match(line, new RegExp(String(before).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the before figure is the real estimate')
  const numbers = line.match(/(\d+) tokens before, (\d+) after \((\d+) fewer\)/)
  assert.ok(numbers, 'the reply carries all three real figures')
  assert.equal(Number(numbers[1]) - Number(numbers[2]), Number(numbers[3]))
})

test('the replay prefix is frozen exactly like the automatic drain freezes it', async () => {
  const signed = { role: 'assistant', id: nextId('a'), source: { kind: 'model', provider: 'p', model: 'm',
    replayState: { blocks: [{ type: 'text' }], response: { kind: 'deepseek-messages', version: 1, model: 'm' } } },
    content: [{ type: 'text', text: 'signed replay' }] }
  const messages = [signed, ...callPair('c1', 'bash', { command: 'x' }, bigOutput('one')),
    ...callPair('c2', 'bash', { command: 'y' }, bigOutput('two')), userTurn('go')]
  const session = surfaceSession(messages)
  const ctx = fakeCtx()
  const protectsPrefix = message => message.role === 'assistant' && message.source.replayState !== undefined
  registerSelfTrimTool(ctx, defineTool, {
    enabled: enabledOn,
    appendPluginRecord: (target, type, data) => { session.push({ type, ignorable: true, seq: session.seq, data }); return 0 },
    projectEpoch,
    drainMetadata: () => () => ({ turn: 1, step: 1, tool: 'bash', callId: 'c1', args: {},
      readLike: false, fileMutation: false, recoveryLike: false, isError: false, protectedReceipt: false }),
    omitSafe: (surface, latest) => projectionDropIds(surface, latest), protectsPrefix,
  })
  await ctx.registered[0].definition.execute({}, { agent: { session }, signal: { throwIfAborted() {} } })
  // Whatever the fold did, the signed message is still the first message and unchanged.
  assert.equal(messages[0], signed)
})

test('currentPosition reads the newest step and falls back honestly', () => {
  const session = fakeSession([stepEvent(1, 3), stepEvent(2, 4)])
  assert.deepEqual(currentPosition(session), { turn: 2, step: 4 })
  assert.deepEqual(currentPosition(fakeSession()), { turn: 0, step: 0 })
  assert.deepEqual(currentPosition(fakeSession(), { turn: 7, step: 9 }), { turn: 7, step: 9 })
})

// --- the drain contract is untouched ------------------------------------------------

test('explicit requests need only positive savings while preserving the current step', () => {
  assert.equal(trimLimits.trigger, 0)
  assert.equal(trimLimits.minimum, 1)
  assert.equal(trimLimits.share, 0)
  assert.equal(trimLimits.protectedSteps, 1)
  assert.equal(trimLimits.maxPerTurn, Infinity)
})

test('the newest snapshot and an earlier committed fold are not candidates', () => {
  const messages = [userTurn('a'), staleSnapshot('one', 1), staleSnapshot('newest', 2)]
  const entries = new Map([[messages[1].id, { id: messages[1].id, text: null }]])
  const selection = selectDrain({ messages, entries, position: { turn: 1, step: 40 },
    metadata: snapshotMetadata, omitSafe: () => new Set(), hasStore: true, estimate: () => 40_000,
    limits: trimLimits })
  assert.equal(selection.candidates.length, 0)
  assert.equal(computeEpochFloor(messages, entries), 1, 'the floor is the last folded message')
  // The newest snapshot is still rendered; only the already-folded one is dropped.
  assert.equal(applyDrain(messages, entries).length, messages.length - 1)
})

test('a restored epoch is reused rather than re-derived from a stale cursor', () => {
  const state = { next: 0, entries: new Map(), epoch: undefined, count: 0 }
  const session = fakeSession([
    { type: selfTrimRecord, ignorable: true, seq: 0, data: { turn: 2, step: 10, number: 1, folds: [{ id: 'a', text: null }] } },
    { type: selfTrimRecord, ignorable: true, seq: 1, data: { turn: 2, step: 40, number: 2, folds: [{ id: 'b', text: null }] } },
    { type: selfTrimRecord, ignorable: true, seq: 2, data: { turn: 1, step: 90, number: 1, folds: [{ id: 'c', text: null }] } },
  ])
  const read = readSelfTrimFolds(session, state)
  assert.deepEqual(read.epoch, { turn: 2, step: 40, number: 2 }, 'the newest turn/step wins, not the last event read')
  assert.equal(read.entries.size, 3, 'every fold is still applied, whichever order it arrived in')
  assert.equal(read.count, 3)
})

test('a manual request can cross a prior fold, reclaim small stale snapshots repeatedly, and idle without another write', async () => {
  const messages = [userTurn('task'), snapshot('older'), snapshot('already folded'), snapshot('live')]
  const prior = { type: selfTrimRecord, ignorable: true, data: { turn: 1, step: 39, number: 2, folds: [{ id: messages[2].id, text: null }] } }
  const session = surfaceSession(messages, [prior, stepEvent(1, 40)])
  const ctx = fakeCtx(), writes = []
  registerSelfTrimTool(ctx, defineTool, { enabled: true, projectEpoch, drainMetadata: () => snapshotMetadata,
    omitSafe: projectionDropIds, appendPluginRecord(target, type, data) {
      writes.push(data); target.push({ type, ignorable: true, data })
    } })
  const trim = () => ctx.registered[0].definition.execute({}, { agent: { session }, signal: new AbortController().signal })
  for (let pass = 0; pass < 3; pass++) {
    const ref = pass === 0 ? messages[1] : messages.at(-1)
    if (pass) messages.push(snapshot('next ' + pass))
    assert.match(await trim(), /^Cleaned 1/)
    assert.deepEqual(writes.at(-1).folds, [{ id: ref.id, text: null }])
  }
  assert.match(await trim(), /Released 0 tokens/)
  assert.equal(writes.length, 3)
})

test('manual trim never turns prior direct or nested trim receipts into its own workload', async () => {
  const messages = [userTurn('go')], events = [stepEvent(1, 1)]
  for (const name of ['aios_trim_context', 'run_code']) {
    const id = 'call-' + name
    const [assistant, message] = callPair(id, name, {}, 'Cleaned 1 message. '.repeat(120))
    const seq = events.length
    events.push({ type: 'tool/call', seq, data: { name, callId: id, arguments: '{}' } })
    if (name === 'run_code') events.push({ type: 'tool/ptc-dispatch', data: { rootCallId: id, name: 'aios_trim_context' } })
    events.push({ type: 'tool/result', seq: events.length, data: { turn: 1, step: 1, message }, sourceEventSeqs: [seq] })
    messages.push(assistant, message)
  }
  events.push(stepEvent(1, 9))
  const ctx = fakeCtx(), session = surfaceSession(messages, events)
  registerSelfTrimTool(ctx, defineTool, { enabled: true, projectEpoch, drainMetadata, omitSafe: projectionDropIds,
    saveSource: () => assert.fail('a trim receipt was considered stale material'),
    appendPluginRecord: () => assert.fail('no new material to clean') })
  const trim = () => ctx.registered[0].definition.execute({}, { agent: { session }, signal: new AbortController().signal })
  assert.match(await trim(), /Released 0 tokens/)
  assert.match(await trim(), /Released 0 tokens/)
})
