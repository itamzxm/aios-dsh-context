import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageVersion } from './package-version.js'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DEFAULT_CALL_TIMEOUT_MS = 120_000
const MAX_CONSECUTIVE_CRASHES = 3
const BACKOFF_BASE_MS = 250
const BACKOFF_MAX_MS = 4_000

export const FASTSH_RELEASE_URL = 'https://github.com/QwinkleTee/fastsh/releases/download/v2.0.3/fastsh-windows-x86_64.exe'
export const FASTSH_RELEASE_SHA256 = '3623fb92307a8c8a8ccd74666a30551531201717bc58008f7e88824d9c90a809'

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Resolve fastsh binary from explicit config, env, bundled bin/, user install dirs, or PATH. */
export function resolveFastshBinary(config = {}, env = process.env, platform = process.platform) {
  const candidates = []
  if (typeof config?.binaryPath === 'string' && config.binaryPath.trim()) {
    candidates.push(config.binaryPath.trim())
  }
  if (typeof env?.FASTSH_BIN === 'string' && env.FASTSH_BIN.trim()) {
    candidates.push(env.FASTSH_BIN.trim())
  }
  const names = platform === 'win32'
    ? ['fastsh-windows-x86_64.exe', 'fastsh.exe']
    : ['fastsh']
  for (const name of names) {
    candidates.push(join(PACKAGE_ROOT, 'bin', name))
  }
  if (platform === 'win32') {
    if (env?.LOCALAPPDATA) {
      candidates.push(join(env.LOCALAPPDATA, 'fastsh', 'fastsh.exe'))
      candidates.push(join(env.LOCALAPPDATA, 'Programs', 'fastsh', 'fastsh.exe'))
    }
    if (env?.USERPROFILE) {
      candidates.push(join(env.USERPROFILE, '.local', 'bin', 'fastsh.exe'))
      candidates.push(join(env.USERPROFILE, '.cargo', 'bin', 'fastsh.exe'))
    }
  } else if (env?.HOME) {
    candidates.push(join(env.HOME, '.local', 'bin', 'fastsh'))
    candidates.push(join(env.HOME, '.cargo', 'bin', 'fastsh'))
  }
  const pathEnv = env?.PATH || env?.Path || ''
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(join(dir, name))
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch { /* ignore inaccessible path */ }
  }
  return undefined
}

/**
 * Persistent stdio JSON-RPC 2.0 MCP client for a single fastsh worker process.
 * Spawns `fastsh mcp [--root <dir>]` once and reuses it across all tool calls.
 *
 * Crash accounting is deliberately NOT reset by a successful handshake: a worker that
 * initializes fine but dies on every tools/call would otherwise reset the counter forever
 * and never fail open. The counter is cleared only by a completed tools/call round-trip,
 * which is the only proof of steady state. Re-spawns are spaced by capped exponential
 * backoff so a broken binary cannot turn into a hot restart loop.
 */
export function createFastshClient({
  binaryPath,
  argsPrefix = ['mcp'],
  rootDir,
  env = {},
  logger,
  spawnImpl = spawn,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  maxConsecutiveCrashes = MAX_CONSECUTIVE_CRASHES,
  backoffBaseMs = BACKOFF_BASE_MS,
  backoffMaxMs = BACKOFF_MAX_MS,
  sleepImpl = defaultSleep,
} = {}) {
  let child = null
  let readyPromise = null
  let nextId = 1
  let buffer = ''
  let disposed = false
  let consecutiveCrashes = 0
  let totalCrashes = 0
  let spawnCount = 0
  let lastCrashAt = 0
  let lastCrashReason = ''
  let lastCrashKind = ''
  let nextStartNotBefore = 0
  const maxCrashes = Number.isFinite(maxConsecutiveCrashes) && maxConsecutiveCrashes > 0
    ? maxConsecutiveCrashes
    : MAX_CONSECUTIVE_CRASHES
  const pending = new Map()

  function backoffDelay() {
    if (consecutiveCrashes <= 0) return 0
    const exponent = Math.min(consecutiveCrashes - 1, 10)
    return Math.min(backoffBaseMs * 2 ** exponent, backoffMaxMs)
  }

  function failAllPending(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  /** Count one worker death at most once per process instance, and arm the next-start backoff. */
  function noteCrash(proc, reason, kind = 'exit') {
    if (proc && proc.__aiosCrashCounted) return false
    if (proc) proc.__aiosCrashCounted = true
    consecutiveCrashes++
    totalCrashes++
    lastCrashAt = Date.now()
    lastCrashReason = reason
    lastCrashKind = kind
    nextStartNotBefore = Date.now() + backoffDelay()
    logger?.warn?.(JSON.stringify({
      event: 'aios-context/fastsh-crash',
      kind,
      consecutiveCrashes,
      totalCrashes,
      maxConsecutiveCrashes: maxCrashes,
      backoffMs: backoffDelay(),
      reason,
    }))
    return true
  }

  /** Tear down one worker we know is dead or unresponsive; the caller surfaces the error. */
  function abortWorker(reason, kind = 'exit') {
    const proc = child
    // No live worker means the exit/error handler already retired and counted it; counting
    // again here would charge one death twice.
    if (!proc) return
    child = null
    readyPromise = null
    noteCrash(proc, reason, kind)
    try { proc?.kill?.() } catch { /* ignore */ }
    failAllPending(new Error(reason))
  }

  function handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    if (msg.id === undefined || msg.id === null) return
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error) {
      const detail = msg.error.message || JSON.stringify(msg.error)
      entry.reject(new Error(`fastsh RPC error (${msg.error.code ?? 'unknown'}): ${detail}`))
    } else {
      entry.resolve(msg.result)
    }
  }

  function sendRaw(payload) {
    if (!child?.stdin?.writable) throw new Error('fastsh worker stdin is not writable')
    child.stdin.write(JSON.stringify(payload) + '\n')
  }

  function sendRequest(method, params, { signal, timeoutMs = callTimeoutMs, cancelScript = false } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
    const id = nextId++
    const worker = child
    return new Promise((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
      const onAbort = signal ? () => {
        if (!pending.has(id)) return
        pending.delete(id)
        clearTimeout(timer)
        if (cancelScript && method === 'tools/call' && params.name === 'run' && child === worker) {
          // MCP cancellation applies only to this request, never the shared worker.
          try { sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) }
          catch { /* The worker may already be gone. Keep the caller's abort reason. */ }
        }
        reject(signal.reason ?? new Error('fastsh request aborted'))
      } : undefined
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        cleanupAbort()
        const error = new Error(`fastsh request "${method}" timed out after ${timeoutMs}ms`)
        error.fastshTimeout = true
        error.fastshMethod = method
        reject(error)
      }, timeoutMs)
      pending.set(id, {
        timer,
        resolve: val => { cleanupAbort(); resolve(val) },
        reject: err => { cleanupAbort(); reject(err) },
      })
      try {
        sendRaw({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        cleanupAbort()
        reject(error)
      }
    })
  }

  function ensureStarted() {
    if (disposed) return Promise.reject(new Error('fastsh client has been disposed'))
    if (consecutiveCrashes >= maxCrashes) {
      return Promise.reject(new Error(`fastsh worker exceeded ${maxCrashes} consecutive crashes`))
    }
    if (readyPromise) return readyPromise
    readyPromise = (async () => {
      const waitMs = nextStartNotBefore - Date.now()
      if (waitMs > 0) await sleepImpl(waitMs)
      if (disposed) throw new Error('fastsh client has been disposed')
      if (consecutiveCrashes >= maxCrashes) {
        throw new Error(`fastsh worker exceeded ${maxCrashes} consecutive crashes`)
      }
      const spawnArgs = [...argsPrefix, ...(rootDir ? ['--root', rootDir] : [])]
      const proc = spawnImpl(binaryPath, spawnArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, FASTSH_NO_METRICS: '1', ...env },
      })
      spawnCount++
      child = proc
      buffer = ''
      proc.stdin.on('error', error => {
        if (child === proc) abortWorker('fastsh stdin error: ' + error.message, 'pipe')
      })
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', chunk => {
        if (child !== proc) return
        buffer += chunk
        let idx
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          handleLine(line)
        }
      })
      let stderrTail = ''
      proc.stderr?.setEncoding?.('utf8')
      proc.stderr?.on?.('data', chunk => {
        stderrTail = (stderrTail + chunk).slice(-1024)
      })
      proc.on('error', error => {
        if (child !== proc) return
        child = null
        readyPromise = null
        if (!disposed) noteCrash(proc, `spawn error: ${error.message}`)
        failAllPending(new Error(`fastsh spawn error: ${error.message}`))
      })
      proc.on('exit', (code, signal) => {
        // An earlier worker may exit after a timeout has already replaced it.
        if (child !== proc) return
        child = null
        readyPromise = null
        const reason = `fastsh worker exited (code=${code}, signal=${signal})${stderrTail ? ': ' + stderrTail.trim() : ''}`
        if (!disposed) noteCrash(proc, reason)
        if (!disposed) logger?.warn?.(JSON.stringify({ event: 'aios-context/fastsh-exit', code, signal }))
        failAllPending(new Error(reason))
      })
      try {
        await sendRequest('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'aios-dsh-context', version: packageVersion ?? 'unknown' },
        }, { timeoutMs: 15_000 })
        sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' })
      } catch (error) {
        // Handshake failed: the worker is unusable, so retire it instead of leaving an orphan
        // on the pipe. A successful initialize is NOT evidence of steady state and must not
        // reset the crash counter; only a completed tools/call does that.
        abortWorker(`fastsh initialize failed: ${error.message}`)
        throw error
      }
    })().catch(error => {
      readyPromise = null
      throw error
    })
    return readyPromise
  }

  async function callTool(name, args = {}, options = {}) {
    await ensureStarted()
    const cleanArgs = {}
    for (const [k, v] of Object.entries(args ?? {})) {
      if (v !== undefined) cleanArgs[k] = v
    }
    let result
    try {
      result = await sendRequest('tools/call', { name, arguments: cleanArgs }, options)
    } catch (error) {
      if (error?.fastshTimeout && error.fastshMethod === 'tools/call' && pending.size === 0) {
        // Peer requests own their deadlines. Retire only if the last one
        // times out too. A late response has no pending ID and is ignored.
        abortWorker(error.message, 'timeout')
      }
      throw error
    }
    // Only a full tools/call round-trip proves the worker is healthy again.
    consecutiveCrashes = 0
    nextStartNotBefore = 0
    const blocks = Array.isArray(result?.content) ? result.content : []
    const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
    return {
      text,
      isError: result?.isError === true,
      raw: result,
    }
  }

  function isHealthy() {
    return !disposed && Boolean(binaryPath) && consecutiveCrashes < maxCrashes
  }

  function getStats() {
    return {
      healthy: isHealthy(),
      running: Boolean(child),
      consecutiveCrashes,
      totalCrashes,
      maxConsecutiveCrashes: maxCrashes,
      spawnCount,
      lastCrashAt,
      lastCrashReason,
      lastCrashKind,
      backoffMs: backoffDelay(),
      nextStartInMs: Math.max(0, nextStartNotBefore - Date.now()),
    }
  }

  function dispose() {
    disposed = true
    const proc = child
    child = null
    readyPromise = null
    failAllPending(new Error('fastsh client disposed'))
    try { proc?.kill?.() } catch { /* ignore */ }
  }

  return { binaryPath, callTool, isHealthy, getStats, dispose }
}
