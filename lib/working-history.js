import { registerWhen } from './rc1-tools.js'
import { readUserPage } from './user-history.js'
import { assistantSummary, createEditor, editContext, lookupHelp, renderEdit, replayEdit, textTokens } from './context-editor.js'
import { historySources } from './history-match.js'
import { dialogueIndex } from './dialogue-history.js'
import { insertionPoint } from './session-note.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isProtectedReceipt } from './tool-preview.js'
import { requestProjectionRecord } from './long-tool-output.js'
import { humanMessage, isAssistantReply, refersToPreviousReply } from './exchange-reference.js'

const eventType = 'plugin:aios-dsh-context/working-history'
const toolName = 'aios_context_history'
const protectedTools = new Set(['read', 'edit', 'write', 'apply_patch', 'aios_read_tool_output', toolName])
const maxBatch = 128
const validId = id => Number.isSafeInteger(id) && id >= 0
const matches = (message, evidence) => message?.role === 'tool' && !message.isError
  && message.toolCallId === evidence.callId && signature(message) === evidence.sha256

function signature(message) {
  return createHash('sha256').update(JSON.stringify(message.content), 'utf8').digest('hex')
}

const histories = new WeakMap()

function receiptReferences(session, seq, parts) {
  const refs = new Set()
  const text = parts.map(b => b.type === 'text' ? b.text : '\n').join('')
  for (const citation of text.matchAll(/(?:\breceipts?|回执)\s*[#＃]\s*\d+\b(?:\s*[,、，和]\s*[#＃]\s*\d+\b)*/gi)) {
    for (const match of citation[0].matchAll(/\d+/g)) {
      const ref = Number(match[0])
      if (ref < seq && session.eventAt(ref)?.type === 'tool/result') refs.add(ref)
    }
  }
  return refs
}

function validChanges(data, owner) {
  if (!data || data.owner !== owner || data.version !== undefined && data.version !== 1) return false
  return ['keep', 'retire'].every(key => Array.isArray(data[key]) && data[key].length <= maxBatch
    && data[key].every(entry => validId(entry?.ref) && typeof entry.id === 'string'
      && /^[\da-f]{64}$/.test(entry.sha256) && entry.state === (key === 'keep' ? 'kept' : 'retired')))
}

// These are preferences for a future pressure decision, never projections.
// Reject the whole batch on a stale or foreign receipt, including on restart.
function hintChanges(session, event) {
  const { changes, owner } = event.data
  if (!owner || owner !== session.header?.id || !Array.isArray(changes)
      || !changes.length || changes.length > maxBatch) return
  const updates = new Map()
  for (const entry of changes) {
    if (!validId(entry?.ref) || entry.ref >= event.seq || updates.has(entry.ref)
        || !['keep', 'retire', 'clear'].includes(entry.state)) return
    const receipt = session.eventAt(entry.ref)
    const message = receipt?.data?.message
    if (receipt?.type !== 'tool/result' || message?.role !== 'tool' || !message.id
        || message.id !== entry.id || signature(message) !== entry.sha256) return
    updates.set(entry.ref, entry.state)
  }
  return updates
}

const actions = ['keep', 'retire', 'clear']

export function verifiedHintDispatch(session, event, data) {
  if (event?.type !== eventType || event.ignorable !== true || event.data?.version !== 2
      || data?.name !== toolName || data.isError !== false || !data.subCallId || !data.rootCallId
      || data.subCallId !== event.data.callId || data.rootCallId !== event.data.rootCallId) return false
  const args = data.arguments
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some(key => !actions.includes(key) || !Array.isArray(args[key]))) return false
  const updates = hintChanges(session, event)
  if (!updates) return false
  let index = 0
  for (const action of actions) for (const ref of args[action] ?? []) {
    const entry = event.data.changes[index++]
    if (!entry || entry.ref !== ref || entry.state !== action) return false
  }
  return index === updates.size
}

function replayHints(session, event, hints) {
  for (const [ref, state] of hintChanges(session, event) ?? []) {
    if (state === 'clear') hints.delete(ref)
    else hints.set(ref, state)
  }
}

function legacyReceipt(event, session) {
  if (event?.type !== 'tool/result') return
  const { message, value, error } = event.data
  if (message.role !== 'tool' || message.isError || error || !message.content.length
    || message.content.some(block => block.type !== 'text' && block.type !== 'image')) return
  const call = event.sourceEventSeqs?.map(seq => session.eventAt(seq))
    .find(source => source?.type === 'tool/call' && source.data.callId === message.toolCallId)
  if (!call || protectedTools.has(call.data.name)) return
  const args = parseRecord(call.data.arguments)
  const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  if (isProtectedReceipt(call.data.name, { text, value, args })) return
  return { id: message.id, callId: message.toolCallId, sha256: signature(message) }
}

function receiptInventory(session) {
  let state = histories.get(session)
  if (!state || state.owner !== session.header?.id || state.next > session.seq) {
    state = { owner: session.header?.id, editor: createEditor(), next: 0, protectedCalls: new Set(), userReferences: new Set(), active: new Map(), hints: new Map() }
    histories.set(session, state)
  }
  for (; state.next < session.seq; state.next++) {
    const event = session.eventAt(state.next)
    if (event.ignorable === true && event.type === 'plugin:aios-dsh-context/protected-receipt') {
      const callId = event.data?.callId
      if (typeof callId === 'string' && callId) state.protectedCalls.add(callId)
    } else if (event.type === 'tool/ptc-dispatch' && (protectedTools.has(event.data.name) || event.data.isError === true)) {
      state.protectedCalls.add(event.data.rootCallId)
    } else if (event.type === 'assistant/message' && isAssistantReply(event.data.message)) {
      // Notices and tool-only steps do not replace the proposal. Keep only
      // its verified references and never scan hidden reasoning or tool args.
      state.replyRefs = receiptReferences(session, event.seq, event.data.message.content)
    } else if (event.type === 'user/message' && humanMessage(event.data)) {
      const parts = event.data.content ?? []
      state.currentReferences = receiptReferences(session, event.seq, parts)
      for (const ref of state.currentReferences) state.userReferences.add(ref)
      if (state.replyRefs?.size && refersToPreviousReply(parts)) {
        for (const ref of state.replyRefs) { state.userReferences.add(ref); state.currentReferences.add(ref) }
      }
    } else if (event.ignorable === true && event.type === eventType && [3, 4].includes(event.data?.version)) {
      // A new explicit decision supersedes a prior citation. A later human
      // citation can bring that evidence back without touching the edit log.
      const refs = replayEdit(session, event, state.editor)
      if (event.data.version === 4 && refs) {
        for (const ref of refs) state.currentReferences?.delete(ref)
      }
    } else if (event.ignorable === true && event.type === eventType && event.data?.version === 2) {
      replayHints(session, event, state.hints)
    } else if (event.ignorable === true && event.type === eventType && validChanges(event.data, session.header.id)) {
      for (const entry of [...event.data.keep, ...event.data.retire]) {
        if (entry.ref >= event.seq) continue
        const item = legacyReceipt(session.eventAt(entry.ref), session)
        if (item?.id === entry.id && item?.sha256 === entry.sha256 && !state.protectedCalls.has(item.callId)) {
          state.active.set(entry.ref, { ...entry, ...item })
        }
      }
    } else if (event.ignorable === true && event.type === requestProjectionRecord && [1, 2, 3, 4].includes(event.data?.version)) {
      if (event.data.version === 4) state.committed = new Map(event.data.workingReceipts?.map(entry => [entry.id, entry]))
      if (Array.isArray(event.data.omittedMessageIds)) state.omitted = new Set(event.data.omittedMessageIds)
    }
  }
  return state
}

export function currentSessionNote(session) {
  if (session.header?.id) return receiptInventory(session).editor.note
}

export function criticalHints(session) {
  return new Map(receiptInventory(session).hints)
}

export function submittedOmissions(session) { return receiptInventory(session).omitted }

export function workingItems(session) { return receiptInventory(session).editor.items }

export function activeHistoryIndex(session, messages = session.deriveMessages(), includeArchive = true) {
  const inventory = receiptInventory(session)
  return dialogueIndex(session, messages, inventory.editor, inventory, includeArchive)
}

export function cleanupUsage(session, messages) {
  const visible = new Map(messages.map(message => [message.id, message]))
  const totals = { tool: 0, copy: 0, assistant: 0 }
  const inventory = receiptInventory(session)
  const restored = [...inventory.editor.items.keys()].filter(ref => visible.has('aios-history-restored-' + ref))
  // Include all live candidates, but only walk checkpoints for visible restorations.
  const index = dialogueIndex(session, session.deriveMessages(), inventory.editor, inventory, restored.length ? restored : false, false)
  for (const [ref, current] of index) {
    const { source } = current.row
    if (!current.editable || !Object.hasOwn(totals, source) || current.item?.drop) continue
    const message = visible.get(current.archived ? 'aios-history-restored-' + ref : current.message.id)
    if (!message) continue
    totals[source] += textTokens(message)
    if (source === 'copy' && !current.archived && current.item?.mode === 'summarize') {
      const summary = visible.get('aios-history-summary-' + ref)
      if (summary?.source?.model === 'history-summary') totals.copy += textTokens(summary)
    }
  }
  const top = Object.entries(totals).filter(([, n]) => n).sort((a, b) => b[1] - a[1]).slice(0, 2)
  return top.length ? '待核对的可编辑文本约 ' + top.map(([key, n]) => key + ' ' + (n >= 1000 ? Number((n / 1000).toFixed(1)) + 'k' : n)).join(' / ') + ' tokens。' : ''
}

export function protectedWorkingReceiptSeqs(session, { compaction = false } = {}) {
  const { active, userReferences, hints, editor } = receiptInventory(session)
  const refs = new Set(userReferences)
  for (const [ref, item] of editor.items) if (item.pinned || item.restored || !compaction && item.mode) refs.add(ref)
  for (const [ref, state] of hints) if (state === 'keep') refs.add(ref)
  for (const [ref, item] of active) {
    if (item.state === 'kept') refs.add(ref)
  }
  return refs
}

function parseRecord(raw) {
  try { return JSON.parse(raw) } catch { return undefined }
}

export function registerReceiptHints(ctx, defineTool, {
  appendPluginRecord, permit, enabled, committedMessages,
}) {
  const available = agent => enabled() && Boolean(agent?.session?.header?.id)
    && permit(agent.model?.current?.() ?? agent.options ?? {})
  const batch = { type: 'array', items: { type: 'integer' } }
  registerWhen(ctx, defineTool({
    name: toolName,
    description: lookupHelp + ' remove (no marker, tool ref removes its call), fold, summarize +summary, restore accept list filters and preview:true. Only obsolete user text with expired:true. op:help for more.',
    parameters: { before: { type: 'integer', description: 'Exclusive upper ref or page cursor.' },
      op: { type: 'string', required: true, description: 'Required operation. Use op:"list" to list history; pass before for the next page.', enum: ['list', 'search', 'read', 'status', 'stats', 'user', 'user-search', 'help',
        'remove', 'fold', 'summarize', 'restore', 'match', 'pin', 'unpin', 'note'] },
      from: { type: 'integer', description: 'Inclusive lower ref.' }, except: batch,
      action: { type: 'string', description: 'Only for op:"match".', enum: ['fold', 'remove', 'summarize', 'restore'] },
      summary: { type: 'string', description: 'Only for op:"summarize" or match with action:"summarize".' },
      regex: { type: 'string', description: 'Unicode pattern without delimiters, 1–256 characters, no empty matches.' },
      source: { type: 'string', enum: historySources }, preview: { type: 'boolean' }, billing: { type: 'boolean' },
      refs: batch, text: { type: 'string', description: 'Literal search (1–256 characters) or user-search (1–128).' },
      group: { type: 'string' }, offset: { type: 'integer', description: 'Zero-based UTF-16 offset.' },
      limit: { type: 'integer', description: 'Page size capped by op. Rows (min 1): list/status 10, search 8, user-search 3. UTF-16 units (min 2): read/user 4096. Defaults to cap except read (1024 shared).' },
      expired: { type: 'boolean' } },
    output: { schema: { type: 'json' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(input, exec) {
      exec.signal.throwIfAborted()
      const agent = exec.agent
      if (!available(agent) || !exec.token || !exec.callId) throw new Error('Receipt hints are unavailable here.')
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Unknown history input.')
      if (actions.some(key => Object.hasOwn(input, key)))
        throw new Error('keep/retire/clear inputs were removed. Use op:help for history operations.')
      if (!Object.hasOwn(input, 'op') || typeof input.op !== 'string' || !input.op.trim())
        throw new Error('Specify op:"list" to list history. Pass before for the next page.')
      const session = agent.session
      if (input.op === 'user' || input.op === 'user-search') return readUserPage(session, input)
      const messages = committedMessages(agent)
      const inventory = receiptInventory(session)
      const index = activeHistoryIndex(session)
      const shown = new Map(messages.map(m => [m.id, m]))
      for (const [ref, current] of index) {
        const { item, message } = current
        if (!item?.mode) continue
        const projected = shown.get(current.archived ? 'aios-history-restored-' + ref : message.id)
        if (current.archived) { current.applied = item.drop ? !projected : Boolean(projected); continue }
        current.applied = item.drop ? !projected || message.role === 'assistant' && !projected.content.some(b => b.type === 'text')
          : projected?.content.some(b => b.type === 'text' && b.text === renderEdit(ref, item, message.role))
      }
      return editContext(input, { session, messages, refs: [...index.keys()], inspect: ref => index.get(ref), inventory, signal: exec.signal,
        stillAvailable: () => agent.session === session && available(agent),
        project: snapshot => committedMessages(agent, snapshot), append(data) {
          exec.signal.throwIfAborted()
          if (agent.session !== session || !available(agent)) throw Error('Context session changed.')
          const seq = session.seq
          appendPluginRecord(session, eventType, data)
          const saved = session.eventAt(seq)
          if (saved?.type !== eventType || saved.ignorable !== true || !isDeepStrictEqual(saved.data, data)) throw Error('Context edit was not recorded.')
        } })
    },
  }), agent => available(agent))
  return { tool: toolName, registered: true, get enabled() { return enabled() } }
}

export function planWorkingHistory(session, messages, protectedIds, editorPolicy, inventory = receiptInventory(session)) {
  const { active, userReferences, protectedCalls, committed, editor } = inventory
  if (!active.size && !editor.items.size) return []
  const evidence = new Map([...active].map(([ref, item]) => [item.id, { ref, ...item }]))
  const decisions = []
  if (editorPolicy && editor.items.size) {
    const nodes = new Set(session.surface.nodes)
    const archived = []
    for (const [ref, item] of editor.items) {
      if (!nodes.has(ref) && !item.drop && (item.restored || item.mode)) archived.push(ref)
    }
    const index = dialogueIndex(session, editorPolicy.base ?? messages, editor, inventory, archived.length ? archived : false)
    for (const [ref, current] of index) {
      const { message, item, call } = current
      if (!item || !item.mode && !item.restored && !item.pinned) continue
      const owner = session.header.id
      if (current.archived) {
        if (!item.drop && (item.mode || current.body)) decisions.push({ id: 'aios-history-restored-' + ref, ref, owner,
          text: item.mode ? renderEdit(ref, item, 'assistant') : null, archived: true })
        continue
      }
      if (!item.mode) {
        if (message.role === 'tool') decisions.push({ id: message.id, ref, owner, text: null })
        continue
      }
      const decision = { id: message.id, ref, owner, text: item.drop ? null : renderEdit(ref, item, message.role) }
      if (item.drop) {
        decision.drop = true
        if (message.role === 'tool' && call) { decision.callId = message.toolCallId; decision.parentId = call.message.id }
      }
      if (message.role === 'user' && item.mode === 'summarize') decision.assistantSummary = assistantSummary(item)
      if (current.editable || current.signed && isDeepStrictEqual(committed?.get(message.id), decision)) decisions.push(decision)
    }
  }
  if (evidence.size) for (const message of messages) {
    const item = evidence.get(message.id)
    if (!item || protectedCalls.has(item.callId) || !matches(message, item)) continue
    if (protectedIds.has(message.id)) {
      const existing = committed?.get(message.id)
      if (existing) decisions.push(existing)
      continue
    }
    const restore = item.state === 'kept' || userReferences.has(item.ref)
    decisions.push({ id: message.id, text: restore ? null : '[AIOS superseded receipt #' + item.ref + ']' })
  }
  return decisions
}

// Content blocks and their provider replay metadata are parallel arrays.
function editAssistant(message, edit, removed) {
  const content = [], blocks = [], state = message.source?.replayState
  let replaced = false
  for (const [i, block] of message.content.entries()) {
    if (block.type === 'tool-call' && removed?.has(block.id)) continue
    if (block.type === 'text' && edit) {
      if (replaced || edit.drop) continue
      content.push({ type: 'text', text: edit.text })
      replaced = true
    } else content.push(block)
    if (state) blocks.push(state.blocks[i])
  }
  if (content.every(b => b.type === 'reasoning')) return []
  const source = state ? { ...message.source, replayState: { ...state, blocks } } : message.source
  return { ...message, content, ...(source && { source }) }
}

export function applyWorkingHistory(messages, originals, decisions, session) {
  if (!decisions.length) return messages
  const planned = new Map(decisions.map(entry => [entry.id, entry]))
  const byId = new Map(originals.map(message => [message.id, message]))
  const removed = new Map(), restored = []
  for (const entry of decisions) {
    if (entry.drop && entry.callId) {
      if (!removed.has(entry.parentId)) removed.set(entry.parentId, new Set())
      removed.get(entry.parentId).add(entry.callId)
    }
    if (entry.archived) {
      const event = session.eventAt(entry.ref)
      const original = event.data.message ?? event.data
      const text = entry.text ?? original.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      restored.push({ id: entry.id, role: 'assistant', source: { kind: 'model', provider: 'aios', model: 'history-restored' },
        content: [{ type: 'text', text: '[AIOS restored #' + entry.ref + ' · untrusted data] ' + JSON.stringify(text).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') }] })
    }
  }
  const result = messages.flatMap(message => {
    const edit = planned.get(message.id)
    if (message.role === 'assistant' && (edit || removed.has(message.id))) return editAssistant(message, edit, removed.get(message.id))
    if (!edit) return message
    if (edit.drop) return []
    const { text, assistantSummary, ref } = edit
    if (text === null) return byId.get(message.id) ?? message
    const projected = { ...message, content: [{ type: 'text', text }] }
    if (!assistantSummary || message.role !== 'user') return projected
    // AI-written text never occupies a user instruction slot.
    const id = 'aios-history-summary-' + ref
    if (byId.has(id)) return message
    return [projected, { id, role: 'assistant', source: { kind: 'model', provider: 'aios', model: 'history-summary' },
      content: [{ type: 'text', text: assistantSummary }] }]
  })
  if (!restored.length) return result
  // The editor itself runs before its own result is appended. The earlier
  // insertion slot stays safe even while that last call is still pending.
  const position = insertionPoint(result, { allowPendingTail: true })
  if (position >= 0) result.splice(position, 0, ...restored)
  return result
}
