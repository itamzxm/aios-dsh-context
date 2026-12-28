import { AsyncLocalStorage } from 'node:async_hooks'
import { opendir, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { official } from '../host.js'
import { maxWorkspaceSearchDepth as maxDirectoryDepth, maxWorkspaceSearchEntries as maxEntries } from './search-bounds.js'

const [stockSearch, { createUserMessage }] = await Promise.all([
  official('@deepseek-ai/dsh-tool-fs-search'),
  official('@deepseek-ai/dsh-llm'),
])

export const name = 'aios-context-search-scope'
export const inject = stockSearch.inject
export const Config = stockSearch.Config

const searchNames = ['glob', 'grep']
const stockGlobExclusions = new Set(stockSearch.GLOB_VCS_EXCLUDES)

async function searchesWorkspace(cwd, path) {
  if (path === undefined) return true
  const absolute = resolve(cwd, path)
  if (relative(cwd, absolute) === '') return true
  try {
    const [home, target] = await Promise.all([realpath(cwd), realpath(absolute)])
    return relative(home, target) === ''
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    return false
  }
}

async function countShallowEntries(cwd, operation, signal) {
  const directories = [{ path: cwd, depth: 0 }]
  const examples = []
  let count = 0
  for (const { path, depth } of directories) {
    signal.throwIfAborted()
    const directory = await opendir(path, { bufferSize: 1 })
    for await (const entry of directory) {
      signal.throwIfAborted()
      if (count === maxEntries) return { count, exhausted: true, examples }
      count++
      if (depth < maxDirectoryDepth && entry.isDirectory() && !entry.isSymbolicLink()
          && (operation !== '--files' || !stockGlobExclusions.has(entry.name))) {
        if (depth === 0 && examples.length < 5 && !entry.name.startsWith('.')) examples.push(entry.name)
        directories.push({ path: join(path, entry.name), depth: depth + 1 })
      }
    }
  }
  return { count, exhausted: false }
}

// Suggest a narrower path only. Never change the requested search or run it
// again. Keeping the glob preserves directory anchoring for e.g. docs/*.md.
function globRetryHint(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 512 || /[\\:\x00-\x1f]/.test(pattern)) return ''
  const dirs = pattern.split('/').slice(0, -1)
  if (dirs.some(part => !part || part === '.' || part === '..')) return ''
  const prefix = []
  for (const part of dirs) {
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N} ._-]*$/u.test(part)) break
    if (/[. ]$/.test(part) || /^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return ''
    prefix.push(part)
  }
  const path = prefix.join('/')
  return path && path.length <= 160
    ? ' If this subdirectory exists, retry glob with path=' + JSON.stringify(path) + ' and keep the original pattern.'
    : ''
}

function scopeNotice({ count, exhausted, examples }, globPattern) {
  const target = 'Workspace root search is limited to directory depth ' + maxDirectoryDepth + ' (root = 0). Deeper directories were not searched.'
  const coverage = exhausted
    ? ' The ' + maxEntries + '-entry budget was exhausted before search. Some shallow entries may not have been checked.'
    : ' Checked ' + count + ' entries within the ' + maxEntries + '-entry budget.'
  const hint = globRetryHint(globPattern) || ' For a deeper search, supply a specific subdirectory as path and a target pattern.'
  return target + coverage + hint
    + (exhausted && examples.length ? ' Subdirectories seen: ' + examples.map(name => JSON.stringify(name)).join(', ') + '.' : '')
}

export async function apply(ctx, config) {
  const subprocess = ctx.subprocess
  const calls = new AsyncLocalStorage()
  const notices = new WeakMap()
  const searchContext = ctx.isolate('subprocess')
  searchContext.provide('subprocess', {
    async spawn(spec) {
      const [executable, noConfig, operation, ...args] = spec.argv
      if (noConfig !== '--no-config' || (operation !== '--files' && operation !== '--json')) {
        throw new Error('Unrecognized stock filesystem-search invocation')
      }
      const separator = args.indexOf('--')
      const target = separator === -1 ? undefined : args[separator + 1]
      if (!await searchesWorkspace(spec.cwd, target)) return subprocess.spawn(spec)
      const coverage = await countShallowEntries(spec.cwd, operation, spec.signal)
      const call = calls.getStore()
      if (call) call.coverage = coverage
      if (coverage.exhausted) throw new Error(scopeNotice(coverage))
      // ripgrep's depth counts entries, so a file inside a depth-2 directory is at depth 3.
      return subprocess.spawn({ ...spec, argv: [executable, noConfig, operation,
        '--max-depth=' + (maxDirectoryDepth + 1), ...args] })
    },
  })

  await stockSearch.apply(searchContext, config)
  ctx.on('tools/execute', async (exec, next) => {
    // Only this isolated subprocess provider sets coverage. A same-name
    // tool from a different scope cannot receive our notice.
    if (!searchNames.includes(exec.name)) return next()
    const call = {}
    const result = await calls.run(call, next)
    if (!call.coverage) return result
    if (call.coverage.exhausted) {
      if (!result.isError || /^(?:ABORTED|SEARCH_ABORTED)/.test(result.error?.info?.code ?? '')) return result
      const message = scopeNotice(call.coverage, exec.name === 'glob' ? exec.arguments?.pattern : undefined)
      return {
        isError: true, content: [{ type: 'text', text: 'Error: ' + message }],
        error: { message, info: { name: 'SearchScopeError', code: 'AIOS_SEARCH_SCOPE_LIMIT' } },
      }
    }
    if (!result.isError) notices.set(exec, scopeNotice(call.coverage))
    return result
  })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const notice = notices.get(exec)
    notices.delete(exec)
    if (!notice || decision.kind !== 'accept') return decision
    const content = [{ type: 'text', text: notice }]
    if (exec.parent !== undefined || Object.hasOwn(decision, 'value')) {
      return { ...decision, additionalContexts: [
        ...decision.additionalContexts ?? [],
        createUserMessage({ content, source: { kind: 'aios-search-scope' } }),
      ] }
    }
    return { ...decision, content: [...decision.content ?? result.content, ...content] }
  }, { prepend: true })
}
