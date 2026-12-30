import { execFile } from 'node:child_process'
import { FASTSH_RELEASE_SHA256, FASTSH_RELEASE_URL } from './fastsh-bridge.js'
import { meterBounds, meterSettings, normalizeSwitch, orderedMeter, profileValue, SWITCH_BY_ID, SWITCH_SPEC } from './switches.js'
import { readOverrides, overridePath, writeOverrides } from './override-store.js'

export const SETTINGS_ROUTE = '/dsh-aios-context'
export const SETTINGS_NS = 'aios-context-policy'

const VERSION_TIMEOUT_MS = 4000
let versionCache = { path: undefined, version: undefined, at: 0 }

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => {
      body += chunk
      if (body.length > limit) {
        reject(new Error('body-too-large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!body.trim()) return resolve({})
      try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

function rejectionOf(ctx, req) {
  try {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (!connection) return undefined
    const rejection = connection.requestRejection?.(req)
    return typeof rejection === 'number' ? rejection : undefined
  } catch {
    return undefined
  }
}

/** Ask the resolved fastsh binary for its version, cached per path. */
function probeVersion(binaryPath) {
  if (!binaryPath) return Promise.resolve(undefined)
  const now = Date.now()
  if (versionCache.path === binaryPath && versionCache.at && now - versionCache.at < 60_000) {
    return Promise.resolve(versionCache.version)
  }
  return new Promise(resolve => {
    const child = execFile(binaryPath, ['--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      const text = typeof stdout === 'string' ? stdout.trim().split(/\r?\n/)[0] : ''
      const version = !error && text ? text : undefined
      versionCache = { path: binaryPath, version, at: Date.now() }
      resolve(version)
    })
    child.on?.('error', () => resolve(undefined))
  })
}

/** Never launch a binary merely because a pending setting names one. */
async function fastshReport(mount) {
  const binaryPath = mount.active ? mount.binaryPath : undefined
  const version = await probeVersion(binaryPath)
  return {
    binaryPath: binaryPath ?? null,
    version: version ?? null,
    releaseUrl: FASTSH_RELEASE_URL,
    releaseSha256: FASTSH_RELEASE_SHA256,
    searched: mount.reason !== 'binary-not-found' ? undefined : [
      '<package>/bin/fastsh-windows-x86_64.exe or fastsh.exe',
      '%LOCALAPPDATA%\\fastsh\\fastsh.exe',
      '%LOCALAPPDATA%\\Programs\\fastsh\\fastsh.exe',
      '%USERPROFILE%\\.local\\bin\\fastsh.exe',
      '%USERPROFILE%\\.cargo\\bin\\fastsh.exe',
      'every directory on PATH',
      "FASTSH_BIN, then fastsh.binaryPath in this entry's config",
    ],
  }
}

const spec = SWITCH_SPEC.map(({ path, ...item }) => item)

// Serialize the whole read/modify/publish transaction, including remounts in this process.
const saves = new Map()
async function serialize(key, save) {
  const pending = saves.get(key) ?? Promise.resolve()
  const next = pending.then(save, save)
  saves.set(key, next)
  try { return await next }
  finally { if (saves.get(key) === next) saves.delete(key) }
}

const failure = (code, message) => ({ ok: false, code, message })

export function registerSettingsPage(ctx, { switches, runtime, config, configSchema = false,
  overrides, reloadOverrides, path = overridePath(ctx) } = {}) {
  const settings = ctx.get('settings')
  const profileAvailable = () => configSchema === true && settings?.writable !== false && typeof settings?.update === 'function'
  function descriptor() {
    try {
      return settings?.describe?.({ redactSecrets: true })?.find(row => row.ns === SETTINGS_NS)
    } catch {
      return undefined
    }
  }

  async function buildState() {
    const row = descriptor()
    const facts = runtime?.() ?? {}
    const mount = facts.fastsh ?? {}
    const report = await fastshReport(mount)
    const profileWritable = Boolean(profileAvailable() && row)
    return {
      ok: true,
      ns: SETTINGS_NS,
      version: facts.version,
      activeBuild: facts.activeBuild,
      configAvailable: configSchema === true,
      profileWritable,
      overridden: Object.keys(overrides?.() ?? {}),
      invalidSettings: meterSettings(config, overrides?.()).invalidSettings,
      writable: Boolean(path || profileWritable),
      revision: Number.isSafeInteger(row?.revision) ? row.revision : null,
      spec,
      values: switches.all(),
      runtime: {
        policyActive: true,
        agentLoopUnavailableReason: facts.agentLoopUnavailableReason ?? null,
        capabilities: facts.capabilities ?? null,
        lastCleanup: facts.lastCleanup ?? null,
        fastsh: {
          ...report,
          mounted: mount.active === true,
          reason: mount.reason ?? null,
          replacePwsh: mount.replacePwsh ?? null,
        },
        receiptHints: {
          tool: facts.receiptHints?.tool ?? null,
          registered: facts.receiptHints?.registered === true,
          enabled: facts.receiptHints?.enabled === true,
        },
        selfManagedContext: {
          tool: facts.selfTrim?.tool ?? null,
          registered: facts.selfTrim?.registered === true,
          enabled: facts.selfTrim?.enabled === true,
          calls: facts.selfTrim?.stats?.calls ?? 0,
          trimmed: facts.selfTrim?.stats?.trimmed ?? 0,
          skipped: facts.selfTrim?.stats?.skipped ?? 0,
        },
      },
    }
  }

  async function save(patch) {
    const values = {}
    const nested = {}
    let restartRequired = false
    for (const [id, raw] of Object.entries(patch)) {
      const field = SWITCH_BY_ID.get(id)
      if (!field) return failure('unknown_switch', 'Unknown switch "' + id + '"')
      const value = normalizeSwitch(id, raw)
      if (value === undefined) return failure('invalid_value', 'Invalid value for switch "' + id + '"')
      if (field.scope === 'restart' && switches.get(id) !== value) restartRequired = true
      let node = nested
      for (const key of field.path.slice(0, -1)) node = node[key] ??= {}
      node[field.path.at(-1)] = value
      values[id] = value
    }
    let current
    try {
      current = path ? await readOverrides(path, true) : overrides?.() ?? {}
    } catch (error) {
      return failure('store_failed', String(error?.message || error))
    }
    if (meterBounds.some(id => Object.hasOwn(values, id))) {
      const active = meterSettings(config, current)
      if (!orderedMeter({ ...active.values, ...values })) {
        return failure('invalid_value', 'meterStartPercent must be less than meterDeepPercent.')
      }
      // A local override can hide an incompatible profile endpoint. Preserve the
      // displayed companion if saving only one endpoint would break either layer.
      const other = meterBounds.find(id => !Object.hasOwn(values, id))
      if (other) {
        const base = profileValue(config, SWITCH_BY_ID.get(other))
        if (active.invalidSettings.includes(other) || !orderedMeter({ ...values, [other]: base })) {
          nested[other] = values[other] = active.values[other]
        }
      }
    }
    const ids = Object.keys(values)
    let profileError
    const row = profileAvailable() && descriptor()
    if (row) {
      try {
        await settings.update(SETTINGS_NS, nested, row.revision)
      } catch (error) {
        if (error?.code === 'SETTINGS_CONFLICT') return failure(error.code, error.message)
        profileError = String(error?.message || error)
      }
    } else if (profileAvailable()) {
      profileError = 'This plugin entry is not configurable on this host.'
    }
    const written = row && profileError === undefined
    if (!written && !path) {
      return profileError ? failure('settings_rejected', profileError)
        : failure('no_home', 'Cannot locate the harness home for the switch store.')
    }
    const patchOverrides = {}
    if (!written) {
      for (const id of ids) {
        if (profileValue(config, SWITCH_BY_ID.get(id)) !== values[id]) patchOverrides[id] = values[id]
      }
    }
    if (path) {
      try {
        if (!written || ids.some(id => Object.hasOwn(current, id))) {
          await writeOverrides(path, patchOverrides, current, ids)
        }
        await reloadOverrides?.()
      } catch (error) {
        return failure('store_failed', String(error?.message || error))
      }
    }
    const state = await buildState()
    if (ids.some(id => state.values[id] !== values[id])) {
      return failure('settings_mismatch', 'The active settings do not match the submitted values.')
    }
    return { ...state, savedTo: written ? 'profile' : 'plugin', profileError, restartRequired }
  }

  const handler = async (req, res) => {
    const rejection = rejectionOf(ctx, req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end()
      return
    }
    const url = new URL(String(req.url), 'http://localhost')
    const pathname = url.pathname.startsWith(SETTINGS_ROUTE)
      ? url.pathname.slice(SETTINGS_ROUTE.length) || '/'
      : url.pathname
    const method = req.method || 'GET'
    try {
      if (pathname === '/state' && method === 'GET') {
        sendJson(res, 200, await buildState())
        return
      }
      if (pathname === '/switches' && method === 'POST') {
        const { patch } = await readJsonBody(req) ?? {}
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return sendJson(res, 400, failure('bad_request', 'patch must be an object'))
        }
        const result = await serialize(path ?? ctx, () => save(patch))
        const invalid = ['unknown_switch', 'invalid_value'].includes(result.code)
        return sendJson(res, result.ok ? 200 : invalid ? 400 : result.code === 'SETTINGS_CONFLICT' ? 409 : 500, result)
      }
      sendJson(res, 404, failure('not-found', 'Unknown route.'))
    } catch (error) {
      if (error instanceof SyntaxError) return sendJson(res, 400, failure('bad_request', 'Invalid JSON.'))
      ctx.logger?.error?.(error)
      sendJson(res, 500, failure('internal_error', String(error?.message || error)))
    }
  }

  const offRoute = ctx.webServer.register({ kind: 'prefix', path: SETTINGS_ROUTE, handler })
  ctx.logger?.info?.(JSON.stringify({
    event: 'aios-context/settings-page-mounted', route: SETTINGS_ROUTE, profileWritable: profileAvailable(), store: path,
  }))
  return offRoute
}
