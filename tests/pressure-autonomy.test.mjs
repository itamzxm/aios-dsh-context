import assert from 'node:assert/strict'
import test from 'node:test'
import { archiveChoice, quoteInventory, preserveExchanges } from '../lib/compaction-history.js'
import { createHash } from 'node:crypto'
import { drainMetadata, projectEpoch } from '../lib/epoch-drain.js'
import { sourceUnits } from '../lib/receipt-contract.js'
import { describeTrim, planSelfTrim } from '../lib/self-trim.js'

const text = text => [{ type: 'text', text }]
const user = (seq, body) => ({ seq, type: 'user/message', data: { role: 'user', id: String(seq), source: { kind: 'user' }, content: text(body) } })
const reply = (seq, body) => ({ seq, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', id: String(seq), content: text(body) } } })

test('pressure drains verified cold receipts by net savings then cache position', async () => {
  const messages = [9000, 1900, 1900, 1900].map((size, i) => ({ id: String(i), role: 'tool', content: text('x'.repeat(size)) }))
  const saved = []
  const run = excluded => projectEpoch({ messages, position: { turn: 2, step: 10 }, entries: new Map(),
    metadata: m => ({ turn: 1, step: 1, stepsAgo: 10, seq: Number(m.id), tool: 'glob', referenced: excluded.has(m.id) }),
    critical: () => ({}), prefix: new Map(messages.map((m, i) => [m.id, i * 2500])),
    limits: { trigger: 0, protectedSteps: 8, minimum: 300, share: 0 },
    saveSource: item => {
      saved.push(item.message.id)
      return { sourceId: 100, unit: item.unit, first: item.first, last: item.first + sourceUnits(item.text, item.unit, false).length - 1 }
    },
  })
  const result = await run(new Set())
  assert.deepEqual(saved, ['0', '3', '2', '1'])
  assert.ok(result.saved >= 1600)
  const protectedResult = await run(new Set(['0', '1', '2', '3']))
  assert.equal(protectedResult.selection.upperBound, 0)
  assert.deepEqual(protectedResult.messages, messages)
  assert.deepEqual(saved, ['0', '3', '2', '1'])
})

test('repeated compaction does not quote removed or replaced human text or deleted proposals', () => {
  const events = [reply(0, 'deleted offer'), user(1, '同意删除旧提议'), user(2, 'obsolete'), user(3, 'keep exactly')]
  const session = { eventAt: seq => events[seq], surface: { nodes: [0, 1, 2, 3] } }
  const visible = new Map([['2', { ...events[2].data, content: text('fold') }], ['3', events[3].data]])
  const protectedSeqs = new Set()
  preserveExchanges(session, protectedSeqs, undefined, 4, visible)
  assert.equal(protectedSeqs.size, 0)
  const retain = (seqs, view) => quoteInventory(session, seqs, view, new Map([[0, 0], [1, 0]])).items.map(r => r.seq)
  assert.deepEqual(retain(session.surface.nodes, visible), [3])
  events.push({ type: 'compaction/summary', data: { compactionId: 'a', shadowedSeqs: session.surface.nodes, retainedUserSeqs: [3] } },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: 'a' } }, sourceEventSeqs: [4] })
  assert.deepEqual(retain([5], new Map()), [3])
  delete events[4].data.retainedUserSeqs
  assert.deepEqual(retain([5], new Map()), [])
})

test('the archive prompt never quotes a removed task from outside the selected range', () => {
  const events = [user(0, 'old task'), reply(1, 'done'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    user(3, 'removed tail'), user(4, 'current task')]
  const session = { eventAt: seq => events[seq], surface: { nodes: [0, 1, 3, 4] } }
  const visible = new Map([['0', events[0].data], ['1', events[1].data.message], ['4', events[4].data]])
  const choice = archiveChoice(session, [0, 1], 4, 'id', visible)
  assert.doesNotMatch(choice?.prompt ?? '', /removed tail/)
})

test('zero savings reports the examined suffix and protects citations without a second metadata pass', () => {
  const messages = ['frozen', 'cited', 'pinned'].map(id => ({ id, role: 'tool', content: text('data') }))
  let reads = 0
  const plan = planSelfTrim({ messages, entries: new Map([['frozen', { text: 'stub' }]]), position: { turn: 2, step: 10 },
    metadata(m) { reads++; return { referenced: m.id === 'cited' } }, isProtected: m => m.id === 'pinned' })
  assert.equal(reads, 2)
  assert.match(describeTrim(plan), /2 snapshots or receipts checked, 2 protected/)
  assert.match(describeTrim(plan), /Released 0 tokens/)
})

test('low-pressure native reads require full byte-equivalent coverage even after successful writes', async () => {
  for (const mode of ['covered', 'conflict', 'write', 'failed', 'partial', 'version', 'hash', 'protected', 'unavailable']) {
    const events = [], messages = [], path = 'C:/work/value.txt'
    const append = (type, data, extra) => events.push({ type, data, seq: events.length, ...extra }) - 1
    const session = { header: { id: mode }, get seq() { return events.length }, eventAt: i => events[i] }
    for (const id of ['old', 'new']) {
      const newer = id === 'new', write = newer && ['write', 'failed'].includes(mode)
      const step = newer ? 2 : 1
      append('step/start', { turn: 1, step })
      const call = append('tool/call', { callId: id, name: write ? 'write' : 'read', arguments: JSON.stringify({ file_path: path }) })
      const last = newer && mode === 'partial' ? 1 : 2
      const body = write ? 'write result' : '<path>' + path + '</path>\n<type>file</type>\n<content>\n1: ' + 'a'.repeat(2000) + (last === 2 ? newer && mode === 'conflict' ? '\n2: valuf' : '\n2: value' : '') + '\n</content>'
      if (!write) append('plugin:aios-dsh-context/read-range', { callId: id, path, version: newer && mode === 'version' ? 'v2' : 'v1',
        first: 1, last, isError: false, sha256: createHash('sha256').update(newer && mode === 'hash' ? 'wrong' : body).digest('hex') }, { ignorable: true })
      const message = { role: 'tool', toolCallId: id, id, content: text(body), isError: newer && mode === 'failed' }
      append('tool/result', { turn: 1, step, message }, { sourceEventSeqs: [call] })
      messages.push(message)
    }
    const position = { turn: 1, step: 3 }
    append('step/start', position)
    const run = () => projectEpoch({ session, messages, entries: new Map(), position, epoch: { ...position, number: 2 },
      metadata: drainMetadata(session, position), isProtected: m => mode === 'protected' && m.id === 'old',
      saveSource: () => mode === 'unavailable' ? undefined : { sourceId: 6, first: 1, last: 2, unit: 'line', filePath: path, fileVersion: 'v1' } })
    const result = await run()
    const expected = mode === 'covered'
    assert.equal(result.entries.has('old'), expected, mode)
    assert.equal(result.messages[1], messages[1], mode)
    if (expected) assert.deepEqual((await run()).messages, result.messages, 'unsubmitted proposal must remain retryable')
    else assert.deepEqual(result.messages, messages)
  }
})
