import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installToolSchemas } from '../lib/tool-schemas.js'
import { ptcRow, ptcRows } from '../lib/tool-signatures.js'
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

function publish(name) {
  return defineTool({
    name, description: 'Prepare a publication with attachments. On conflict keep the draft and request a fresh revision.',
    parameters: {
      dry: { type: 'boolean', default: true },
      token: { type: 'string' }, path: { type: 'string' }, name: { type: 'string' }, note: { type: 'string' },
      policy: { type: 'string', enum: ['preview', 'publish'], required: true },
      assets: { type: 'array', required: true, items: { type: 'object', additionalProperties: false,
        properties: { id: { type: 'integer', required: true }, lang: { type: 'string', description: 'Required for audio.' } } } },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      ok: { type: 'boolean', required: true },
      next: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: 'Null ends pagination.' },
    } }, render: () => [] }, execute: () => ({ ok: true }),
  })
}

test('resident, ordinary and grouped PTC tools share lossless signatures and role-specific help', () => {
  const { ctx, tools, activatePtc, refresh } = registryFixture()
  const agent = { session: { seq: 0 } }
  const names = ['mcp__pub-test__upload', 'prepare', 'mcp__pub-test__send']
  const mounted = names.map(publish)
  for (const tool of mounted) tools.register(tool)
  const root = activatePtc()
  installToolSchemas(ctx, defineTool, () => {}, () => true, { resident: [names[0]] })
  refresh(agent)
  const step = ToolStep.capture(tools, agent)
  const sdk = root.renderSdk(step)
  const api = ctx.get('aiosToolSchemas')
  const render = () => api.project({ sections: [{ name: 'tools:sdk', text: sdk }] }, agent, {}, step).sections[0].text
  assert.match(render(), /Prepare a publication/)
  api.usePtcDescriptions(step, defs => defs.map(t => names.includes(t.name)
    ? { ...t, description: 'Reviewer only. ' + t.description } : t))
  const prompt = render()
  assert.ok(prompt.startsWith(sdk.split('Available ')[0].trimEnd()))
  assert.match(prompt, /ToolCallError/)
  const [resident, direct] = prompt.split('### 其他可直接在 run_code 中调用的工具')
  assert.match(resident, /tools\["mcp__pub-test__upload"\]/)
  assert.match(direct, /tools\.prepare:/)
  assert.doesNotMatch(prompt, /tools\["mcp__pub-test__send"\]/)
  let group = '', offset = 0
  do {
    const page = JSON.parse(api.lookup({ group: 'pub-test', offset }, { agent, toolStep: step }))
    group += page.text
    offset = page.nextOffset
  } while (offset !== null)
  assert.match(group, /tools\["mcp__pub-test__send"\]/)
  for (const row of [resident, direct, group]) {
    assert.match(row, /dry\?:boolean.*policy:"preview"\|"publish",assets:\{id:integer,lang\?:string\}\[\]/)
    assert.match(row, /→ \{ok:boolean,next\?:oneOf\(integer,null\)\}/)
    assert.match(row, /Reviewer only\..*On conflict keep the draft/)
    assert.match(row, /dry: default=true/)
    assert.match(row, /assets\[\]\.lang: Required for audio/)
    assert.match(row, /result.next: Null ends pagination/)
  }
  assert.equal(root.renderSdk(step), sdk)
})

test('native discovery loads exact API schemas only on the following request', () => {
  const { ctx, tools, refresh } = registryFixture()
  const events = [], session = { get seq() { return events.length }, eventAt: n => events[n] }
  const agent = { session }
  const tool = publish('prepare')
  tools.register(tool)
  installToolSchemas(ctx, defineTool, (_, type, data) => events.push({ type, data, ignorable: true }), () => true)
  refresh(agent)
  const api = ctx.get('aiosToolSchemas')
  const step = ToolStep.capture(tools, agent)
  const first = api.project({ sections: [] }, agent, {}, step)
  assert.match(first.sections.at(-1).text, /On conflict keep the draft/)
  assert.doesNotMatch(first.sections.at(-1).text, /tools\.prepare/)
  api.lookup({ tool: tool.name }, { agent, toolStep: step })
  assert.equal(api.projectNative(step.declarations, step).includes(tool), false)
  const next = ToolStep.capture(tools, agent)
  assert.deepEqual(api.project({ sections: [] }, agent, {}, next).sections, [])
  assert.equal(api.projectNative(next.declarations, next).includes(tool), true)
})

test('schemas outside the host subset remain verbatim, missing output stays unknown', () => {
  for (const schema of [
    { type: 'object', additionalProperties: { type: 'integer' } },
    { type: ['null', 'array'], items: { type: 'string' } },
    { properties: { id: { type: 'string' } }, oneOf: [{ required: ['id'] }, { required: ['path'] }] },
    { type: 'number', minimum: 1, maximum: 32 },
  ]) {
    const text = ptcRow({ name: 'external', parameters: schema })
    assert.ok(text.includes(JSON.stringify(schema)))
    assert.match(text, /→ unknown$/)
  }
  assert.match(ptcRow({ name: 'read_image' }), /→ Image$/)
  assert.match(ptcRow({ name: 'cua', output: { schema: { type: 'string' } } }), /→ Image\|string$/)
})

test('only identical suffixes, field notes and result shapes are shared within a prompt', () => {
  const suffix = 'Retry only after confirming that the previous request was cancelled.'
  const rows = ['start', 'finish'].map(name => ({ ...publish(name), description: name + '. ' + suffix }))
  const text = ptcRows(rows).join('\n')
  assert.equal(text.split(suffix).length, 2)
  assert.equal(text.split('Required for audio.').length, 2)
  assert.match(text, /tools\.finish、tools\.start 共用/)
  assert.match(text, /tools\.start: .*→ 同 tools\.finish · start\./)
  assert.match(ptcRow(rows[0]), /→ \{ok:boolean,next\?:oneOf\(integer,null\)\}/)
  assert.equal(ptcRows([rows[0], { ...rows[1], description: 'Never retry.' }]).join('\n').includes('Never retry.'), true)
})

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

