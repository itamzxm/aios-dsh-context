// Coordinate and event contract shared by receipt capture, projection and recovery.
export const receiptRecord = 'plugin:aios-dsh-context/tool-receipt'
export const sourceRecord = 'plugin:aios-dsh-context/receipt-source'
export const requestProjectionRecord = 'plugin:session-inspector/runtime-context-request'
export const recoveryTool = 'aios_read_tool_output'
export const partialSandboxNotice = '\nFile sandbox enforcement is partial on this host.'
// DSH 0.3.0-rc.1 emits text in log chunks (not a returned JSON value).
// inspect(await tools.X(...)) preserves the binding's rendered content and
// appends a final newline. Never infer a source from printed lookalike text.
export function isExactInspection(result, rendered) {
  const { value, content } = result
  if (result.isError || typeof rendered !== 'string' || !rendered
    || !Array.isArray(value?.logs) || !value.logs.every(log => typeof log === 'string')
    || value.outputTruncated || value.sandbox?.denied || Object.hasOwn(value, 'result')
    || Object.keys(value).some(key => !['logs', 'sandbox', 'outputTruncated'].includes(key))
    || content?.length !== 1 || content[0].type !== 'text') return false
  const expected = rendered.endsWith('\n') ? rendered : rendered + '\n'
  return content[0].text === expected && value.logs.join('') === expected
}

// Only the host's authentic trailing sandbox warning may be separated.
// Restore that exact block after projection; never discard, truncate or archive it.
export function preserveSandboxNotice(project) {
  return async (exec, result, next) => {
    const { content, value } = result
    if (exec.name !== 'run_code' || exec.parent || result.isError || value?.outputTruncated
        || value?.sandbox?.denied || value?.sandbox?.enforcement !== 'partial'
        || content?.length !== 2 || content[0].type !== 'text' || content[1].type !== 'text'
        || content[1].text !== partialSandboxNotice.slice(1)) return project(exec, result, next)
    const decision = await next()
    if (decision.content || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    const projected = await project(exec, { ...result, content: [content[0]] }, async () => decision)
    return projected.content ? { ...projected, content: [...projected.content, content[1]] } : projected
  }
}

export const byteLength = text => Buffer.byteLength(text, 'utf8')
export const CHUNK_CODE_POINTS = 256
export const MAX_LINE_UNIT_BYTES = 4096
export const positiveIndex = n => Number.isSafeInteger(n) && n > 0
export const validUnit = unit => unit === 'line' || unit === 'chunk'
const maxPageChars = 3200
const truncatedFileLine = /\.\.\. \(line truncated to \d+ chars\)$/
const bareCarriageReturn = /\r(?!\n)/

/** Preserve physical line delimiters without interpreting a terminal LF as an extra line. */
export function receiptUnits(text, unit) {
  if (unit === 'line') return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  if (unit !== 'chunk') return []
  const chunks = []
  let chunk = ''
  let codePoints = 0
  for (const point of text) {
    if (codePoints === CHUNK_CODE_POINTS) {
      chunks.push(chunk)
      chunk = ''
      codePoints = 0
    }
    chunk += point
    codePoints++
  }
  if (chunk) chunks.push(chunk)
  return chunks
}

export const sourceUnits = (text, unit, isFile) => !validUnit(unit) ? []
  : isFile ? text.split('\n') : receiptUnits(text, unit)

// Standard Windows CRLF (\r\n) is a normal line delimiter, not a reason to fall
// back to mid-word character chunking. Only bare CR (progress bars) or extreme
// single lines (>4 KiB) use chunk units.
export const receiptUnit = text => bareCarriageReturn.test(text)
  || receiptUnits(text, 'line').some(line => byteLength(line) > MAX_LINE_UNIT_BYTES)
  ? 'chunk' : 'line'

export const inclusiveLength = (first, last) => last - first + 1
export const validRange = ({ first, last } = {}) => positiveIndex(first) && Number.isSafeInteger(last) && last >= first

export function recoveryPointer(sourceId, first, last, style) {
  const limit = inclusiveLength(first, last)
  return recoveryTool + '(' + (style === 'compact' ? '{sourceId:' + sourceId + ',offset:' + first + ',limit:' + limit + '}'
    : JSON.stringify({ sourceId, offset: first, limit })) + ')'
}

export function isRecoveryCoordinate(source) {
  return positiveIndex(source?.sourceId) && validUnit(source.unit) && validRange(source)
}

export function isVerifiedReadRange(range) {
  return typeof range?.path === 'string' && range.path.length > 0 && typeof range.version === 'string'
    && range.version.length > 0 && validRange(range) && range.isError === false
}

export function nativeReadFrom(value, observed) {
  if (!observed || observed.path !== value?.path || !Array.isArray(value.lines) || !value.lines.length
    || !Number.isSafeInteger(value.offset) || value.offset < 1
    || !value.lines.every((line, index) => line.number === value.offset + index
      && typeof line.text === 'string' && !/[\r\n]/.test(line.text) && !/\.\.\. \(line truncated to \d+ chars\)$/.test(line.text))) return
  return { filePath: observed.path, fileVersion: observed.version, lines: value.lines }
}

export function nativeFileWindow(nativeRead) {
  const { filePath, fileVersion, lines } = nativeRead ?? {}
  if (typeof filePath !== 'string' || !filePath || typeof fileVersion !== 'string' || !fileVersion
    || !Array.isArray(lines) || !lines.length) return
  const first = lines[0]?.number
  if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(first + lines.length - 1)
    || !lines.every((line, index) => line?.number === first + index && typeof line.text === 'string'
      && !/[\r\n]/.test(line.text) && !truncatedFileLine.test(line.text))) return
  return {
    unit: 'line', first, filePath, fileVersion,
    units: lines.map(line => `${line.number}: ${line.text}\n`),
    archiveText: lines.map(line => line.text).join('\n'),
  }
}

export function receiptWindow(text) {
  const unit = receiptUnit(text)
  return { unit, first: 1, units: receiptUnits(text, unit), archiveText: text }
}

// Reconstruct only the captured window of a host read which the final
// tool/result hash authenticated. Never reread a file to archive a prior tool result.
export function historySource({ text, readRange, ...input }) {
  if (readRange) {
    const envelope = '\n<type>file</type>\n<content>\n'
    const start = text.indexOf(envelope)
    if (start < 0) return
    const count = readRange.last - readRange.first + 1
    const rows = text.slice(start + envelope.length).split('\n').slice(0, count)
    if (rows.length !== count || !rows.every((row, index) => row.startsWith((readRange.first + index) + ': '))) return
    const lines = rows.map((row, index) => row.slice(String(readRange.first + index).length + 2))
    return { ...input, text: lines.join('\n'), unit: 'line', first: readRange.first, last: readRange.last,
      filePath: readRange.path, fileVersion: readRange.version }
  }
  return { ...input, text, unit: receiptUnit(text), first: 1 }
}

export function trimTrailingBlankLines(text) {
  const rawLines = text.split(/\r?\n/)
  let end = rawLines.length
  while (end > 1 && rawLines[end - 1].trim() === '') end--
  return rawLines.slice(0, end)
}

function truncateToChars(text, maxChars) {
  if (text.length <= maxChars) return text
  let end = Math.max(0, maxChars - 1)
  if (end > 0) {
    const prev = text.charCodeAt(end - 1)
    const curr = text.charCodeAt(end)
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) end--
  }
  return text.slice(0, end) + '…'
}

export function legacyPageOf(text, { offset = 1, query } = {}) {
  const lines = trimTrailingBlankLines(text)
  if (offset > lines.length) return { text: '', through: lines.length, total: lines.length }
  const selected = []
  let characters = 0
  let through = offset - 1
  for (let index = offset - 1; index < lines.length; index++) {
    const line = lines[index]
    if (!query || line.includes(query)) {
      const numbered = `${index + 1}: ${line}`
      const separator = selected.length > 0 ? 1 : 0
      if (characters + separator + numbered.length > maxPageChars) {
        if (selected.length === 0) {
          selected.push(truncateToChars(numbered, maxPageChars))
          through = index + 1
        }
        break
      }
      selected.push(numbered)
      characters += separator + numbered.length
    }
    through = index + 1
  }
  return { text: selected.join('\n'), through, total: lines.length }
}

const previewsBySession = new WeakMap()

export function legacyPreviews(session) {
  let state = previewsBySession.get(session)
  if (!state) {
    state = { previews: new Map(), fallback: false, next: 0 }
    previewsBySession.set(session, state)
  }
  const end = session.seq
  for (const event of Number.isSafeInteger(end)
    ? (function* () { for (let seq = state.next; seq < end; seq++) yield session.eventAt(seq) })()
    : session.snapshotEvents().slice(state.next)) {
    state.next++
    if (event?.ignorable !== true) continue
    if (event.type === receiptRecord) state.fallback = true
    if (event.type !== requestProjectionRecord || ![2, 3, 4].includes(event.data?.version)) continue
    for (const entry of event.data.toolResultPreviews ?? []) state.previews.set(entry.id, entry.seq)
  }
  return state
}

export function recoveryCoordinateKind(input) {
  if (Object.keys(input).some(key => !['sourceId', 'offset', 'limit', 'event', 'query', 'find'].includes(key))) {
    throw new Error('Unknown receipt parameter. Use sourceId with optional offset and limit or find, or legacy event with optional offset/query.')
  }
  if (input.sourceId !== undefined) {
    if (!positiveIndex(input.sourceId) || input.event !== undefined || input.query !== undefined) {
      throw new Error('Use a positive sourceId from the receipt with optional offset and either limit or find. Do not mix sourceId with event or query.')
    }
    if (input.find !== undefined && (typeof input.find !== 'string' || !input.find.length || input.find.length > 200
      || /[\r\n]/.test(input.find) || input.limit !== undefined)) {
      throw new Error('Use find with a literal of 1–200 characters on one line, without limit.')
    }
    return 'source'
  }
  if (input.find !== undefined || !Number.isSafeInteger(input.event) || input.event < 0 || input.limit !== undefined
      || input.offset !== undefined && !positiveIndex(input.offset)
      || input.query !== undefined && (input.query.length < 1 || input.query.length > 200)) {
    throw new Error('Legacy receipts require a nonnegative event, optional positive offset and optional query (1–200 characters). For a sourceId pointer use sourceId instead of event, without query.')
  }
  return 'legacy'
}

// Only outputs historically published as recoverable are addressable by event.
// This route reads in-session text only; it never follows a filesystem locator.
export function recoverLegacyReceipt(session, input) {
  const source = session?.eventAt(input.event)
  const text = source?.type === receiptRecord && source.ignorable === true ? source.data.text
    : source?.type === 'tool/result' && legacyPreviews(session).previews.get(source.data.message.id) === input.event
      && source.data.message.content.length === 1 && source.data.message.content[0].type === 'text'
      ? source.data.message.content[0].text : undefined
  if (typeof text !== 'string') throw new Error('No command output has been shortened at this event in the current session.')
  const page = legacyPageOf(text, input)
  return [page.text || '(No matching lines in this range.)', page.through < page.total
    ? 'Continue at offset=' + (page.through + 1) + '. Original output has ' + page.total + ' lines.'
    : 'End of original output (' + page.total + ' lines).'].join('\n')
}

// v1 binds a spill identity, v2 also binds each file used by an archived PTC
// receipt. Neither record grants future read authority.
export function storedSource(event, owner) {
  const d = event?.data
  return event?.type === sourceRecord && event.ignorable === true && d && d.owner === owner
    && (d.version === 1 && d.readPaths === undefined || d.version === 2
      && Array.isArray(d.readPaths) && d.readPaths.length > 0 && d.readPaths.every(p => typeof p === 'string' && p.length)
      && d.filePath === undefined && d.storage === undefined)
    && typeof d.callId === 'string' && typeof d.key === 'string' && typeof d.spillPath === 'string'
    && typeof d.targetKey === 'string' && typeof d.spillVersion === 'string' && /^[\da-f]{64}$/.test(d.sha256)
    && positiveIndex(d.size) && validRange(d) && validUnit(d.unit)
    && (d.storage === undefined || d.storage === 'host-utf8')
    && (d.filePath === undefined || typeof d.filePath === 'string' && typeof d.fileVersion === 'string' && d.unit === 'line')
    ? d : undefined
}

export function sourceWindow(source, input) {
  const offset = input.offset ?? source.first, limit = input.limit ?? inclusiveLength(source.first, source.last)
  if (!positiveIndex(offset) || offset < source.first || offset > source.last || !positiveIndex(limit)) {
    throw new Error(`Use the original ${source.unit} number as offset (${source.first}–${source.last}, never zero), or omit offset to start at ${source.first}. If supplied, limit must be a positive integer.`)
  }
  return { offset, limit }
}
