import { definition } from './rc1-tools.js'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { maxWorkspaceSearchDepth, maxWorkspaceSearchEntries } from './search-bounds.js'

const opsTools = new Map([['ops_glob', 'glob'], ['ops_grep', 'grep']])

function coversWorkspace(target, cwd) {
  const fromTarget = relative(target, cwd)
  return fromTarget !== '..' && !fromTarget.startsWith('..' + sep) && !isAbsolute(fromTarget)
}

async function workspaceScope(cwd, path) {
  const target = resolve(cwd, path)
  if (coversWorkspace(target, cwd)) return true
  try {
    // Compare identities only. Ops still receives the original path for its no-follow and credential checks.
    const [canonicalTarget, canonicalCwd] = await Promise.all([realpath(target), realpath(cwd)])
    return coversWorkspace(canonicalTarget, canonicalCwd)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    return false
  }
}

function denied(message, nextAction) {
  // Preserve the installed Ops canonical outcome for both Native and PTC.
  return {
    isError: false,
    content: [],
    value: { status: 'rejected', error: {
      code: 'AIOS_SEARCH_SCOPE_LIMIT', message, nextAction, effectState: 'none', retry: 'after-input-change',
    } },
  }
}

export function registerOpsSearchScope(ctx, permit) {
  ctx.on('tools/execute', async (exec, next) => {
    const originalName = opsTools.get(exec.name)
    const { agent, signal } = exec
    if (!originalName || !agent || !permit(agent.model?.current?.() ?? agent.options)) return next()
    const path = exec.arguments?.path
    let atRoot = path == null || typeof path === 'string' && !path.trim()
    if (!atRoot) {
      // Leave argument errors to the owning Ops implementation.
      if (typeof path !== 'string' || path.includes('\0')) return next()
      try {
        const cwd = await ctx.get('workingDirectory')?.ensure(agent, signal)
        if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('no absolute workspace')
        atRoot = await workspaceScope(cwd, path)
      } catch {
        signal.throwIfAborted()
        return denied('Ops search could not verify its workspace scope. No search ran.',
          'Use a valid, visibly accessible subdirectory and keep the target pattern.')
      }
    }
    signal.throwIfAborted()
    if (!atRoot) return next()
    const native = definition(ctx, originalName, agent, exec.toolStep)
    const target = 'Supply a specific subdirectory as path and keep the target pattern.'
    const alternate = native ? ' The admitted native ' + originalName + ' can also perform a bounded workspace-root search.' : ''
    return denied(exec.name + ' cannot apply the workspace-root limit of depth ' + maxWorkspaceSearchDepth
      + ' and ' + maxWorkspaceSearchEntries + ' entries. No search ran and no directories were checked.',
    target + alternate)
  }, { global: true })
}
