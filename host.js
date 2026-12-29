import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Cordis in DSH 0.4.0-rc.1 exposes only the numeric state.
export const isFiberReady = fiber => fiber?.isReady ?? fiber?.state === 2

function resolveHostRequire() {
  const candidates = [
    join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  ]
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(
      join(process.env.DSH_INSTALL_DIR, 'package.json'),
      join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      join(process.env.DSH_INSTALL_DIR, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    )
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const req = createRequire(candidate)
      req.resolve('@deepseek-ai/dsh-llm')
      return { req, error: undefined }
    } catch { /* Try next candidate. */ }
  }
  try {
    const resolved = import.meta.resolve('@deepseek-ai/dsh-llm')
    return { req: createRequire(resolved), error: undefined }
  } catch { /* Fall back to process.cwd() / profile anchors. */ }
  const fallbackAnchors = [
    join(process.cwd(), 'package.json'),
  ]
  if (process.env.DSH_HOME) {
    fallbackAnchors.push(join(process.env.DSH_HOME, 'profiles', 'desktop', 'package.json'))
  }
  for (const anchor of fallbackAnchors) {
    try {
      const req = createRequire(anchor)
      const resolved = req.resolve('@deepseek-ai/dsh-llm')
      return { req: createRequire(resolved), error: undefined }
    } catch { /* Try next fallback anchor. */ }
  }
  return {
    req: undefined,
    error: 'Unable to locate @deepseek-ai/dsh-llm from Electron app.asar, DSH_INSTALL_DIR, module graph, or cwd.',
  }
}

const { req: host, error: hostResolutionError } = resolveHostRequire()
const esmSuffix = { zod: '.js', '@deepseek-ai/schemastery': '.mjs' }

export function officialUrl(name) {
  if (!host) {
    throw new Error(`Cannot resolve host module "${name}": ${hostResolutionError}`)
  }
  const resolved = host.resolve(name)
  if (Object.hasOwn(esmSuffix, name) && resolved.endsWith('.cjs')) {
    // Resolve the ESM branch that the stock Agent Loop imports, rather than require's CJS entry.
    const esm = resolved.slice(0, -4) + esmSuffix[name]
    if (existsSync(esm)) return pathToFileURL(esm).href
  }
  return pathToFileURL(resolved).href
}
export const official = name => import(officialUrl(name))
export { hostResolutionError }
