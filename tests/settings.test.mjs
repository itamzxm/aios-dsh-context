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
  return { path, call, switches }
}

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
