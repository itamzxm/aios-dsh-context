import { recordFastshStatus } from './fastsh-status.js'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { registerWhen } from './rc1-tools.js'
import { SWITCH_BY_ID } from './switches.js'
import { createFastshClient, FASTSH_RELEASE_SHA256, FASTSH_RELEASE_URL, resolveFastshBinary } from './fastsh-bridge.js'

export const SHELL_OFFICIAL_NAMES = Object.freeze(['pwsh', 'pwsh_persistent'])

export function transportDeadline(name, input) {
  let ms = input?.timeout_ms
  if (name === 'run_batch') {
    // Native timeout_ms is per job, including for serial DAGs.
    const jobs = input.jobs ?? input.cmds
    if (Array.isArray(jobs) && jobs.length) {
      ms = jobs.reduce((sum, job) => sum + (job?.timeout_ms ?? input.timeout_ms ?? 120000), 0)
    }
  }
  if (name === 'session') ms = Math.max(ms ?? 0, input.wait_ms ?? 0, 120000)
  if (typeof ms === 'number') return Math.min(2147483647, Math.max(ms + 10000, 30000))
}

const PROMPT_SECTIONS_TO_STRIP = new Set(['tool:pwsh', 'tool:pwsh_persistent'])

/**
 * Mount fastsh natively inside aios-dsh-context (zero MCP coexistence):
 * 1. Registers 3 concise native/PTC tools: fastsh_run, fastsh_batch, fastsh_session.
 * 2. Directly replaces/hides official pwsh & pwsh_persistent on Windows using
 *    a revocable Agent-scoped deny filter. No global or duplicate shell binding.
 */
export function registerFastshTools(ctx, defineTool, permit, config = {}, deps = {}) {
  if (config?.enabled === false) return { active: false, reason: 'disabled' }
  const platform = deps.platform ?? process.platform
  const replacePwsh = (config?.replacePwsh ?? SWITCH_BY_ID.get('fastsh.replacePwsh').fallback) === true
  const binaryPath = deps.binaryPath ?? resolveFastshBinary(config, deps.env ?? process.env, platform)
  if (!binaryPath) {
    ctx.logger?.info?.(JSON.stringify({
      event: 'aios-context/fastsh-unavailable',
      reason: 'fastsh binary not found; keeping official pwsh',
      downloadUrl: FASTSH_RELEASE_URL,
      sha256: FASTSH_RELEASE_SHA256,
    }))
    return { active: false, reason: 'binary-not-found' }
  }

  const makeWorker = () => createFastshClient({
    binaryPath,
    rootDir: config?.rootDir,
    env: config?.env,
    logger: ctx.logger,
    spawnImpl: deps.spawnImpl,
  })
  let client = deps.client ?? makeWorker()
  // Persistent sessions must survive unrelated foreground timeouts. A
  // dedicated worker per session also owns starts still waiting for readiness.
  const sessions = new Map()
  function release(entry) {
    if (sessions.delete(entry.id)) {
      clearTimeout(entry.idle)
      entry.worker?.dispose()
    }
  }
  function releaseSessions(agent) {
    for (const entry of sessions.values()) if (!agent || entry.agent === agent) release(entry)
  }
  function watchExit(entry) {
    if (entry.busy || entry.collecting || !entry.worker || !sessions.has(entry.id)) return
    clearTimeout(entry.idle)
    entry.idle = setTimeout(() => {
      // Never terminate a live job based on inactivity. Signal 0 only probes
      // existence. A reused PID or denied probe delays reclamation safely.
      try { process.kill(entry.pid, 0); return watchExit(entry) }
      catch (error) { if (error.code !== 'ESRCH') return watchExit(entry) }
      entry.collecting = entry.worker.callTool('session', { action: 'read', id: entry.native, wait_ms: 0 })
        .then(res => {
          const tail = res.text.slice(res.text.lastIndexOf('\n') + 1)
          if (!/^\[\d+ms · session s\d+ · exited -?\d+\]$/.test(tail)) {
            // Preserve any pending output even if the worker has not reaped the PID yet.
            entry.buffer += res.text.slice(0, res.text.lastIndexOf('\n') + 1)
            return
          }
          entry.final = res
          entry.worker.dispose()
          entry.worker = null
        })
        .catch(() => { if (!entry.worker?.getStats().running) release(entry) })
        .finally(() => { entry.collecting = null; watchExit(entry) })
    }, deps.sessionPollMs ?? 60000)
    entry.idle.unref?.()
  }
  // Native reads consume bytes. Cancel the wait, not the outstanding RPC.
  // Its eventual response belongs only to the next read by this owner.
  function readOnce(entry, args, { signal, timeoutMs }) {
    const request = entry.worker.callTool('session', args, { timeoutMs })
    if (!signal) return request
    return new Promise((resolve, reject) => {
      const cancel = () => {
        entry.collecting = request.then(res => {
          entry.late ??= []
          entry.late.push(res)
        }).catch(() => {
          if (!entry.worker?.getStats().running) release(entry)
        }).finally(() => { entry.collecting = null; watchExit(entry) })
        reject(signal.reason ?? new Error('fastsh read aborted'))
      }
      signal.addEventListener('abort', cancel, { once: true })
      request.then(value => {
        signal.removeEventListener('abort', cancel)
        resolve(value)
      }, error => {
        signal.removeEventListener('abort', cancel)
        reject(error)
      })
    })
  }
  async function sessionCall(agent, args, options) {
    const start = args.action === 'start'
    if (!agent) throw new Error('fastsh_session requires an owning agent')
    const entry = start
      ? { id: 's-' + randomUUID(), agent, worker: makeWorker(), busy: 0, buffer: '' }
      : sessions.get(args.id)
    if (!entry || entry.agent !== agent || (!start && !entry.native)) {
      return { isError: true, text: 'unknown session for this agent\n[0ms · error]' }
    }
    if (start) sessions.set(entry.id, entry)
    clearTimeout(entry.idle)
    entry.busy++
    try {
      if (entry.collecting && args.action === 'read') {
        const { signal } = options
        const waiting = entry.collecting
        if (!signal) await waiting
        else await new Promise((resolve, reject) => {
          const cancel = () => reject(signal.reason ?? new Error('fastsh read aborted'))
          signal.addEventListener('abort', cancel, { once: true })
          waiting.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
        })
      }
      options.signal?.throwIfAborted?.()
      if (!sessions.has(entry.id)) return { isError: true, text: 'unknown session for this agent\n[0ms · error]' }
      if (entry.final && args.action !== 'read') {
        if (args.action === 'kill') release(entry)
        return { isError: true, text: 'session already exited\n[0ms · error]' }
      }
      const nativeArgs = start ? args : { ...args, id: entry.native }
      const late = args.action === 'read' ? entry.late?.shift() : undefined
      const res = late ?? entry.final ?? await (args.action === 'read'
        ? readOnce(entry, nativeArgs, options)
        : entry.worker.callTool('session', nativeArgs, options))
      if (start) {
        const header = /^session (s\d+) started \(pid (\d+)\)/.exec(res.text)
        entry.native = header?.[1]
        entry.pid = Number(header?.[2])
        if (!entry.native) {
          release(entry)
          if (!res.isError) throw new Error('fastsh session start returned no usable ID')
          return res
        }
      }
      // Rewrite only worker-generated envelopes. Never rewrite command output.
      const lines = res.text.split('\n')
      if (start || args.action === 'kill' || args.action === 'write') {
        lines[0] = lines[0].replace('session ' + entry.native + ' ', 'session ' + entry.id + ' ')
      }
      const last = lines.length - 1
      if (/^\[\d+ms · session /.test(lines[last])) {
        lines[last] = lines[last].replace('session ' + entry.native + ' ', 'session ' + entry.id + ' ')
      }
      const buffered = args.action === 'read' ? entry.buffer : ''
      if (buffered) entry.buffer = ''
      if (!res.isError && (args.action === 'kill' || /^\[\d+ms · session \S+ · exited -?\d+\]$/.test(lines[last]))) release(entry)
      return { ...res, text: buffered + lines.join('\n') }
    } catch (error) {
      if (start || (entry.worker && !entry.worker.getStats().running)) release(entry)
      throw error
    } finally {
      entry.busy--
      watchExit(entry)
    }
  }
  const cooldown = new WeakMap()
  const shadowDisposers = new Map()

  function permitted(agent) {
    return !!agent && permit(agent.model?.current?.() ?? agent.options ?? {})
  }
  function isActiveFor(agent) {
    return permitted(agent) && (cooldown.get(agent) ?? 0) <= Date.now() && client.isHealthy()
  }

  async function inWorkspace(name, input, { agent, signal }) {
    // An explicit --root owns both the default directory and path confinement.
    // Existing sessions keep the directory they were started in.
    if (config?.rootDir || (name === 'session' && input.action !== 'start')) return input
    const base = await ctx.get('workingDirectory')?.ensure(agent, signal)
    signal?.throwIfAborted?.()
    if (!base || !isAbsolute(base)) throw new Error('fastsh requires an absolute DSH workspace')
    // Preserve fastsh's /c/... drive notation when resolving Windows paths.
    const absolute = (root, path) => resolve(root, platform === 'win32'
      ? path.replace(/^\/([a-z])(?=\/)/i, '$1:') : path)
    const cwd = absolute(base, input.cwd ?? '.')
    // fastsh resolves relative job paths against its worker, not the batch cwd.
    if (name === 'run_batch' && Array.isArray(input.jobs)) {
      const jobs = input.jobs.map(job => job.cwd == null ? job : { ...job, cwd: absolute(cwd, job.cwd) })
      return { ...input, cwd, jobs }
    }
    return { ...input, cwd }
  }

  async function invoke(mcpName, input, exec) {
    exec.signal?.throwIfAborted?.()
    input = await inWorkspace(mcpName, input, exec)
    const foreground = client
    try {
      // Give the native timeout a chance to return partial output before
      // the transport watchdog could retire a shared worker.
      const args = mcpName === 'run' && input.timeout_ms == null ? { ...input, timeout_ms: 120000 } : input
      const options = {
        signal: exec.signal,
        timeoutMs: transportDeadline(mcpName, args),
      }
      const res = mcpName === 'session'
        ? await sessionCall(exec.agent, args, options)
        : await foreground.callTool(mcpName, args, options)
      recordFastshStatus(exec, mcpName, res, args)
      // fastsh reports a non-zero command exit, an unknown session, and an
      // all-failed batch as isError, with the diagnosis already in the text
      // (for example `[exit 7]`). That is a command result, not a transport
      // failure: official pwsh reports non-zero exits as normal text too, so
      // return the text and let the model read the exit code. Only a rejected
      // call below (worker crash, timeout, abort, spawn failure) throws.
      if (res.isError) {
        return res.text || `fastsh ${mcpName} failed without output`
      }
      return res.text
    } catch (error) {
      // A rejected call is a worker transport failure, not a command exit.
      if (mcpName !== 'session' && foreground === client && !foreground.isHealthy() && exec.agent) {
        // Do not replay the interrupted command. A later explicit invocation
        // can lazily start a new transport; only the triggering agent cools down.
        client = makeWorker()
        foreground.dispose()
        cooldown.set(exec.agent, Date.now() + (deps.cooldownMs ?? 30000))
        releaseShadow(exec.agent)
        ctx.logger?.warn?.(JSON.stringify({ event: 'aios-context/fastsh-fail-open', tool: mcpName, reason: String(error) }))
      }
      throw error
    }
  }

  const toolDefs = [
    defineTool({
      name: 'fastsh_run',
      description: 'Windows fastsh: POSIX-like syntax and built-ins, not a full Unix shell, cmd or PowerShell. External commands resolve on Windows PATH (timeout.exe is not GNU timeout). Use timeout_ms for deadlines, fastsh_session for services. Inspect the final status: timed out means even valid output may be partial. An exit N can be a probe result. Command errors are text; transport errors throw.',
      parameters: {
        cmd: { type: 'string', required: true, description: 'fastsh command string (supports &&, ||, |, redirects, globs, Windows or /c/... paths)' },
        cwd: { type: 'string', description: 'Optional working directory' },
        timeout_ms: { type: 'integer', description: 'Command deadline in milliseconds (default 120000)' },
        compact: { type: 'boolean', description: 'Collapse repetitive build/test logs (default false)' },
        max_output_bytes: { type: 'integer', description: 'Response byte ceiling (default 16384; 0 disables truncation)' },
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
      execute: (input, exec) => invoke('run', input, exec),
    }),
    defineTool({
      name: 'fastsh_batch',
      description: 'Run multiple independent or DAG-dependent commands in parallel inside a single fastsh call (replaces multiple pwsh turns). Pass cmds (string[]) or jobs ({cmd, id?, cwd?, timeout_ms?, after?, after_any?}[]). Partial failures, and even a batch where every job fails, are normal text with per-job `exit N` and a `N failed` trailer and never throw; only transport failures throw.',
      parameters: {
        cmds: { type: 'array', items: { type: 'string' }, description: 'Shorthand command list sharing top-level cwd/timeout_ms' },
        jobs: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              cmd: { type: 'string' },
              id: { type: 'string' },
              cwd: { type: 'string' },
              timeout_ms: { type: 'integer' },
              after: { type: 'array', items: { type: 'string' } },
              after_any: { type: 'array', items: { type: 'string' } },
            },
          },
          description: 'Detailed jobs with optional per-job cwd and DAG dependencies ($OUT_<id>)',
        },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer' },
        max_concurrency: { type: 'integer' },
        max_output_bytes: { type: 'integer' },
        compact: { type: 'boolean' },
        fail_fast: { type: 'boolean' },
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
      execute: (input, exec) => invoke('run_batch', input, exec),
    }),
    defineTool({
      name: 'fastsh_session',
      description: 'Manage persistent interactive or background shell sessions via fastsh (start, read, write, kill) with optional wait_for regex or port:<N> readiness probes. Session-level errors such as `unknown session` are normal text with an `error` trailer and never throw; only transport failures throw.',
      parameters: {
        action: { type: 'string', required: true, enum: ['start', 'read', 'write', 'kill'] },
        id: { type: 'string', description: 'Exact session ID returned by this agent’s start (required for read/write/kill)' },
        cmd: { type: 'string', description: 'Command to launch (required for start)' },
        cwd: { type: 'string' },
        input: { type: 'string', description: 'Stdin text to write (required for write)' },
        wait_ms: { type: 'integer' },
        wait_for: { type: 'string', description: 'Regex or port:<N> readiness probe' },
        timeout_ms: { type: 'integer' },
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
      execute: (input, exec) => invoke('session', input, exec),
    }),
  ]

  for (const def of toolDefs) {
    registerWhen(ctx, def, def.name === 'fastsh_session' ? permitted : isActiveFor)
  }

  function releaseShadow(agent) {
    const dispose = shadowDisposers.get(agent)
    if (!dispose) return
    shadowDisposers.delete(agent)
    dispose()
  }

  function installShadowForAgent(agent) {
    if (!replacePwsh || !agent) return
    if (!isActiveFor(agent)) return releaseShadow(agent)
    if (shadowDisposers.has(agent)) return
    const agentTools = agent.ctx?.get?.('tools')
    if (typeof agentTools?.restrict !== 'function') return
    shadowDisposers.set(agent, agentTools.restrict({ deny: SHELL_OFFICIAL_NAMES }))
  }

  if (replacePwsh) {
    const refreshId = id => installShadowForAgent(ctx.get('agents')?.get(id))
    ctx.on('agent/created', ({ agent }) => installShadowForAgent(agent), { global: true })
    ctx.on('agent/disposed', ({ agent }) => releaseShadow(agent), { global: true })
    ctx.on('agent-preset/selected', refreshId, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start' || event.type === 'model/selected' || event.type === 'step/end') refreshId(session.id)
    }, { global: true })
    for (const agent of ctx.get('agents')?.list() ?? []) installShadowForAgent(agent)
    ctx.effect(() => () => {
      for (const agent of shadowDisposers.keys()) releaseShadow(agent)
    }, 'AIOS fastsh shell restrictions')
    // Strip stale official pwsh prompt sections when fastsh is actively replacing them.
    ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const result = await next()
      if (!isActiveFor(context?.agent ?? context?.scope)) return result
      const sections = result?.sections ?? assembly?.sections
      if (Array.isArray(sections)) {
        for (let i = sections.length - 1; i >= 0; i--) {
          if (PROMPT_SECTIONS_TO_STRIP.has(sections[i]?.id ?? sections[i]?.name)) sections.splice(i, 1)
        }
      }
      return result
    }, { global: true })
  }

  ctx.on('agent/disposed', ({ agent }) => { if (agent) releaseSessions(agent) }, { global: true })
  ctx.effect?.(() => () => { releaseSessions(); client.dispose() }, 'aios fastsh worker')
  ctx.logger?.info?.(JSON.stringify({ event: 'aios-context/fastsh-mounted', binaryPath, replacePwsh }))
  return { active: true, binaryPath, replacePwsh, get client() { return client }, installShadowForAgent }
}
