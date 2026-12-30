import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fastshStatus } from './fastsh-status.js'
import { renderPtcJson } from './path-groups.js'
import { matchesSinglePtcDispatch } from './receipt-source.js'
import {
  completeReadWindow, ENTRY_THRESHOLDS, entryThresholds, guidanceToolNames, isCompleteReadRequested,
  isMarkdownPath, isProtectedReceipt, planCompleteReadPage, planExactPreview,
} from './tool-preview.js'
import { preserveSandboxNotice, isExactInspection, nativeReadFrom, partialSandboxNotice, recoveryTool } from './receipt-contract.js'
import { extractMutatedPaths } from './read-dedup.js'
export { receiptRecord, recoveryTool } from './receipt-contract.js'
const contentHash = text => createHash('sha256').update(text, 'utf8').digest('hex')

const fileMutationTools = new Set(['write', 'edit', 'apply_patch'])
const logTools = new Set(['pwsh', 'bash', 'fastsh_run', 'fastsh_script'])

export function registerImmediatePreviews(ctx, sources, appendPluginRecord, permit, readDedup, live = {}) {
  // live.previewBudget() / live.pathGroups() are re-read for every tool result,
  // so moving a switch applies to the next result rather than the next restart.
  // A missing reader keeps the shipped defaults.
  const previewOptions = () => {
    const budget = typeof live.previewBudget === 'function' ? Number(live.previewBudget()) : NaN
    return {
      thresholds: Number.isFinite(budget) && budget > 0 ? entryThresholds(budget) : ENTRY_THRESHOLDS,
      pathGroups: typeof live.pathGroups === 'function' ? live.pathGroups() !== false : true,
    }
  }
  const observed = new WeakMap()
  const runChildren = new WeakMap()
  const protectedReads = new WeakMap()
  ctx.on('fs/observed', (target, observation, exec) => {
    if (exec?.name !== 'read' || !exec.token || observation.kind !== 'present'
      || typeof observation.version !== 'string') return
    const path = ctx.get('fs')?.processPath?.(target)
    if (typeof path === 'string') observed.set(exec.token, { path, version: observation.version })
  }, { global: true })

  ctx.on('tools/post-execute', preserveSandboxNotice(async (exec, result, next) => {
    const decision = await next()
    if (!exec.agent || exec.signal.aborted || !permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {})) return decision

    // Per-path invalidation for Layer 2 read-dedup on any file mutation (direct or nested).
    if (readDedup && fileMutationTools.has(exec.name)) {
      for (const mutated of extractMutatedPaths(exec.name, exec.arguments)) {
        readDedup.invalidatePath(exec.agent.session, mutated)
      }
    }

    const search = exec.name === 'grep' && !result.isError && !result.value?.incomplete
      && Array.isArray(result.value?.matches) && decision.kind === 'accept' && !decision.content
      && !Object.hasOwn(decision, 'value') && result.content?.length === 1 && result.content[0].type === 'text'
      ? { pattern: exec.arguments?.pattern, matches: result.value.matches, rendered: result.content[0].text } : undefined
    const scriptFailure = exec.name === 'fastsh_script' && (fastshStatus(exec) || typeof result.value !== 'string'
      || !/\[\d+ms · (?:external|mixed|built-in)(?: · via [^\r\n·\]]+)?\]$/.test(result.value))
    if (exec.parent) {
      let track = runChildren.get(exec.parent.token)
      if (!track) runChildren.set(exec.parent.token, track = { hardProtected: false, hasRead: false, hasNonRead: false })
      if (search) (track.searches ??= []).push(search)
      if (scriptFailure || (exec.name === 'grep' && !search)) track.hardProtected = true
      if (!search && exec.name !== 'read') track.other = true
      if (exec.name === 'read') {
        if (track.hasRead) track.other = true
        track.hasRead = true
        if (!result.isError) {
          const window = completeReadWindow(result.value, exec.arguments)
          if (!isCompleteReadRequested(exec.arguments, result.value?.path) && result.value?.offset === 1
            && decision.kind === 'accept' && !decision.content && !Object.hasOwn(decision, 'value')) {
            const full = completeReadWindow(result.value, { offset: 1 })
            if (full && full.lines.length === full.totalLines) track.searchRead = full
          }
          if (window) protectedReads.set(exec.parent.token, {
            callId: exec.callId, value: result.value, window,
            rendered: !decision.content && !Object.hasOwn(decision, 'value') && result.content?.length === 1
              && result.content[0].type === 'text' ? result.content[0].text : undefined,
          })
        }
        // Any .md read inside run_code ALWAYS protects the run_code result.
        if (isMarkdownPath(result.value?.path) || isMarkdownPath(exec.arguments?.file_path)) {
          track.hardProtected = true
        }
      } else {
        track.hasNonRead = true
        if (logTools.has(exec.name) && !result.isError && decision.kind === 'accept'
          && !decision.content && !Object.hasOwn(decision, 'value')
          && result.content?.length === 1 && result.content[0].type === 'text') {
          track.command = { name: exec.name, id: exec.callId, rendered: result.content[0].text,
            args: exec.arguments, value: result.value }
        }
      }
      if (fileMutationTools.has(exec.name) || guidanceToolNames.has(exec.name) || exec.name === recoveryTool
        || isProtectedReceipt(exec.name, { text: result.content?.find(block => block.type === 'text')?.text ?? '',
          value: result.value, args: exec.arguments, isError: result.isError,
          fileCoordinates: exec.name === 'read' && Boolean(track.searchRead) })) {
        track.hardProtected = true
      }
      return decision
    }

    if (scriptFailure || decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || decision.content
      || result.content?.length !== 1 || result.content[0].type !== 'text') return decision
    const session = exec.agent.session
    const block = result.content[0]
    const protect = () => appendPluginRecord?.(session, 'plugin:aios-dsh-context/protected-receipt', { callId: exec.callId })
    const fitRead = text => sources?.fitsReadOutput?.(exec, text)
    const completeRead = (window, options) => {
      protect()
      if (!window) return decision
      const text = planCompleteReadPage(window, block.text, { fits: fitRead, ...options })
      return text === undefined || text === block.text ? decision : { ...decision, content: [{ ...block, text }] }
    }

    const page = sources?.matchRecovery(exec, result)
    if (page) {
      appendPluginRecord?.(session, 'plugin:aios-dsh-context/recovery-page', {
        callId: exec.callId, sourceId: page.sourceId, unit: page.unit, first: page.first, last: page.last,
        sha256: contentHash(result.content[0].text),
      })
      return decision
    }
    // Never nested-truncate ANY run_code that invoked aios_read_tool_output (even with console.log or loops).
    if (exec.name === 'run_code' && sources?.hasRecoveryCall?.(exec.token)) {
      return decision
    }
    if (guidanceToolNames.has(exec.name)) {
      protect()
      return decision
    }
    let testCommand, searchPath
    if (exec.name === 'run_code') {
      const track = runChildren.get(exec.token)
      // Only a complete, verbatim, unrequested-range read may supply context.
      // Archive the displayed text and reauthorize the file on every recovery.
      if (track?.searchRead && !track.other && track.searches?.length && !track.hardProtected
        && isExactInspection(result, track.searchRead.lines.map(line => line.text).join('\n'))) searchPath = track.searchRead.path
      const isProtectedRun = Boolean(track && (track.hardProtected || (track.hasRead && !searchPath)))
      if (block.text.includes('PASSED') && block.text.includes('.py::')) {
        const command = track?.command
        if (command && !track.hasRead && exec.callId === exec.rootCallId
            && isExactInspection(result, command.rendered)
            && matchesSinglePtcDispatch(session, exec, command.name, command.id)) testCommand = command
        else if (!isProtectedRun) return decision
      }
      if (isProtectedRun && !testCommand) {
        const window = protectedReads.get(exec.token)
        const wrapper = authenticReadResult(exec, result, window, session)
        return completeRead(wrapper === undefined ? undefined : window.window, { ptc: true, wrapper })
      }
    }

    // A nested read is not evidence about the program's final output. Its
    // history is handled separately by verifiedDuplicateRead in epoch-drain.
    const nativeRead = exec.name === 'read' && !result.isError && !isMarkdownPath(exec.arguments?.file_path)
      ? nativeReadFrom(result.value, observed.get(exec.token)) : undefined
    const explicitRead = exec.name === 'read' && isCompleteReadRequested(exec.arguments, result.value?.path)
    const window = explicitRead && !result.isError ? completeReadWindow(result.value, exec.arguments) : undefined
    if (readDedup && nativeRead && (!explicitRead || window?.requestedLast === nativeRead.lines.at(-1).number)) {
      const dedupNotice = readDedup.tryDedup({ agent: exec.agent, callId: exec.callId, nativeRead, text: block.text })
      if (dedupNotice) return { ...decision, content: [{ ...block, text: dedupNotice }] }
    }
    if (explicitRead) {
      const output = completeRead(window)
      if (nativeRead && window && output === decision && fitRead(block.text) === true) {
        readDedup?.recordRead({ session, callId: exec.callId, nativeRead })
      }
      return output
    }
    const recordVisibleRange = () => {
      if (!nativeRead) return
      readDedup?.recordRead({ session, callId: exec.callId, nativeRead })
      if (!appendPluginRecord) return
      appendPluginRecord(session, 'plugin:aios-dsh-context/read-range', {
        callId: exec.callId, path: nativeRead.filePath, version: nativeRead.fileVersion,
        first: nativeRead.lines[0].number, last: nativeRead.lines.at(-1).number, isError: false, sha256: contentHash(block.text),
      })
    }
    const { thresholds, pathGroups } = previewOptions()
    const options = { text: block.text, value: testCommand?.value ?? result.value,
      args: testCommand?.args ?? exec.arguments, isError: result.isError,
      searches: search ? [search] : exec.name === 'run_code' && !result.value?.outputTruncated
        && !result.value?.sandbox?.denied ? runChildren.get(exec.token)?.searches : undefined,
      nativeRead, pathGroups, session, testLogOnly: Boolean(testCommand) }
    let plan = planExactPreview(exec.name, options, thresholds)
    if (searchPath && plan.kind !== 'search') { protect(); return decision }
    if (testCommand) {
      protect()
      if (plan.kind !== 'test-log') return decision
    }
    if (plan.kind === 'inline') {
      recordVisibleRange()
      return decision
    }
    try {
      if (plan.kind === 'group') return { ...decision, content: [{ ...block, text: plan.text }] }
      if (!sources?.canRecover(exec)) {
        recordVisibleRange()
        return decision
      }
      // rc.1 caps the scoped pruner below our old 8 KiB preview. Shrink
      // only the head/tail budget; never raise caps or alter entry thresholds.
      const budgetKey = exec.name === 'read' ? 'readBudget' : 'commandBudget'
      let budget = thresholds[budgetKey]
      while (!sources.fitsPreview(exec, plan.render(Number.MAX_SAFE_INTEGER))) {
        budget = Math.floor(budget / 2)
        if (budget < 1024) { recordVisibleRange(); return decision }
        plan = planExactPreview(exec.name, options, { ...thresholds, [budgetKey]: budget })
        if (searchPath && plan.kind !== 'search') return decision
        if (testCommand && plan.kind !== 'test-log') return decision
        if (!plan.coordinate) { recordVisibleRange(); return decision }
      }
      const { unit, first, last, filePath, fileVersion } = plan.coordinate
      const source = await sources.save({
        session, scope: exec.agent, toolStep: exec.toolStep, signal: exec.signal, authorizationExecution: exec,
        toolName: exec.name, callId: exec.callId, text: plan.archiveText ?? block.text,
        unit, first, last, filePath, fileVersion, readPaths: searchPath ? [searchPath] : undefined,
        isError: result.isError || plan.error,
      })
      if (!source || source.unit !== unit || source.first !== first || source.last !== last) {
        recordVisibleRange()
        return decision
      }
      const text = plan.render(source.sourceId)
      if (exec.signal.aborted || !sources.fitsPreview(exec, text)) {
        if (!exec.signal.aborted) recordVisibleRange()
        return decision
      }
      return { ...decision, content: [{ ...block, text }] }
    } catch (error) {
      if (!exec.signal.aborted) {
        ctx.logger.warn(JSON.stringify({ event: 'aios-context/receipt-not-projected', tool: exec.name, reason: String(error) }))
        recordVisibleRange()
      }
      return decision
    }
  }), { global: true })
}

// Only a single read whose exact inspect output (or legacy return) survives PTC
// may be presented as a file window. Arbitrary program output keeps its original meaning.
function authenticReadResult(exec, result, read, session) {
  const value = result.value
  if (read && exec.callId === exec.rootCallId && isExactInspection(result, read.rendered)
    && /^\s*inspect\s*\(\s*await\s+tools\.read\s*\(\s*\{[^{}]*\}\s*\)\s*\)\s*;?\s*$/.test(exec.arguments?.code)
    && matchesSinglePtcDispatch(session, exec, 'read', read.callId)) return ''
  if (!read || result.isError || exec.callId !== exec.rootCallId || value?.logs?.length !== 0
    || !Array.isArray(value.logs) || value.sandbox?.denied) return
  const data = value.result
  if (!isDeepStrictEqual(data, read.value) && !isDeepStrictEqual(data, read.value.lines)
    && !isDeepStrictEqual(data, read.value.lines.map(line => line.text))
    && data !== read.value.lines.map(line => line.text).join('\n')) return
  const wrapper = value.sandbox?.enforcement === 'partial' ? partialSandboxNotice : ''
  const rendered = typeof data === 'string' ? data : renderPtcJson(data)
  if (result.content[0].text !== rendered + wrapper) return
  if (matchesSinglePtcDispatch(session, exec, 'read', read.callId)) return wrapper
}

export { historySource } from './receipt-contract.js'
