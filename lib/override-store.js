import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SWITCH_BY_ID, normalizeSwitch } from './switches.js'

export function storePath(home) {
  return join(home, 'storages', 'aios-dsh-context', 'switches.json')
}

export function overridePath(ctx) {
  const provided = ctx.get?.('dshHomePath')
  const home = (typeof provided === 'function' ? provided() : provided) || process.env.DSH_HOME
  return home ? storePath(home) : undefined
}

export async function readOverrides(path, strict = false) {
  try {
    const { values } = JSON.parse(await readFile(path, 'utf8'))
    const clean = {}
    for (const [id, value] of Object.entries(values ?? {})) {
      // Keep malformed reminder values visible for diagnosis and untouched on unrelated saves.
      if (SWITCH_BY_ID.get(id)?.dependsOn === 'meter') {
        clean[id] = value
        continue
      }
      const normalized = normalizeSwitch(id, value)
      if (normalized !== undefined) clean[id] = normalized
    }
    return clean
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error
    return {}
  }
}

export async function writeOverrides(path, patch, current = {}, touched = Object.keys(patch)) {
  const next = { ...current }
  for (const id of touched) {
    if (!SWITCH_BY_ID.has(id)) continue
    if (!Object.hasOwn(patch, id)) delete next[id]
    else {
      const value = normalizeSwitch(id, patch[id])
      if (value !== undefined) next[id] = value
    }
  }
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    const record = { version: 1, updatedAt: new Date().toISOString(), values: next }
    await writeFile(temp, JSON.stringify(record, null, 2), 'utf8')
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  return next
}
