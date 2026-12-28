const officialCompaction = '@deepseek-ai/dsh-compaction-basic'
const aiosCompaction = 'aios-dsh-context/compaction'
const officialSearch = '@deepseek-ai/dsh-tool-fs-search'
const aiosSearch = 'aios-dsh-context/search-scope'

function isPackage(name, packageName) {
  return typeof name === 'string' && (name === packageName
    || name.startsWith(packageName + '/')
    || name.startsWith('file:') && name.includes('/node_modules/' + packageName + '/'))
}

function composePresetPlugins(rows) {
  return rows.map(row => {
    if (!row || typeof row !== 'object') return row
    if (isPackage(row.name, officialCompaction)) return { ...row, name: aiosCompaction }
    if (isPackage(row.name, officialSearch)) return { ...row, name: aiosSearch }
    if (row.group && Array.isArray(row.config)) {
      return { ...row, config: composePresetPlugins(row.config) }
    }
    return row
  })
}

export function apply(ctx) {
  let unpatch
  // The bundle makes the registry wait for this listener. The registry is published
  // before its consumers resume, including plugins that contribute presets in code.
  ctx.on('internal/service', (name, registry) => {
    if (name !== 'agentPresets') return
    unpatch?.()
    unpatch = undefined
    if (!registry) return
    const original = registry.register
    if (typeof original !== 'function') throw new Error('AIOS compaction requires the DSH preset registration API')
    const descriptor = Object.getOwnPropertyDescriptor(registry, 'register')
    function registerWithCompaction(definition) {
      const rows = definition?.plugins
      return original.call(this, Array.isArray(rows) ? { ...definition, plugins: composePresetPlugins(rows) } : definition)
    }
    registry.register = registerWithCompaction
    unpatch = () => {
      if (registry.register !== registerWithCompaction) return
      if (descriptor) Object.defineProperty(registry, 'register', descriptor)
      else delete registry.register
    }
  }, { global: true })
  ctx.effect(() => () => unpatch?.(), 'AIOS compaction preset registration')
  ctx.provide('aiosContextCompactionComposition', true)
}
