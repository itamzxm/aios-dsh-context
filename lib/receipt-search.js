import { inspect } from 'node:util'
import { byteLength, receiptWindow, recoveryPointer } from './receipt-contract.js'

// Literal search over the *authorized snapshot*. A query fits across at most
// two 256-code-point chunks. Adjacent hits may share a context line.
export function findReceipt(input, source, units, offset, fits) {
  const { sourceId, find } = input
  const { first, unit } = source
  let start, end, nextOffset = null
  for (let i = offset - first; i < units.length; i++) {
    const text = units[i]
    const probe = unit === 'chunk' ? text + (units[i + 1] ?? '') : text
    const pos = probe.indexOf(find)
    if (pos < 0 || pos >= text.length) continue
    if (start !== undefined) { nextOffset = first + i; break }
    start = i
    end = pos + find.length > text.length ? i + 1 : i
  }
  if (start === undefined) return { sourceId, unit, match: null, first: null, last: null, nextOffset, text: '' }
  const left = Math.max(0, start - 1), right = Math.min(units.length - 1, end + 1)
  for (const [a, b] of [[left, right], [start, right], [left, end], [start, end]]) {
    const page = { sourceId, unit, match: first + start, first: first + a, last: first + b,
      nextOffset, text: units.slice(a, b + 1).join(source.filePath ? '\n' : '') }
    if (fits(JSON.stringify(page))) return page
  }
  // The scope may now have a smaller page budget than when the receipt was stored.
  const body = units.slice(start, end + 1).join('')
  const pos = body.indexOf(find)
  const leftChars = Array.from(body.slice(0, pos)), rightChars = Array.from(body.slice(pos + find.length))
  for (let count = 256; ; count = Math.floor(count / 2)) {
    const text = leftChars.slice(leftChars.length - Math.min(count, leftChars.length)).join('') + find + rightChars.slice(0, count).join('')
    const page = { sourceId, unit, match: first + start, first: first + start, last: first + end, nextOffset, truncated: true, text }
    if (fits(JSON.stringify(page))) return page
    if (!count) throw new Error('The match exceeds the current recovery budget.')
  }
}

// Match only complete, displayed representations of successful searches.
// Never use the script, a hidden file path or an undisplayed result field.
function displayedGroups(text, searches) {
  if (searches.some(({ matches, pattern }) => typeof pattern !== 'string' || /[\r\n]/.test(pattern)
    || !Array.isArray(matches) || !matches.every(m => Number.isSafeInteger(m?.lineNumber) && m.lineNumber > 0
      && typeof m.line === 'string' && !/[\r\n]/.test(m.line)))) return
  const one = searches.length === 1
  const { matches, rendered } = searches[0]
  const body = text.replace(/\r?\n$/, '')
  const visible = (label, rows, pattern = searches[0].pattern) => ({ label, pattern,
    numbers: rows.map(m => m.lineNumber), rows: rows.map(m => m.lineNumber + ': ' + m.line) })
  const withPath = m => m.path + ':' + m.lineNumber + ': ' + m.line
  const same = value => inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null }) === body
  if (one) {
    const paths = matches.every(m => typeof m.path === 'string' && m.path && !/[\r\n]/.test(m.path))
    if (paths && body === rendered?.replace(/\r?\n$/, '')) {
      // The host may display only the first 250 of many matches.
      const lines = body.split(/\r?\n/)
      if (lines[0] !== 'Found ' + matches.length + ' matches') return
      let path, i = 0
      for (const line of lines.slice(1)) {
        if (!line) continue
        if (!line.startsWith('Line ')) { path = line; continue }
        const m = matches[i++]
        if (!m || m.path !== path || line !== 'Line ' + m.lineNumber + ': ' + m.line) return
      }
      if (i === matches.length) return [{ label: '', pattern: searches[0].pattern, rows: matches.map(withPath) }]
      return
    }
    // inspect(r.matches) includes paths, unlike a two-field map. Compare
    // the entire array so a sliced, redacted or reordered array never grows.
    if (paths && body.startsWith('[') && same(matches.map(({ path, lineNumber, line }) => ({ path, lineNumber, line })))) {
      const path = matches[0]?.path
      if (!matches.every(m => m.path === path)) return [{ label: '', rows: matches.map(withPath) }]
      const group = visible(JSON.stringify(path), matches)
      // Give actual literal alternatives a sample before filling from the
      // beginning. Keep the original hit count and line index unchanged.
      const pattern = searches[0].pattern
      if (pattern.includes('|') && /^[\p{L}\p{N} _|-]+$/u.test(pattern)) {
        const first = new Set(pattern.split('|').filter(Boolean).map(term => matches.findIndex(m => m.line.includes(term))))
        first.delete(-1)
        group.rows = [...Array.from(first, i => group.rows[i]), ...group.rows.filter((_, i) => !first.has(i))]
      }
      return [group]
    }
    const rows = matches.map(m => m.lineNumber + ': ' + m.line)
    if (body === rows.join('\n')) return [visible('', matches)]
    if (paths) {
      const files = matches.map(withPath)
      const joined = files.join('\n')
      if (body === joined || body === matches.length + '\n' + joined) return [{ label: '', pattern: searches[0].pattern, rows: files }]
    }
  }

  // A projected list can intentionally omit paths or change the text. Prove
  // an exact rendering, including every key, group and value, before folding.
  const keys = /\{\s*(\w+): \d+,\s*(\w+): ['"\x60]/.exec(body)
  if (keys && keys[1] !== keys[2]) {
    const pairs = searches.map(({ pattern, matches }) => [pattern, matches.map(m =>
      ({ [keys[1]]: m.lineNumber, [keys[2]]: m.line }))])
    const grouped = Object.fromEntries(pairs)
    if (one && same(pairs[0][1])) return [visible('', matches)]
    if (Object.keys(grouped).length === searches.length && same(grouped)) {
      return searches.map(({ pattern, matches }) => visible(JSON.stringify(pattern), matches, pattern))
    }
  }
}

function lineContexts(searches, units) {
  // A plain dump may include non-matching lines. Require exact numbered
  // alignment and take neighbours from this output, never from the file.
  const rows = []
  const seen = new Set()
  for (const { matches } of searches) {
    for (const m of matches) {
      const i = m?.lineNumber - 1
      if (!Number.isSafeInteger(i) || i < 0 || i >= units.length || !m.line
        || units[i].replace(/\r?\n$/, '') !== m.line) return
      if (seen.has(i)) continue
      seen.add(i)
      const start = Math.max(0, i - 1)
      rows.push(units.slice(start, i + 2).map((line, n) =>
        (n + start === i ? '> ' : '  ') + (n + start + 1) + ': ' + line.replace(/\r?\n$/, '')).join('\n'))
    }
  }
  return [{ label: '回执行', pattern: searches[0].pattern, rows }]
}

// Trim around a visible literal, never through UTF-8 characters. Unknown
// regex syntax is not interpreted, and matching is never run on user code.
function sampleLine(row, pattern, budget) {
  if (byteLength(row) <= budget) return row
  const line = row.split('\n').find(l => l.startsWith('> ')) ?? row
  const prefix = /^(?:> )?(?:.*?:)?\d+: /.exec(line)?.[0] ?? ''
  const text = line.slice(prefix.length)
  const at = pattern ? text.indexOf(pattern) : -1
  const focus = at < 0 ? '' : pattern
  const room = budget - byteLength(prefix + focus + '……')
  if (room < 4) return
  const start = at < 0 ? 0 : at
  const trim = (s, cap) => {
    let out = ''
    for (const ch of s) {
      cap -= byteLength(ch)
      if (cap < 0) break
      out += ch
    }
    return out
  }
  const before = Array.from(text.slice(0, start)).reverse().join('')
  const left = Array.from(trim(before, room / 2)).reverse().join('')
  const rest = text.slice(start + focus.length)
  const right = trim(rest, room - byteLength(left))
  return prefix + (left.length < start ? '…' : '') + left + focus + right + (right.length < rest.length ? '…' : '')
}

export function searchPreview(text, searches, budget, minSavings) {
  const groups = displayedGroups(text, searches) ?? lineContexts(searches, text.split(/\r?\n/))
  if (!groups?.some(g => g.rows.length)) return
  const { unit, units } = receiptWindow(text)
  const coordinate = { unit, first: 1, last: units.length }
  const header = sourceId => '[AIOS output: 检索摘录，原回执 ' + units.length +
    (unit === 'line' ? ' 行' : ' 块') + '，按词定位可传 find，全文 ' +
    recoveryPointer(sourceId, 1, units.length, 'compact') + ']'
  const labels = groups.map(g => (g.label ? g.label + ' ' : '') + g.rows.length + ' 处')
  const selected = groups.map(() => [])
  let left = Math.min(budget, byteLength(text) - minSavings) - byteLength(header(Number.MAX_SAFE_INTEGER))
  for (const label of labels) left -= byteLength(label) + 1
  // Give every nonempty group a representative before spending the rest of
  // the budget on coordinates and additional evidence.
  const share = Math.floor(left / groups.filter(g => g.rows.length).length) - 1
  for (const [i, group] of groups.entries()) {
    if (!group.rows.length) continue
    const first = sampleLine(group.rows[0], group.pattern, share)
    if (!first) return { kind: 'inline' }
    selected[i].push(first)
    left -= byteLength(first) + 1
  }
  const numbers = groups.map(g => g.numbers?.length > 1 ? ' 行号 ' + g.numbers.join(',') : '')
  if (numbers.reduce((size, s) => size + byteLength(s), 0) <= left) {
    for (const [i, list] of numbers.entries()) {
      labels[i] += list
      left -= byteLength(list)
    }
  }
  for (let round = 1; ; round++) {
    let added = false
    for (let i = 0; i < groups.length; i++) {
      const line = groups[i].rows[round]
      if (!line || byteLength(line) + 1 > left) continue
      selected[i].push(line)
      left -= byteLength(line) + 1
      added = true
    }
    if (!added) break
  }
  const sample = labels.map((label, i) => [label, ...selected[i]].join('\n')).join('\n')
  return { kind: 'search', coordinate, archiveText: text, render: id => header(id) + '\n' + sample }
}
