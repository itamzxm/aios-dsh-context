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

function meterPercent(id, order, fallback) {
  return { ...live(id, order, fallback), dependsOn: 'meter', kind: 'number', min: 1, max: 100, step: 1, unit: '%' }
}

export const SWITCH_SPEC = Object.freeze([
  restart('fastsh', 'enabled', 10, true),
  { ...restart('fastsh.replacePwsh', 'replacePwsh', 11, true), dependsOn: 'fastsh' },
  live('readDedup', 20),
  live('epochDrain', 21),
  live('pathGroups', 22),
  { ...live('previewBudget', 23, 24576), kind: 'number', min: 4096, max: 262144, step: 1024, unit: 'B' },
  live('meter', 24),
  meterPercent('meterStartPercent', 25, 40),
  meterPercent('meterGrowthPercent', 26, 20),
  meterPercent('meterDeepPercent', 27, 80),
  { ...live('meterOnPhase', 28), dependsOn: 'meter' },
  live('selfManagedContext', 29),
  live('receiptHints', 30),
])

export function switchFields(z, group) {
  return Object.fromEntries(SWITCH_SPEC.filter(spec => spec.group === group).map(spec =>
    [spec.path.at(-1), z[spec.kind]().default(spec.fallback).volatile()]))
}

export const SWITCH_BY_ID = new Map(SWITCH_SPEC.map(spec => [spec.id, spec]))
const meterFields = SWITCH_SPEC.filter(spec => spec.dependsOn === 'meter')
export const meterBounds = ['meterStartPercent', 'meterDeepPercent']

/** Reminder settings must match the submitted value. Retain existing normalization for legacy fields. */
export function normalizeSwitch(id, value) {
  const spec = SWITCH_BY_ID.get(id)
  if (!spec) return undefined
  if (spec.dependsOn === 'meter') {
    if (spec.kind === 'boolean') return typeof value === 'boolean' ? value : undefined
    return Number.isInteger(value) && value >= spec.min && value <= spec.max ? value : undefined
  }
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
  if (spec.dependsOn === 'meter') return normalizeSwitch(spec.id, raw)
  if (spec.id === 'meter' && raw && typeof raw === 'object') return readPath(raw, ['enabled'], spec.fallback) === true
  if (spec.kind === 'boolean') return typeof raw === 'boolean' ? raw : spec.fallback
  const number = Number(raw)
  return Number.isFinite(number) ? number : spec.fallback
}

export function orderedMeter(values) {
  return values.meterStartPercent < values.meterDeepPercent
}

// Resolve the pair together, including volatile profile changes beneath a local override.
export function meterSettings(config, overrides = {}) {
  const values = {}, profile = {}
  const invalid = new Set()
  for (const field of meterFields) {
    const { id, fallback } = field
    const base = profileValue(config, field)
    profile[id] = base ?? fallback
    const value = Object.hasOwn(overrides, id) ? normalizeSwitch(id, overrides[id]) : base
    if (value === undefined) invalid.add(id)
    values[id] = value ?? profile[id]
  }
  if (!orderedMeter(values)) {
    const useProfile = orderedMeter(profile)
    for (const id of meterBounds) {
      if (!useProfile || Object.hasOwn(overrides, id)) invalid.add(id)
      values[id] = useProfile ? profile[id] : SWITCH_BY_ID.get(id).fallback
    }
  }
  return { values, invalidSettings: [...invalid] }
}

export function snapshotSwitches(config) {
  const { values } = meterSettings(config)
  return Object.fromEntries(SWITCH_SPEC.map(spec => [spec.id, values[spec.id] ?? profileValue(config, spec)]))
}

export function createSwitches(config, overrides) {
  const meterRules = () => meterSettings(config, overrides?.()).values
  function get(id) {
    const spec = SWITCH_BY_ID.get(id)
    if (!spec) return
    if (spec.dependsOn === 'meter') return meterRules()[id]
    const override = overrides?.()?.[id]
    if (override !== undefined) return override
    const value = profileValue(config, spec)
    return spec.kind === 'number' ? Math.min(spec.max, Math.max(spec.min, value)) : value
  }
  const methods = { fastsh: 'fastshEnabled', 'fastsh.replacePwsh': 'replacePwsh' }
  const readers = SWITCH_SPEC.map(({ id }) => [methods[id] ?? id, () => get(id)])
  return {
    get,
    meterRules,
    all() {
      const values = meterRules()
      return Object.fromEntries(SWITCH_SPEC.map(({ id }) => [id, values[id] ?? get(id)]))
    },
    ...Object.fromEntries(readers),
  }
}
