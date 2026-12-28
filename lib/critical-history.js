import { isDeepStrictEqual } from 'node:util'
import { basename, isAbsolute } from 'node:path'
import { isProtectedReceipt } from './tool-preview.js'
import { partialSandboxNotice } from './receipt-contract.js'
import { verifiedHintDispatch } from './working-history.js'

// A PTC program may transform, combine or drop any child result. Archive
// the actual outer receipt, never pretend it is a window of a single file.
const readonly = new Set(['read', 'grep', 'glob', 'list_agents', 'list_subagent_models'])
const historyTool = 'aios_context_history'
const standing = /(?:^|[\\/])(?:SKILL|AGENTS|CLAUDE|preferences|README)\.md$|[\\/]brief[\\/]|(?:SOP|方法论)\.md$/i
const incomplete = /Full formatted result stored at:|tool result middle pruned|\[AIOS (?:output|read|discovery)|\(Output capped\.|\(line truncated to \d+ chars\)/

function protectedText(text, output) {
  if (typeof text !== 'string' || incomplete.test(text)) return true
  const plain = text.replace(/^[ \t]*\d+:[ \t]?/gm, '')
  return isProtectedReceipt('run_code', { ...output, text: plain, fileCoordinates: true })
}

// JSON wrappers and transformed PTC output can conceal a diagnostic or
// constraint at the start of a source line. Examine the child evidence too.
function protectedRead({ content, meta }) {
  if (content !== undefined && (!Array.isArray(content)
      || content.some(block => block?.type !== 'text' || protectedText(block.text)))) return true
  const lines = meta?.lines
  return lines !== undefined && (!Array.isArray(lines) || lines.some(line => typeof line?.text !== 'string')
    || protectedText(lines.map(line => line.text).join('\n')))
}

function childPaths(data, paths) {
  const { name, arguments: args, meta } = data
  if (name === 'read') {
    const file = meta?.path ?? args?.file_path
    if (!file || typeof file !== 'string' || !isAbsolute(file) || standing.test(file) || protectedRead(data)) return false
    paths.add(file)
    if (typeof args?.file_path === 'string' && isAbsolute(args.file_path)) {
      if (standing.test(args.file_path)) return false
      paths.add(args.file_path)
    }
  } else if (name === 'grep' || name === 'glob') {
    const found = meta?.paths ?? meta?.files?.map?.(f => f.path)
    if (!Array.isArray(found) || meta.truncated || !found.length) return false
    for (const file of found) {
      if (typeof file !== 'string' || !isAbsolute(file) || standing.test(file)) return false
      paths.add(file)
    }
  }
  return true
}

// Mixed hint + read batches are admissible only when the entire outer result
// can be attributed to real reads. A successful control call alone proves
// nothing about what the program returned.
function onlyReadOutput(result, reads) {
  if (!reads.length || reads.some(d => d.name !== 'read' || d.content?.length !== 1 || d.content[0]?.type !== 'text')) return false
  const body = result.endsWith(partialSandboxNotice) ? result.slice(0, -partialSandboxNotice.length) : result
  if (/"(?:receipts|keep|retire|clear)"\s*:\s*\[/.test(body)) return false
  const texts = reads.map(data => data.content[0].text)
  if (body === texts.join('\n') || body === texts.map(text => text.endsWith('\n') ? text : text + '\n').join('')) return true
  try {
    const value = JSON.parse(body)
    const metadata = reads.map(data => data.meta)
    return isDeepStrictEqual(value, texts) || isDeepStrictEqual(value, metadata)
      || reads.length === 1 && isDeepStrictEqual(value, metadata[0])
  } catch { return false }
}

function historyQuery(session, data) {
  const args = data.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some(key => key !== 'before' || !Number.isSafeInteger(args[key]) || args[key] < 0)
      || data.content?.length !== 1 || data.content[0]?.type !== 'text') return false
  try {
    const page = JSON.parse(data.content[0].text)
    return Object.keys(page).length === 2 && (page.before === null || Number.isSafeInteger(page.before))
      && Array.isArray(page.receipts) && page.receipts.every(row =>
        Number.isSafeInteger(row?.ref) && row.ref >= 0 && row.ref < session.seq && session.eventAt(row.ref)?.type === 'tool/result')
  } catch { return false }
}

function readOnlyBatch(session, result, meta, allowHints, readsOnly = false) {
  if (!Number.isSafeInteger(meta.callSeq) || result !== meta.evidenceText) return
  const paths = new Set(), starts = new Map(), finished = new Set(), hints = new Map(), reads = []
  let query = false
  for (let seq = meta.callSeq + 1; seq < meta.seq; seq++) {
    const event = session.eventAt(seq)
    const { type, data } = event
    if (type === 'plugin:aios-dsh-context/working-history' && data?.rootCallId === meta.callId) {
      if (!allowHints || starts.get(data.callId)?.name !== historyTool || finished.has(data.callId) || hints.has(data.callId)) return
      hints.set(data.callId, event)
      continue
    }
    if (type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch' || data.rootCallId !== meta.callId) continue
    const { subCallId, name } = data
    if (readsOnly && name !== 'read') return
    if (!subCallId || data.parentCallId !== meta.callId || !readonly.has(name) && name !== historyTool) return
    if (type === 'tool/ptc-dispatch-start') {
      if (starts.has(subCallId)) return
      starts.set(subCallId, data)
    } else {
      const start = starts.get(subCallId)
      if (data.isError !== false || !start || start.name !== name || finished.has(subCallId)
          || !isDeepStrictEqual(start.arguments, data.arguments) || !childPaths(data, paths)) return
      if (name === historyTool) {
        if (hints.has(subCallId)) {
          if (!verifiedHintDispatch(session, hints.get(subCallId), data)) return
        } else {
          if (!historyQuery(session, data)) return
          query = true
        }
      } else reads.push(data)
      finished.add(subCallId)
    }
  }
  if (!paths.size || starts.size !== finished.size || query && !hints.size || hints.size && !onlyReadOutput(result, reads)) return
  return [...paths]
}

// Equal text is only a lookup key. Both outer receipts must independently
// prove a completed read-only dispatch over the same ordered paths.
export function verifiedDuplicateRead(session, meta, output) {
  if (meta.tool !== 'run_code' || meta.fileMutation || meta.recoveryLike || output.isError || protectedText(output.text, output)) return
  return readOnlyBatch(session, output.text, meta, false, true)
}

function eligibleOutput(session, meta, output, protectedOutput, allowHints) {
  if (meta.fileMutation || meta.recoveryLike || output.isError || typeof output.text !== 'string' || incomplete.test(output.text)) return
  if (meta.tool === 'run_code') {
    const paths = readOnlyBatch(session, output.text, meta, allowHints)
    if (!paths) return
    // Relax only the file-dump/source-syntax test. Run the same warnings,
    // errors, diffs and constraints guards on numbered file lines too.
    if (protectedText(output.text, output)) return
    return { readPaths: paths, label: basename(paths[0]) }
  }
  if (!protectedOutput && readonly.has(meta.tool) && meta.tool !== 'read' && !isProtectedReceipt(meta.tool, output)) {
    const paths = new Set()
    if (!childPaths({ name: meta.tool, meta: meta.value }, paths)) return
    return { readPaths: paths.size ? [...paths] : undefined }
  }
}

// The inventory can advertise a possible retirement before pressure. The
// request path independently checks the step, references, permissions and bytes.
export function canSuggestRetire(session, meta) {
  if (!meta) return false
  return Boolean(eligibleOutput(session, meta, { text: meta.evidenceText, value: meta.value,
    args: meta.args, isError: meta.isError }, meta.protectedReceipt, true))
}

// Invoked only after measuring pressure. An old read stops being ordinary
// protected working material after its turn, or on an explicit retirement of
// a finished cold step. Never treat its own read arguments as a later reuse.
export function criticalPolicy(session, messages, position, metadata, protectedSeqs, hints) {
  const focus = [], calls = new Map(), controls = new Set()
  for (const message of messages) {
    if (message.role === 'user' && (!message.source || message.source.kind === 'user')) {
      for (const block of message.content) if (block.type === 'text') focus.push(block.text)
    } else if (message.role === 'tool' && metadata(message)?.hintOnly) {
      controls.add(message.toolCallId)
    } else if (message.role === 'assistant' && metadata(message)?.turn === position.turn) {
      for (const block of message.content) {
        if (block.type === 'text') focus.push(block.text)
        if (block.type === 'tool-call' && block.name !== historyTool) calls.set(block.id, String(block.arguments).toLowerCase())
      }
    }
  }
  for (const id of controls) calls.delete(id)
  const active = focus.join('\n').toLowerCase()
  function inUse(path, callId) {
    const name = basename(path).toLowerCase()
    if (active.includes(name)) return true
    for (const [id, args] of calls) if (id !== callId && args.includes(name)) return true
    return false
  }
  return (meta, output, protectedOutput) => {
    if (!meta || meta.referenced || protectedSeqs?.has(meta.seq)) return
    const hint = hints?.get(meta.seq), retire = hint === 'retire'
    const finishedHere = retire && meta.turn === position.turn && meta.stepFinished
    if (hint === 'keep' || !meta.completed && !finishedHere) return
    const eligible = eligibleOutput(session, meta, output, protectedOutput, Boolean(hints))
    if (!eligible || eligible.readPaths?.some(path => inUse(path, meta.callId))) return
    return { ...eligible, retire }
  }
}
