import { Worker } from 'node:worker_threads'

const keys = new Set(['op', 'action', 'text', 'regex', 'source', 'from', 'before', 'refs', 'except', 'expired', 'preview', 'summary'])
export const historySources = ['tool', 'assistant', 'copy', 'user']

export function historyPageSize({ op, limit }, maxSize, minimum = 1) {
  if (limit === undefined) return maxSize
  if (!Number.isSafeInteger(limit) || limit < minimum)
    throw Error('Invalid ' + op + ' limit. Use an integer of at least ' + minimum + '.')
  return Math.min(limit, maxSize)
}

// No regular expression supplied by a caller is compiled on the host thread.
function regexRefs(regex, rows, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const worker = new Worker(new URL('./history-regex.js', import.meta.url), {
      workerData: { regex, rows }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64 },
    })
    let finished = false
    function finish(error, refs) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      void worker.terminate()
      if (error) reject(error)
      else resolve(refs)
    }
    const abort = () => finish(signal.reason ?? Error('Match cancelled.'))
    const timer = setTimeout(() => finish(Error('Regex timeout. Narrow the pattern or use text.')), 500)
    signal.addEventListener('abort', abort, { once: true })
    worker.once('message', ({ error, refs }) => finish(error && Error(error), refs))
    worker.once('error', finish)
    worker.once('exit', () => finish(Error('Regex worker stopped.')))
  })
}

const index = n => Number.isSafeInteger(n) && n >= 0
const distinct = a => Array.isArray(a) && a.every(index) && new Set(a).size === a.length
const edits = ['remove', 'fold', 'summarize', 'restore']

export function publicBody(current) {
  return current.body ?? current.message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
}

export function selectHistory(input, { session, inspect, signal, inventory, refs: allRefs, stillAvailable }, commit) {
  const { source, expired, preview = false, from = 0, before = session.seq, regex, refs, except = [] } = input
  const match = input.op === 'match', search = input.op === 'search', lookup = search || input.op === 'list'
  const pageSize = lookup && historyPageSize(input, search ? 8 : 10)
  const action = match ? (input.action === undefined ? 'fold' : input.action) : input.op
  const summarize = action === 'summarize'
  const legacySummary = summarize && !match && refs !== undefined && input.summary === undefined
  const summary = legacySummary ? input.text : input.summary
  const text = legacySummary ? undefined : input.text
  if (search && (text === undefined) === (regex === undefined))
    throw Error('search requires exactly one of text (literal) or regex (Unicode).')
  if (!index(from) || !index(before) || from > before)
    throw Error('Invalid history range. Use nonnegative integers from (inclusive) <= before (exclusive).')
  if (!distinct(except) || refs !== undefined && (!distinct(refs) || !refs.length))
    throw Error('Expected distinct receipt numbers in refs and except. Use list to find current local refs.')
  if (source !== undefined && !historySources.includes(source))
    throw Error('Unknown source. Use tool, assistant, copy or user.')
  if (!match && input.action !== undefined || !summarize && summary !== undefined)
    throw Error('Use action only with op:"match" and summary only when summarizing. For op:"fold", omit both action and summary. Keep preview:true for a dry run.')
  if (Object.keys(input).some(k => !keys.has(k) && !(lookup && k === 'limit'))
      || search && (input.preview !== undefined || expired !== undefined)
      || !lookup && !edits.includes(action) || typeof preview !== 'boolean'
      || text !== undefined && regex !== undefined
      || summarize && (typeof summary !== 'string' || !summary.trim() || summary.length > 1200)
      || expired !== undefined && (expired !== true || source !== undefined && source !== 'user')
      || !lookup && !refs && !source && input.from === undefined && input.before === undefined && text === undefined && regex === undefined)
    throw Error('Invalid history selector. Use refs, source, text or regex, except, from and before. Use offset only with read.')
  for (const pattern of [text, regex]) if (pattern !== undefined && (typeof pattern !== 'string' || !pattern.trim() || !pattern.isWellFormed() || pattern.length > 256))
    throw Error('Expected literal text or Unicode regex (1–256 characters).')
  if (source === 'user' && !lookup && !preview && action !== 'restore' && !expired) throw Error('Only obsolete user messages may be edited. Confirm expired:true.')

  const { seq, header: { id }, surface: { nodes, contentGeneration } } = session
  if (refs?.some(ref => ref >= seq)) throw Error('Unavailable receipt outside this session.')
  const skip = new Set(except), rows = [], hits = [], skipped = Object.create(null)
  const reject = reason => { skipped[reason] = (skipped[reason] ?? 0) + 1 }
  const candidates = refs ? [...refs].sort((a, b) => a - b) : allRefs ?? nodes
  for (let i = candidates.length - 1; i >= 0; i--) {
    const ref = candidates[i]
    if (ref < from || ref >= before || skip.has(ref)) continue
    const current = inspect(ref)
    if (!current) {
      if (refs && !preview && !lookup) throw Error('Unavailable receipt #' + ref)
      if (refs) reject('unavailable')
      continue
    }
    const kind = current.row.source ?? current.message.role
    if (source && kind !== source) continue
    if (regex !== undefined) {
      rows.push([ref, publicBody(current)])
    } else {
      const position = text === undefined ? 0 : publicBody(current).indexOf(text)
      if (position < 0) continue
      hits.push([ref, position])
      if (lookup && hits.length > pageSize) break
    }
  }
  function finish(found) {
    signal.throwIfAborted()
    if (stillAvailable?.() === false || session.seq !== seq || session.header.id !== id || session.surface.contentGeneration !== contentGeneration)
      throw Error('History changed during matching. Retry.')
    if (search) {
      const hits = found.slice(0, pageSize).map(([ref, index]) => {
        const body = publicBody(inspect(ref))
        let start = Math.max(0, index - 40), end = Math.min(body.length, index + 100)
        if (start && /[\uDC00-\uDFFF]/.test(body[start])) start--
        if (end < body.length && /[\uDC00-\uDFFF]/.test(body[end])) end--
        return { ref, index, excerpt: body.slice(start, end) }
      })
      return { hits, before: found.length > hits.length ? hits.at(-1).ref : null }
    }
    if (lookup) {
      const receipts = found.slice(0, pageSize).map(([ref]) => {
        const { row } = inspect(ref)
        if (!row.archived || refs) return row
        // Archived overviews need only the source and retrieval metadata.
        // Explicit refs retain the full edit reason and tool position.
        const { role, turn, step, reason, ...summary } = row
        if (role !== row.source) summary.role = role
        if (reason && reason !== 'archived; restore first') summary.reason = reason
        return summary
      })
      return { receipts, before: found.length > receipts.length ? receipts.at(-1).ref : null }
    }
    const selected = []
    for (const [ref] of found) {
      const current = inspect(ref), prior = inventory.editor.items.get(ref)
      const reason = action === 'restore' ? !prior?.mode && !(current.archived && !prior?.restored) ? 'unchanged' : current.signed ? 'signed prefix' : undefined
        : !current.editable ? current.reason || 'protected'
        : inventory.hints.get(ref) === 'keep' ? 'keep hint'
        : current.message.source?.kind === 'user' && !expired && !(preview && source === 'user') ? 'requires expired:true'
        : prior?.mode === action && (action === 'fold' || action === 'remove' && prior.drop) ? 'unchanged' : undefined
      if (!reason) selected.push(ref)
      else if (refs && !preview && (reason !== 'unchanged' || action === 'restore')) throw Error('Protected receipt #' + ref + ': ' + reason)
      else reject(reason)
    }
    const truncated = selected.length > 128
    const result = { op: input.op, ...(match && { action }), preview, count: selected.length, refs: truncated ? selected.slice(0, 16) : [...selected],
      ...(truncated && { truncated }), ...(Object.keys(skipped).length && { skipped }) }
    if (preview && refs && Object.keys(skipped).some(reason => reason !== 'unchanged' || action === 'restore'))
      result.blocked = 'Explicit refs include rejected entries. Narrow refs first. Estimates cover selected entries only.'
    if (!selected.length) return result
    const normalized = { op: action, refs: selected.reverse(), ...(summarize && { text: summary }), ...(expired && action !== 'restore' && { expired }) }
    if (preview) {
      const requiresExpired = source === 'user' && action !== 'restore' && !expired
      if (requiresExpired) result.requiresExpired = true
      return Object.assign(result, commit(normalized, true))
    }
    if (!match) result.scope = 'session until changed'
    const { feedback } = commit(normalized)
    if (feedback) Object.assign(result, match ? { releasedBytes: feedback.releasedBytes, estimatedTokensReleased: feedback.estimatedTokensReleased } : { feedback })
    return result
  }
  return regex === undefined ? finish(hits) : scanRegex(regex, rows, signal).then(finish)
}

// Bound each worker transfer, keeping matches private until the whole scan succeeds.
async function scanRegex(regex, rows, signal) {
  const hits = []
  let start = 0, size = 0
  for (let i = 0; i < rows.length; i++) {
    if (i > start && (size + rows[i][1].length > 4_000_000 || i - start >= 20000)) {
      hits.push(...await regexRefs(regex, rows.slice(start, i), signal))
      start = i
      size = 0
    }
    size += rows[i][1].length
  }
  hits.push(...await regexRefs(regex, rows.slice(start), signal))
  return hits
}
