import { SWITCH_BY_ID } from './switches.js'
import { registerWhen } from './rc1-tools.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { protectedWorkingReceiptSeqs } from './working-history.js'
import { decisionOf, requestProjectionRecord, validFolds } from './request-audit.js'
import { applyDrain, bindDrainSources, estimateMessage, selectDrain } from './epoch-drain.js'

export const selfTrimRecord = 'plugin:aios-dsh-context/self-trim'

export const selfTrimTool = 'aios_trim_context'

// Explicit requests can reclaim earlier history. Protect the current tool step.
export const trimLimits = Object.freeze({ manual: true, trigger: 0, minimum: 1, share: 0, protectedSteps: 1,
  cooldown: 0, maxPerTurn: Infinity })

const isCount = value => Number.isSafeInteger(value) && value >= 0

export function assertPairingPreserved(messages) {
  const calls = new Map()
  const results = new Map()
  const problems = []
  if (!Array.isArray(messages)) return ['messages is not an array']
  messages.forEach((message, index) => {
    for (const block of message?.content ?? []) {
      if (block?.type !== 'tool-call') continue
      if (typeof block.id !== 'string' || !block.id) problems.push('assistant at ' + index + ' has a tool-call without an id')
      else if (calls.has(block.id)) problems.push('duplicate tool-call ' + block.id)
      else calls.set(block.id, index)
    }
    if (message?.role !== 'tool') return
    const id = message.toolCallId
    if (typeof id !== 'string' || !id) problems.push('tool result at ' + index + ' has no toolCallId')
    else if (results.has(id)) problems.push('duplicate tool result for ' + id)
    else results.set(id, index)
  })
  for (const [id, index] of calls) {
    if (!results.has(id)) problems.push('tool-call ' + id + ' at ' + index + ' has no result')
  }
  for (const [id, index] of results) {
    const at = calls.get(id)
    if (at === undefined) problems.push('tool result for ' + id + ' at ' + index + ' has no call')
    else if (at > index) problems.push('tool result for ' + id + ' at ' + index + ' precedes its call at ' + at)
  }
  return problems
}

export function pairingDelta(before, after) {
  const remaining = new Map()
  for (const problem of assertPairingPreserved(before)) {
    remaining.set(problem, (remaining.get(problem) ?? 0) + 1)
  }
  const introduced = []
  for (const problem of assertPairingPreserved(after)) {
    const count = remaining.get(problem) ?? 0
    if (count > 0) remaining.set(problem, count - 1)
    else introduced.push(problem)
  }
  return introduced
}

export function frozenPrefixProblems(before, after, frozenIds) {
  const problems = []
  if (!(frozenIds instanceof Set) || !frozenIds.size) return problems
  const pick = list => (Array.isArray(list) ? list : []).filter(item => frozenIds.has(item?.id))
  const left = pick(before)
  const right = pick(after)
  if (left.length !== right.length) {
    problems.push('the frozen prefix lost ' + (left.length - right.length) + ' message(s)')
  }
  const limit = Math.min(left.length, right.length)
  for (let index = 0; index < limit; index++) {
    if (left[index].id !== right[index].id) {
      problems.push('the frozen prefix reordered at ' + index + ': ' + left[index].id + ' became ' + right[index].id)
      continue
    }
    if (JSON.stringify(left[index].content) !== JSON.stringify(right[index].content)) {
      problems.push('message ' + left[index].id + ' inside the frozen prefix was rewritten')
    }
  }
  return problems
}

export function foldSignature(entries) {
  const rows = [...entries]
    .filter(([, entry]) => entry && typeof entry.id === 'string')
    .map(([id, entry]) => [id, entry.text === null ? null : String(entry.text)])
    .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)
  return createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex')
}

export function trimRecordOf(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  const { turn, step, folds } = data
  if (!isCount(turn) || !isCount(step) || !validFolds(folds)) return
  const entries = folds.map(({ id, text }) => ({ id, text }))
  const number = Number.isSafeInteger(data.number) && data.number > 0 ? Math.min(2, data.number) : 1
  return { turn, step, epoch: { turn, step, number }, folds: entries }
}

export function readSelfTrimFolds(session, state) {
  let current = state
  if (!current || current.next > session.seq) {
    current = { next: 0, entries: new Map(), epoch: undefined, count: 0 }
  }
  for (; current.next < session.seq; current.next++) {
    const event = session.eventAt(current.next)
    if (event?.ignorable !== true || event.type !== selfTrimRecord) continue
    const record = trimRecordOf(event.data)
    if (!record) continue
    for (const entry of record.folds) current.entries.set(entry.id, entry)
    current.count++
    if (atLeastAsRecent(record.epoch, current.epoch)) current.epoch = record.epoch
  }
  return current
}

const epochs = new WeakMap()
const activeTrims = new WeakSet()

function atLeastAsRecent(epoch, previous) {
  return epoch && (!previous || epoch.turn > previous.turn ||
    epoch.turn === previous.turn && epoch.step >= previous.step)
}

// The automatic projection is cumulative. Manual trim records can land between attempts.
export function readEpoch(session, warn) {
  let state = epochs.get(session)
  if (!state || state.manual?.next > session.seq) {
    let decision
    for (let seq = session.seq - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq)
      if (event?.ignorable !== true || event.type !== requestProjectionRecord
        || ![3, 4].includes(event.data?.version) || !event.data.drainEpoch) continue
      try { decision = decisionOf(event) }
      catch (error) {
        warn?.(JSON.stringify({ event: 'aios-context/drain-replay-rejected', seq, reason: String(error) }))
        continue
      }
      break
    }
    state = { epoch: decision?.drainEpoch, entries: new Map(decision?.foldedMessages.map(entry => [entry.id, entry])) }
    epochs.set(session, state)
  }
  const count = state.manual?.count ?? 0
  const manual = state.manual = readSelfTrimFolds(session, state.manual)
  if (manual.count !== count) {
    state.entries = new Map([...state.entries, ...manual.entries])
    if (atLeastAsRecent(manual.epoch, state.epoch)) state.epoch = manual.epoch
  }
  return state
}

export function commitEpoch(session, { entries, epoch }) {
  epochs.set(session, { entries, epoch, manual: epochs.get(session)?.manual })
}

export function planSelfTrim({ messages, entries = new Map(), epoch, position, metadata, omitSafe, isProtected,
  hasStore = true, limits = trimLimits, estimate = estimateMessage } = {}) {
  if (!Array.isArray(messages) || !position || !isCount(position.turn) || !isCount(position.step)) {
    return { status: 'empty', reason: 'no-position' }
  }
  // Count only the snapshots and receipts the selector actually visited.
  // No extra pass over history to explain an empty result.
  let inspected = 0, protectedCount = 0
  const selection = selectDrain({ messages, entries, epoch, position, omitSafe,
    metadata(message) {
      const meta = metadata(message)
      inspected++
      if (meta?.referenced) protectedCount++
      return meta
    },
    isProtected(message) {
      if (!isProtected?.(message)) return false
      protectedCount++
      return true
    },
    estimate, hasStore, limits })
  if (!selection) return { status: 'empty', reason: 'not-ready' }
  const { floorIndex, latest } = selection
  if (!selection.candidates.length) {
    return {
      status: 'empty',
      reason: selection.upperBound > 0 ? 'below-cutoff' : 'nothing-reclaimable',
      floorIndex,
      inspected, protectedCount,
      upperBound: selection.upperBound,
      cutoff: selection.cutoff,
    }
  }
  return { status: 'trimmed', floorIndex, candidates: selection.candidates, selection, latest,
    limits, metadata, omitSafe, isProtected, estimate, messages, entries, epoch, position, hasStore }
}

export async function runSelfTrim({ plan, projectEpoch, messages, entries, epoch, position, saveSource,
  canRotateSource, fitsPreview } = {}) {
  if (plan?.status !== 'trimmed' || typeof projectEpoch !== 'function') {
    return { status: plan?.status ?? 'empty', plan, changed: false }
  }
  const before = entries instanceof Map ? entries.size : 0
  const stats = {}
  const result = await projectEpoch({
    messages, entries, epoch, position,
    selection: plan.messages === messages && plan.entries === entries && plan.epoch === epoch
      && plan.position === position && plan.hasStore === Boolean(saveSource) ? plan.selection : undefined,
    metadata: plan.metadata, omitSafe: plan.omitSafe, isProtected: plan.isProtected,
    estimate: plan.estimate, limits: plan.limits, saveSource, canRotateSource, fitsPreview, stats,
  })
  const changed = Boolean(result && Number.isFinite(result.saved) && result.saved > 0
    && result.entries instanceof Map && result.entries.size > before)
  if (!changed) return { status: 'empty', reason: 'unverified-saving', plan, changed: false, stats }
  return { status: 'trimmed', plan, changed: true, ...result, stats }
}

export function recordSelfTrim(session, appendPluginRecord, result, position) {
  const folds = [...result.entries.values()].map(entry => ({ id: entry.id, text: entry.text }))
  const record = {
    version: 1,
    owner: session.header?.id,
    turn: position.turn,
    step: position.step,
    number: Math.min(2, result.epoch?.number ?? 1),
    folds,
    signature: foldSignature(result.entries),
  }
  appendPluginRecord(session, selfTrimRecord, record)
  return record
}

export function totalTokens(messages, estimate = estimateMessage) {
  if (!Array.isArray(messages) || typeof estimate !== 'function') return undefined
  let total = 0
  for (const message of messages) total += estimate(message)
  return total
}

export function describeTrim(outcome, { before, after, step, folded } = {}) {
  const unchanged = Number.isFinite(before)
    ? ' Estimated message size was ' + before + ' tokens before, ' + before + ' after. Released 0 tokens.'
    : ' Released 0 tokens.'
  if (outcome?.status === 'empty') {
    if (outcome.reason === 'busy') return 'Nothing was cleaned. Another trim is in progress.' + unchanged
    if (outcome.reason === 'protected') return 'Nothing was cleaned. A selected message is now protected.' + unchanged
    if (outcome.reason === 'unverified-saving') return 'Nothing was cleaned. Verified recovery and net savings did not meet '
      + 'the batch threshold (' + (outcome.cutoff ?? outcome.plan?.selection?.cutoff ?? 0) + ' tokens).' + unchanged
    const detail = outcome.inspected === undefined ? '' : ' (' + outcome.inspected + ' snapshots or receipts checked, '
      + outcome.protectedCount + ' protected)'
    const why = outcome.reason === 'below-cutoff'
      ? 'the eligible content is below the minimum saving threshold (' + (outcome.cutoff ?? 0) + ' tokens)'
        + (outcome.upperBound === undefined ? '' : ', at most ' + outcome.upperBound + ' tokens available')
      : outcome.reason === 'nothing-reclaimable'
        ? 'no stale snapshot or safely recoverable receipt qualified' + detail
        : outcome.reason === 'no-position'
          ? 'this context has no step position to trim at'
          : outcome.reason === 'not-ready'
            ? 'this step has no trim position yet'
            : 'the request surface is not ready to be trimmed'
    return 'Nothing was cleaned: ' + why + '.' + unchanged
  }
  if (outcome?.status !== 'trimmed') {
    return 'Nothing was cleaned: the host returned no usable outcome.' + unchanged
  }
  const count = folded ?? outcome.folded ?? 0
  const saved = Number.isFinite(before) && Number.isFinite(after) ? Math.max(0, before - after) : undefined
  return 'Cleaned ' + count + ' message(s) at step ' + (step ?? '?') + '. Estimated message size was '
    + (Number.isFinite(before) ? before : '?') + ' tokens before, ' + (Number.isFinite(after) ? after : '?') + ' after'
    + (saved === undefined ? '' : ' (' + saved + ' fewer). Estimated release of ' + saved + ' tokens')
    + '. Every tool call still has its result.'
}

export function currentPosition(session, fallback) {
  if (session && Number.isSafeInteger(session.seq)) {
    for (let seq = session.seq - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq)
      if (event?.type === 'step/start'
        && Number.isSafeInteger(event.data?.turn) && Number.isSafeInteger(event.data?.step)) {
        return { turn: event.data.turn, step: event.data.step }
      }
    }
  }
  if (fallback && Number.isSafeInteger(fallback.turn) && Number.isSafeInteger(fallback.step)) return fallback
  return { turn: 0, step: 0 }
}

export function registerSelfTrimTool(ctx, defineTool, options = {}) {
  const { enabled = SWITCH_BY_ID.get('selfManagedContext').fallback, appendPluginRecord, projectEpoch, drainMetadata, omitSafe,
    estimate = estimateMessage, permit = () => true, ledger, protectsPrefix, committedMessages } = options
  const state = ledger ?? { stats: { calls: 0, trimmed: 0, skipped: 0, lastLine: undefined } }
  const isEnabled = () => typeof enabled === 'function' ? enabled() : enabled === true

  async function trim(session, exec) {
    const position = currentPosition(session, exec.position)
    const { entries, epoch } = readEpoch(session, message => ctx.logger?.warn?.(message))
    const messages = session.deriveMessages()
    const prior = applyDrain(messages, entries)
    const visible = committedMessages?.(exec.agent) ?? prior
    const before = totalTokens(visible, estimate)
    const boundary = protectsPrefix ? messages.findLastIndex(protectsPrefix) : -1
    const protectedIds = new Set(messages.slice(0, boundary + 1).map(message => message.id))
    // Keep explicit edits and other presented receipts out of raw-history folds.
    const shown = new Map(visible.map(message => [message.id, message]))
    for (const message of messages) if (!shown.has(message.id) || message.role === 'tool'
      && !isDeepStrictEqual(message.content, shown.get(message.id).content)) protectedIds.add(message.id)
    function protectReferences() {
      for (const ref of protectedWorkingReceiptSeqs(session)) {
        const id = session.eventAt(ref)?.data?.message?.id
        if (id) protectedIds.add(id)
      }
    }
    protectReferences()
    const plan = planSelfTrim({
      messages, entries, epoch, position,
      metadata: drainMetadata?.(session, position) ?? (() => undefined),
      omitSafe: omitSafe && (latest => omitSafe(messages, latest)),
      isProtected: message => protectedIds.has(message.id),
      hasStore: Boolean(options.saveSource),
      estimate,
    })
    if (plan.status !== 'trimmed') return { ...plan, before }
    const result = await runSelfTrim({
      plan, projectEpoch, messages, entries, epoch, position,
      ...bindDrainSources(options, exec.agent, exec.toolStep, exec.signal),
    })
    if (!result.changed) return { ...result, before, cutoff: plan.selection.cutoff }
    exec.signal?.throwIfAborted?.()
    // Source storage can yield while a keep, edit or user citation arrives.
    protectReferences()
    const added = new Map([...result.entries].filter(([id]) => !entries.has(id)))
    for (const id of added.keys()) if (!shown.has(id) || protectedIds.has(id)) {
      return { status: 'empty', reason: 'protected', before }
    }
    const problem = pairingDelta(prior, result.messages)[0]
      ?? frozenPrefixProblems(prior, result.messages, protectedIds)[0]
    if (problem) throw new Error('AIOS self-trim refused to commit: ' + problem + '. Nothing was changed.')
    const after = totalTokens(applyDrain(visible, added), estimate)
    if (after >= before) return { status: 'empty', reason: 'unverified-saving', before, cutoff: plan.selection.cutoff }
    recordSelfTrim(session, appendPluginRecord, { entries: added, epoch: result.epoch }, position)
    return { status: 'trimmed', before, after, step: position.step, folded: added.size }
  }

  registerWhen(ctx, defineTool({
    name: selfTrimTool,
    description: 'Use only if the current task no longer needs stale snapshots and recoverable receipts in full. The host selects eligible items in bulk and reports savings or why none qualified.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
    async execute(_input, exec) {
      exec.signal?.throwIfAborted?.()
      const agent = exec.agent
      const session = agent?.session
      if (!isEnabled()) {
        throw new Error('Self-managed context is off. Turn on "Self-managed context" in the context plugin settings first.')
      }
      if (!session || typeof projectEpoch !== 'function' || typeof appendPluginRecord !== 'function'
        || !permit(agent.model?.current?.() ?? agent.options ?? {})) {
        throw new Error('Self-managed context is unavailable on this route.')
      }
      const { stats } = state
      stats.calls++
      let outcome
      if (activeTrims.has(session)) {
        outcome = { status: 'empty', reason: 'busy' }
      } else {
        activeTrims.add(session)
        try { outcome = await trim(session, exec) }
        finally { activeTrims.delete(session) }
      }
      if (outcome.status === 'trimmed') {
        stats.trimmed++
        options.reportCleanup?.({ kind: 'trim', before: outcome.before, after: outcome.after })
      } else stats.skipped++
      stats.lastLine = describeTrim(outcome, outcome)
      return stats.lastLine
    },
  }), agent => isEnabled() && Boolean(agent?.session) && permit(agent.model?.current?.() ?? agent.options ?? {}))
  return { stats: state.stats, ledger: state, tool: selfTrimTool, registered: true, dispose: () => {} }
}
