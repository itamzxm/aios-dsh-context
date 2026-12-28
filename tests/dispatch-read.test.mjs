import {test} from 'node:test'
import assert from 'node:assert/strict'
import {installToolSchemas} from '../lib/tool-schemas.js'
import {registryFixture,ToolStep,defineTool} from './fixtures/rc1-tools.mjs'
test('only PTC with line-numbered object read receives extraction help',()=>{
 for(const ptc of [true,false])for(const object of [true,false]){
  const {ctx,tools,activatePtc,refresh}=registryFixture()
  const agent={session:{seq:0}}
  const schema={type:'object',additionalProperties:false,properties:{totalLines:{type:'integer'},offset:{type:'integer'},lines:{type:'array',
    items:{type:'object',additionalProperties:false,properties:{number:{type:'integer'},text:{type:'string'}}}}}}
  for(const name of ['read','other'])tools.register(defineTool({name,description:name,parameters:{},
   output:{schema:name==='read'&&object?schema:{type:'string'},render:()=>[]},execute:()=>''}))
  if(ptc)activatePtc()
  installToolSchemas(ctx,defineTool,()=>{},()=>true,{resident:['read']})
  refresh(agent)
  const step=ToolStep.capture(tools,agent)
  const text=ctx.get('aiosToolSchemas').project({sections:[{name:'tools:sdk',text:''}]},agent,{},step).sections.at(-1).text
  assert.equal(text.includes("r.lines.map(l=>l.text).join('\\n')"),ptc&&object)
  if(ptc&&object) assert.match(text,/totalLines.*截断/)
 }
})

