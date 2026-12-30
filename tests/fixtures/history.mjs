import { registryFixture, defineTool } from './rc1-tools.mjs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../../', import.meta.url)
const lib = file => import(new URL('lib/' + file + '.js', root))
const { registerReceiptHints } = await lib('working-history')
const { committedMessages, protectsReplayPrefix, registerRuntimeContextRequestPruning, createRequestMaintenance } = await lib('request-maintenance')
const { createSwitches } = await lib('switches')
const { drainMetadata } = await lib('epoch-drain')
const { canSuggestRetire } = await lib('critical-history')
const { reconstructProjectedRequest, requestProjectionRecord } = await lib('request-audit')
const text = body => [{ type: 'text', text: body }]
const config = { provider: 'llm', model: 'script' }

// Same registry and request lifecycle as receipt-hints, with an in-memory event log and no transport.
function fixture(events = []) {
  const nodes = events.filter(e => e.surfaceOp === 'append').map(e => e.seq)
  const session = {
    header: { id: 'history-edit' }, get seq() { return events.length }, eventAt: seq => events[seq],
    surface: { nodes, contentGeneration: 1 }, toolHistory: () => [],
    deriveMessages: () => nodes.map(ref => events[ref].data.message ?? events[ref].data),
  }
  function append(type, data, extra = {}) {
    const seq = events.length
    if (extra.surfaceOp === 'append') nodes.push(seq)
    events.push({ seq, type, data, ...extra })
    return seq
  }
  const record = (_, type, data) => append(type, data, { ignorable: true })
  const agent = { session, options: { ...config }, frozenMessages: new WeakSet() }
  const exec = { agent, signal: new AbortController().signal, token: Symbol(), callId: 'child', rootCallId: 'root' }
  const switches = createSwitches({}), owner = registryFixture()
  let definition
  registerReceiptHints(owner.ctx, spec => { definition = spec; return defineTool(spec) }, {
    enabled: switches.receiptHints, permit: route => route.provider === 'llm', canRecover: () => true,
    drainEnabled: switches.epochDrain, appendPluginRecord: record, committedMessages, protectsPrefix: protectsReplayPrefix,
    drainMetadata, canSuggestRetire,
  })
  registerRuntimeContextRequestPruning(agent, () => true, audit => record(session, requestProjectionRecord, audit))
  const run = input => definition.execute(input, exec)
  async function build(location = { turn: 2, step: events.length + 1 }) {
    append('step/start', location)
    const controller = createRequestMaintenance(agent, location, exec.signal, undefined, {
      scopedCompaction: () => undefined, freezeMessage: Object.freeze, markRequest: request => request,
    })
    const request = await controller.build(undefined, () => ({ header: { config }, contextWindow: 272000 }))
    controller.submitted(request, { ...location, attempt: 0 })
    return request.messages
  }
  const surface = { surfaceOp: 'append' }
  const user = (id, body, kind = 'user') => append('user/message', { id, role: 'user', source: { kind }, content: text(body) }, surface)
  function assistant(id, content, source = { kind: 'model', ...config }, started) {
    const location = started ?? { turn: 1, step: events.length + 1 }
    if (!started) append('step/start', location)
    return append('assistant/message', { ...location, message: { id, role: 'assistant', source, content } }, surface)
  }
  function receipt() {
    const path = resolve('work', 'sample.txt'), callId = 'outer-read'
    const args = JSON.stringify({ code: 'return tools.read({file_path:' + JSON.stringify(path) + '})' })
    const callRef = assistant('call', [{ type: 'tool-call', id: callId, name: 'run_code', arguments: args }])
    const { turn, step } = events[callRef].data
    const call = append('tool/call', { turn, step, callId, name: 'run_code', arguments: args })
    const dispatch = { rootCallId: callId, parentCallId: callId, subCallId: 'read-one', name: 'read', arguments: { file_path: path } }
    append('tool/ptc-dispatch-start', dispatch)
    append('tool/ptc-dispatch', { ...dispatch, isError: false })
    const message = { id: 'result', role: 'tool', toolCallId: callId, content: text('sample data '.repeat(40)), isError: false }
    const result = append('tool/result', { turn, step, message }, { ...surface, sourceEventSeqs: [call] })
    return { callRef, result }
  }
  if (!events.length) append('request/header', { reason: 'initial', header: { config } })
  return { events, session, agent, user, assistant, receipt, run, build, reopen: () => fixture(structuredClone(events)) }
}

function sample() {
  const f = fixture()
  const old = f.user('archive', '样本甲的水温是二十度。'.repeat(20))
  const { callRef, result } = f.receipt()
  const reply = f.assistant('reply', text('样本乙的水温是十八度。'.repeat(20)))
  const latest = f.user('latest', '请写一首描写秋天的短诗。')
  const refs = [old, reply, result]
  const before = structuredClone(f.session.deriveMessages())
  return { ...f, old, reply, callRef, result, latest, refs, before }
}

export { fixture, sample, text, config, committedMessages, reconstructProjectedRequest, requestProjectionRecord }
