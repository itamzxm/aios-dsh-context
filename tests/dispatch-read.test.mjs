import {test} from 'node:test'
import assert from 'node:assert/strict'
import { official } from '../host.js'
import {installToolSchemas} from '../lib/tool-schemas.js'
import {registryFixture,ToolStep,defineTool} from './fixtures/rc1-tools.mjs'
test('only PTC with line-numbered object read receives extraction help',()=>{
 for(const ptc of [true,false])for(const object of [true,false])for(const resident of [[],['read']]){
  const {ctx,tools,activatePtc,refresh}=registryFixture()
  const agent={session:{seq:0}}
  const schema={type:'object',additionalProperties:false,properties:{totalLines:{type:'integer'},offset:{type:'integer'},lines:{type:'array',
    items:{type:'object',additionalProperties:false,properties:{number:{type:'integer'},text:{type:'string'}}}}}}
  for(const name of ['read','other'])tools.register(defineTool({name,description:name,parameters:{},
   output:{schema:name==='read'&&object?schema:{type:'string'},render:()=>[]},execute:()=>''}))
  if(ptc)activatePtc()
  installToolSchemas(ctx,defineTool,()=>{},()=>true,{resident})
  refresh(agent)
  const step=ToolStep.capture(tools,agent)
  const text=ctx.get('aiosToolSchemas').project({sections:[{name:'tools:sdk',text:''}]},agent,{},step).sections.at(-1).text
  assert.equal(text.includes("r.lines.map(l=>l.text).join('\\n')"),ptc&&object)
  if(ptc&&object) assert.match(text,/totalLines.*截断/)
 }
})

test('deferred PTC signatures match the mounted filesystem SDK, including short pages and custom limits', async () => {
  const fs = await official('@deepseek-ai/dsh-tool-fs')
  const search = await official('@deepseek-ai/dsh-tool-fs-search')
  for (const config of [{}, { readLimit: 37 }]) {
    const { ctx, tools, activatePtc, refresh } = registryFixture()
    ctx.systemPrompt.section = () => () => {}
    ctx.provide('fs', { sandboxMode: 'workspace-write' })
    ctx.provide('sandboxPolicy', {})
    const caps = fs.Config(config)
    fs.apply(ctx, caps)
    search.apply(ctx, search.Config({ sampleOverCapGlobResults: false }))
    tools.register(defineTool({ name: 'custom', description: 'Custom tool',
      parameters: { sandbox_permissions: { type: 'string' }, justification: { type: 'string' } },
      output: { schema: { type: 'string' }, render: () => [] }, execute: () => '' }))
    const agent = { session: { seq: 0 } }
    const ptc = activatePtc()
    ptc.options.runtime.sandboxMode = 'workspace-write'
    installToolSchemas(ctx, defineTool, () => {}, () => true)
    refresh(agent)
    const step = ToolStep.capture(tools, agent)
    const api = ctx.get('aiosToolSchemas')
    const sdk = ptc.renderSdk(step)
    const text = api.project({ sections: [{ name: 'tools:sdk', text: sdk }] }, agent, {}, step).sections[0].text
    const [resident, index] = text.split('### 其他可直接在 run_code 中调用的工具')
    assert.doesNotMatch(resident, /tools\.(?:read|apply_patch|glob|grep):/)
    assert.match(index, /tools.read: \{file_path:string,offset\?:number,limit\?:number\} → \{path:string,offset:integer,lines:\{number:integer,text:string\}\[\],totalLines:integer\}/)
    assert.match(index, /tools.glob: \{pattern:string,path\?:string\} → \{root:string,paths:string\[\],incomplete\?:string\}/)
    assert.match(index, /tools.grep: .*→ \{matches:\{path:string,lineNumber:integer,line:string\}\[\]/)
    assert.match(index, /tools.apply_patch: \{input:string\}.*status:"completed"\|"failed"\|"unknown"\|"skipped".*changes\?.*affectedPaths:string\[\]/)
    assert.match(index, /input: Patch text: start with \*\*\* Begin Patch/)
    assert.match(index, /tools.custom: \{sandbox_permissions\?:string,justification\?:string\} → string/)
    assert.ok(text.includes('最多 ' + caps.readLimit))
    assert.ok(text.includes('offset=r.lines.at(-1).number+1'))
    assert.ok(text.includes('... (line truncated to N chars)'))
    assert.match(text, /glob.paths\[\] 和 grep.matches\[\].path 原样传 read/)
    assert.equal(index.match(/Canonical absolute path/g).length, 1)
    const read = ptc.bindings(agent, step).find(t => t.name === 'read')
    const page = { path: 'x', offset: 1, totalLines: 100, lines: [{ number: 1, text: 'x' }] }
    assert.match(read.output.render({ file_path: 'x' }, page)[0].text, /offset=2/)
    assert.throws(() => read.output.render({ file_path: 'x', limit: caps.readLimit + 1 }, page), /limit must/)
    const help = JSON.parse(api.lookup({ tools: ['apply_patch', 'custom'] }, { agent, toolStep: step })).tools
    assert.deepEqual(Object.keys(help[0].parameters.properties), ['input'])
    assert.deepEqual(Object.keys(help[1].parameters.properties), ['sandbox_permissions', 'justification'])
    assert.equal(sdk, ptc.renderSdk(step))
    assert.ok(text.length < sdk.length)
  }
})

