import { byteLength, nativeFileWindow, positiveIndex, receiptWindow, recoveryPointer, recoveryTool } from './receipt-contract.js'
import { searchPreview } from './receipt-search.js'
import { humanMessage } from './exchange-reference.js'
import { isDateLikePrefix } from './path-groups.js'
export { byteLength, CHUNK_CODE_POINTS, receiptUnits } from './receipt-contract.js'
export { isDateLikePrefix }

export const commandNames = new Set(['bash', 'pwsh', 'run_code', 'fastsh_script'])
export const guidanceToolNames = new Set(['aios_guide', 'skill', 'aios_tool_help', 'aios_context_history'])
const editNames = new Set(['edit', 'write', 'apply_patch'])

// Layer 1: High-threshold entry guard — let normal working outputs (several KB
// to ~24 KB) pass intact in the current turn; only intervene for runaway outputs.
const BASE_THRESHOLDS = Object.freeze({
  commandBytes: 24_576,
  commandLines: 400,
  commandBudget: 8_192,
  commandMinSavings: 4_096,
  readBytes: 32_768,
  readLines: 600,
  readLineBytes: 8_192,
  readBudget: 8_192,
  discoveryLines: 160,
  discoveryBytes: 12_288,
})

export const ENTRY_THRESHOLDS = BASE_THRESHOLDS

// The settings page exposes one "entry ceiling" knob (previewBudget). It moves
// the two byte thresholds together and keeps their 3:4 ratio, so the default
// (24 576) reproduces the shipped numbers exactly: command 24 KiB, read 32 KiB.
// Raising it means fewer truncations and more tokens; lowering it truncates
// earlier. Line thresholds stay fixed: they guard runaway line counts, not size.
export function entryThresholds(previewBudget) {
  const budget = Number.isFinite(previewBudget) && previewBudget > 0 ? previewBudget : BASE_THRESHOLDS.commandBytes
  return Object.freeze({
    ...BASE_THRESHOLDS,
    commandBytes: Math.round(budget),
    readBytes: Math.round(budget * 4 / 3),
  })
}

const ansi = /\x1b\[[0-9;]*m/g
const anchor = /(?:^\s*(?:Traceback\s*\(|Caused by:|Exception in thread|panic:|fatal:|(?:\[(?:ERROR|FATAL)\]|ERROR|FATAL)(?:[ :\t]|$)|Error:|AssertionError\b|.*?:\d+(?::\d+)?:\s*(?:fatal )?error\b|error\s+(?:TS\d+|[A-Z]\d+):)|\b[A-Z]\w*(?:Error|Exception):|\bAssertionError\b)/
const stack = /^\s*(?:at\s+(?:async\s+)?\S+.*:\d+|File\s+"[^"]+",\s+line\s+\d+|\.\.\.\s+\d+\s+more\b)/
const diff = /^(?:diff --git\s|@@\s+-\d|Index:\s)/m
const spillNotice = /Full formatted result stored at:|tool result middle pruned|\[(?:AIOS output|AIOS discovery|AIOS read|AIOS read-dedup):/
const upstreamLimit = /\(Output capped\.|\(line truncated to \d+ chars\)/
const diagnostic = /^\s*(?:\[WARN(?:ING)?\]|WARN(?:ING)?\s*:|CONFLICT\b|(?:Permission|Access) (?:is )?denied\b|FAIL(?:ED)?\s*:|错误[:：]|警告[:：]|冲突[:：])/im
const constraint = /^\s*(?:(?:#{1,6}|[-*>]|\d+\.)\s+)?(?:requirements?\b|constraints?\b|(?:must|shall|never)\s+|要求[:：]|约束[:：]|必须|不得|严禁)/im
const sourceSyntax = /^\s*(?:#!|(?:export\s+)?(?:async\s+)?(?:function\s+\w+\s*\(|class\s+\w+|const\s+\w+\s*=)|(?:import|from)\s+\S+\s+(?:from|import)\b|def\s+\w+\s*\(|(?:include|define)\s+|#\s*(?:include|define)\b|```)/m
const fileEnvelope = /^\s*<path>[^\n]+<\/path>\s*\n<type>file<\/type>/
const directFileDump = /(?:^|[;|&\n])\s*(?:cat|type|sed|head|tail|Get-Content)\s+/i

export const isMarkdownPath = path => typeof path === 'string' && /\.md$/i.test(path.trim())
const truncatedFileLine = /\.\.\. \(line truncated to \d+ chars\)$/

export function errorLines(text) {
  return text.split(/\r?\n/).filter(line => anchor.test(line.replace(ansi, '')))
}

function textOf(value) {
  return typeof value === 'string' ? value : typeof value?.text === 'string' ? value.text : ''
}

function failed(value) {
  return value && typeof value === 'object' && (value.isError === true || value.timedOut === true || value.aborted === true
    || value.sandbox?.denied === true || value.sandbox?.runnerFailed === true
    || Number.isInteger(value.exitCode) && value.exitCode !== 0 || Boolean(value.signal))
}

export function outputFields(value) {
  if (value == null) return []
  return [
    ['logs', Array.isArray(value.logs) ? value.logs.filter(item => typeof item === 'string').join('\n') : textOf(value.logs)],
    ['stdout', textOf(value.stdout)], ['stderr', textOf(value.stderr)],
    ['result', typeof value === 'string' ? value : typeof value.result === 'string' ? value.result
      : value.result !== undefined ? JSON.stringify(value.result) : ''],
  ].filter(([, body]) => body).map(([name, body]) => ({ name, body, bytes: byteLength(body) }))
}

export function isErrorOutput({ text, value, isError }) {
  return Boolean(isError || failed(value) || failed(value?.result) || errorLines(text).length
    || outputFields(value).some(({ body }) => errorLines(body).length))
}

export function isCompleteReadRequested(args, filePath) {
  return isMarkdownPath(filePath) || isMarkdownPath(args?.file_path)
    || positiveIndex(args?.offset) || positiveIndex(args?.limit)
}

export function completeReadWindow(value, args) {
  const { path, offset, totalLines, lines } = value ?? {}
  if (!isCompleteReadRequested(args, path) || typeof path !== 'string'
    || !positiveIndex(offset) || !Number.isSafeInteger(totalLines) || totalLines < offset - 1
    || !Array.isArray(lines) || !lines.every((line, i) => line?.number === offset + i
      && line.number <= totalLines && typeof line.text === 'string' && !/[\r\n]/.test(line.text))) return
  const requested = positiveIndex(args?.limit) ? args.limit : totalLines - offset + 1
  const requestedLast = offset + Math.min(requested, totalLines - offset + 1) - 1
  if (lines.some(line => line.number > requestedLast)) return
  const truncated = lines.findIndex(line => truncatedFileLine.test(line.text))
  return {
    path, offset, totalLines, requestedLast,
    lines: truncated < 0 ? lines : lines.slice(0, truncated),
    blockedLine: truncated < 0 ? undefined : lines[truncated].number,
    continuationLimit: positiveIndex(args?.limit) ? args.limit : Math.max(1, lines.length),
  }
}

export function planCompleteReadPage(window, original, { fits, ptc = false, wrapper = '' }) {
  const { path, offset, totalLines, requestedLast, lines, blockedLine, continuationLimit } = window
  const available = lines.length
  const complete = offset + available - 1 === requestedLast
  if (complete && fits(original) === true) return original
  if (fits(original) === undefined) return
  const render = count => {
    const last = offset + count - 1
    const body = lines.slice(0, count).map(line => `${line.number}: ${line.text}`).join('\n')
    const request = requestedLast < offset ? '空文件' : `请求 L${offset}–L${requestedLast}，文件共 ${totalLines} 行`
    const state = count ? `已完整返回 L${offset}–L${last}` : '本页没有返回完整行'
    const header = `[文件读取 ${JSON.stringify(path)}：${request}。${state}。]`
    if (last >= requestedLast) return header + (body ? '\n' + body : '') + wrapper
    const next = last + 1
    const args = JSON.stringify({ file_path: path, offset: next, limit: Math.min(requestedLast - last, continuationLimit) })
    const advice = next === blockedLine ? `L${next} 超出宿主单行上限，需使用可按更小文本区段读取的方式。`
      : !count && available ? `L${next} 放不进宿主出站页上限，需使用可按更小文本区段读取的方式。`
        : ptc ? `用 run_code 单独执行 inspect(await tools.read(${args}))。` : `继续 read(${args})。`
    return header + (body ? '\n' + body : '') + `\n[未返回 L${next}–L${requestedLast}。${advice}]` + wrapper
  }
  const full = render(available)
  if (fits(full) === true) return full
  let lo = 0
  let hi = available - 1
  let page = available && fits(render(0)) === true ? render(0) : undefined
  while (lo <= hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    const candidate = render(mid)
    if (fits(candidate) === true) { page = candidate; lo = mid + 1 }
    else hi = mid - 1
  }
  return page
}

export function isProtectedReceipt(name, { text, value, args, isError, fileCoordinates = false }) {
  if (typeof text !== 'string' || editNames.has(name) || guidanceToolNames.has(name) || name === recoveryTool
    || name === 'read' && isCompleteReadRequested(args, value?.path)
    || upstreamLimit.test(text)
    || isErrorOutput({ text, value, isError })) return true
  const bodies = [text, ...outputFields(value).map(({ body }) => body)]
  const critical = bodies.some(body => {
    const plain = body.replace(ansi, '')
    return diagnostic.test(plain) || constraint.test(plain) || plain.split(/\r?\n/).some(line => stack.test(line))
  })
  if (critical) return true
  return bodies.some(body => diff.test(body) || /^---\s[^\n]*\n\+\+\+\s/m.test(body)
    || !fileCoordinates && (fileEnvelope.test(body) || sourceSyntax.test(body)))
    || !fileCoordinates && typeof args?.command === 'string' && directFileDump.test(args.command)
}

export function looksLikePath(line) {
  const trimmed = line.trim()
  if (!trimmed) return false
  // Reject calendar dates / timestamps (e.g. "2026/12/8 0:49:10") and multi-column tables.
  if (/^\d{2,4}[/\\-]\d{1,2}[/\\-]/.test(trimmed)) return false
  if (/\s{2,}/.test(trimmed)) return false
  // Only strip a grep ":line(:col):match" suffix when the prefix before ":" does not
  // look like a whitespace-separated clock hour (e.g. "... 0:49:10").
  const grepMatch = /^(.*?)(:\d+(?::\d+)?:.*)$/.exec(trimmed)
  const path = grepMatch && !/\s\d+$/.test(grepMatch[1]) ? grepMatch[1] : trimmed
  if (isDateLikePrefix(path) || /^\d+[\\/]/.test(path)) return false
  // Require an actual path separator and disallow URLs, prose, diff prefixes, and stack frames.
  return !/[:][/][/]|^mailto:|[\x00-\x1f<>|*?"{}]|^\s*(?:at |File )/i.test(line)
    && /^(?:(?:[a-z]:)?[\\/]|\.{1,2}[\\/]|[\w.@-][\w.@-]*[\\/])[^\\/]/i.test(path)
    && path.split(/[\\/]/).every(part => !part || /^[\p{L}\p{N}_.@+() $,-]+:?$/u.test(part))
}

export function discoveryEligible(text) {
  const trimmed = text.trim()
  if (diff.test(text) || /^<\??[a-z]/i.test(trimmed) || text.split(/\r?\n/).some(line => stack.test(line) || anchor.test(line))) return false
  if (/^[\[{]/.test(trimmed)) {
    try { JSON.parse(trimmed); return false } catch (error) { if (!(error instanceof SyntaxError)) throw error }
  }
  return true
}

export function fitBytes(text, max, tail = false) {
  if (max <= 0) return ''
  if (byteLength(text) <= max) return text
  const bytes = Buffer.from(text)
  let cut = tail ? bytes.length - max : max
  while ((bytes[cut] & 0xc0) === 0x80) cut += tail ? 1 : -1
  return (tail ? bytes.subarray(cut) : bytes.subarray(0, cut)).toString('utf8')
}

function pathGroups(text, lines) {
  const out = []
  const gap = text.includes('\r\n') ? '\r\n' : '\n'
  const parse = (line) => {
    if (!looksLikePath(line)) return
    const trimmed = line.trim()
    const match = /^(.*?)(:\d+(?::\d+)?:.*)$/.exec(trimmed)
    const path = match && !/\s\d+$/.test(match[1]) ? match[1] : trimmed
    const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
    const base = path.slice(0, index)
    if (!base || isDateLikePrefix(base)) return
    return { base, suffix: path.slice(index) + (match && !/\s\d+$/.test(match[1]) ? match[2] : '') }
  }
  for (let start = 0; start < lines.length;) {
    const first = parse(lines[start])
    if (!first || first.base.length < 6) { out.push(lines[start++]); continue }
    const shortened = ['路径组 ' + first.base]
    let end = start
    for (; end < lines.length; end++) {
      const path = parse(lines[end])
      if (path?.base !== first.base) break
      shortened.push('  ' + path.suffix)
    }
    if (end - start >= 4 && byteLength(lines.slice(start, end).join(gap)) - byteLength(shortened.join(gap)) >= 32) out.push(...shortened)
    else out.push(...lines.slice(start, end))
    start = end
  }
  return out.join(gap)
}

export function planToolPreview(name, { text, value, args, isError, pathGroups: groupPaths = true }, thresholds = ENTRY_THRESHOLDS) {
  const inline = { kind: 'inline' }
  if (typeof text !== 'string' || !text || spillNotice.test(text)) return inline
  const command = commandNames.has(name)
  const read = name === 'read'
  if (!command && !read && !editNames.has(name)) return inline
  if (editNames.has(name) || guidanceToolNames.has(name) || name === recoveryTool) return inline
  const bytes = byteLength(text)
  const lines = text.trimEnd().split(/\r?\n/)
  const error = isErrorOutput({ text, value, isError })
  // Never truncate error outputs at entry.
  if (error) return inline
  const structuredFields = command ? outputFields(value) : []
  const stderr = structuredFields.find(field => field.name === 'stderr')
  const allowed = command && discoveryEligible(text)
  const discovery = allowed && lines.length >= thresholds.discoveryLines
    && bytes >= thresholds.discoveryBytes
    && lines.filter(looksLikePath).length / lines.length >= 0.75
  const grouped = allowed && !discovery && groupPaths ? pathGroups(text, lines) : text
  if (grouped !== text && byteLength(grouped) < bytes && byteLength(grouped) <= thresholds.commandBudget) {
    return { kind: 'group', text: grouped }
  }
  if (read && !args?.file_path) return inline
  const sizeEligible = read
    ? bytes >= thresholds.readBytes || lines.length > thresholds.readLines
      || lines.some(line => byteLength(line) > thresholds.readLineBytes)
    : bytes >= thresholds.commandBytes || lines.length > thresholds.commandLines
  if (!sizeEligible && !discovery) {
    return grouped !== text && byteLength(grouped) < bytes ? { kind: 'group', text: grouped } : inline
  }
  const kind = read ? 'read' : discovery ? 'discovery' : 'spill'
  const budget = read ? thresholds.readBudget : thresholds.commandBudget
  const minSavings = read ? 1 : thresholds.commandMinSavings
  const stable = read ? 'Use read with a smaller limit from offset=' + (args.offset ?? 1) + ' for ' + JSON.stringify(args.file_path) : undefined
  const footer = (pointer) => '\n[AIOS ' + (read ? 'read' : discovery ? 'discovery' : 'output') + ': ' + lines.length + ' lines; ' + bytes + ' B; ' + (stable ?? pointer) + ']'
  const render = (pointer) => {
    const notice = footer(pointer)
    const stderrNote = stderr && stderr.bytes < 1024 && text.includes(stderr.body) ? '\n[stderr] ' + stderr.body : ''
    const available = budget - byteLength(notice) - byteLength(stderrNote)
    if (available < 200) return
    const separator = '\n[… omitted …]\n'
    const room = available - byteLength(separator)
    const head = Math.floor(room * 0.35)
    const body = discovery ? text : grouped
    const rendered = fitBytes(body, head) + separator + fitBytes(body, room - head, true) + stderrNote + notice
    if (bytes - byteLength(rendered) >= minSavings) return rendered
  }
  if (!render('Use read for full output')) return inline
  return { kind, error: false, fields: structuredFields.map(({ name, bytes }) => ({ name, bytes })), render }
}

export function formatOmission(coordinate, pointer, { kind = 'output' } = {}) {
  const { unit, gapFirst, gapLast, filePath } = coordinate
  const letter = unit === 'line' ? 'L' : 'C'
  const range = gapFirst === gapLast ? `${letter}${gapFirst}` : `${letter}${gapFirst}–${letter}${gapLast}`
  const where = filePath ? '文件行' : unit === 'line' ? '回执行' : '回执块'
  const window = filePath ? `（${JSON.stringify(filePath)}, offset=${gapFirst}, limit=${gapLast - gapFirst + 1}）` : ''
  return `[AIOS ${kind}: 已省略${where} ${range}${window}（显示缺段，单独补读原件）；${pointer}]`
}

function exactWindow(original, window, kind, budget, pointerBudget, minSavings) {
  const { units, archiveText, first, ...identity } = window
  const last = first + units.length - 1
  const compact = { ...identity, first, last }
  const style = { kind: kind === 'spill' ? 'output' : kind }
  const markerBudget = byteLength(formatOmission({ ...compact, gapFirst: last - 1, gapLast: last }, '', style))
    + pointerBudget + (identity.filePath ? String(units.length).length - 1 : 0) + 2
  const room = budget - markerBudget
  if (room < 1 || units.length < 2) return
  let head = 0
  let tail = units.length
  let used = 0
  while (head + 1 < tail && used + byteLength(units[head]) <= Math.floor(room / 3)) used += byteLength(units[head++])
  if (!head && byteLength(units[0]) <= room) used += byteLength(units[head++])
  while (tail - 1 > head && used + byteLength(units[tail - 1]) <= room) used += byteLength(units[--tail])
  while (head + 1 < tail && used + byteLength(units[head]) <= room) used += byteLength(units[head++])
  if (!head && tail === units.length) return
  const coordinate = { ...compact, gapFirst: first + head, gapLast: first + tail - 1 }
  const prefix = units.slice(0, head).join('')
  const suffix = units.slice(tail).join('')
  const render = pointer => {
    if (typeof pointer !== 'string' || !pointer || /[\r\n]/.test(pointer)) return
    const marker = formatOmission(coordinate, pointer, style)
    const preview = prefix + (prefix && !prefix.endsWith('\n') ? '\n' : '') + marker + (suffix ? '\n' + suffix : '')
    const bytes = byteLength(preview)
    if (bytes <= budget && byteLength(original) - bytes >= minSavings) return preview
  }
  if (!render('x'.repeat(pointerBudget))) return
  return { kind, coordinate, archiveText, render: sourceId =>
    render(recoveryPointer(sourceId, coordinate.gapFirst, coordinate.gapLast, 'compact')) }
}

// Keep details when the user is checking coverage, timings or the output itself.
function needsTestDetails(session) {
  const nodes = session?.surface?.nodes ?? []
  for (let i = nodes.length - 1; i >= 0; i--) {
    const event = session.eventAt(nodes[i])
    if (event.type !== 'user/message' || !humanMessage(event.data)) continue
    const parts = event.data.content
    if (!parts?.length || parts.some(part => part.type !== 'text')) return true
    const goal = parts.map(part => part.text).join(' ').trim()
    return !goal || /通过|清单|明细|逐[条项个行]|完整|原文|耗时|覆盖|是否运行|哪些|列出|用例名|\b(?:pass(?:ed|ing)?|list|names?|all results|every test|full|verbatim|timings?|duration|coverage|which tests?)\b/i.test(goal)
  }
  return true
}

// Only standalone pytest progress records can be hidden, never a generic
// head/tail excerpt of a failing log. Coordinates include original line endings.
const passedTest = /^[\w./\\-]+\.py::(?:\w+::)*\w+(?:\[[^\r\n]*\])?[ \t]+PASSED(?:[ \t]+\[[ \t]*\d{1,3}%\])?[ \t]*$/
function testLogPreview(text, args, session, thresholds, value, isError) {
  const inline = { kind: 'inline' }
  const command = args?.command ?? args?.cmd ?? args?.code ?? ''
  if (!/\bpytest\b/i.test(command) || directFileDump.test(command) || needsTestDetails(session)
    || value?.outputTruncated || value?.stdout?.truncated || value?.stderr?.truncated
    || value?.sandbox?.denied || value?.sandbox?.runnerFailed || value?.timedOut || value?.aborted) return inline
  const { units, unit, first } = receiptWindow(text)
  const originalBytes = byteLength(text)
  if (unit !== 'line' || (originalBytes < thresholds.commandBytes && units.length <= thresholds.commandLines)) return inline
  const lines = units.map(line => line.replace(ansi, '').replace(/\r?\n$/, ''))
  const summary = lines.find(line => /\b\d+ passed\b.*\bin \d+(?:\.\d+)?s\b/.test(line))
  if (!summary) return inline
  const coordinate = { unit, first, last: units.length }
  const parts = []
  for (let i = 0; i < lines.length;) {
    if (!passedTest.test(lines[i])) { parts.push(units[i++]); continue }
    const start = i
    let bytes = 0
    do { bytes += byteLength(units[i++]) } while (i < lines.length && passedTest.test(lines[i]))
    // Avoid replacing a short run with a longer pointer.
    if (bytes < 256) {
      parts.push(...units.slice(start, i))
    } else {
      parts.push({ unit, gapFirst: start + 1, gapLast: i })
    }
  }
  const render = sourceId => parts.map(part => typeof part === 'string' ? part :
    formatOmission(part, recoveryPointer(sourceId, part.gapFirst, part.gapLast, 'compact'), { kind: 'pytest PASSED' }) + '\n').join('')
  const size = byteLength(render(Number.MAX_SAFE_INTEGER))
  if (size > thresholds.commandBudget || originalBytes - size < thresholds.commandMinSavings) return inline
  const error = /\b[1-9]\d* (?:failed|errors?)\b/.test(summary) || isErrorOutput({ text, value, isError })
  return { kind: 'test-log', coordinate, archiveText: text, render, error }
}

const isWellFormedText = s => typeof s.isWellFormed === 'function' ? s.isWellFormed() : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

export function planExactPreview(name, { text, value, args, isError, nativeRead, session, searches, testLogOnly, pointerBudget = 256, pathGroups: groupPaths = true }, thresholds = ENTRY_THRESHOLDS) {
  const inline = { kind: 'inline' }
  if (typeof text !== 'string' || !text || !isWellFormedText(text) || spillNotice.test(text) || upstreamLimit.test(text)
    || !Number.isSafeInteger(pointerBudget) || pointerBudget < 1 || pointerBudget > 8192) return inline
  const read = name === 'read'
  const command = commandNames.has(name)
  if ((command || name === 'fastsh_run') && text.includes('PASSED') && text.includes('.py::')) {
    return testLogPreview(text, args, session, thresholds, value, isError)
  }
  if (testLogOnly) return inline
  if (!read && !command && !searches) return inline
  if (read && isCompleteReadRequested(args, nativeRead?.filePath ?? value?.path)) return inline
  const fileWindow = read ? nativeFileWindow(nativeRead) : undefined
  if (read && !fileWindow || isProtectedReceipt(name, { text: fileWindow?.archiveText ?? text,
    value, args, isError, fileCoordinates: Boolean(fileWindow) })) return inline
  if (searches?.length && (byteLength(text) >= thresholds.commandBytes || text.trimEnd().split(/\r?\n/).length > thresholds.commandLines)) {
    const preview = searchPreview(text, searches, thresholds.commandBudget, thresholds.commandMinSavings)
    if (preview) return preview
  }
  const preflight = planToolPreview(name, { text, value, args, isError, pathGroups: groupPaths }, thresholds)
  if (preflight.kind === 'inline' || preflight.kind === 'group') return preflight
  const budget = read ? thresholds.readBudget : thresholds.commandBudget
  const minSavings = read ? 1 : thresholds.commandMinSavings
  return exactWindow(text, fileWindow ?? receiptWindow(text), preflight.kind, budget, pointerBudget, minSavings) ?? inline
}
