import { createHash } from 'node:crypto'
import { formatOmission, guidanceToolNames, isErrorOutput, isMarkdownPath, isProtectedReceipt } from './tool-preview.js'
import { byteLength, historySource, isRecoveryCoordinate, isVerifiedReadRange, recoveryPointer, recoveryTool, sourceUnits } from './receipt-contract.js'
import { protectedWorkingReceiptSeqs } from './working-history.js'
import { verifiedDuplicateRead } from './critical-history.js'

export const drainLimits = Object.freeze({ trigger: 150_000, minimum: 45_000, share: 0.35, protectedSteps: 8, cooldown: 12, maxPerTurn: 2 })

export function isSnapshot(message) {
  return message.role === 'user' && isSnapshotKind(message.source?.kind)
    && message.source.form === 'snapshot' && Array.isArray(message.source.sections)
    && message.content.every(block => block.type === 'text')
}

export const isSnapshotKind = kind => kind === 'runtime-context' || kind === 'time-context'

// The step meter appends a plain notice per gated step. It is not a snapshot: it has no
// sections, no replacement semantics, and its content changes every time. It rides the
// same reclamation path as a snapshot (non-latest ones may be dropped) through its own
// kind plus this shape check, which keeps isSnapshot answering exactly what it did
// before: only runtime-context/time-context snapshots.
export const isMeterKind = kind => kind === 'aios-meter'

export function isMeter(message) {
  return message.role === 'user' && isMeterKind(message.source?.kind)
    && Array.isArray(message.content) && message.content.length === 1
    && message.content.every(block => block.type === 'text' && typeof block.text === 'string')
}

// Kinds tracked by "latest of its kind wins"; adding one here widens dedupe and reclamation.
export const isTrackedKind = kind => isSnapshotKind(kind) || isMeterKind(kind)

export function latestSnapshots(messages) {
  const latest = new Map()
  for (const message of messages) if (message.role === 'user' && isTrackedKind(message.source?.kind)) latest.set(message.source.kind, message)
  return latest
}

export function estimateMessage(message) {
  return 4 + message.content.reduce((n, block) => n + 4 + Math.ceil((block.type === 'tool-call'
    ? block.arguments.length + block.name.length : (block.text ?? JSON.stringify(block)).length) / 4), 0)
}

export function applyDrain(messages, entries) {
  if (!entries.size) return messages
  return messages.flatMap(message => {
    const entry = entries.get(message.id)
    if (!entry) return [message]
    if (entry.text === null) return []
    return [{ ...message, content: [{ type: 'text', text: entry.text }] }]
  })
}

const existingOmission = /Full formatted result stored at:|tool result middle pruned|\[(?:AIOS output|AIOS discovery|AIOS read|AIOS read-dedup):/

export { isRecoveryCoordinate, isVerifiedReadRange } from './receipt-contract.js'

const drainLedgers = new WeakMap()
const fileMutationTools = new Set(['edit', 'write', 'apply_patch'])
const stepKey = ({ turn, step }) => turn + ':' + step
const normalizePath = path => typeof path === 'string' ? path.replace(/\\/g, '/') : ''

// Background maintenance alone uses this to skip previously scanned material.
export function computeEpochFloor(messages, entries) {
  let floor = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (entries?.has(m.id) || m.source?.kind === 'compact-checkpoint' || m.source?.kind === 'spine-checkpoint') {
      floor = i
    }
  }
  return floor
}

function resultMetadata(session, event) {
  const { message, turn, step } = event.data
  for (const seq of event.sourceEventSeqs ?? []) {
    const source = session.eventAt(seq)
    if (source?.type !== 'tool/call' || source.data.callId !== message.toolCallId) continue
    return { turn, step, tool: source.data.name, callId: message.toolCallId, rawArgs: source.data.arguments,
      seq: event.seq, callSeq: seq,
      value: event.data.value, isError: message.isError === true || Boolean(event.data.error),
      text: message.content.length === 1 && message.content[0].type === 'text' ? message.content[0].text : undefined }
  }
}

/** Follow durable event additions once, then price evidence only for visible candidates. */
function drainLedger(session) {
  let state = drainLedgers.get(session)
  if (!state || state.next > session.seq) {
    state = { next: 0, messages: new Map(), steps: new Map(), dispatches: new Map(), completed: new Set(), finished: new Set(),
      recoveryPages: new Map(), readRanges: new Map(), protectedReceipts: new Set(), position: undefined,
      readKeys: new Set(), changed: new Set(), repeated: new Set() }
    drainLedgers.set(session, state)
  }
  for (; state.next < session.seq; state.next++) {
    const event = session.eventAt(state.next)
    const data = event.data
    switch (event.type) {
      case 'turn/end':
        if (data.reason?.kind === 'completed') state.completed.add(data.turn)
        break
      case 'step/end':
        if (!data.error) state.finished.add(stepKey(data))
        break
      case 'assistant/message':
        if (data.message?.id) state.messages.set(data.message.id, { turn: data.turn, step: data.step })
        break
      case 'step/start': {
        state.position = data
        const key = stepKey(data)
        if (!state.steps.has(key)) state.steps.set(key, state.steps.size)
        break
      }
      case 'tool/ptc-dispatch': {
        const prior = state.dispatches.get(data.rootCallId) ?? {}
        if (data.name === 'aios_context_history') prior.hint = true
        else prior.other = true
        if (data.name === 'aios_trim_context') prior.trim = true
        if (data.name === 'read') prior.readLike = true
        if (fileMutationTools.has(data.name)) prior.fileMutation = true
        if (guidanceToolNames.has(data.name)) prior.protectedReceipt = true
        if (data.name === recoveryTool) prior.recoveryLike = true
        if (data.isError === true) prior.isError = true
        state.dispatches.set(data.rootCallId, prior)
        break
      }
      case 'user/message':
        // A meter line carries the same position as a snapshot, which is what lets the
        // hot-window rule apply to it below.
        if ((isSnapshot(data) || isMeter(data)) && state.position) state.messages.set(data.id, state.position)
        break
      case 'tool/result': {
        const meta = resultMetadata(session, event)
        if (!meta) break
        state.messages.set(data.message.id, meta)
        const range = state.readRanges.get(meta.callId)
        if (isVerifiedReadRange(range)) meta.key = normalizePath(range.path)
        else if (meta.text && state.dispatches.get(meta.callId)?.readLike) {
          meta.digest = createHash('sha256').update(meta.text, 'utf8').digest('hex')
          meta.key = 'ptc:' + meta.digest
        }
        if (meta.key) {
          if (state.readKeys.has(meta.key)) {
            state.changed.add(meta.key)
            state.repeated.add(meta.key)
          }
          state.readKeys.add(meta.key)
        }
        if (!meta.key && !state.dispatches.get(meta.callId)?.trim && meta.tool !== 'aios_trim_context') {
          state.newOutput = true
        }
        break
      }
      case 'plugin:aios-dsh-context/working-history':
        for (const key of state.repeated) state.changed.add(key)
        break
      case 'plugin:aios-dsh-context/protected-receipt':
        if (event.ignorable === true && typeof data?.callId === 'string' && data.callId) state.protectedReceipts.add(data.callId)
        break
      case 'plugin:aios-dsh-context/recovery-page':
      case 'plugin:aios-dsh-context/read-range': {
        if (event.ignorable !== true || typeof data?.callId === 'string' && !data.callId) break
        if (typeof data?.callId !== 'string') break
        const page = event.type === 'plugin:aios-dsh-context/recovery-page'
        const records = page ? state.recoveryPages : state.readRanges
        const verified = !records.has(data.callId) && typeof data.sha256 === 'string'
          && /^[0-9a-f]{64}$/.test(data.sha256) && (!page || isRecoveryCoordinate(data))
        records.set(data.callId, verified ? data : null)
        break
      }
    }
  }
  return state
}

export function drainMetadata(session, current) {
  const state = drainLedger(session)
  const currentStep = state.steps.get(stepKey(current))
  const referenced = protectedWorkingReceiptSeqs(session)
  return message => {
    const entry = state.messages.get(message.id)
    if (!entry) return
    const resultStep = state.steps.get(stepKey(entry))
    const stepsAgo = currentStep === undefined || resultStep === undefined ? undefined : currentStep - resultStep
    if (!entry.callId) return { turn: entry.turn, step: entry.step, stepsAgo }
    if (Object.hasOwn(entry, 'rawArgs')) {
      try { entry.args = JSON.parse(entry.rawArgs) }
      catch (error) { if (!(error instanceof SyntaxError)) throw error }
      delete entry.rawArgs
    }
    const { callId, tool, turn, step, args, text, value } = entry
    const dispatch = state.dispatches.get(callId)
    const page = state.recoveryPages.get(callId)
    const range = state.readRanges.get(callId)
    if ((page || range) && typeof text === 'string') {
      entry.digest ??= createHash('sha256').update(text, 'utf8').digest('hex')
    }
    const recoveryPage = page && page.sha256 === entry.digest ? page : undefined
    const matchingRange = range && range.sha256 === entry.digest ? range : undefined
    const readRange = isVerifiedReadRange(matchingRange) ? matchingRange : undefined
    return { callId, tool, turn, step, args, value, recoveryPage, readRange,
      seq: entry.seq, callSeq: entry.callSeq, referenced: referenced.has(entry.seq),
      completed: turn < current.turn && state.completed.has(turn),
      stepFinished: state.finished.has(stepKey(entry)),
      hintOnly: tool === 'aios_context_history' || Boolean(dispatch?.hint && !dispatch.other),
      trimReceipt: tool === 'aios_trim_context' || Boolean(dispatch?.trim),
      evidenceText: text,
      readLike: dispatch?.readLike || state.readRanges.has(callId),
      fileMutation: fileMutationTools.has(tool) || dispatch?.fileMutation,
      recoveryLike: tool === recoveryTool || dispatch?.recoveryLike || state.recoveryPages.has(callId),
      isError: entry.isError || dispatch?.isError || matchingRange?.isError === true,
      protectedReceipt: guidanceToolNames.has(tool) || dispatch?.protectedReceipt || state.protectedReceipts.has(callId),
      stepsAgo }
  }
}

function outsideHotWindow(meta, position, protectedSteps) {
  if (!Number.isSafeInteger(meta?.turn) || !Number.isSafeInteger(meta.step)) return false
  if (meta.turn === position.turn) return position.step - meta.step >= protectedSteps
  return meta.turn < position.turn && (meta.stepsAgo ?? position.step - 1) >= protectedSteps
}

function markReadCoverage(ranges, range, text) {
  const window = historySource({ text, readRange: range })
  if (!window) return false
  const lines = window.text.split('\n')
  const key = normalizePath(range.path)
  const previous = ranges.get(key) ?? []
  // A path, version and interval cannot establish that the evidence matches.
  // A write without an actual replacement read cannot establish it either.
  const covered = previous.some(next => next.version === range.version && next.first <= range.first && next.last >= range.last
    && lines.every((line, i) => line === next.lines[range.first - next.first + i]))
  if (!covered) {
    previous.push({ ...range, lines })
    ranges.set(key, previous)
  }
  return covered
}

export function selectDrain({ messages, metadata, position, epoch, entries, estimate = estimateMessage, critical,
  estimatedTokens, mutableSuffixTokens, isProtected = () => false, omitSafe = new Set(), hasStore,
  limits = drainLimits, replacements }) {
  const notReady = epoch?.turn === position.turn && (epoch.number >= limits.maxPerTurn || position.step - epoch.step < limits.cooldown)
  if (notReady || position.step < 1) return
  if (limits.trigger > 0) {
    const tokens = estimatedTokens ?? messages.reduce((sum, message) => sum + estimate(message), 0)
    if (tokens < limits.trigger) return
  }
  const latest = replacements ? undefined : latestSnapshots(messages)
  const removable = !replacements && (typeof omitSafe === 'function' ? omitSafe(latest) : omitSafe)
  const floorIndex = critical || limits.manual ? -1 : computeEpochFloor(messages, entries)
  const batches = new Map()
  const readRanges = new Map()
  const candidates = [[], [], []]
  let mutable = 0
  let upperBound = 0
  // At pressure the cache boundary may move once. Already-committed folds,
  // signed history and live evidence stay protected independently of it.
  for (let i = messages.length - 1; i > floorIndex; i--) {
    const message = messages[i]
    if (entries.has(message.id)) continue
    if (replacements) {
      const indexed = replacements.messages.get(message.id)
      if (!indexed || !replacements.changed.has(indexed.key)) continue
    }
    const snapshot = isSnapshot(message) || isMeter(message)
    if (!snapshot && message.role !== 'tool') continue
    const meta = metadata(message)
    if (meta?.referenced || meta?.trimReceipt || isProtected(message)) continue
    const text = meta && message.role === 'tool' && message.content.length === 1 && message.content[0].type === 'text'
      ? message.content[0].text : undefined
    // A locator-shaped string is neither a complete newer read nor proof of a recovery page.
    const matchesEvidence = meta?.evidenceText === undefined || meta.evidenceText === text
    const range = matchesEvidence && isVerifiedReadRange(meta?.readRange) ? meta.readRange : undefined
    const page = matchesEvidence ? meta?.recoveryPage : undefined
    const output = { text, value: meta?.value, args: meta?.args, isError: message.isError || meta?.isError,
      fileCoordinates: Boolean(range) }
    const isMarkdown = isMarkdownPath(range?.path) || isMarkdownPath(meta?.args?.file_path)
    const protectsOutput = text !== undefined && (!matchesEvidence || isMarkdown || meta.protectedReceipt
      || meta.fileMutation || existingOmission.test(text)
      || (page ? isErrorOutput(output) : isProtectedReceipt(meta?.tool, output)))
    const readRange = text !== undefined && !protectsOutput && !page ? range : undefined
    const staleRead = Boolean(readRange && markReadCoverage(readRanges, readRange, text))
    if (replacements) {
      if (!matchesEvidence || !hasStore || text === undefined || output.isError || page || meta.recoveryLike || meta.fileMutation) continue
      let readPaths
      if (!staleRead) {
        if (!meta.readLike || range) continue
        readPaths = verifiedDuplicateRead(replacements.session, meta, output)
        if (!readPaths) continue
        const key = JSON.stringify([replacements.messages.get(message.id).key, readPaths])
        if (!batches.has(key)) { batches.set(key, text); continue }
        if (batches.get(key) !== text) continue
      }
      const cost = estimate(message)
      candidates[1].push({ message, meta, cost, kind: 'tool', text, readPaths })
      upperBound += cost
      continue
    }
    if (!outsideHotWindow(meta, position, limits.protectedSteps)) continue
    const cost = estimate(message)
    mutable += cost
    if (snapshot && message !== latest.get(message.source.kind) && removable.has(message.id)) {
      candidates[0].push({ message, meta, cost, kind: 'snapshot' })
      upperBound += cost
    } else if (critical && text !== undefined && !page) {
      if (!matchesEvidence || !hasStore || meta.recoveryLike || meta.fileMutation) continue
      const verified = critical(meta, output, protectsOutput)
      if (!verified) continue
      candidates[verified.readPaths ? 2 : 1].push({ message, meta, cost, kind: 'tool', text, ...verified })
      upperBound += cost
    } else if (text !== undefined && !protectsOutput) {
      if (page ? !isRecoveryCoordinate(page) : !hasStore || meta.recoveryLike) continue
      // Keep original evidence until a later visible read contains every line.
      if (!page && (meta.tool === 'read' || meta.readLike)) {
        if (!readRange || !staleRead) continue
        candidates[1].push({ message, meta, cost, kind: 'tool', text })
        upperBound += cost
        continue
      }
      if (!limits.manual && !page && byteLength(text) <= 1500) continue
      candidates[2].push({ message, meta, cost, kind: page ? 'page' : 'tool', text })
      upperBound += cost
    }
  }
  const cutoff = Math.max(limits.minimum, limits.share * (mutableSuffixTokens ?? mutable))
  return { floorIndex, upperBound, cutoff, latest, candidates: upperBound >= cutoff ? candidates.flatMap(group => group.reverse()) : [] }
}

function sourceStub(source, item) {
  const { sourceId, unit, first, last, filePath, fileVersion } = source
  const pointer = recoveryPointer(sourceId, first, last)
  const hint = item.label ? '[回执 #' + item.meta.seq + ' ' + JSON.stringify(item.label.slice(0, 100))
    + (item.readPaths.length > 1 ? ' 等' + item.readPaths.length + '份' : '') + '] ' : ''
  return hint + formatOmission({ unit, first, last, gapFirst: first, gapLast: last, filePath, fileVersion }, pointer)
}

function plannedSource(item) {
  const prepared = historySource({ text: item.text, readRange: item.meta.readRange })
  if (!prepared) return
  const { unit, first, filePath, fileVersion } = prepared
  const last = prepared.last ?? first + sourceUnits(prepared.text, unit, Boolean(filePath)).length - 1
  return { sourceId: Number.MAX_SAFE_INTEGER, unit, first, last, filePath, fileVersion }
}

function savedCost(item, text, estimate) {
  return item.cost - estimate({ ...item.message, content: [{ type: 'text', text }] })
}

// Both triggers must supply the same storage identity and recovery capabilities.
export function bindDrainSources(owner, agent, toolStep, signal) {
  const scope = { session: agent.session, scope: agent, toolStep, signal }
  return {
    fitsPreview: owner.fitsPreview && (text => owner.fitsPreview({ agent, toolStep, signal }, text)),
    canRotateSource: owner.canRotateSource && (page => owner.canRotateSource({ ...page, ...scope })),
    saveSource: owner.saveSource && (item => owner.saveSource({
      ...scope, toolName: item.meta.tool, callId: item.meta.callId, text: item.text,
      readRange: item.meta.readRange, unit: item.unit, first: item.first,
      ...(item.readPaths ? { readPaths: item.readPaths } : {}),
    })),
  }
}

function prioritizeCritical(available, prefix) {
  const start = plan => prefix.get(plan.item.message.id) ?? -1
  available.sort((a, b) => b.saved - a.saved || Number(!!b.item.retire) - Number(!!a.item.retire)
    || start(b) - start(a))
}

const replacementLimits = { manual: true, trigger: 0, minimum: 1, share: 0, cooldown: 0, maxPerTurn: Infinity }

export async function projectEpoch({ messages, entries, epoch, position, saveSource, canRotateSource, selection, prefix, session,
  fitsPreview = () => true, stats, ...options }) {
  const background = session && !selection && !options.critical && !options.limits ? drainLedger(session) : undefined
  const args = { messages, entries, epoch, position, hasStore: Boolean(saveSource), ...options }
  let selected = selection
  if (background?.proposed) {
    // A proposal is only durable after submission. Retry uncommitted keys
    // on rebuild without rescanning a batch whose entries are now visible.
    for (const [id, key] of background.proposed) if (!entries.has(id)) background.changed.add(key)
    background.proposed = undefined
  }
  if (background?.changed.size) {
    selected = selectDrain({ ...args, limits: replacementLimits, replacements: { session, messages: background.messages, changed: background.changed } })
    if (selected) {
      background.changed.clear()
      background.newOutput = false
    }
  }
  if (!selected && (!background || background.newOutput && background.steps.size >= (background.scanAfter ?? 0))) {
    selected = selectDrain(args)
    if (background) {
      background.newOutput = false
      background.scanAfter = background.steps.size + drainLimits.cooldown
    }
  }
  const unchanged = () => ({ messages: applyDrain(messages, entries), entries, epoch, selection: selected })
  if (!selected?.candidates.length) return unchanged()
  const estimate = options.estimate ?? estimateMessage
  const planned = selected.candidates.flatMap(item => {
    if (item.kind === 'snapshot') return [{ item, text: null, saved: item.cost }]
    if (item.kind === 'tool' && !saveSource) return []
    const source = item.meta.recoveryPage ?? plannedSource(item)
    if (!isRecoveryCoordinate(source)) return []
    const text = sourceStub(source, item)
    if (typeof text !== 'string' || !text || !fitsPreview(text)) return []
    const saved = savedCost(item, text, estimate)
    return saved > 0 ? [{ item, source, text, saved }] : []
  })
  // Use fully rendered placeholders before resolving the sources. Gross size alone does not justify a write.
  if (planned.reduce((sum, plan) => sum + plan.saved, 0) < selected.cutoff) return unchanged()
  const available = []
  const verifiedPages = new Map()
  for (const plan of planned) {
    if (plan.item.kind === 'page') {
      const { sourceId, unit, first, last } = plan.source
      const key = JSON.stringify([sourceId, unit, first, last])
      if (!verifiedPages.has(key)) {
        verifiedPages.set(key, (await canRotateSource?.({ sourceId, unit, first, last })) === true)
      }
      if (!verifiedPages.get(key)) continue
    }
    available.push(plan)
  }
  if (available.reduce((sum, plan) => sum + plan.saved, 0) < selected.cutoff) return unchanged()
  // Finish the verified batch. Reaching the threshold does not make the
  // other cold receipts useful again. Cache position only breaks ties.
  if (options.critical && prefix) prioritizeCritical(available, prefix)
  const next = new Map(entries), sources = new Map()
  let saved = 0
  for (const { item, source: expected, text, saved: plannedSavings } of available) {
    if (item.kind !== 'tool') {
      next.set(item.message.id, { id: item.message.id, text })
      if (expected) sources.set(item.message.id, expected)
      saved += plannedSavings
      continue
    }
    const source = await saveSource({ ...item, unit: expected.unit, first: expected.first })
    if (!isRecoveryCoordinate(source) || source.unit !== expected.unit || source.first !== expected.first
      || source.last !== expected.last || source.filePath !== expected.filePath || source.fileVersion !== expected.fileVersion) continue
    const stub = sourceStub(source, item)
    if (!stub || !fitsPreview(stub)) continue
    const diff = savedCost(item, stub, estimate)
    if (diff <= 0) continue
    next.set(item.message.id, { id: item.message.id, text: stub })
    sources.set(item.message.id, source)
    saved += diff
  }
  if (saved < selected.cutoff) return unchanged()
  if (background) {
    background.proposed = new Map()
    for (const { message } of selected.candidates) if (next.has(message.id)) {
      const key = background.messages.get(message.id)?.key
      if (key) background.proposed.set(message.id, key)
    }
  }
  const number = epoch?.turn === position.turn ? Math.min(2, epoch.number + 1) : 1
  const nextEpoch = { turn: position.turn, step: position.step, number,
    ...(options.critical ? { pressure: true } : {}) }
  // Opt-in counters for callers that must report real numbers back (the
  // model-triggered trim). Absent, this function behaves exactly as before.
  if (stats && typeof stats === 'object') {
    stats.folded = next.size - entries.size
    stats.attempted = planned.length
    stats.available = available.length
    stats.saved = saved
  }
  return { messages: applyDrain(messages, next), entries: next, epoch: nextEpoch, selection: selected, saved, sources }
}
