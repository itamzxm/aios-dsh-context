import { isDeepStrictEqual } from 'node:util'
import { projectLegacyPreviews, requestProjectionRecord } from './long-tool-output.js'
import { applyDrain, bindDrainSources, drainLimits, drainMetadata, estimateMessage, isMeter, isMeterKind, isSnapshot, isSnapshotKind, latestSnapshots, projectEpoch } from './epoch-drain.js'
import { describeReceiptPresentation, writeRequestProjection } from './request-audit.js'
import { applyWorkingHistory, criticalHints, planWorkingHistory, submittedOmissions } from './working-history.js'
import { linkSummarySpills, projectReceiptPresentation } from './receipt-presentation.js'
import { commitEpoch, readEpoch, selfTrimRecord } from './self-trim.js'
import { recordProjectedCost } from './request-meter.js'
import { criticalPolicy } from './critical-history.js'
import { humanMessage } from './exchange-reference.js'
import { projectSessionNote } from './session-note.js'

const owners = /* @__PURE__ */ new WeakMap();
const pending = /* @__PURE__ */ new WeakMap();
/** Opt in one live agent, for explicitly approved adapter routes only.
* @param agent - the agent owned by the calling plugin
* @param permit - a pure predicate for the currently resolved request envelope
* @param record - a synchronous, durable writer for every filtered attempt
* @returns the registration disposer
*/
export function registerRuntimeContextRequestPruning(agent, permit, record, options = {}) {
	if (owners.has(agent)) throw new Error("Runtime-context request pruning is already registered for this agent");
	const owner = { ...options, permit, record };
	owners.set(agent, owner);
	return () => {
		if (owners.get(agent) === owner) owners.delete(agent);
	};
}
function belongsToUserTurn(message) {
	return message.role === "user" || message.role === "tool";
}
function anchorsUserTurn(message) {
	return !isSnapshotKind(message.source?.kind) && !isMeterKind(message.source?.kind)
		&& message.content.some((block) => block.type === "image" || block.type === "file" || block.type === "text" && /\S/.test(block.text));
}
// A delta or partial snapshot cannot replace state from a missing section.
function superseded(message, latest) {
  const next = latest.get(message.source?.kind)
  if (!next || next === message) return false
  if (isMeter(message)) return isMeter(next) && message.source.version === next.source.version
    && message.source.form === next.source.form && (!message.source.summary || message.source.summary === 'step meter'
      || message.source.summary === next.source.summary)
  if (!isSnapshot(message) || !isSnapshot(next)) return false
  const valid = part => typeof part?.name === 'string' && part.name && typeof part.text === 'string' && part.text.trim()
  if (!next.source.sections.every(valid)) return false
  const names = new Set(next.source.sections.map(part => part.name))
  return names.size === next.source.sections.length && message.source.sections.every(part => valid(part) && names.has(part.name))
}

export function projectionDropIds(messages, latest) {
	const removable = /* @__PURE__ */ new Set();
	let group = [];
	let anchored = false;
	const flush = () => {
		if (anchored) for (const id of group) removable.add(id);
		group = [];
		anchored = false;
	};
	for (const message of messages) {
		if (!belongsToUserTurn(message)) {
			flush();
			continue;
		}
		// A meter line is a notice, not a user turn: it must never anchor its group, and
		// only the newest one per kind is kept (same rule as a snapshot).
		if (superseded(message, latest)) group.push(message.id);
		else if (anchorsUserTurn(message)) anchored = true;
	}
	flush();
	return removable;
}
import { protectsReplayPrefix, isResponsesReplay } from './replay-boundary.js'
export { protectsReplayPrefix, isResponsesReplay, knownUnsignedReplay } from './replay-boundary.js'

export async function linkSummaryReceipts(agent, target, messages, signal) {
  const owner = owners.get(agent)
  if (!owner?.canRotateSource || !owner.permit({ config: target })) return
  const { canRotateSource } = bindDrainSources(owner, agent, undefined, signal)
  await linkSummarySpills(agent.session, messages, messages.findLastIndex(protectsReplayPrefix), canRotateSource)
}

// Recompute from the admitted surface on retries and route changes. Cache locality
// cannot make a superseded snapshot current again. Preserve the last submitted
// omission across a newly opaque prefix without making fresh edits inside it.
function projectRuntimeContextRequest(session, owner, messages) {
  if (!owner) return
  const latest = latestSnapshots(messages)
  // A delta following a complete replacement does not resurrect its predecessor.
  const runtime = latest.get('runtime-context')
  if (runtime && !isSnapshot(runtime)) {
    const full = messages.findLast(m => m.source?.kind === 'runtime-context' && isSnapshot(m))
    if (full) latest.set('runtime-context', full)
  }
  if (!latest.size) return
  const valid = projectionDropIds(messages, latest)
  if (!valid.size) return
  const boundary = messages.findLastIndex(protectsReplayPrefix)
  const prior = boundary >= 0 ? submittedOmissions(session) : undefined
  const hidden = new Set()
  for (const [index, message] of messages.entries()) {
    if (message.source?.kind !== 'runtime-context' && !isMeter(message)) continue
    if (!valid.has(message.id) || index <= boundary && !prior?.has(message.id)) continue
    if (isSnapshot(message) && !message.source.sections.length) continue
    hidden.add(message.id)
  }
  if (hidden.size) return { messages: messages.filter(m => !hidden.has(m.id)), hidden }
}
async function projectAgentEpoch(agent, owner, messages, position, signal, toolStep, protectedIds, recoveryReady, carry) {
	const { entries, epoch } = readEpoch(agent.session, message => agent.loopCtx?.logger?.warn(message))
	const state = { entries, epoch }
	if (!recoveryReady || owner.drainEnabled?.() === false) return { ...state, messages: applyDrain(messages, entries) }
	let metadata;
	try {
		const sources = bindDrainSources(owner, agent, toolStep, signal)
		if (carry && canReuseProposal(agent.session, owner, carry)) {
			const resumed = await resumeProposal(agent.session, position, messages, protectedIds, sources, entries, carry)
			if (resumed) return resumed
		}
		return await projectEpoch({
			...state, session: agent.session, messages, position, estimate: owner.estimate,
			metadata: message => (metadata ??= drainMetadata(agent.session, position))(message),
			omitSafe: latest => projectionDropIds(messages, latest),
			isProtected: message => protectedIds.has(message.id),
			...sources,
		});
	} catch (error) {
		signal.throwIfAborted();
		owner.warn?.(JSON.stringify({ event: "aios-context/drain-rejected", reason: String(error) }));
		return { ...state, failed: true, messages: applyDrain(messages, state.entries) };
	}
}

// The host may replace a region or retry an overflow between planning and
// submission. Never commit a projection for a request that was not sent.
function canReuseProposal(session, owner, carry) {
  if (!carry.drain.epoch?.pressure) return true
  if ((owner.hintsEnabled?.() !== false) !== carry.hintsEnabled) return false
  for (let seq = carry.cursor; seq < session.seq; seq++) {
    const event = session.eventAt(seq)
    if (event.type === 'user/message' && humanMessage(event.data)) return false
    if (['plugin:aios-dsh-context/working-history', 'assistant/message', 'tool/result',
      'tool/ptc-dispatch', 'step/start', 'turn/end'].includes(event.type)) return false
  }
  return true
}

async function resumeProposal(session, position, messages, protectedIds, sources, entries, carry) {
  const pending = carry.drain
  const next = new Map(entries), metadata = drainMetadata(session, position)
  const removable = projectionDropIds(messages, latestSnapshots(messages))
  const before = new Map(carry.originalMessages.map(m => [m.id, m]))
  const retained = new Map()
  for (const message of messages) {
    const id = message.id, entry = pending.entries.get(id)
    if (!entry || entries.has(id) || protectedIds.has(id) || metadata(message)?.referenced
        || !isDeepStrictEqual(before.get(id)?.content, message.content)) continue
    if (entry.text === null) {
      if (!removable.has(id)) continue
    } else {
      const source = pending.sources?.get(id)
      if (!source || !await sources.canRotateSource?.(source)) continue
      retained.set(id, source)
    }
    next.set(id, entry)
  }
  if (next.size > entries.size) return { entries: next, epoch: pending.epoch,
    messages: applyDrain(messages, next), sources: retained, selection: pending.selection }
}
function trackRuntimeContextRequest(request, agent, owner, fullMessages, projection, preview, drain, workingReceipts, receiptPresentations, sessionNote) {
	if (sessionNote || preview || projection || drain.epoch || workingReceipts.length || receiptPresentations.length) {
		const omitted = !projection || projection.messages.length === fullMessages.length ? [] : fullMessages.filter((message) => projection.hidden.has(message.id)).map((message) => message.id);
		pending.set(request, { sessionNote, omitted, preview, drain, workingReceipts, receiptPresentations,
			session: agent.session, record: owner?.record ?? (audit => writeRequestProjection(agent.session, audit)), submitted: false });
	}
	return request;
}
function recordRuntimeContextRequestAttempt(request, position) {
	const attempt = pending.get(request);
	if (!attempt || attempt.submitted) return;
	const { sessionNote, omitted, preview, drain, workingReceipts, receiptPresentations, record, session } = attempt;
	const receiptProjection = sessionNote || workingReceipts.length || receiptPresentations.length;
	const audit = omitted.length > 0 || preview || drain.epoch || receiptProjection ? {
		version: receiptProjection ? 4 : drain.epoch ? 3 : preview ? 2 : 1,
		...position,
		omittedMessageIds: omitted,
		...preview ? { toolResultPreviews: preview.toolResultPreviews } : {},
		...drain.epoch ? { drainEpoch: drain.epoch, foldedMessages: [...drain.entries.values()] } : {},
		...workingReceipts.length ? { workingReceipts } : {},
		...receiptPresentations.length ? { receiptPresentations } : {},
		...sessionNote ? { sessionNote } : {}
	} : undefined;
	if (audit) record(audit);
	if (drain.epoch) commitEpoch(session, drain)
	attempt.submitted = true;
	return audit;
}
function recordRuntimeContextRequestAccepted(request) {
  pending.delete(request)
}

// Appends/replacements are covered by the host's count + generation. These
// additional log entries are read by the projection ledgers without changing it.
const projectionInputs = new Set([
  requestProjectionRecord, 'step/start', 'tool/ptc-dispatch',
  'plugin:aios-dsh-context/tool-receipt', 'plugin:aios-dsh-context/protected-receipt',
  'plugin:aios-dsh-context/recovery-page', 'plugin:aios-dsh-context/read-range',
  'plugin:aios-dsh-context/working-history', 'plugin:aios-dsh-context/receipt-presentation',
  'plugin:aios-dsh-context/spill-presentation',
  // A model-triggered trim changes the request surface, so a cached surface must
  // be rebuilt after one lands — otherwise the tool would report a clean surface
  // the very next request skipped.
  selfTrimRecord,
])

function sourceOf(session) {
  const surface = session.surface
  return { baseGeneration: surface.contentGeneration, baseNodeCount: surface.nodes.length, cursor: session.seq }
}

function renderSurface(session, owner, originalMessages, workingReceipts, drain, includeNote = false) {
  const working = applyWorkingHistory(drain.messages, originalMessages, workingReceipts, session)
  const presented = owner ? projectReceiptPresentation(session, working) : undefined
  const messages = presented ?? working
  return { drain, receiptPresentations: describeReceiptPresentation(working, presented),
    ...(includeNote ? projectSessionNote(session, messages) : { messages }) }
}

function protectedHistory(session, owner, messages, base, inventory) {
  const boundary = messages.findLastIndex(protectsReplayPrefix)
  const protectedIds = new Set(messages.slice(0, boundary + 1).map(message => message.id))
  // Regular draining remains prefix-bound. Measured pressure separately checks
  // the actual route, signed envelopes and protected session nodes.
  const editorPolicy = owner && owner.hintsEnabled?.() !== false ? { base } : undefined
  const workingReceipts = owner ? planWorkingHistory(session, messages, protectedIds, editorPolicy, inventory) : []
  for (const entry of workingReceipts) protectedIds.add(entry.id)
  return { protectedIds, workingReceipts }
}

export function committedMessages(agent, inventory) {
  const { session } = agent
  if (!session.deriveMessages) return
  const owner = owners.get(agent)
  const full = session.deriveMessages()
  const messages = projectRuntimeContextRequest(session, owner, full)?.messages ?? full
  const originals = projectLegacyPreviews(session, messages)?.messages ?? messages
  const { workingReceipts } = protectedHistory(session, owner, originals, messages, inventory)
  const drain = { messages: applyDrain(originals, readEpoch(session, owner?.warn).entries) }
  return renderSurface(session, owner, originals, workingReceipts, drain).messages
}

async function buildSurface(agent, activeOwner, position, signal, toolStep, recoveryReady, carry, includeNote) {
  const { session } = agent
  const fullMessages = session.deriveMessages()
  const projection = projectRuntimeContextRequest(session, activeOwner, fullMessages)
  const snapshotMessages = projection?.messages ?? fullMessages
  const preview = projectLegacyPreviews(session, snapshotMessages)
  const originalMessages = preview?.messages ?? snapshotMessages
  const { protectedIds, workingReceipts } = protectedHistory(session, activeOwner, originalMessages, snapshotMessages)
  const drain = await projectAgentEpoch(agent, activeOwner, originalMessages, position, signal, toolStep,
    protectedIds, recoveryReady, carry)
  return { fullMessages, originalMessages, protectedIds, projection, preview, workingReceipts,
    ...renderSurface(session, activeOwner, originalMessages, workingReceipts, drain, includeNote) }
}

const emergencyLimits = { ...drainLimits, trigger: 0, share: 0, cooldown: 0, maxPerTurn: Infinity }

async function pruneSurface(agent, surface, position, signal, toolStep, { protectedSeqs, preventive, blockReplay }) {
  const { activeOwner: owner, originalMessages: messages, workingReceipts, protectedIds, drain } = surface
  if (!surface.recoveryReady || !owner || owner.drainEnabled?.() === false) return
  const { session } = agent
  const metadata = drainMetadata(session, position), estimate = owner.estimate ?? estimateMessage
  // Only the measured compaction path supplies the protected node set. Never
  // edit assistant blocks, cross an opaque signature, or refold an explicit edit.
  let locked = protectedIds
  if (blockReplay && protectedSeqs instanceof Set) {
    const target = surface.header.config
    const last = messages.findLastIndex(m => protectsReplayPrefix(m) &&
      (m.source.provider !== target.provider || m.source.model !== target.model || !isResponsesReplay(m)))
    locked = new Set(messages.slice(0, last + 1).map(m => m.id))
    for (const { id } of workingReceipts) locked.add(id)
    for (const seq of protectedSeqs) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message') locked.add(event.data.id)
    }
  }
  // Cache position breaks ties only. Verify net savings on the rendered request.
  const cost = rows => rows.reduce((sum, m) => sum + estimate(m), 0)
  const prefix = new Map()
  let before = 0
  for (const message of surface.messages) {
    prefix.set(message.id, before)
    before += estimate(message)
  }
  const minimum = 1
  const hintsEnabled = owner.hintsEnabled?.() !== false
  const projected = await projectEpoch({
    entries: drain.entries, epoch: drain.epoch, messages, position, metadata, estimate, prefix,
    critical: preventive ? () => false
      : criticalPolicy(session, messages, position, metadata, protectedSeqs, hintsEnabled ? criticalHints(session) : undefined),
    limits: { ...emergencyLimits, minimum },
    omitSafe: latest => {
      // Malformed successors cannot establish snapshot replacement.
      const ids = projectionDropIds(messages, latest)
      for (const message of messages) if (ids.has(message.id)) {
        const successor = latest.get(message.source.kind)
        if (!isSnapshot(successor) && !isMeter(successor)) ids.delete(message.id)
      }
      return ids
    },
    isProtected: message => locked.has(message.id) || message.role === 'tool'
      && (preventive || protectedIds.has(message.id) && metadata(message)?.recoveryLike),
    ...bindDrainSources(owner, agent, toolStep, signal),
  })
  signal.throwIfAborted()
  if (!projected.saved) return
  if (drain.sources) projected.sources = new Map([...drain.sources, ...projected.sources])
  const next = renderSurface(session, owner, messages, workingReceipts, projected, surface.includeNote)
  if (before - cost(next.messages) < minimum) return
  return { ...surface, ...next, hintsEnabled, frozen: false }
}

/** One controller per step. The host still admits input and logs envelope/attempt events. */
export function createRequestMaintenance(agent, position, signal, toolStep, host) {
  const { session } = agent
  let previous, ownAudit, carry, active, contextWindow

  function invalidate() { previous = undefined; ownAudit = undefined }

  function matchesSession(surface, current) {
    if (surface.baseGeneration !== current.baseGeneration || surface.baseNodeCount !== current.baseNodeCount
        || surface.cursor > current.cursor) return false
    for (let seq = surface.cursor; seq < current.cursor; seq++) {
      if (seq !== ownAudit && projectionInputs.has(session.eventAt(seq).type)) return false
    }
    surface.cursor = current.cursor
    return true
  }

  async function surfaceFor(envelope, adapter) {
    const owner = owners.get(agent)
    const activeOwner = owner?.permit(envelope.header) ? owner : undefined
    const includeNote = Boolean(activeOwner && activeOwner.hintsEnabled?.() !== false && session.header?.id)
    let recoveryReady = false
    try { recoveryReady = Boolean(activeOwner?.saveSource && activeOwner.canRecover?.(agent, toolStep)) }
    catch (error) {
      signal.throwIfAborted()
      activeOwner?.warn?.(JSON.stringify({ event: 'aios-context/drain-rejected', reason: String(error) }))
    }
    const adapterKey = adapter && JSON.stringify([adapter.systemPromptUpdate, adapter.toolUpdate,
      adapter.inputModalities, envelope.contextWindow])
    const current = sourceOf(session)
    if (previous && !envelope.startsSeries && previous.owner === owner && previous.activeOwner === activeOwner
        && previous.includeNote === includeNote && previous.ownerId === session.header?.id
        && previous.adapterKey === adapterKey && previous.recoveryReady === recoveryReady
        && host.headersEqual(previous.header, envelope.header) && matchesSession(previous, current)) return previous
    invalidate()
    const surface = { ...current, ownerId: session.header?.id, includeNote, owner, activeOwner, recoveryReady, adapterKey, header: envelope.header,
      ...await buildSurface(agent, activeOwner, position, signal, toolStep, recoveryReady, carry, includeNote) }
    carry = surface.drain.sources ? surface : undefined
    // A drain proposal can depend on live spill availability. Re-evaluate its
    // affected surface on retry, even when the durable session has not changed.
    if (!surface.drain.selection?.candidates.length && !surface.drain.failed) previous = surface
    return surface
  }

  async function prune(options) {
    if (!active || !matchesSession(active, sourceOf(session))) return
    try {
      const next = await pruneSurface(agent, active, position, signal, toolStep, options)
      if (!next || !matchesSession(next, sourceOf(session))) return
      previous = undefined
      active = carry = next
      return next.messages
    } catch (error) {
      signal.throwIfAborted()
      active.activeOwner?.warn?.(JSON.stringify({ event: 'aios-context/prune-rejected', reason: String(error) }))
    }
  }

  function check(envelope, recheck = false) {
    contextWindow = envelope.contextWindow
    return host.scopedCompaction(agent)?.compactBeforeRequest(agent, {
      header: envelope.header, contextWindow, messages: active.messages, turn: position.turn, signal,
      baseMessages: active.fullMessages, baseGeneration: active.baseGeneration, baseNodeCount: active.baseNodeCount,
      ...(recheck ? { recheck } : { prune, blockReplay: true }),
    })
  }

  return {
    async build(adapter, prepareEnvelope) {
      let envelope = prepareEnvelope(false)
      active = await surfaceFor(envelope, adapter)
      await check(envelope)
      const current = sourceOf(session)
      if (!matchesSession(active, current)) {
        invalidate()
        if (active.baseGeneration !== current.baseGeneration) envelope = prepareEnvelope(true)
        active = await surfaceFor(envelope, adapter)
        await check(envelope, true)
      }
      const surface = active
      const { header } = envelope
      const { messages, owner, fullMessages, projection, preview, drain, workingReceipts, receiptPresentations } = surface
      if (!surface.frozen) {
        for (const message of messages) {
          if (agent.frozenMessages.has(message)) continue
          host.freezeMessage(message)
          agent.frozenMessages.add(message)
        }
        Object.freeze(messages)
        surface.frozen = true
      }
      return trackRuntimeContextRequest(host.markRequest(Object.freeze({
        ...header.config, messages, toolHistory: session.toolHistory(),
        ...(header.tools === undefined ? {} : { tools: header.tools }), sessionId: session.id, signal,
      })), agent, owner, fullMessages, projection, preview, drain, workingReceipts, receiptPresentations, surface.sessionNote)
    },
    recoverOverflow(failure, request) {
      if (!host.isOverflow(failure)) return
      // A concurrent edit invalidates the failed attempt as compaction input.
      if (active && request.messages === active.messages && !matchesSession(active, sourceOf(session))) return true
      const compaction = host.scopedCompaction(agent)
      if (compaction) return Promise.resolve(compaction.compactIfNeeded(agent, 'context-overflow', signal,
        request.messages, request.messages === active?.messages ? prune : undefined, contextWindow))
    },
    submitted(request, attempt) {
      const seq = session.seq
      const audit = recordRuntimeContextRequestAttempt(request, attempt)
      if (request.messages === active?.messages) carry = undefined
      // Ignore only a replay-equivalent audit for this proposal, not ledger
      // changes caused by an alternate recorder.
      const committed = audit && session.seq === seq + 1 ? session.eventAt(seq) : undefined
      ownAudit = committed?.type === requestProjectionRecord && committed.ignorable
        && isDeepStrictEqual(committed.data, audit) ? seq : undefined
      if (ownAudit !== undefined) recordProjectedCost(session, committed, request.messages)
    },
    accepted: recordRuntimeContextRequestAccepted,
  }
}
