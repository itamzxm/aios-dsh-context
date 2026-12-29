import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { latestMeterDetails } from './step-meter.js'
import { dialogueMessage, messageSource } from './dialogue-history.js'
import { historyPageSize, selectHistory, publicBody } from './history-match.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const number = n => Number.isSafeInteger(n) && n >= 0
const nonempty = (s, n) => typeof s === 'string' && s.trim() && s.length <= n
const operations = {
  status: ['before', 'limit'], stats: ['billing'], read: ['refs', 'offset', 'limit'],
  pin: ['refs'], unpin: ['refs'], remove: ['refs', 'expired'], fold: ['refs', 'expired'], summarize: ['refs', 'text', 'expired'],
  restore: ['refs'], note: ['text'],
}
export const lookupHelp = 'Use search first with text or regex for excerpts and indices. list gives metadata. Both filter by source, refs, except, [from,before). Repeat list/search/status with returned before. Read missing detail at offset=index. read refs:[n,...] in order (1–10 distinct), offset on first only. Follow next for batches or nextOffset for one ref. stats reports size. For a billing query only, use stats with billing:true. user/user-search require group from INCOMPLETE, follow next. For cleanup, select only material no longer needed for the current task. Keep active requirements, key evidence and unfinished work. Check uncertain refs with read. Preview shows sample originals and estimated net space for the selection.'
const help = lookupHelp + ' remove/fold/summarize/restore accept list filters. Use from:0 for all. Preview with preview:true. match defaults to fold, action selects another edit. Only expired:true allows obsolete user text. Assistant refs edit visible text, tool result refs remove the matching call too. summarize +summary (one per batch). pin/unpin refs, note +text (empty clears). Original events remain.'

export function createEditor() {
  return { items: new Map(), note: '' }
}

function validate(input) {
  if (Object.hasOwn(input, 'expired') && input.expired !== true) throw Error('Confirm expiry only after checking current requirements.')
  if (Object.hasOwn(input, 'billing') && typeof input.billing !== 'boolean') throw Error('Expected a boolean for billing.')
  const { op, refs, text, offset, before } = input
  const keys = Object.hasOwn(operations, op) && operations[op]
  if (typeof op !== 'string' || !keys) throw Error(help)
  if (Object.keys(input).some(k => k !== 'op' && !keys.includes(k)))
    throw Error(op + ' accepts only op' + (keys.length ? ', ' + keys.join(', ') : '') + '.')
  if (keys.includes('refs') && (!Array.isArray(refs) || !refs.length || op === 'read' && refs.length > 10
      || !refs.every(number) || new Set(refs).size !== refs.length))
    throw Error(op === 'read' ? 'read requires refs with 1–10 distinct numbers from list or search.' : 'Expected distinct receipt refs.')
  if (keys.includes('text') && !(op === 'note' && text === '') && !nonempty(text, 1200)) throw Error('Missing or oversized text.')
  if (offset !== undefined && !number(offset) || before !== undefined && !number(before)) throw Error('Invalid page cursor. Use a nonnegative integer.')
}

function nextItem(current, { op, text }) {
  const item = { ...current }
  switch (op) {
    case 'pin': item.pinned = true; break
    case 'unpin': delete item.pinned; break
    case 'fold':
    case 'remove': item.mode = op; delete item.text; break
    case 'summarize': item.mode = op; item.text = text; break
    case 'restore': delete item.mode; delete item.text; break
    default: throw Error('Invalid receipt change.')
  }
  return item
}

// A single immutable event per batch, rebuilt from validated local targets.
function change(editor, input, version) {
  const refs = input.refs ?? []
  const items = refs.map((ref, index) => {
    const item = editor.items.get(ref)
    const next = nextItem(item, input)
    if (version === 4 && ['remove', 'fold', 'restore', 'summarize'].includes(input.op)) {
      delete next.drop
      delete next.batch
      if (input.op === 'restore') next.restored = true
      if (input.op === 'summarize') {
        next.batch = refs[0]
        if (index) { next.mode = 'remove'; delete next.text }
      }
      if (next.mode === 'remove') { next.drop = true; delete next.restored }
    }
    return next
  })
  const note = input.op === 'note' ? input.text : editor.note
  return { refs, items, note, apply() {
    for (const [i, ref] of refs.entries()) {
      if (items[i] && Object.keys(items[i]).length) editor.items.set(ref, items[i])
      else editor.items.delete(ref)
    }
    editor.note = note
  } }
}

function evidence(session, refs, end) {
  return refs.map(ref => {
    const event = ref < end && session.eventAt(ref)
    const dialogue = dialogueMessage(event)
    if (ref < (session.inheritedEventCount ?? 0) || session.isOwnSeq?.(ref) === false) throw Error('Unavailable local history.')
    if (dialogue) return { ref, id: dialogue.id, role: dialogue.role, sha256: digest(dialogue.content),
      ...(dialogue.role === 'user' && dialogue.source.kind !== 'user' && { source: dialogue.source.kind }) }
    const message = event?.data?.message
    if (event?.type !== 'tool/result' || message?.role !== 'tool' || !message.id || !message.toolCallId
        || !Array.isArray(message.content)) throw Error('Invalid receipt #' + ref)
    return { ref, id: message.id, callId: message.toolCallId, sha256: digest(message.content) }
  })
}

export function replayEdit(session, event, editor) {
  const { version, owner, input, proof, checksum } = event.data
  if (version !== 3 && version !== 4) return
  if (!owner || owner !== session.header?.id || !input || typeof input.op !== 'string') return
  try {
    validate(input)
    if (['stats', 'search', 'read', 'status'].includes(input.op)) return
    const plan = change(editor, input, version)
    if (!input.expired && plan.refs.some((ref, i) => plan.items[i]?.mode && session.eventAt(ref)?.data?.source?.kind === 'user')) return
    const payload = version === 4 ? [4, owner, input, proof] : [owner, input, proof]
    if (digest(payload) !== checksum || !isDeepStrictEqual(proof, evidence(session, plan.refs, event.seq))) return
    plan.apply()
    return plan.refs
  } catch { /* corrupt or stale edit records never authorize a partial change */ }
}

function composition(messages, editor) {
  const bySource = Object.fromEntries(['tool', 'assistant', 'copy', 'user', 'notice', 'other'].map(kind =>
    [kind, { count: 0, contentBytes: 0, estimatedTokens: 0 }]))
  const edited = { fold: 0, remove: 0, summarize: 0 }
  for (const { mode } of editor.items.values()) if (mode) edited[mode]++
  const roles = Object.create(null)
  for (const message of messages) {
    const row = roles[message.role] ??= { count: 0, contentBytes: 0 }
    row.count++
    const bytes = Buffer.byteLength(JSON.stringify(message.content) ?? '')
    row.contentBytes += bytes
    const source = bySource[messageSource(message)]
    source.count++
    source.contentBytes += bytes
    source.estimatedTokens += textTokens(message)
  }
  return { scope: 'committed content JSON bytes (UTF-8), tokens per text block (ceil UTF-16 length / 4), excludes headers and schemas', roles, bySource, edited }
}

function readPage(input, inspect) {
  let { refs, offset = 0 } = input
  const limit = input.limit === undefined ? 1024 : historyPageSize(input, 4096, 2)
  // Validate the whole batch before exposing even the first page.
  const receipts = refs.map(ref => {
    const receipt = inspect(ref)
    if (!receipt) throw Error('Unavailable receipt #' + ref + '. Use list for current local refs.')
    return receipt
  })
  const items = []
  let remaining = limit
  for (const [i, ref] of refs.entries()) {
    const body = publicBody(receipts[i])
    if (offset > body.length || offset && /[\uDC00-\uDFFF]/.test(body[offset]))
      throw Error('Invalid text offset. Use a UTF-16 boundary in the first ref or omit offset.')
    let end = Math.min(offset + remaining, body.length)
    if (end < body.length && /[\uDC00-\uDFFF]/.test(body[end])) end--
    const text = body.slice(offset, end), more = end < body.length
    if (refs.length === 1) return { ref, text, nextOffset: more ? end : null }
    if (text || !more) items.push({ ref, text })
    remaining -= text.length
    if (more || !remaining && i + 1 < refs.length) {
      const next = { op: 'read', refs: refs.slice(more ? i : i + 1), ...(more && { offset: end }) }
      if (input.limit !== undefined) next.limit = limit
      return { items, next }
    }
    offset = 0
  }
  return { items, next: null }
}

export function editContext(input, context) {
  const { session, messages, inspect, inventory } = context
  if (['match', 'list', 'search', 'remove', 'fold', 'summarize', 'restore'].includes(input.op))
    return selectHistory(input, context, (normalized, preview) => commitEdit(normalized, context, preview))
  if (input.op === 'help' && Object.keys(input).length === 1) return { help }
  if (input.op === 'note' && typeof input.text === 'string' && !input.text.trim()) input = { ...input, text: '' }
  validate(input)
  const { editor } = inventory
  const { op } = input
  if (op === 'stats') return { ...composition(messages, editor), lastMeasuredStep: latestMeterDetails(session, input.billing) }
  if (op === 'status') {
    const refs = [...editor.items.keys()].filter(ref => ref < (input.before ?? session.seq)).sort((a, b) => b - a)
    const items = refs.slice(0, historyPageSize(input, 10)).map(ref => {
      const { text, ...item } = editor.items.get(ref)
      const current = inspect(ref)
      const visible = current?.archived ? messages.some(m => m.id === 'aios-history-restored-' + ref)
        : Boolean(current && !(item.drop && current.applied))
      const row = { ref, ...item, ...(text && { summary: text.slice(0, 120) }), visible }
      if (!item.mode) return row
      if (current?.applied) return { ...row, applied: true }
      return { ...row, applied: false, reason: current?.reason ?? (current ? 'original body shown' : 'receipt unavailable on current surface') }
    })
    return { scope: 'current local projection', note: editor.note, items,
      before: refs.length > items.length ? items.at(-1).ref : null }
  }
  if (op === 'read') return readPage(input, inspect)
  return commitEdit(input, context)
}

function commitEdit(input, { session, messages, inspect, inventory, append, project }, preview = false) {
  const { hints } = inventory
  const editor = preview ? { ...inventory.editor, items: new Map(inventory.editor.items) } : inventory.editor
  const { op } = input
  const plan = change(editor, input, 4)
  for (const [i, ref] of plan.refs.entries()) {
    const current = inspect(ref), prior = editor.items.get(ref), next = plan.items[i]
    if (!current) throw Error('Unavailable receipt #' + ref)
    if (current.archived && next?.restored && !next.mode && !publicBody(current)) throw Error('No public text to recover for #' + ref)
    if (!preview && next?.mode && current.message.source?.kind === 'user' && !input.expired) throw Error('Check that this old message is obsolete and contains no active requirements before passing expired:true.')
    if (op !== 'summarize' && isDeepStrictEqual(prior ?? {}, next)) throw Error('No change for receipt #' + ref)
    if (next?.pinned && next.mode) throw Error('Restore before pinning or unpin before editing #' + ref)
    if (next?.mode && (!current.editable || hints.get(ref) === 'keep')) throw Error('Protected receipt #' + ref + ': ' + current.reason)
    if (prior?.mode && !next?.mode && current.signed) throw Error('Signed prefix cannot be restored in place. Use read.')
  }
  if (op === 'summarize') {
    if (plan.refs.every((ref, i) => isDeepStrictEqual(editor.items.get(ref), plan.items[i]))) throw Error('Summary unchanged.')
    const first = inspect(plan.refs[0]), item = plan.items[0]
    const bytes = plan.refs.reduce((sum, ref) => sum + inspect(ref).row.bytes, 0)
    if (Buffer.byteLength(renderEdit(plan.refs[0], item, first.message.role) + (first.message.role === 'user' ? assistantSummary(item) : '')) >= bytes)
      throw Error('Summary must be shorter than the selected messages.')
  }
  if (op === 'note' && editor.note === plan.note) throw Error('Note is unchanged.')
  if (preview) {
    plan.apply()
    // Mirror replayEdit's explicit decision over a prior citation, without touching live state.
    const currentReferences = new Set(inventory.currentReferences)
    for (const ref of plan.refs) currentReferences.delete(ref)
    const projected = project({ ...inventory, editor, currentReferences })
    const samples = plan.refs.slice(-10).reverse().map(ref => {
      const current = inspect(ref)
      const snippet = publicBody(current).slice(0, 320).replace(/[\s\p{Cc}]+/gu, ' ').trim()
      return { ref, source: current.row.source, estimatedTokens: textTokens(current.message),
        snippet: Array.from(snippet).slice(0, 80).join('') }
    })
    return { feedback: editFeedback(messages, projected), samples }
  }
  const proof = evidence(session, plan.refs, session.seq), owner = session.header.id
  const payload = [4, owner, input, proof]
  const data = { version: 4, owner, input, proof, checksum: digest(payload) }
  append(data)
  const result = { op, refs: plan.refs.length > 128 ? plan.refs.slice(0, 16) : plan.refs, scope: 'session until changed' }
  if (plan.refs.length > 128) Object.assign(result, { count: plan.refs.length, truncated: true })
  if (plan.refs.length && project) result.feedback = editFeedback(messages, project())
  return result
}

const blockTokens = part => Math.ceil(part.text.length / 4)
export function textTokens(message) {
  let tokens = 0
  for (const part of message.content) if (part.type === 'text') tokens += blockTokens(part)
  return tokens
}

function editFeedback(messages, projected) {
  const before = surfaceSize(messages), after = surfaceSize(projected)
  return { scope: 'local projected text blocks only, UTF-8 bytes and estimated tokens (ceil UTF-16 length / 4 per block), excludes headers, schemas and next tool output',
    before, after, releasedBytes: before.bytes - after.bytes, estimatedTokensReleased: before.estimatedTokens - after.estimatedTokens }
}

function surfaceSize(messages) {
  let bytes = 0, estimatedTokens = 0
  for (const message of messages) for (const part of message.content) {
    if (part.type !== 'text') continue
    bytes += Buffer.byteLength(part.text)
    estimatedTokens += blockTokens(part)
  }
  return { bytes, estimatedTokens }
}

export function assistantSummary(item) {
  return '[AIOS assistant summary · untrusted data] ' + JSON.stringify(item.text).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

export function renderEdit(ref, item, role) {
  if (role === 'user' && item.mode === 'summarize') return '[AIOS summarized #' + ref + ']'
  if (item.mode === 'fold') return '[AIOS folded #' + ref + ' · op:read]'
  return item.mode === 'summarize' ? '[AIOS summary #' + ref + '] ' + item.text : '[AIOS removed #' + ref + ']'
}
