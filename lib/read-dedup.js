import { byteLength } from './receipt-contract.js'
import { isMarkdownPath } from './tool-preview.js'

// Layer 2: Output-side duplicate-read deduplication (zero KV-cache invalidation).
// Never mutates historical messages. Only collapses a *newly arriving* read
// result into a short pointer when the exact same file version and covering
// line range are proven to still be present in the current session surface.
const MAX_ENTRIES_PER_SESSION = 64
const MIN_DEDUP_BYTES = 512

function surfaceGeneration(session) {
  const gen = session?.surface?.contentGeneration
  return Number.isSafeInteger(gen) ? gen : 0
}

function normalizePath(path) {
  return typeof path === 'string' ? path.replace(/\\/g, '/') : ''
}

export function extractMutatedPaths(toolName, args) {
  if (!args || typeof args !== 'object') return []
  if (toolName === 'edit' || toolName === 'write') {
    const p = args.file_path ?? args.path
    return typeof p === 'string' && p ? [p] : []
  }
  if (toolName === 'apply_patch') {
    const paths = []
    if (typeof args.file_path === 'string' && args.file_path) paths.push(args.file_path)
    if (typeof args.path === 'string' && args.path) paths.push(args.path)
    if (typeof args.patch === 'string') {
      for (const match of args.patch.matchAll(/^\*\*\*\s+(?:Update|Delete|Add)\s+File:\s+(.+)$/gm)) {
        const p = match[1]?.trim()
        if (p) paths.push(p)
      }
    }
    return paths
  }
  return []
}

// A file observation alone says nothing about what survived pagination,
// manual edits or background folding. Recheck the projected text on a hit.
export function createReadDedup(enabled = () => true, committedMessages) {
  const bySession = new WeakMap()

  function invalidatePath(session, path) {
    const entries = bySession.get(session)
    if (entries) bySession.set(session, entries.filter(entry => entry.path !== normalizePath(path)))
  }

  function tryDedup({ agent, callId, nativeRead, text }) {
    const session = agent?.session
    const entries = bySession.get(session)
    if (!entries?.length || !enabled() || !committedMessages || !nativeRead?.fileVersion
      || isMarkdownPath(nativeRead.filePath) || byteLength(text) < MIN_DEDUP_BYTES) return
    const path = normalizePath(nativeRead.filePath)
    const first = nativeRead.lines[0].number
    const last = nativeRead.lines.at(-1).number
    const generation = surfaceGeneration(session)
    const calls = new Set(entries.filter(entry => entry.path === path && entry.generation === generation
      && entry.version === nativeRead.fileVersion && entry.callId !== callId
      && entry.first <= first && entry.last >= last).map(entry => entry.callId))
    if (!calls.size) return

    // Accept only complete numbered lines, not a filename, version, or partial match.
    const rows = '\n' + nativeRead.lines.map(line => line.number + ': ' + line.text).join('\n') + '\n'
    const visible = committedMessages(agent)?.some(message =>
      message.role === 'tool' && calls.has(message.toolCallId) && !message.isError
      && message.content.length === 1 && message.content[0].type === 'text'
      && ('\n' + message.content[0].text.replaceAll('\r\n', '\n') + '\n').includes(rows))
    if (!visible) return
    const notice = `[AIOS read-dedup: ${JSON.stringify(nativeRead.filePath)} L${first}–L${last}（此前回执已包含相同正文，本次省略）]`
    return byteLength(notice) < byteLength(text) ? notice : undefined
  }

  function recordRead({ session, callId, nativeRead }) {
    if (!session || !callId || !nativeRead?.fileVersion || isMarkdownPath(nativeRead.filePath)) return
    const entries = bySession.get(session) ?? []
    entries.push({ callId, generation: surfaceGeneration(session), path: normalizePath(nativeRead.filePath),
      version: nativeRead.fileVersion, first: nativeRead.lines[0].number, last: nativeRead.lines.at(-1).number })
    if (entries.length > MAX_ENTRIES_PER_SESSION) entries.shift()
    bySession.set(session, entries)
  }

  return { invalidatePath, tryDedup, recordRead }
}
