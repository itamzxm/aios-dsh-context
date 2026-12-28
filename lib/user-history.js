import { createHash } from 'node:crypto'
import { humanMessage } from './exchange-reference.js'
import { historyPageSize } from './history-match.js'

export function checkpointAncestry(session, event) {
  if (event?.type !== 'user/message' || event.data.source?.kind !== 'compact-checkpoint') return
  const id = event.data.source.compactionId
  for (const seq of event.sourceEventSeqs ?? []) {
    const ancestor = session.eventAt(seq)
    if (ancestor?.type === 'compaction/summary' && ancestor.data.compactionId === id) return ancestor.data
  }
}

// Bind the cursor to one checkpoint and owner. Never resolve another session by ID.
const key = (session, id) => createHash('sha256').update(JSON.stringify([session.header.id, id])).digest('hex')

export function incompleteNotice(session, id) {
  return { type: 'text', text: '\nINCOMPLETE: earlier user text is truncated or omitted. Before acting, verify restrictions in the original user messages. '
    + 'In run_code use tools.aios_context_history(' + JSON.stringify({ op: 'user-search', group: key(session, id) })
    + ') for bounded restriction matches, or add text for a literal search. Follow next internally as needed; show only relevant excerpts, seq/offset and unread cursor. '
    + 'Do not dump pages. No match does not rule out restrictions. If unsure, ask the user before acting.\n' }
}

function unavailable() { throw Error('No matching local user history page. Confirm restrictions with the user.') }

export function readUserPage(session, input) {
  const { group, before = session.seq, offset = 0 } = input
  const search = input.op === 'user-search'
  if (!search && input.op !== 'user' || Object.keys(input).some(k => !['op', 'group', 'before', 'offset', 'limit'].includes(k) && !(search && k === 'text'))
      || search && input.text !== undefined && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 128 || !input.text.isWellFormed())
      || typeof group !== 'string' || !/^[a-f0-9]{64}$/.test(group)
      || !Number.isSafeInteger(before) || before < 0 || before > session.seq
      || !Number.isSafeInteger(offset) || offset < 0 || typeof session.isOwnSeq !== 'function') unavailable()
  const limit = search ? historyPageSize(input, 3) : historyPageSize(input, 4096, 2)
  const root = session.surface.nodes.find(seq => {
    if (!session.isOwnSeq(seq)) return false
    const event = session.eventAt(seq)
    return event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint'
      && key(session, event.data.source.compactionId) === group
      && event.data.content[1]?.text === incompleteNotice(session, event.data.source.compactionId).text
  })
  if (root === undefined) unavailable()
  const stack = [root], seen = new Set(), users = []
  let inherited = false
  while (stack.length) {
    const seq = stack.pop()
    if (seen.has(seq)) continue
    seen.add(seq)
    if (!session.isOwnSeq(seq)) { inherited = true; continue }
    const event = session.eventAt(seq)
    if (event.type !== 'user/message') continue
    if (event.data.source?.kind === 'compact-checkpoint') {
      const prior = checkpointAncestry(session, event)
      for (const child of prior?.userSourceSeqs ?? prior?.retainedUserSeqs ?? prior?.shadowedSeqs ?? []) {
        if (Number.isSafeInteger(child) && child >= 0 && child < seq) stack.push(child)
      }
    } else if (humanMessage(event.data) && seq < before) {
      const parts = event.data.content.filter(b => b.type === 'text' && typeof b.text === 'string')
      if (parts.some(b => b.text.length)) users.push({ seq, parts })
    }
  }
  users.sort((a, b) => b.seq - a.seq)
  if (!users.length) unavailable()
  if (search) return searchUsers(users, input, inherited, limit)
  const { seq, parts } = users[0], original = parts.map(b => b.text).join('')
  if (offset >= original.length || /[\uDC00-\uDFFF]/.test(original[offset])) unavailable()
  let end = Math.min(original.length, offset + limit)
  if (end < original.length && /[\uD800-\uDBFF]/.test(original[end - 1])) end--
  const next = end < original.length ? { op: 'user', group, before: seq + 1, offset: end }
    : users.length > 1 ? { op: 'user', group, before: seq } : null
  if (next && input.limit !== undefined) next.limit = limit
  return { seq, offset, text: original.slice(offset, end), next,
    ...(inherited ? { warning: 'Inherited history unavailable. Confirm restrictions with the user.' } : {}) }
}

// Positions are UTF-16 offsets in one message, never across speakers. Scan
// at most 32 windows; look ahead by the maximum literal length so a boundary
// match belongs to its starting window exactly once, even on the next call.
function searchUsers(users, input, inherited, limit) {
  const { group, text } = input
  const pattern = text === undefined
    ? /never|must not|do not|don[’']t|forbid|prohibit|restrict|unless|permission|approval|confidential|不许|不要|不准|不能|不得|不可以|切勿|禁止|严禁|限制|仅限|必须|务必|授权|允许|同意|隐私|保密|敏感|先问|未经/giu
    : new RegExp(RegExp.escape(text), 'giu')
  const hits = []
  let windows = 0, offset = input.offset ?? 0
  const result = next => ({ hits, next, windows, unit: 'UTF-16',
    warning: (inherited ? 'Inherited history unavailable. ' : '')
      + 'Matches are excerpts only. No match does not rule out restrictions. Ask the user first if unsure.' })
  const cursor = (seq, offset) => ({ op: 'user-search', group, before: seq + 1, offset,
    ...(input.limit !== undefined && { limit }), ...(text === undefined ? {} : { text }) })
  for (const { seq, parts } of users) {
    const body = parts.map(b => b.text).join('')
    if (offset >= body.length || /[\uDC00-\uDFFF]/.test(body[offset])) unavailable()
    while (offset < body.length) {
      if (windows >= 32 || hits.length === limit) return result(cursor(seq, offset))
      windows++
      let end = Math.min(body.length, offset + 4096)
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--
      const sample = body.slice(offset, end + 128)
      pattern.lastIndex = 0
      let match
      while ((match = pattern.exec(sample)) && offset + match.index < end) {
        const start = offset + match.index, stop = start + match[0].length
        let from = Math.max(0, start - 64), to = Math.min(body.length, stop + 96)
        if (/[\uDC00-\uDFFF]/.test(body[from])) from--
        if (to < body.length && /[\uD800-\uDBFF]/.test(body[to - 1])) to++
        hits.push({ seq, offset: start, end: stop, excerptOffset: from, text: body.slice(from, to) })
        if (hits.length === limit) { end = stop; break }
        // Don't duplicate a match that straddled the boundary.
        if (stop > end) { end = stop; break }
      }
      offset = end
    }
    offset = 0
  }
  return result(null)
}
