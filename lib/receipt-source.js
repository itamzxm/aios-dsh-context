import { definition, registerWhen } from './rc1-tools.js'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, normalize } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isFiberReady, official } from '../host.js'
import { byteLength as bytes, isExactInspection, inclusiveLength, legacyPreviews, partialSandboxNotice, positiveIndex as validIndex,
  recoverLegacyReceipt, recoveryCoordinateKind, recoveryTool as tool, sourceRecord, sourceUnits, sourceWindow, storedSource,
} from './receipt-contract.js'
import { findReceipt } from './receipt-search.js'
import { renderPtcJson } from './path-groups.js'
const integer = Number.isSafeInteger
const digest = value => createHash('sha256').update(value).digest('hex')
const noSource = () => new Error('Original receipt unavailable, changed, or not authorized in this session.')

const publicationPipelines = new WeakMap()
const authorizedRegistry = ctx => ({ get: (name, agent, step) => definition(ctx, name, agent, step) })

function readInput(path, exec) {
  return { name: 'read', callId: randomUUID(), rootCallId: exec.rootCallId,
    arguments: { file_path: path, offset: 1, limit: 1 }, agent: exec.agent, toolStep: exec.toolStep,
    parent: exec.token ? { token: exec.token, host: exec.host } : undefined, signal: exec.signal }
}

export async function canPublishReadPath(ctx, path, exec) {
  if (!exec) return true
  if (exec.signal.aborted) return false
  try {
    let pipeline = publicationPipelines.get(ctx)
    if (!pipeline) {
      pipeline = official('@deepseek-ai/dsh-tools/pipeline').then(({ ToolExecutionPipeline }) => {
        const prototype = ToolExecutionPipeline?.prototype
        // An implicit publication check can use the host gate only if it can suppress approval prompts.
        if (typeof prototype?.serviceAsk !== 'function' || typeof prototype.prepare !== 'function'
          || !/this\.serviceAsk\s*\(\s*exec\s*,\s*gate\s*\)/.test(Function.prototype.toString.call(prototype.prepare))) return
        return new class extends ToolExecutionPipeline {
          serviceAsk() {
            return { decision: { kind: 'deny', reason: 'Publishing a receipt cannot request read approval.' },
              approvalCancelled: false }
          }
        }(ctx, authorizedRegistry(ctx))
      })
      publicationPipelines.set(ctx, pipeline)
    }
    const mediator = await pipeline
    return (await mediator?.prepare(readInput(path, exec)))?.kind === 'dispatch' && !exec.signal.aborted
  } catch { return false }
}

export function matchesSinglePtcDispatch(session, exec, name, callId) {
  let phase = 0
  // The batch authority logs the root call before any child dispatches.
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const { type, data } = session.eventAt(seq)
    if (type === 'tool/call' && data.callId === exec.rootCallId) break
    if ((type !== 'tool/ptc-dispatch' && type !== 'tool/ptc-dispatch-start')
      || data.rootCallId !== exec.rootCallId || data.parentCallId !== exec.callId) continue
    if (data.name !== name || data.subCallId !== callId) return false
    if (phase === 0 && type === 'tool/ptc-dispatch' && data.isError === false) phase = 1
    else if (phase === 1 && type === 'tool/ptc-dispatch-start') phase = 2
    else return false
  }
  return phase === 2
}

function spillBudget(ctx, verified) {
  const loader = ctx.get('loader')
  const entries = typeof loader?.entries === 'function' ? [...loader.entries()] : []
  const active = entries.filter(entry => entry.options?.name === '@deepseek-ai/dsh-spill-policy'
    && !entry.disabled && isFiberReady(entry.fiber))
  return active.length === 1 ? active[0].fiber.effectiveConfig?.maxInlineTokens
    : active.length === 0 ? verified.maxInlineTokens : undefined
}

function prunerBudget(ctx, verified, agent) {
  // Agent presets mount the Pruner inside an isolated compaction group. A
  // root lookup misses it even when the selected Agent uses it on the wire.
  const presets = agent?.ctx?.get('agentPresets') ?? ctx.get('agentPresets')
  const scoped = agent && presets?.serviceFor?.(agent, 'toolResultPruner')
  const pruners = [scoped, agent?.ctx?.get('toolResultPruner'), ctx.get('toolResultPruner')].filter(Boolean)
  const thresholds = pruners.map(pruner => pruner.config?.thresholdChars)
  if (thresholds.some(threshold => !validIndex(threshold))) return
  return thresholds.length ? Math.min(...thresholds) : verified.thresholdChars
}

export function fitsReadOutput(ctx, exec, text, verified = {}) {
  if (typeof text !== 'string' || !['read', 'run_code'].includes(exec?.name)) return
  try {
    const prunePoints = prunerBudget(ctx, verified, exec.agent)
    if (!validIndex(prunePoints)) return
    if (Array.from(text).length > prunePoints) return false
    if (exec.name === 'read') return true
    const spillTokens = spillBudget(ctx, verified)
    return validIndex(spillTokens) ? Math.ceil(text.length / 4) + 4 <= spillTokens : undefined
  } catch { return undefined }
}

function getBudgets(ctx, verified, agent) {
  const spillTokens = spillBudget(ctx, verified), prunePoints = prunerBudget(ctx, verified, agent)
  if (!validIndex(spillTokens) || !validIndex(prunePoints)) return
  // The host prices the decoded text at ceil(UTF-16 units / 4) + 4. Use the
  // larger JSON wire representation for a common byte ceiling and reserve two
  // blocks of framing plus a quarter of the Pruner limit for scalar wrappers.
  const limit = Math.min((spillTokens - 8) * 4, Math.floor(prunePoints * 0.75), verified.maxWireBytes ?? Infinity)
  return limit >= 2048 ? { limit, spillTokens, prunePoints } : undefined
}

function safePage(text, caps) {
  const wrapped = text + partialSandboxNotice
  return bytes(JSON.stringify(wrapped)) <= caps.limit && Math.ceil(wrapped.length / 4) + 4 <= caps.spillTokens
    && Array.from(wrapped).length <= caps.prunePoints
}

function pageOf(sourceId, source, units, offset, limit, caps) {
  const desired = Math.min(limit, source.last - offset + 1)
  const start = offset - source.first
  const separator = source.filePath ? '\n' : ''
  const build = count => ({
    sourceId, unit: source.unit, first: offset, last: offset + count - 1,
    nextOffset: count < desired ? offset + count : null,
    text: units.slice(start, start + count).join(separator),
  })
  const encode = count => JSON.stringify(build(count))
  // JSON escaping and framing can only grow the UTF-8 payload. Bound candidates
  // by raw bytes before constructing or encoding any joined text.
  let upper = 0, rawBytes = 0
  while (upper < desired) {
    const next = rawBytes + bytes(units[start + upper]) + (upper ? separator.length : 0)
    if (next > caps.limit) break
    rawBytes = next
    upper++
  }
  // A terminal null can be shorter than a numeric continuation.
  let text = upper === desired ? encode(desired) : undefined
  let through = text !== undefined && safePage(text, caps) ? desired : 0
  if (!through) {
    let lo = 1, hi = Math.min(upper, desired - 1)
    while (lo <= hi) {
      const mid = lo + Math.floor((hi - lo) / 2)
      const partial = encode(mid)
      if (safePage(partial, caps)) { through = mid; text = partial; lo = mid + 1 }
      else hi = mid - 1
    }
  }
  if (!through) throw new Error('A complete source unit exceeds the current recovery page budget.')
  const payload = build(through)
  return { payload, text, proof: { sourceId, unit: source.unit, first: offset, last: offset + through - 1 } }
}

// Only this tiny function body is eligible for the PTC single-page proof.
// The actual parent token, dispatch log, value and rendered text are checked separately.
function directArgs(code) {
  if (typeof code !== 'string') return
  const inspected = /^\s*inspect\s*\(\s*(await\s+tools\.aios_read_tool_output\s*\(\s*\{[^{}]*\}\s*\))\s*\)\s*;?\s*$/.exec(code)
  if (inspected) code = inspected[1]
  const match = /^\s*(?:return\s+(?:await\s+)?|await\s+)tools\.aios_read_tool_output\s*\(\s*(\{[^{}]*\})\s*\)\s*;?\s*$/.exec(code)
  if (!match || !/^\{\s*(?:(?:"(?:sourceId|offset|limit)"|sourceId|offset|limit)\s*:\s*[1-9]\d*\s*,?\s*)+\}$/.test(match[1])) return
  const object = match[1].replace(/\b(sourceId|offset|limit)\s*:/g, '"$1":')
  try {
    const args = JSON.parse(object)
    const keys = Object.keys(args)
    if (keys.length === (object.match(/:/g) ?? []).length && validIndex(args.sourceId) && keys.every(k => validIndex(args[k]))) return args
  } catch { /* malformed program body */ }
}

export function createReceiptSources(ctx, appendPluginRecord, verified = {}) {
  const bySession = new WeakMap()
  const direct = new WeakMap()
  const nested = new WeakMap()
  let pipelinePromise, localSpillPromise

  function pipeline() {
    return pipelinePromise ??= official('@deepseek-ai/dsh-tools/pipeline')
      .then(({ ToolExecutionPipeline }) => new ToolExecutionPipeline(ctx, authorizedRegistry(ctx)))
  }

  function availability(agent, toolStep) {
    const fs = ctx.get('fs'), store = ctx.get('spillStore')
    try {
      if (!(agent?.session?.header?.id && typeof appendPluginRecord === 'function' && store?.saveText
        && fs?.processPathFromHostPath && fs?.resolve && fs?.stat && fs?.readBytes
        && definition(ctx, 'read', agent, toolStep) && getBudgets(ctx, verified, agent))) return false
      return true
    } catch { return false }
  }

  function canRecover(exec) {
    return !exec.signal?.aborted && availability(exec.agent, exec.toolStep)
      && (!exec.toolStep || Boolean(definition(ctx, tool, exec.agent, exec.toolStep)))
  }

  function fitsPreview(exec, text) {
    if (typeof text !== 'string' || !canRecover(exec)) return false
    try {
      const caps = getBudgets(ctx, verified, exec.agent)
      return Boolean(caps && safePage(text, caps))
    } catch { return false }
  }

  function indexFor(session) {
    let state = bySession.get(session)
    if (!state) bySession.set(session, state = { next: 0, sources: new Map(), pending: new Map() })
    for (; state.next < session.seq; state.next++) {
      const stored = storedSource(session.eventAt(state.next), session.header.id)
      if (stored) state.sources.set(stored.key, state.next)
    }
    return state
  }

  const reference = (sourceId, d) => ({ sourceId, unit: d.unit, first: d.first, last: d.last,
    ...(d.filePath ? { filePath: d.filePath, fileVersion: d.fileVersion } : {}) })

  async function originalBytes(record, signal) {
    const fs = ctx.get('fs'), target = await fs.resolve(record.spillPath, { signal })
    const info = await fs.stat(target, signal)
    if (target.targetKey !== record.targetKey || info?.type !== 'file' || info.version !== record.spillVersion || info.size !== record.size) return
    const content = await fs.readBytes(target, signal, record.size)
    return content.length === record.size && digest(content) === record.sha256 ? content : undefined
  }

  async function ownedHostSpill(locator, store, owner, toolName, text) {
    if (typeof locator !== 'string' || !isAbsolute(locator) || normalize(locator) !== locator
      || typeof store.root !== 'string' || Buffer.from(text, 'utf8').toString('utf8') !== text) return false
    try {
      const { sessionDir, encodeSegment, LocalSpillStore } = await (localSpillPromise ??= official('@deepseek-ai/dsh-spill-local'))
      if (!(store instanceof LocalSpillStore) || dirname(locator) !== sessionDir(store.root, owner)) return false
      const name = basename(locator)
      return /^[0-9a-f]{12}-/.test(name) && name.slice(13) === encodeSegment(toolName + '.txt')
    } catch { return false }
  }

  async function save({ session, scope, toolStep, signal, toolName, callId, text, unit, first = 1, last, filePath, fileVersion, isError, readPaths,
    authorizationExecution, hostSpill }) {
    if (signal?.aborted || scope?.session !== session || !availability(scope, toolStep)
      || typeof callId !== 'string' || !callId || typeof toolName !== 'string' || !toolName
      || typeof text !== 'string' || !validIndex(first)
      || filePath !== undefined && (!filePath || typeof filePath !== 'string' || !fileVersion || typeof fileVersion !== 'string' || unit !== 'line')) return
    if (authorizationExecution !== undefined &&
      (typeof authorizationExecution?.token !== 'symbol' || authorizationExecution.parent !== undefined
        || authorizationExecution.agent !== scope || authorizationExecution.toolStep !== toolStep
        || authorizationExecution.signal !== signal || authorizationExecution.name !== toolName
        || authorizationExecution.callId !== callId || authorizationExecution.rootCallId !== callId)) return
    if (filePath && (!authorizationExecution || !await canPublishReadPath(ctx, filePath, authorizationExecution))) return
    // Projection has no live parent tool. The host prepares a fresh read and
    // denies any ask without dispatching it or manufacturing a parent token.
    const publication = authorizationExecution ?? { agent: scope, toolStep, signal }
    if (readPaths !== undefined) {
      if (filePath || hostSpill !== undefined || !Array.isArray(readPaths) || !readPaths.length) return
      for (const path of readPaths) {
        if (typeof path !== 'string' || !isAbsolute(path) || !await canPublishReadPath(ctx, path, publication)) return
      }
    }
    const caps = getBudgets(ctx, verified, scope)
    const units = sourceUnits(text, unit, Boolean(filePath))
    const computedLast = first + units.length - 1
    if (!units.length || !integer(computedLast) || last !== undefined && last !== computedLast) return
    // Every unit, including a heavily escaped one, must fit by itself before
    // publishing an omission. The largest seq/coordinate fields bound overhead.
    if (units.some(unitText => !safePage(JSON.stringify({ sourceId: Number.MAX_SAFE_INTEGER, unit,
      first: computedLast, last: computedLast, nextOffset: computedLast, text: unitText }), caps))) return
    if (hostSpill !== undefined && (!authorizationExecution || filePath)) return
    const stored = hostSpill === undefined ? JSON.stringify(text) : text
    const size = bytes(stored), sha256 = digest(stored)
    const key = JSON.stringify([toolName, callId, unit, first, computedLast, filePath ?? null, fileVersion ?? null, sha256,
      ...readPaths ? [readPaths] : []])
    const owner = session.header.id, state = indexFor(session)
    async function reuse(sourceId) {
      if (sourceId === undefined) return
      const record = storedSource(session.eventAt(sourceId), owner)
      return record && isDeepStrictEqual(record.readPaths, readPaths) && await canPublishReadPath(ctx, record.spillPath, publication)
        && await originalBytes(record, signal) ? reference(sourceId, record) : undefined
    }
    const previously = state.sources.get(key)
    if (previously !== undefined) return reuse(previously)
    if (state.pending.has(key)) return reuse((await state.pending.get(key))?.sourceId)
    const pending = (async () => {
      await pipeline()
      const fs = ctx.get('fs'), store = ctx.get('spillStore')
      let ref
      if (hostSpill === undefined) {
        ref = await store.saveText({ owner: { sessionId: owner }, source: { kind: 'tool', toolName, callId, label: 'result' },
          suggestedName: 'context-receipt.json', content: stored })
      } else {
        if (!await ownedHostSpill(hostSpill, store, owner, toolName, text) || typeof fs.lstat !== 'function') return
        ref = { locator: hostSpill, bytes: size }
      }
      const spillPath = typeof ref?.locator === 'string' && fs.processPathFromHostPath(ref.locator)
      if (!spillPath || ref.bytes !== size) return
      if (!await canPublishReadPath(ctx, spillPath, publication)) return
      if (hostSpill !== undefined && (await fs.lstat(spillPath, undefined, signal))?.type !== 'file') return
      const target = await fs.resolve(spillPath, { signal })
      const info = await fs.stat(target, signal)
      if (signal?.aborted || info?.type !== 'file' || info.size !== size || typeof info.version !== 'string' || typeof target.targetKey !== 'string') return
      const savedBytes = await fs.readBytes(target, signal, size)
      if (savedBytes.length !== size || digest(savedBytes) !== sha256 || signal?.aborted) return
      const record = { version: readPaths ? 2 : 1, owner, key, callId, unit, first, last: computedLast, sha256, size,
        ...(readPaths ? { readPaths } : {}),
        spillPath, targetKey: target.targetKey, spillVersion: info.version, isError: isError === true,
        ...(hostSpill !== undefined ? { storage: 'host-utf8' } : {}),
        ...(filePath ? { filePath, fileVersion } : {}) }
      const sourceId = appendPluginRecord(session, sourceRecord, record)
      if (!validIndex(sourceId) || !storedSource(session.eventAt(sourceId), owner)) return
      state.sources.set(key, sourceId)
      return reference(sourceId, record)
    })()
    state.pending.set(key, pending)
    try { return await pending } finally { state.pending.delete(key) }
  }

  async function authorize(path, exec) {
    const mediator = await pipeline()
    const attempt = await mediator.prepare(readInput(path, exec))
    if (attempt.kind !== 'dispatch') throw noSource()
  }

  async function recover(input, exec) {
    const session = exec.agent?.session, caps = getBudgets(ctx, verified, exec.agent)
    if (!session || !exec.token || !caps || !canRecover(exec)) throw noSource()
    const source = storedSource(session.eventAt(input.sourceId), session.header.id)
    if (!source) throw noSource()
    const { offset, limit } = sourceWindow(source, input)
    if (source.filePath) await authorize(source.filePath, exec)
    for (const path of source.readPaths ?? []) await authorize(path, exec)
    await authorize(source.spillPath, exec)
    const content = await originalBytes(source, exec.signal)
    if (!content) throw noSource()
    const encoded = Buffer.from(content).toString('utf8')
    const original = source.storage === 'host-utf8' ? encoded : JSON.parse(encoded)
    if (typeof original !== 'string') throw noSource()
    const units = sourceUnits(original, source.unit, Boolean(source.filePath))
    if (units.length !== inclusiveLength(source.first, source.last)) throw noSource()
    // Search snippets are never proof that a recovery page was read verbatim.
    const page = input.find === undefined ? pageOf(input.sourceId, source, units, offset, limit, caps)
      : { payload: findReceipt(input, source, units, offset, text => safePage(text, caps)) }
    exec.signal.throwIfAborted()
    const proof = { ...page, input, session, root: exec.rootCallId, callId: exec.callId }
    direct.set(exec.token, proof)
    if (exec.parent) {
      const items = nested.get(exec.parent.token) ?? []
      items.push(proof)
      nested.set(exec.parent.token, items)
    }
    // Return structured object so PTC callers can access r.text / r.nextOffset directly.
    return page.payload
  }

  async function canRotateSource({ session, scope, toolStep, signal, sourceId, unit, first, last }) {
    if (scope?.session !== session || !canRecover({ agent: scope, toolStep, signal })
      || !validIndex(sourceId) || !validIndex(first) || !validIndex(last) || first > last) return false
    const source = storedSource(session.eventAt(sourceId), session.header.id)
    // A captured file also requires a fresh grant on the original file. Request
    // projection has no execution token to consult that policy without prompting.
    if (!source || source.filePath || source.unit !== unit || first < source.first || last > source.last) return false
    try {
      for (const path of [...source.readPaths ?? [], source.spillPath]) {
        if (!await canPublishReadPath(ctx, path, { agent: scope, toolStep, signal })) return false
      }
      return Boolean(await originalBytes(source, signal)) && signal?.aborted !== true
    }
    catch { return false }
  }

  function hasRecoveryCall(token) {
    return Boolean(token && (direct.has(token) || nested.get(token)?.length))
  }

  function matchRecovery(exec, result) {
    if (!exec.token || exec.parent || exec.signal?.aborted || result.isError || result.content?.length !== 1
      || result.content[0]?.type !== 'text' || !canRecover(exec)) return
    const text = result.content[0].text, session = exec.agent?.session
    if (exec.name === tool) {
      const page = direct.get(exec.token)
      if (page?.session === session && page.callId === exec.callId && page.text === text
        && (result.value === text || isDeepStrictEqual(result.value, page.payload))) return page.proof
      return
    }
    if (exec.name !== 'run_code' || exec.rootCallId !== exec.callId
      || !Array.isArray(result.value?.logs)
      || Object.keys(result.value).some(key => !['logs', 'result', 'sandbox'].includes(key))
      || result.value.sandbox?.denied) return
    const wrapper = result.value.sandbox?.enforcement === 'partial' ? partialSandboxNotice : ''
    const pages = nested.get(exec.token), args = directArgs(exec.arguments?.code)
    if (pages?.length !== 1 || !args) return
    const [page] = pages
    if (page.session !== session || page.root !== exec.rootCallId
      || ['sourceId', 'offset', 'limit'].some(field => args[field] !== page.input[field])) return
    if (result.value.logs.length) {
      if (!/^\s*inspect\s*\(/.test(exec.arguments.code) || !isExactInspection(result, page.text)) return
      return matchesSinglePtcDispatch(session, exec, tool, page.callId) ? page.proof : undefined
    }
    const matchesString = result.value.result === page.text && text === page.text + wrapper
    const matchesObject = isDeepStrictEqual(result.value.result, page.payload)
      && (text === page.text + wrapper || text === renderPtcJson(page.payload) + wrapper)
    if (!matchesString && !matchesObject) return
    return matchesSinglePtcDispatch(session, exec, tool, page.callId) ? page.proof : undefined
  }

  return { availability, canRecover, fitsPreview, fitsReadOutput: (exec, text) => fitsReadOutput(ctx, exec, text, verified),
    save, recover, canRotateSource, matchRecovery, hasRecoveryCall }
}

export function registerRecoveryTool(ctx, defineTool, needsFallback, sources, permit = () => true) {
  function permitted(agent) {
    return agent && permit(agent.model?.current?.() ?? agent.options ?? {})
  }
  registerWhen(ctx, defineTool({
    name: tool,
    description: 'Recover this session’s receipt by sourceId. Returns {sourceId,unit,first,last,nextOffset,text}. Continue at nextOffset (null ends), reducing limit by units read. Or use find for the matching unit and adjacent context. Legacy event/query is separate.',
    parameters: {
      sourceId: { type: 'integer', description: 'Positive receipt source ID. Do not pass event or query.' },
      offset: { type: 'integer', description: 'Original line or chunk number (>=1), not a zero-based index.' },
      limit: { type: 'integer', description: 'Positive unit count, sourceId only.' },
      find: { type: 'string', description: 'With sourceId, no limit. Literal, case sensitive, 1–200 characters. match is the unit number or null, truncated means excerpt. Repeat find with nextOffset for the next hit.' },
      event: { type: 'integer', description: 'Legacy event number (>=0) instead of sourceId.' },
      query: { type: 'string', description: 'Legacy event only, 1–200 characters.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    execute(input, exec) {
      exec.signal.throwIfAborted()
      if (recoveryCoordinateKind(input) === 'source') {
        if (!permitted(exec.agent) || !sources?.canRecover(exec)) throw new Error('Exact receipt recovery is unavailable in this scope.')
        return sources.recover(input, exec)
      }
      return { text: recoverLegacyReceipt(exec.agent?.session, input) }
    },
  }), agent => {
    if (!agent?.session) return false
    const { previews, fallback } = legacyPreviews(agent.session)
    return Boolean(previews.size || fallback || needsFallback(agent) || permitted(agent) && sources?.availability(agent))
  })
}
