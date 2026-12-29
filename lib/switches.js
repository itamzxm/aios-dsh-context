function unwrap(value, depth = 0) {
  if (depth > 4) return value
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? unwrap(value.get(), depth + 1)
    : value
}

export function deepPlain(value, depth = 0) {
  if (depth > 8) return value
  const plain = unwrap(value)
  if (Array.isArray(plain)) return plain.map(item => deepPlain(item, depth + 1))
  if (plain !== null && typeof plain === 'object') {
    return Object.fromEntries(Object.entries(plain).map(([key, child]) => [key, deepPlain(child, depth + 1)]))
  }
  return plain
}

export function readPath(config, path, fallback) {
  let node = config
  for (const key of path) {
    const plain = unwrap(node)
    if (plain === null || plain === undefined || typeof plain !== 'object') return fallback
    node = plain[key]
  }
  const value = unwrap(node)
  return value === undefined ? fallback : value
}

export function readPlain(config, path, fallback) {
  const value = readPath(config, path, undefined)
  return value === undefined ? fallback : deepPlain(value)
}

// The same definitions drive live readers, profile fields and the two settings surfaces.
function live(id, order, fallback = true) {
  return { id, path: [id], kind: 'boolean', group: 'context', scope: 'live', fallback, order }
}

function restart(id, field, order, fallback) {
  return { id, path: ['fastsh', field], kind: 'boolean', group: 'exec', scope: 'restart', fallback, order }
}

export const SWITCH_SPEC = Object.freeze([
  restart('fastsh', 'enabled', 10, true),
  { ...restart('fastsh.replacePwsh', 'replacePwsh', 11, true), dependsOn: 'fastsh' },
  live('readDedup', 20),
  live('epochDrain', 21),
  live('pathGroups', 22),
  { ...live('previewBudget', 23, 24576), kind: 'number', min: 4096, max: 262144, step: 1024, unit: 'B' },
  live('meter', 24),
  live('selfManagedContext', 25),
  live('receiptHints', 26),
])

export function switchFields(z, group) {
  return Object.fromEntries(SWITCH_SPEC.filter(spec => spec.group === group).map(spec =>
    [spec.path.at(-1), z[spec.kind]().default(spec.fallback).volatile()]))
}

export const SWITCH_BY_ID = new Map(SWITCH_SPEC.map(spec => [spec.id, spec]))

/** Clamp/coerce a numeric switch to its declared range. */
export function normalizeSwitch(id, value) {
  const spec = SWITCH_BY_ID.get(id)
  if (!spec) return undefined
  if (spec.kind === 'boolean') {
    if (typeof value === 'boolean') return value
    return value === 'true' ? true : value === 'false' ? false : undefined
  }
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined
  const number = Number(value)
  if (!Number.isFinite(number)) return undefined
  const step = spec.step ?? 1
  const snapped = Math.round(number / step) * step
  return Math.min(spec.max ?? snapped, Math.max(spec.min ?? snapped, snapped))
}

export function profileValue(config, spec) {
  const raw = readPath(config, spec.path, spec.fallback)
  if (spec.id === 'meter' && raw && typeof raw === 'object') return readPath(raw, ['enabled'], spec.fallback) === true
  if (spec.kind === 'boolean') return typeof raw === 'boolean' ? raw : spec.fallback
  const number = Number(raw)
  return Number.isFinite(number) ? number : spec.fallback
}

export function snapshotSwitches(config) {
  return Object.fromEntries(SWITCH_SPEC.map(spec => [spec.id, profileValue(config, spec)]))
}

export function createSwitches(config, overrides) {
  function get(id) {
    const spec = SWITCH_BY_ID.get(id)
    if (!spec) return
    const override = typeof overrides === 'function' ? overrides()[id] : undefined
    if (override !== undefined) return override
    const value = profileValue(config, spec)
    return spec.kind === 'number' ? Math.min(spec.max, Math.max(spec.min, value)) : value
  }
  const methods = { fastsh: 'fastshEnabled', 'fastsh.replacePwsh': 'replacePwsh' }
  const readers = SWITCH_SPEC.map(({ id }) => [methods[id] ?? id, () => get(id)])
  return {
    get,
    all: () => Object.fromEntries(SWITCH_SPEC.map(({ id }) => [id, get(id)])),
    ...Object.fromEntries(readers),
  }
}
