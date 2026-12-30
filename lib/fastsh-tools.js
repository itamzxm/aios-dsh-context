import { FASTSH_RUN_MAX_OUTPUT_BYTES, inheritFastshStatus, recordFastshStatus } from './fastsh-status.js'
import { official } from '../host.js'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { definition, registerWhen } from './rc1-tools.js'
import { runScript } from './fastsh-script.js'
import { SWITCH_BY_ID } from './switches.js'
import { createFastshClient, FASTSH_RELEASE_SHA256, FASTSH_RELEASE_URL, resolveFastshBinary } from './fastsh-bridge.js'

export const SHELL_OFFICIAL_NAMES = Object.freeze(['pwsh', 'pwsh_persistent'])
const RUN_TIMEOUT_MS = 120_000
const { ToolExecutionPipeline } = await official('@deepseek-ai/dsh-tools/pipeline')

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
 * 1. Registers fastsh commands, scripts, batches and interactive sessions.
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

  const scriptRuns = new WeakSet()
  async function invoke(mcpName, input, exec) {
    exec.signal?.throwIfAborted?.()
    input = await inWorkspace(mcpName, input, exec)
    const foreground = client
    try {
      // fastsh otherwise picks its output cap by MCP client name (8800 for DSH).
      const args = mcpName === 'run' ? {
        ...input,
        timeout_ms: input.timeout_ms ?? RUN_TIMEOUT_MS,
        max_output_bytes: input.max_output_bytes ?? FASTSH_RUN_MAX_OUTPUT_BYTES,
      } : input
      const options = {
        signal: exec.signal,
        timeoutMs: transportDeadline(mcpName, args),
      }
      if (scriptRuns.has(exec)) options.cancelScript = true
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

  const commandOptions = {
    cwd: { type: 'string', description: 'Optional working directory' },
    timeout_ms: { type: 'integer', description: `Command deadline in ms (default ${RUN_TIMEOUT_MS})` },
    max_output_bytes: { type: 'integer', description: `Response bytes before fastsh shortens output (default ${FASTSH_RUN_MAX_OUTPUT_BYTES}, 0 disables). Check spill references for omitted output.` },
  }
  const runTool = defineTool({
    name: 'fastsh_run',
    description: 'Windows fastsh uses POSIX-like built-ins and Windows PATH. Full Unix, cmd or PowerShell syntax may fail. For multiline Python/Node or stdin use fastsh_script. JSON.stringify escapes line breaks in -c or -e. Use fastsh_session for services. Command failures return text. Check the final [ms · mode] line even after a spill. Success omits exit 0. Watch for exit N, error or timed out (partial output). Missing or clipped status means unknown. A probe miss may be expected. Investigate failed tests or unexpected errors before continuing. Transport errors throw.',
    parameters: {
      cmd: { type: 'string', required: true, description: 'fastsh command string (supports &&, ||, |, redirects, globs, Windows or /c/... paths)' },
      ...commandOptions,
      timeout_ms: { ...commandOptions.timeout_ms, description: commandOptions.timeout_ms.description + '. Windows timeout.exe is not GNU timeout.' },
      compact: { type: 'boolean', description: 'Collapse repetitive build/test logs (default false)' },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
    execute: (input, exec) => invoke('run', input, exec),
  })

  // A script must pass both its own host checks and the same live, step-bound
  // authorization and execution middleware as an explicit fastsh_run.
  const lookup = (name, agent, step) => definition(ctx, name, agent, step)
  const pipeline = new ToolExecutionPipeline(ctx, { get: lookup })
  async function scriptCommand(command, exec) {
    const attempt = await pipeline.prepare({
      name: 'fastsh_run', arguments: command, agent: exec.agent, toolStep: exec.toolStep,
      callId: randomUUID(), rootCallId: exec.rootCallId, signal: exec.signal,
      parent: { token: exec.token, host: exec.host },
    })
    const child = attempt.exec
    let outcome = attempt
    if (attempt.kind === 'dispatch') {
      if (!isActiveFor(exec.agent) || child.definition !== runTool) throw new Error('fastsh_run is no longer available')
      scriptRuns.add(child)
      try { outcome = await pipeline.dispatch(child) }
      finally { scriptRuns.delete(child) }
    }
    const result = await pipeline.complete(child, outcome)
    inheritFastshStatus(exec, child)
    if (result.isError || typeof result.value !== 'string') {
      throw new Error(result.error?.message ?? result.content?.[0]?.text ?? 'fastsh_run failed')
    }
    return result.value
  }

  const toolDefs = [
    runTool,
    defineTool({
      name: 'fastsh_script',
      description: 'Run multiline Python 3 or Node in cwd. Node defaults to CommonJS. Static import or top-level await selects ES modules (Node 22.x from 22.15, or 23.5+). Pass source, stdin and arguments separately. Check the final status for exit N, error or timed out. Success omits exit 0. A missing status is unknown. Verify test output and assertions separately. Transport errors throw.',
      parameters: {
        language: { type: 'string', required: true, enum: ['python', 'node'] },
        code: { type: 'string', required: true, description: 'Raw source with real line breaks' },
        stdin: { type: 'string', description: 'UTF-8 input, empty by default' },
        args: { type: 'array', items: { type: 'string' }, description: 'sys.argv[1:] or process.argv.slice(2)' },
        ...commandOptions,
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
      async execute(input, exec) {
        exec.signal?.throwIfAborted?.()
        if (!isActiveFor(exec.agent) || lookup('fastsh_run', exec.agent, exec.toolStep) !== runTool) {
          throw new Error('fastsh_script requires an active fastsh_run binding')
        }
        return runScript(input, config.rootDir, command => scriptCommand(command, exec))
      },
    }),
    defineTool({
      name: 'fastsh_batch',
      description: 'Pass cmds for parallel commands or jobs for dependencies. Job failures return text even if all fail. Check each exit N or timeout. The final failed count includes skipped jobs. Transport errors throw.',
      parameters: {
        cmds: { type: 'array', items: { type: 'string' }, description: 'Shorthand command list sharing top-level cwd/timeout_ms' },
        jobs: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              cmd: { type: 'string', required: true },
              id: { type: 'string' },
              cwd: { type: 'string' },
              timeout_ms: { type: 'integer' },
              after: { type: 'array', items: { type: 'string' }, description: 'Wait for all listed job IDs to succeed (exit 0)' },
              after_any: { type: 'array', items: { type: 'string' }, description: 'Wait for all listed job IDs to finish regardless of outcome' },
            },
          },
          description: 'Detailed jobs with optional per-job cwd and DAG dependencies ($OUT_<id>)',
        },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer', description: 'Default deadline per job in ms' },
        max_concurrency: { type: 'integer', description: 'Default CPU count, up to 32' },
        max_output_bytes: { type: 'integer', description: 'Total batch response bytes (default automatic, 0 disables)' },
        compact: { type: 'boolean', description: 'Fold repetitive logs (default false)' },
        fail_fast: { type: 'boolean', description: 'Skip pending jobs on failure except after_any cleanup (default false)' },
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text: String(text ?? '') }] },
      execute: (input, exec) => invoke('run_batch', input, exec),
    }),
    defineTool({
      name: 'fastsh_session',
      description: 'Manage interactive or background fastsh sessions owned by this agent. Check the returned text for running, exited N or error (e.g. unknown session). Transport errors throw.',
      parameters: {
        action: { type: 'string', required: true, enum: ['start', 'read', 'write', 'kill'] },
        id: { type: 'string', description: 'Exact session ID returned by this agent’s start (required for read/write/kill)' },
        cmd: { type: 'string', description: 'Command to launch (required for start)' },
        cwd: { type: 'string' },
        input: { type: 'string', description: 'Stdin text to write (required for write)' },
        wait_ms: { type: 'integer', description: 'Wait for output in ms (max 170000)' },
        wait_for: { type: 'string', description: 'Regex, port:<N> or @exit on start/read/write' },
        timeout_ms: { type: 'integer', description: 'wait_for deadline in ms (default 10000, max 170000)' },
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
