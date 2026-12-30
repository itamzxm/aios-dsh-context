import { test } from 'node:test'
import assert from 'node:assert/strict'
import manifest from '../package.json' with { type: 'json' }
import { official } from '../host.js'
import { Config, apply, snapshotSwitches } from '../policy.js'
import { definition } from '../lib/rc1-tools.js'
import { fitsReadOutput } from '../lib/receipt-source.js'
import { isExactInspection, preserveSandboxNotice, partialSandboxNotice } from '../lib/receipt-contract.js'
import { registerFastshTools } from '../lib/fastsh-tools.js'
import { Readable } from 'node:stream'
import { registryFixture, ToolStep, defineTool } from './fixtures/rc1-tools.mjs'

const { createScope } = await official('@deepseek-ai/dsh-scope')
test('DSH accepts the plugin without version exemptions when only the runtime version changes', async () => {
  const { evaluatePluginCompatibility } = await official('@deepseek-ai/dsh-app-boot')
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  assert.equal(evaluatePluginCompatibility(manifest, {}, '99.0.0-rc.1'), undefined)
})

test('the audited loop keeps all host session projections, including admitting when available', async () => {
  const { Service } = await official('@deepseek-ai/cordis')
  const { default: Stock } = await official('@deepseek-ai/dsh-agent-loop')
  const { default: Audited, activeBuild } = await import('../agent-loop.js')
  assert.equal(activeBuild, 'audited-' + manifest.version)
  async function projections(Loop) {
    const keys = []
    const ctx = { effect() {}, sessionProjections: { register(def) { keys.push(def.key) } },
      systemPrompt: { variable() {} } }
    await Loop.prototype[Service.init].call({ runtime: { ctx } })
    return keys
  }
  const expected = await projections(Stock)
  assert.ok(expected.includes('inbox'))
  assert.deepEqual(await projections(Audited), expected)
})

test('PTC read budget follows Cordis isReady and supports older numeric states', () => {
  function fits(status) {
    const entry = { options: { name: '@deepseek-ai/dsh-spill-policy' },
      fiber: { ...status, effectiveConfig: { maxInlineTokens: 10 } } }
    const ctx = { get: name => name === 'loader' ? { entries: () => [entry] } : undefined }
    return fitsReadOutput(ctx, { name: 'run_code' }, 'x'.repeat(80), { maxInlineTokens: 100, thresholdChars: 200 })
  }
  assert.equal(fits({ isReady: true }), false)
  assert.equal(fits({ isReady: false, state: 2 }), true)
  assert.equal(fits({ state: 2 }), false)
  assert.equal(fits({ state: 1 }), true)
})

test('the agent loop rejects a missing host hook even on a supported runtime', async () => {
  assert.equal((await import('../agent-loop.js')).agentLoopUnavailableReason, undefined)
  const { ToolExecutionPipeline } = await official('@deepseek-ai/dsh-tools/pipeline')
  const pipeline = ToolExecutionPipeline.prototype
  const original = Object.getOwnPropertyDescriptor(pipeline, 'postExecute')
  try {
    pipeline.postExecute = undefined
    const unavailable = await import('../agent-loop.js?missing-postExecute')
    assert.match(unavailable.agentLoopUnavailableReason, /ToolExecutionPipeline/)
    assert.throws(() => new unavailable.default(), /cannot activate.*ToolExecutionPipeline/)
  } finally {
    Object.defineProperty(pipeline, 'postExecute', original)
  }
})

const tool = name => defineTool({ name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: () => [] }, execute: () => '' })

for (const kind of ['native', 'ptc']) test(kind + ': no stale or cross-agent bindings', () => {
  const { ctx, tools, activatePtc } = registryFixture()
  const agent = {}, before = tool('read'), after = tool('read')
  const withdraw = tools.register(before)
  if (kind === 'ptc') activatePtc()
  const step = ToolStep.capture(tools, agent)
  assert.deepEqual(step.declarations.map(x => x.name), [kind === 'ptc' ? 'run_code' : 'read'])
  assert.equal(definition(ctx, 'read', agent, step), before)
  assert.throws(() => definition(ctx, 'read', {}, step), /does not belong/)
  withdraw()
  assert.equal(definition(ctx, 'read', agent, step), undefined)
  tools.register(after)
  assert.equal(definition(ctx, 'read', agent, step), undefined)
  assert.equal(definition(ctx, 'read', agent, ToolStep.capture(tools, agent)), after)
})

test('new profiles use the daily switches and only essential tools, existing profiles keep explicit settings', () => {
  const defaults = { fastsh: true, 'fastsh.replacePwsh': true, readDedup: true, epochDrain: true, pathGroups: true,
    previewBudget: 24576, meter: true, meterStartPercent: 40, meterGrowthPercent: 20,
    meterDeepPercent: 80, meterOnPhase: true, selfManagedContext: true, receiptHints: true }
  for (const input of [{}, { toolSchemas: {} }]) {
    const config = Config(input)
    assert.deepEqual(snapshotSwitches(config), defaults)
    assert.deepEqual(config.toolSchemas.resident.get(), [])
    assert.equal(config.toolSchemas.enabled.get(), true)
  }
  const existing = Config({ meter: false, selfManagedContext: false, toolSchemas: { resident: ['read', 'fastsh_run'] } })
  assert.deepEqual(snapshotSwitches(existing), { ...defaults, meter: false, selfManagedContext: false })
  assert.deepEqual(existing.toolSchemas.resident.get(), ['read', 'fastsh_run'])
})

test('disabling fastsh leaves the native shell and persona prompts untouched', async () => {
  const { ctx, tools } = registryFixture()
  const config = Config({ fastsh: { enabled: false } })
  const defaults = snapshotSwitches(config)
  assert.equal(defaults.fastsh, false)
  assert.equal(defaults['fastsh.replacePwsh'], true)
  const native = tool('pwsh')
  tools.register(native)
  let handler
  ctx.provide('webServer', { register(route) { handler = route.handler; return () => {} } })
  ctx.provide('dshHomePath', () => undefined)
  const assemble = ctx.systemPrompt.assemble = async input => input
  await apply(ctx, config)
  assert.equal(ctx.systemPrompt.assemble, assemble)
  assert.equal(ctx.get('aiosContextFastshStatus')().active, false)
  assert.equal(tools.get('pwsh'), native)
  assert.equal(tools.get('fastsh_run'), undefined)
  assert.equal(tools.get('fastsh_script'), undefined)
  const status = ctx.get('aiosContextPolicyStatus')
  const report = ctx.get('aiosContextCleanupReport')
  assert.equal(status().capabilities.nativeRecovery, null)
  assert.equal(status().lastCleanup, undefined)
  report({ kind: 'summary', before: 15, after: 15 })
  assert.equal(status().lastCleanup, undefined)
  report({ kind: 'summary', before: 110, after: 40, content: 'secret' })
  assert.deepEqual(status().lastCleanup, { kind: 'summary', before: 110, after: 40 })
  const request = Object.assign(Readable.from([]), { url: '/state', method: 'GET' })
  let page
  await handler(request, { setHeader() {}, end(value) { page = JSON.parse(value) } })
  assert.deepEqual(page.runtime.lastCleanup, status().lastCleanup)
  assert.ok(!JSON.stringify(page).includes('secret'))
  assert.equal(page.values.meter, true)
  assert.equal(page.runtime.selfManagedContext.enabled, true)
  assert.equal(page.runtime.selfManagedContext.registered, true)
  assert.equal(page.runtime.fastsh.reason, 'disabled')
})

test('default fastsh hides both official shells, explicit false keeps both available', () => {
  for (const replacePwsh of [undefined, false]) {
    const { ctx, tools, refresh } = registryFixture()
    const agent = {}
    agent.ctx = createScope(ctx, agent).ctx
    const input = replacePwsh === undefined ? {} : { fastsh: { replacePwsh } }
    const config = snapshotSwitches(Config(input))
    assert.equal(config.fastsh, true)
    assert.equal(config['fastsh.replacePwsh'], replacePwsh ?? true)
    for (const name of ['pwsh', 'pwsh_persistent']) tools.register(tool(name))
    const result = registerFastshTools(ctx, defineTool, () => true, input.fastsh,
      { binaryPath: 'not-spawned', client: { isHealthy: () => true, dispose() {} } })
    refresh(agent)
    assert.equal(result.replacePwsh, config['fastsh.replacePwsh'])
    assert.ok(tools.get('fastsh_run', agent))
    assert.ok(tools.get('fastsh_script', agent))
    for (const name of ['pwsh', 'pwsh_persistent']) {
      assert.equal(Boolean(tools.get(name, agent)), replacePwsh === false)
    }
  }
})

test('missing fastsh binary keeps the official shell available by default', () => {
  const { ctx, tools, refresh } = registryFixture()
  const native = tool('pwsh')
  tools.register(native)
  const agent = {}
  agent.ctx = createScope(ctx, agent).ctx
  const result = registerFastshTools(ctx, defineTool, () => true, {}, { binaryPath: '' })
  refresh(agent)
  assert.equal(result.reason, 'binary-not-found')
  assert.equal(tools.get('fastsh_script', agent), undefined)
  assert.equal(tools.get('pwsh', agent), native)
  assert.equal(tools.get('fastsh_run', agent), undefined)
})

test('default masking releases pwsh when the foreground worker becomes unhealthy', async () => {
  const { ctx, tools, refresh } = registryFixture()
  ctx.provide('workingDirectory', { ensure: () => process.cwd() })
  const native = tool('pwsh')
  tools.register(native)
  const agent = {}
  agent.ctx = createScope(ctx, agent).ctx
  let healthy = true
  const client = {
    isHealthy: () => healthy,
    callTool: async () => { healthy = false; throw Error('offline') },
    dispose() {},
  }
  const reg = registerFastshTools(ctx, defineTool, () => true, {}, { binaryPath: 'not-spawned', client })
  refresh(agent)
  assert.equal(tools.get('pwsh', agent), undefined)
  await assert.rejects(tools.get('fastsh_run', agent).execute({ cmd: 'echo test' }, { agent }), /offline/)
  refresh(agent)
  assert.equal(tools.get('pwsh', agent), native)
  assert.equal(tools.get('fastsh_run', agent), undefined)
  reg.client.dispose()
})

test('fastsh masking is scoped and reversible, leaving external restrictions intact', () => {
  const { ctx, tools, refresh } = registryFixture()
  for (const name of ['pwsh', 'pwsh_persistent', 'read']) tools.register(tool(name))
  const a = { options: { enabled: true } }, b = { options: { enabled: false } }
  for (const agent of [a, b]) agent.ctx = createScope(ctx, agent).ctx
  const releaseUserRestriction = a.ctx.tools.restrict({ deny: ['pwsh_persistent'] })
  // Test the registry, not the child process. No shell command is executed.
  registerFastshTools(ctx, defineTool, config => config.enabled, { enabled: true, replacePwsh: true },
    { binaryPath: 'not-spawned', client: { isHealthy: () => true, dispose() {} } })
  const names = agent => { refresh(agent); return tools.getAll(agent).map(x => x.name) }
  assert.deepEqual(names(a), ['read', 'fastsh_run', 'fastsh_script', 'fastsh_batch', 'fastsh_session'])
  assert.deepEqual(names(b), ['pwsh', 'pwsh_persistent', 'read'])
  a.options.enabled = false
  assert.deepEqual(names(a), ['pwsh', 'read'])
  releaseUserRestriction()
  assert.deepEqual(names(a), ['pwsh', 'pwsh_persistent', 'read'])
})

test('scoped inspect requires exact content and preserves the authentic sandbox warning', async () => {
  const exec = { name: 'run_code' }
  const block = text => ({ type: 'text', text })
  const warning = block(partialSandboxNotice.slice(1))
  const result = { value: { logs: ['one', '\n'], sandbox: { enforcement: 'partial' } },
    content: [block('one\n'), warning] }
  const seen = []
  const project = preserveSandboxNotice(async (_, res, next) => {
    if (!isExactInspection(res, 'one')) return next()
    seen.push(res)
    return { ...await next(), content: [block('short')] }
  })
  let count = 0
  const accept = async () => { count++; return { kind: 'accept' } }
  const first = await project(exec, result, accept)
  assert.equal(count, 1)
  assert.deepEqual(first.content, [block('short'), warning])
  assert.equal(first.content[1], warning)
  for (const patch of [
    { isError: true },
    { value: { ...result.value, outputTruncated: true } },
    { value: { ...result.value, logs: ['other\n'] } },
    { value: { ...result.value, sandbox: { enforcement: 'partial', denied: true } } },
    { value: { ...result.value, result: 'one' } },
    { content: [block('one\n'), block('File sandbox unrelated warning')] },
    { content: [block('one\n'), block('additional'), warning] },
  ]) assert.deepEqual(await project(exec, { ...result, ...patch }, accept), { kind: 'accept' })
  assert.equal(seen.length, 1)
  const denied = { kind: 'deny' }
  assert.equal(await project(exec, result, async () => denied), denied)
  assert.equal(seen.length, 1)
})

