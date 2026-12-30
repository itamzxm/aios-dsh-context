import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const source = process.env.CONTEXT_TEST_ROOT ? pathToFileURL(process.env.CONTEXT_TEST_ROOT + '/') : new URL('../', import.meta.url)
const { createSwitches } = await import(new URL('lib/switches.js', source))
const { readOverrides, storePath } = await import(new URL('lib/override-store.js', source))
const { registerSettingsPage, SETTINGS_NS } = await import(new URL('lib/settings-page.js', source))
delete process.env.DSH_HOME

async function setup(t, { home = true, settings, config = {} } = {}) {
  const dir = home && await mkdtemp(join(tmpdir(), 'context-'))
  if (dir) t.after(() => rm(dir, { recursive: true, force: true }))
  const path = dir && storePath(dir)
  let current = {}
  let handler
  const overrides = () => current
  const switches = createSwitches(config, overrides)
  registerSettingsPage({
    get: key => ({ settings, dshHomePath: () => dir })[key],
    webServer: { register(route) { handler = route.handler } },
  }, {
    config, configSchema: true, overrides, switches,
    reloadOverrides: async () => { current = await readOverrides(path) },
  })
  async function call(patch) {
    const req = Readable.from(patch ? [JSON.stringify({ patch })] : [])
    req.url = patch ? '/switches' : '/state'
    req.method = patch ? 'POST' : 'GET'
    let body
    const res = { setHeader() {}, end(result) { body = JSON.parse(result) } }
    await handler(req, res)
    return { status: res.statusCode, ...body }
  }
  return { path, call, switches, reload: async () => { current = await readOverrides(path, true) } }
}

const defaults = { meterStartPercent: 40, meterGrowthPercent: 20, meterDeepPercent: 80, meterOnPhase: true }

test('reminder controls reload from the plugin store and retain thresholds while disabled', async t => {
  const { call, switches, path } = await setup(t)
  const state = await call()
  assert.deepEqual(switches.meterRules(), defaults)
  const fields = state.spec.filter(item => item.dependsOn === 'meter')
  assert.equal(fields.length, 4)
  for (const field of fields) {
    assert.equal(field.scope, 'live')
    assert.equal(field.fallback, defaults[field.id])
    if (field.kind === 'number') assert.deepEqual([field.min, field.max, field.step], [1, 100, 1])
  }
  const rules = { meterStartPercent: 1, meterGrowthPercent: 100, meterDeepPercent: 100, meterOnPhase: false }
  const saved = await call({ meter: false, ...rules })
  assert.equal(saved.savedTo, 'plugin')
  assert.equal(saved.restartRequired, false)
  assert.deepEqual(switches.meterRules(), rules)
  assert.equal((await call({ meter: true })).values.meter, true)
  const stored = await readOverrides(path, true)
  assert.deepEqual(createSwitches({}, () => stored).meterRules(), rules)
})

test('invalid reminder patches reject the entire transaction before either writer runs', async t => {
  let writes = 0
  const settings = { describe: () => [{ ns: SETTINGS_NS, revision: 1 }], update() { writes++ } }
  const { call, path, switches } = await setup(t, { settings })
  for (const patch of [
    { meterStartPercent: 0 }, { meterStartPercent: 80 }, { meterDeepPercent: 40 },
    { meterStartPercent: 91, meterDeepPercent: 90 }, { meterGrowthPercent: 101 },
    { meterGrowthPercent: 1.5 }, { meterGrowthPercent: '5' }, { meterOnPhase: 0 },
  ]) {
    const response = await call({ meter: false, ...patch })
    assert.equal(response.status, 400)
    assert.equal(response.code, 'invalid_value')
  }
  assert.equal(writes, 0)
  assert.equal(switches.meter(), true)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('concurrent partial edits validate against the last completed save', async t => {
  const { call, switches } = await setup(t)
  const results = await Promise.all([call({ meterStartPercent: 70 }), call({ meterDeepPercent: 50 })])
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400])
  assert.ok(switches.meterStartPercent() < switches.meterDeepPercent())
})

test('a concurrent profile change cannot silently become a plugin override', async t => {
  const settings = {
    describe: () => [{ ns: SETTINGS_NS, revision: 1 }],
    update() { throw Object.assign(new Error('profile changed'), { code: 'SETTINGS_CONFLICT' }) },
  }
  const { call, path } = await setup(t, { settings })
  assert.equal((await call({ meterStartPercent: 18 })).status, 409)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('invalid stored settings are reported without rewriting the originals on unrelated edits', async t => {
  const config = { meterStartPercent: 35, meterDeepPercent: 75, meterGrowthPercent: 12 }
  const { call, switches, path, reload } = await setup(t, { config })
  const values = { meterStartPercent: 85, meterGrowthPercent: -1, meterOnPhase: false }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ version: 1, values }))
  await reload()
  assert.deepEqual(switches.meterRules(), { ...config, meterOnPhase: false })
  const state = await call({ readDedup: false })
  assert.deepEqual(state.invalidSettings.sort(), ['meterGrowthPercent', 'meterStartPercent'])
  assert.deepEqual(JSON.parse(await readFile(path)).values, { ...values, readDedup: false })
  const repaired = await call({ meterDeepPercent: 65, meterGrowthPercent: 12 })
  assert.deepEqual(repaired.invalidSettings, [])
  assert.deepEqual(await readOverrides(path), { meterDeepPercent: 65, meterOnPhase: false, readDedup: false })
})

test('partial profile writes preserve the visible counterpart across store migration', async t => {
  const config = {}
  const settings = {
    writable: false, describe: () => [{ ns: SETTINGS_NS, revision: 4 }],
    update(ns, patch, revision) {
      assert.equal(revision, 4)
      Object.assign(config, patch)
    },
  }
  const { call, path } = await setup(t, { settings, config })
  assert.equal((await call({ meterDeepPercent: 95 })).savedTo, 'plugin')
  settings.writable = true
  const state = await call({ meterStartPercent: 85 })
  assert.equal(state.savedTo, 'profile')
  assert.deepEqual(config, { meterStartPercent: 85, meterDeepPercent: 95 })
  assert.deepEqual(await readOverrides(path), {})
  assert.deepEqual(createSwitches(config).all(), state.values)
})

test('DSH volatile reminder settings are read back by the existing live switches', {
  skip: !process.env.DSH_INSTALL_DIR,
}, async t => {
  const { Config } = await import(new URL('policy.js', source))
  const { official } = await import(new URL('host.js', source))
  const { updateVolatile } = await official('@deepseek-ai/cosmokit')
  const config = Config({})
  const settings = {
    describe: () => [{ ns: SETTINGS_NS, revision: 1 }],
    update(ns, patch) {
      const candidate = Config(patch)
      for (const key of Object.keys(patch)) updateVolatile(config[key], candidate[key])
    },
  }
  const { call, switches } = await setup(t, { home: false, config, settings })
  const rules = { meterStartPercent: 20, meterGrowthPercent: 10, meterDeepPercent: 70, meterOnPhase: false }
  const result = await call(rules)
  assert.equal(result.savedTo, 'profile')
  assert.equal(result.restartRequired, false)
  assert.deepEqual(switches.meterRules(), rules)
  updateVolatile(config.meterStartPercent, Config({ meterStartPercent: 75 }).meterStartPercent)
  assert.deepEqual(switches.meterRules(), { ...rules, meterStartPercent: 40, meterDeepPercent: 80 })
  assert.deepEqual((await call()).invalidSettings, ['meterStartPercent', 'meterDeepPercent'])
})

test('simultaneous saves keep both edits live and on disk', async t => {
  const { call, switches, path } = await setup(t)
  const saved = await Promise.all([call({ readDedup: false }), call({ meter: false })])
  const disk = JSON.parse(await readFile(path, 'utf8')).values
  assert.deepEqual({ status: saved.map(r => r.status), disk, live: [switches.readDedup(), switches.meter()] },
    { status: [200, 200], disk: { readDedup: false, meter: false }, live: [false, false] })
})

test('state is read-only without either a store or profile writer', async t => {
  const { call } = await setup(t, { home: false })
  assert.equal((await call()).writable, false)
  assert.equal((await call({ meter: true })).ok, false)
})

test('plugin-only saves report their destination and fastsh requires restart', async t => {
  const { call } = await setup(t)
  const initial = await call()
  assert.equal(initial.values.fastsh, true)
  assert.equal(initial.values['fastsh.replacePwsh'], true)
  assert.equal(initial.runtime.fastsh.binaryPath, null)
  assert.equal(initial.runtime.lastCleanup, null)
  const saved = await call({ fastsh: false, epochDrain: false })
  assert.equal(saved.values.fastsh, false)
  assert.equal(saved.runtime.fastsh.mounted, false)
  assert.equal(saved.runtime.fastsh.binaryPath, null)
  assert.deepEqual(saved.overridden.sort(), ['epochDrain', 'fastsh'])
  assert.equal(saved.savedTo, 'plugin')
  assert.equal(saved.restartRequired, true)
})

test('first mount and remount honor profile values and retained plugin overrides', async t => {
  const { call, path } = await setup(t)
  const initial = await call()
  assert.equal(initial.values.meter, true)
  assert.equal(initial.values.selfManagedContext, true)
  const saved = await call({ meter: false, selfManagedContext: false })
  assert.equal(saved.restartRequired, false)
  const stored = await readOverrides(path, true)
  assert.deepEqual(stored, { meter: false, selfManagedContext: false })
  assert.deepEqual(createSwitches({}, () => stored).all(), saved.values)
  assert.deepEqual(createSwitches(stored).all(), saved.values)
  assert.deepEqual(createSwitches({}).all(), initial.values)
})

test('explicit pwsh coexistence survives settings reload', async t => {
  const { call, path } = await setup(t)
  const saved = await call({ 'fastsh.replacePwsh': false })
  assert.equal(saved.restartRequired, true)
  const stored = await readOverrides(path)
  assert.equal(createSwitches({}, () => stored).replacePwsh(), false)
})

test('profile success must not report success if a stale override still wins', async t => {
  const config = { meter: false }
  let refuse = true
  const settings = {
    describe: () => [{ ns: SETTINGS_NS, revision: 1 }],
    async update(ns, patch) {
      if (refuse) throw Error('refused')
      Object.assign(config, patch)
    },
  }
  const { call, path, switches } = await setup(t, { settings, config })
  assert.equal((await call({ meter: true })).values.meter, true)
  await rm(path)
  await mkdir(path)
  refuse = false
  const failed = await call({ meter: false })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'store_failed')
  await rm(path, { recursive: true })
  assert.equal((await call({ meter: false })).savedTo, 'profile')
  assert.equal(switches.meter(), false)
})
