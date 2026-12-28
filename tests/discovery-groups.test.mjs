import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installToolSchemas } from '../lib/tool-schemas.js'
import { registryFixture, ToolStep, defineTool } from './fixtures/rc1-tools.mjs'

function setup(ptc, names = []) {
  const { ctx, tools, activatePtc, refresh } = registryFixture()
  const agent = { session: { seq: 0 } }
  const add = name => tools.register(defineTool({ name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => '' }))
  for (const name of names) add(name)
  if (ptc) activatePtc()
  installToolSchemas(ctx, defineTool, () => {}, () => true, { resident: [] })
  const api = ctx.get('aiosToolSchemas')
  api.useToolGroups([{ name: 'office', servers: ['office-mcp'] },
    { name: 'cua-driver', servers: ['cua-driver'] }, { name: 'fake', tools: ['hidden'] }])
  refresh(agent)
  const step = () => {
    const toolStep = ToolStep.capture(tools, agent)
    return {
      lookup: args => JSON.parse(api.lookup(args, { agent, toolStep })),
      index: () => api.project({ sections: [{ name: 'tools:sdk', text: '' }] }, agent, {}, toolStep).sections.at(-1).text,
    }
  }
  return { step, add, api, ctx, agent, tools }
}

for (const ptc of [false, true]) {
  const label = ptc ? 'PTC' : 'native'
  test(label + ' no phantom groups or CUA when unmounted', () => {
    const { lookup } = setup(ptc).step()
    assert.throws(() => lookup({ group: 'cua' }), /本会话未挂载工具组：cua。当前无可查询的工具组。$/)
  })
  test(label + ' native CUA tools, stale driver hint, registered and dynamic MCP', () => {
    const { step, add } = setup(ptc, ['cua_run_code', 'cua_get_api_reference', 'cua_reset',
      'mcp__office-mcp__insert', 'mcp__browser-automation__tabs'])
    const { lookup, index } = step()
    assert.match(index(), /cua_run_code/)
    if (ptc) assert.match(index(), /tools\.cua_run_code/)
    assert.match(lookup({ group: 'cua' }).text, /cua_run_code/)
    assert.doesNotMatch(lookup({ group: 'cua' }).text, /mcp__/)
    assert.throws(() => lookup({ group: 'cua-driver' }), e => {
      const groups = e.message.split('可用组：')[1].split('、')
      assert.deepEqual(groups, ['browser-automation', 'cua', 'office', 'office-mcp'])
      for (const group of groups) assert.ok(lookup({ group }).text)
      return true
    })
    const remove = add('mcp__cua-driver__browser_click')
    assert.throws(() => lookup({ group: 'cua-driver' }), /未挂载/)
    assert.match(step().lookup({ group: 'cua-driver' }).text, /browser_click/)
    remove()
    assert.throws(() => step().lookup({ group: 'cua-driver' }), /未挂载/)
    assert.ok(lookup({ tool: 'cua_run_code' }))
  })
  test(label + ' same-named MCP server remains reachable without native CUA', () => {
    const { lookup, index } = setup(ptc, ['mcp__cua__tap', 'mcp__z__cua_run_code']).step()
    assert.match(lookup({ group: 'cua' }).text, /mcp__cua__tap/)
    assert.doesNotMatch(lookup({ group: 'cua' }).text, /cua_run_code/)
    assert.doesNotMatch(index(), /tools\.cua_run_code/)
  })
}

if (process.env.TEST_BROWSER_GROUP) test('actual Balance browser hint reflects current mount', () => {
  const names = ['tabs','navigate','click','snapshot','evaluate','screenshot','type','scroll','wait','close']
  const { step, add, api } = setup(true, names.map(name => 'mcp__browser-automation__' + name))
  api.useToolGroups([JSON.parse(process.env.TEST_BROWSER_GROUP)])
  const before = step().index()
  assert.doesNotMatch(before, /viewport/)
  assert.match(before, /navigate、snapshot、screenshot/)
  const remove = add('mcp__browser-automation__viewport')
  assert.match(step().index(), /navigate、snapshot、screenshot、viewport/)
  remove()
  assert.doesNotMatch(step().index(), /viewport/)
})

for (const ptc of [false, true]) {
  const label = ptc ? 'PTC' : 'native'
  test(label + ' collision-safe index and group help recovery', () => {
    const { step } = setup(ptc, ['mcp__a__snapshot','mcp__b__snapshot','mcp__b__click'])
    const { lookup, index } = step()
    assert.match(index(), /mcp__a__snapshot/)
    assert.match(index(), /mcp__b__snapshot/)
    assert.throws(() => lookup({ tool:'snapshot' }), /不唯一/)
    assert.ok(lookup({ tool:'mcp__a__snapshot' }))
    assert.ok(lookup({ tool:'click' }))
    assert.throws(() => lookup({ tool:'b' }), /group="b"/)
  })
  test(label + ' new dynamic groups and rebind, agent-scoped', async () => {
    const { step, add, api, ctx, tools } = setup(ptc)
    const { createScope } = await (await import('../host.js')).official('@deepseek-ai/dsh-scope')
    const scoped = { session: {seq:0} }
    scoped.ctx = createScope(ctx, scoped).ctx
    ctx.emit('agent/created', { agent: scoped })
    const name = 'mcp__never-registered__frobnicate'
    const release = scoped.ctx.tools.restrict({ deny: [name] })
    const hidden = () => ({agent:scoped,toolStep:ToolStep.capture(tools, scoped)})
    assert.doesNotMatch(step().index(), /frobnicate/)
    const remove = add(name)
    const old = step()
    assert.match(old.index(), /frobnicate/)
    assert.match(old.lookup({group:'never-registered'}).text,/frobnicate/)
    assert.throws(() => api.lookup({group:'never-registered'},hidden()), /当前无/)
    assert.doesNotMatch(api.project({ sections: [{ name: 'tools:sdk', text: '' }] }, scoped, {}, hidden().toolStep).sections.at(-1).text,/frobnicate/)
    remove()
    assert.doesNotMatch(step().index(), /frobnicate/)
    add(name)
    assert.match(step().index(), /frobnicate/)
    assert.throws(() => old.lookup({group:'never-registered'}), /当前无/)
    release()
    assert.match(api.lookup({group:'never-registered'},hidden()), /frobnicate/)
  })
}

