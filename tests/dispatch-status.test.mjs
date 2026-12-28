import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerReceiptPresentation, projectReceiptPresentation } from '../lib/receipt-presentation.js'
import { recordFastshStatus } from '../lib/fastsh-status.js'

function setup() {
  const events = [], session = { get seq(){ return events.length }, eventAt: i => events[i] }
  let emit
  registerReceiptPresentation({on(name, f){ if (name === 'tools/result') emit = f }}, {
    appendPluginRecord: (_, type, data) => events.push({type, data, ignorable:true}),
  })
  let i=0
  return (children, owner=session) => {
    const parent = {agent:{session:owner}, token:{}, name:'run_code', callId:String(++i)}
    for (const [name, text, err=false, failed=false] of children) {
      const exec = {agent:parent.agent, parent, name, token:{}, arguments:{secret:'private'}}
      if (name.startsWith('fastsh_')) recordFastshStatus(exec, name === 'fastsh_batch' ? 'run_batch':'run',
        {text, isError:err}, {cmds:['x','y']})
      emit({...exec}, {value:text, isError:failed})
    }
    const content=[{type:'text', text:'handled'}]
    const result={content, value:{logs:['handled']}, isError:false}
    emit(parent, result)
    const msg={role:'tool',toolCallId:parent.callId,...result}
    const projected=projectReceiptPresentation(session,[msg])?.[0] ?? msg
    assert.equal(projected.isError,false)
    assert.equal(result.content[0].text,'handled')
    assert.doesNotMatch(projected.content[0].text,/private/)
    assert.equal(projectReceiptPresentation(session,[{...msg,content:[{type:'text',text:'changed'}]}]),undefined)
    return projected.content[0].text
  }
}
const slow=['fastsh_run','private\n[30007ms · mixed · timed out]',true]
test('fastsh status is independent of outer script success and stdout',()=>{
 const emit=setup()
 assert.match(emit([slow]),/超时.*部分/)
 assert.equal(emit([[slow[0],slow[1]]]),'handled')
 assert.match(emit([['fastsh_run','[2ms · mixed · exit 1]',true]]),/非零.*1/)
 assert.match(emit([['fastsh_batch','[2ms · 2 jobs · 1 failed]']]),/1\/2/)
 assert.equal(emit([['fastsh_run','ok']]),'handled')
 assert.equal(emit([['aios_read_tool_output','exact']]),'handled')
 assert.match(emit([slow,['aios_read_tool_output','exact']]),/超时.*部分/)
 assert.match(emit([...Array(6).fill(['fastsh_run','[2ms · mixed · exit 1]',true]), slow]),/超时/)
})
test('recent status bounded by session, tool and successful completions',()=>{
 const emit=setup()
 emit([slow]); emit([slow])
 assert.doesNotMatch(emit([slow],{}),/近/)
 assert.match(emit([slow]),/近.*3 次超时/)
 for(let i=0;i<6;i++) emit([['fastsh_run','ok']])
 assert.doesNotMatch(emit([slow]),/近/)
 const fail=['mcp__browser-automation__evaluate','private',false,true]
 assert.match(emit([fail,fail,fail,['read','ok']]),/近.*3 次工具错误/)
 assert.equal(emit([['read','ok']]),'handled')
})
import {structuredScreenshot,structuredScreenshotHelp} from '../lib/receipt-presentation.js'
test('current screenshot + clipped and legacy shot shapes retain canonical content',()=>{
 for(const short of ['shot','screenshot']){
   const name='mcp__browser-automation__'+short
   const exec={name,parent:{}}
   assert.ok(structuredScreenshotHelp(name)?.includes(name))
   const value={path:'C:\\tmp\\output\\shots\\safe.png',width:944,height:1217,...short==='screenshot'?{clipped:false}:{}}
   const input=v=>({value:{content:[{type:'text',text:JSON.stringify(v)}]}})
   const result=input(value)
   assert.deepEqual(structuredScreenshot(exec,result),{...result.value, structuredContent:value})
   assert.equal(structuredScreenshot(exec,input({...value,unknown:true})),undefined)
   assert.equal(structuredScreenshot(exec,input({...value,path:'/not/it.png'})),undefined)
   assert.equal(structuredScreenshot(exec,{...result,isError:true}),undefined)
 }
})

