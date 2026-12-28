import { isDeepStrictEqual } from 'node:util'
import { humanMessage } from './exchange-reference.js'
import { protectsReplayPrefix, isResponsesReplay } from './replay-boundary.js'
import { checkpointAncestry } from './user-history.js'

// Expiry is an explicit editor decision. Old wording alone cannot establish continuing authority.
// These inbox deliveries are user-role data in the receiving session. Never
// resolve a sender session or assume that other synthetic sources are editable.
const deliveryKinds = new Set(['subagent-settled', 'agent-message'])

export function messageSource({ role, source }) {
  if (role === 'assistant' || role === 'tool') return role
  if (role === 'user') {
    if (deliveryKinds.has(source?.kind)) return 'copy'
    if (source?.kind === 'user') return 'user'
  }
  return role === 'system' || source?.form === 'notice' || ['aios-meter', 'runtime-context', 'system', 'notice'].includes(source?.kind) ? 'notice' : 'other'
}

const textBlock = b => b?.type === 'text' && typeof b.text === 'string'
const plainText = b => textBlock(b) && Object.keys(b).every(k => k === 'type' || k === 'text')
const publicText = m => m.content.filter(textBlock).map(b => b.text).join('\n')
const local = (session, ref) => ref >= (session.inheritedEventCount ?? 0) && session.isOwnSeq?.(ref) !== false

export function dialogueMessage(event) {
  const user = event?.type === 'user/message'
  if (!user && event?.type !== 'assistant/message') return
  const m = user ? event.data : event.data.message
  if (!m?.id || !Array.isArray(m.content) || !m.content.some(textBlock)) return
  if (user) return m.role === 'user' && (m.source?.kind === 'user' || deliveryKinds.has(m.source?.kind))
    && m.content.every(plainText) ? m : undefined
  if (m.role === 'assistant' && (!m.source?.kind || m.source.kind === 'model')) return m
}

// Follow only checkpoints admitted to this surface. Removed branches and inherited events stay out.
const ancestry = new WeakMap()
function descendants(session, checkpoint) {
  let cached = ancestry.get(checkpoint)
  if (cached) return cached
  cached = new Set()
  const stack = [checkpoint.seq]
  while (stack.length) {
    const ref = stack.pop()
    if (cached.has(ref) || !local(session, ref)) continue
    cached.add(ref)
    for (const child of checkpointAncestry(session, session.eventAt(ref))?.shadowedSeqs ?? []) {
      if (Number.isSafeInteger(child) && child >= 0 && child < ref) stack.push(child)
    }
  }
  ancestry.set(checkpoint, cached)
  return cached
}

function originalRefs(session, surface, includeArchive) {
  const refs = new Set()
  for (const ref of surface) {
    if (!local(session, ref)) continue
    refs.add(ref)
    if (!includeArchive) continue
    const event = session.eventAt(ref)
    if (event.type !== 'user/message' || event.data.source?.kind !== 'compact-checkpoint') continue
    const children = descendants(session, event)
    for (const child of includeArchive === true ? children : includeArchive) if (children.has(child) && local(session, child)) refs.add(child)
  }
  return [...refs].sort((a, b) => a - b)
}

function unique(map, id, value) {
  map.set(id, map.has(id) ? null : value)
}

function unsupported(m) {
  return m.content.some(b => !plainText(b) && b.type !== 'reasoning' && b.type !== 'tool-call')
}

// Build from immutable events, never an already edited request. Only public text reaches selectors.
export function dialogueIndex(session, messages, editor, { hints, active, currentReferences }, includeArchive = true, editedOnly = includeArchive !== true) {
  const index = new Map(), byId = new Map(), calls = new Map(), results = new Map()
  const surface = new Set(session.surface.nodes)
  const refs = originalRefs(session, surface, includeArchive)
  const boundary = messages.findLastIndex(m => protectsReplayPrefix(m) && !isResponsesReplay(m))
  messages.forEach((m, i) => unique(byId, m.id, { m, i }))
  let human, reply, lastAnswered, approval
  for (const ref of refs) {
    const event = session.eventAt(ref)
    if (event.type === 'assistant/message') {
      const message = event.data.message
      for (const block of message.content) if (block.type === 'tool-call') unique(calls, block.id, { ref, message, block })
      if (surface.has(ref) && publicText(message).trim()) { reply = ref; lastAnswered = human }
    } else if (event.type === 'tool/result') {
      unique(results, event.data.message.toolCallId, ref)
    } else if (surface.has(ref) && event.type === 'user/message' && humanMessage(event.data)) {
      // Keep the live subject of an approval with it. Corrections may retire the previous proposal.
      if (reply > human) approval = /^(?:就按|按你|照你|同意|批准|授权|可以执行|go ahead|approved?\b)/iu.test(publicText(event.data).trim())
        ? [reply, human] : undefined
      human = ref
    }
  }
  for (const ref of refs) {
    if (editedOnly && !editor.items.has(ref)) continue
    const event = session.eventAt(ref)
    const tool = event.type === 'tool/result'
    const message = tool ? event.data.message : dialogueMessage(event)
    if (!message?.id || tool && message.role !== 'tool') continue
    const archived = !surface.has(ref), shown = byId.get(message.id)
    if (!archived && (!shown || !isDeepStrictEqual(shown.m, message))) continue
    const { role } = message, body = publicText(message), item = editor.items.get(ref)
    const source = messageSource(message)
    const user = source === 'user'
    const call = tool && calls.get(message.toolCallId)
    const parent = call && byId.get(call.message.id)
    const signed = !archived && (shown.i <= boundary || tool && parent?.i <= boundary)
    const reason = signed ? 'opaque or prefix-bound signature'
      : archived && !item?.restored && (!item?.mode || item.drop) ? 'archived; restore first'
      : tool && !archived && (!call || !message.toolCallId || call.ref >= ref || results.get(message.toolCallId) !== ref
          || !surface.has(call.ref) || !isDeepStrictEqual(parent?.m, call.message)) ? 'missing or ambiguous tool protocol'
      : tool && call && unsupported(call.message) || role === 'assistant' && unsupported(message) ? 'unknown assistant block'
      : role === 'assistant' && message.content.some(b => b.type === 'tool-call' && !(results.get(b.id) > ref)) ? 'pending tool protocol'
      : user && !archived && (ref === human || lastAnswered === undefined || ref > lastAnswered) ? 'current exchange'
      : !archived && approval?.includes(ref) ? 'active approval'
      : item?.mode && currentReferences?.has(ref) ? 'user cited this receipt'
      : active.has(ref) ? 'legacy projection'
      : item?.pinned ? 'pinned; unpin first'
      : hints.get(ref) === 'keep' ? 'protected by a historical keep mark' : undefined
    const row = { ref, role, source, bytes: Buffer.byteLength(body),
      ...(source === 'copy' && { kind: message.source.kind }),
      ...(tool && { tool: call?.block.name, turn: event.data.turn, step: event.data.step, ...(message.isError && { isError: true }) }),
      ...(archived && { archived }), ...(item?.mode && { mode: item.mode }), ...(item?.restored && { restored: true }),
      ...(item?.pinned && { pinned: true }), ...(reason ? { keepOnly: true, reason } : { editable: true, ...(user && { requiresExpired: true }) }) }
    index.set(ref, { message, body, item, row, reason, archived, signed, editable: !reason, call })
  }
  return index
}
