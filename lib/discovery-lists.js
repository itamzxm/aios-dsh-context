import { definition } from './rc1-tools.js'
import { isDecisionField, isDiscoveryField, renderPtcJson } from './path-groups.js'
import { preserveSandboxNotice, isExactInspection } from './receipt-contract.js'
import { canPublishReadPath, matchesSinglePtcDispatch } from './receipt-source.js'

const MIN_PATHS = 100
const MIN_BYTES = 8_192
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const MAX_READ_LINE = 1_800

function inSourceOrder(paths, source) {
  let next = 0
  for (const path of paths) {
    next = source.indexOf(path, next) + 1
    if (!next) return false
  }
  return true
}

function identifySource(paths, sources, key, root) {
  const candidates = sources.filter(source => (root === undefined || root === source.root)
    && source.paths.length >= paths.length && inSourceOrder(paths, source.paths))
  const [first] = candidates
  if (!first || first.paths.length > paths.length && !isDiscoveryField(key)) return
  if (candidates.every(source => source.root === first.root && source.pattern === first.pattern
    && source.paths.length === first.paths.length)) return first
}

function replaceLists(value, replace, key, root, depth = 0) {
  if (value === null || typeof value !== 'object' || depth >= 24) return value
  if (Array.isArray(value)) {
    if (value.length && value.every(item => typeof item === 'string')) {
      return depth === 0 || isDiscoveryField(key) ? replace(value, key, root) : value
    }
    return value.map(item => replaceLists(item, replace, undefined, undefined, depth + 1))
  }
  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name,
    isDecisionField(name) ? field : replaceLists(field, replace, name,
      name === 'paths' && typeof value.root === 'string' ? value.root : undefined, depth + 1),
  ]))
}

/** Build a model-facing projection only from the exact text rendered by run_code. */
export async function projectDiscoveryLists(result, sources, saveManifest, inspected = false) {
  const value = result.value
  const content = result.content
  if (result.isError || content?.length !== 1 || content[0].type !== 'text'
    || !Array.isArray(value?.logs) || !value.logs.every(log => typeof log === 'string')
    || !inspected && (value.result === null || typeof value.result !== 'object')) return

  const payload = inspected ? sources[0].paths : value.result
  const logs = inspected ? '' : value.logs.join('\n')
  const returned = inspected ? payload.join('\n') + '\n' : renderPtcJson(payload)
  const expected = [logs, returned].filter(Boolean).join('\n')
  const original = content[0].text
  if (!expected || original !== expected && !original.startsWith(`${expected}\nFile sandbox `)) return

  const manifest = []
  const locations = new Map()
  let manifestBytes = 0
  let lineOffset = 1
  let readPath
  const replace = (paths, key, root) => {
    if (paths.length < MIN_PATHS) return paths
    const source = identifySource(paths, sources, key, root)
    if (!source) return paths
    let offset = locations.get(paths)
    if (offset === undefined) {
      const lines = paths.map(path => JSON.stringify(path))
      if (lines.some(line => line.length > MAX_READ_LINE)) return paths
      const text = `${lines.join('\n')}\n`
      const bytes = Buffer.byteLength(text)
      if (bytes < MIN_BYTES || manifestBytes + bytes > MAX_MANIFEST_BYTES) return paths
      offset = lineOffset
      locations.set(paths, offset)
      manifest.push(text)
      manifestBytes += bytes
      lineOffset += paths.length
    }
    return {
      root: source.root,
      pattern: source.pattern,
      totalMatches: source.paths.length,
      count: paths.length,
      preview: [...paths.slice(0, 3), paths.at(-1)].filter(path => path.length <= 240),
      file_path: readPath ?? '<manifest>',
      offset,
    }
  }

  function render() {
    const nextReturn = renderPtcJson(replaceLists(payload, replace))
    return [logs, nextReturn].filter(Boolean).join('\n') + original.slice(expected.length)
  }

  const help = '\nUse read({ file_path, offset, limit: 20 }). Advance by rows returned and stop after count rows. Each line encodes one path as JSON.'
  if (Buffer.byteLength(original) - Buffer.byteLength(render() + help) < 1_024 || !manifest.length) return
  readPath = await saveManifest(manifest.join(''), manifestBytes)
  if (!readPath) return
  const text = render() + help
  return Buffer.byteLength(original) - Buffer.byteLength(text) >= 1_024 ? [{ ...content[0], text }] : undefined
}

export function registerDiscoveryLists(ctx, permit = () => true) {
  const byRun = new WeakMap()
  const previews = new WeakSet()
  ctx.on('tools/post-execute', preserveSandboxNotice(async (exec, result, next) => {
    const decision = await next()
    if (!exec.agent || !permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {}) || decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || result.isError) return decision
    if (exec.parent && exec.name === 'glob' && typeof exec.arguments?.pattern === 'string'
      && typeof result.value?.root === 'string' && result.value.paths?.length >= MIN_PATHS
      && Array.isArray(result.value.paths) && result.value.paths.every(path => typeof path === 'string')) {
      const sources = byRun.get(exec.parent.token) ?? []
      sources.push({ callId: exec.callId, pattern: exec.arguments.pattern, root: result.value.root, paths: result.value.paths })
      byRun.set(exec.parent.token, sources)
      return decision
    }
    if (exec.parent || exec.name !== 'run_code') return decision
    const sources = byRun.get(exec.token)
    byRun.delete(exec.token)
    if (!sources?.length || decision.content || !definition(ctx, 'read', exec.agent, exec.toolStep)) return decision
    const fs = ctx.get('fs')
    const spillStore = ctx.get('spillStore')
    const sessionId = exec.agent.session.header.id
    if (!fs?.processPathFromHostPath || !spillStore?.saveText || !sessionId) return decision

    try {
      const inspected = sources.length === 1
        && /^\s*inspect\s*\(\s*await\s+tools\.glob\s*\(\s*\{[^{}]*\}\s*\)\s*\)\s*;?\s*$/.test(exec.arguments?.code)
        && isExactInspection(result, sources[0].paths.join('\n'))
        && matchesSinglePtcDispatch(exec.agent.session, exec, 'glob', sources[0].callId)
      const content = await projectDiscoveryLists(result, sources, async (text, bytes) => {
        if (exec.signal.aborted) return
        const ref = await spillStore.saveText({
          owner: { sessionId },
          source: { kind: 'tool', toolName: 'run_code', callId: exec.callId, label: 'result' },
          suggestedName: 'glob-discovery.jsonl',
          content: text,
        })
        const path = typeof ref?.locator === 'string' ? fs.processPathFromHostPath(ref.locator) : undefined
        if (!path || ref.bytes !== bytes) throw new Error('spill did not report a readable path and exact byte count')
        const target = await fs.resolve(path, { signal: exec.signal })
        const info = await fs.stat(target, exec.signal)
        if (info?.type !== 'file' || info.size !== bytes) throw new Error('saved file is unavailable or has an unexpected byte count')
        return await canPublishReadPath(ctx, path, exec) ? path : undefined
      }, inspected)
      if (!content || exec.signal.aborted) return decision
      previews.add(content)
      return { ...decision, content }
    } catch (error) {
      ctx.logger.warn(`AIOS discovery lists kept inline: ${String(error)}`)
      return decision
    }
  }), { global: true })
  return content => previews.has(content)
}
