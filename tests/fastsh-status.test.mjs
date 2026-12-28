import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createFastshClient, resolveFastshBinary } from '../lib/fastsh-bridge.js'
import { fastshStatus, recordFastshStatus } from '../lib/fastsh-status.js'

test('late exit from retired worker must not reject replacement calls',async t=>{
  const workers=[]
  const c=createFastshClient({binaryPath:'fake',backoffBaseMs:0,spawnImpl(){
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),kill(){}})
    workers.push(p)
    p.stdin.on('data',line=>{
      const {method,id}=JSON.parse(line)
      if(method==='initialize') p.stdout.write(JSON.stringify({id,result:{}})+'\n')
      if(method==='tools/call' && workers.length===2){
        workers[0].emit('exit',1)
        p.stdout.write(JSON.stringify({id,result:{content:[{type:'text',text:'ok'}]}})+'\n')
      }
    })
    return p
  }})
  t.after(()=>c.dispose())
  await assert.rejects(c.callTool('run',{}, {timeoutMs:10}),/timed out/)
  assert.equal((await c.callTool('run',{}, {timeoutMs:100})).text,'ok')
})

test('native worker reports partial output, normal probes, mixed batch and session errors',{skip:process.platform!=='win32'},async t=>{
  const c=createFastshClient({binaryPath:resolveFastshBinary()})
  t.after(()=>c.dispose())
  async function call(name,input){
    const exec={token:{}}
    const res=await c.callTool(name,input)
    recordFastshStatus(exec,name,res,input)
    const status=fastshStatus({token:exec.token})
    assert.equal(fastshStatus({token:{}}),null)
    return {status,text:res.text}
  }
  assert.equal((await call('run',{cmd:'echo ok'})).status,null)
  assert.equal((await call('run',{cmd:'exit 7'})).status.exitCode,7)
  const partial=await call('run',{cmd:'echo hello && sleep 2',timeout_ms:150})
  assert.match(partial.text,/hello/)
  assert.equal(partial.status.status,'timeout')
  assert.equal(partial.status.hasOutput,true)
  assert.equal((await call('session',{action:'read',id:'absent'})).status.status,'error')
  const batch=await call('run_batch',{cmds:['echo hi','node -e "process.exit(1)"']})
  assert.equal(batch.status?.failed,1)
  assert.equal(batch.status.total,2)
  const external=await call('run',{cmd:'node -e "console.log(process.pid);setTimeout(()=>{},5000)"',timeout_ms:800})
  assert.equal(external.status.status,'timeout')
  const pid=parseInt(external.text)
  assert.ok(pid>0)
  await new Promise(resolve=>setTimeout(resolve,100))
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
})
test('a foreground timeout leaves the background session intact',{skip:process.platform!=='win32'},async t=>{
  const c=createFastshClient({binaryPath:resolveFastshBinary()})
  t.after(()=>c.dispose())
  const r=await c.callTool('session',{action:'start',cmd:'node -e "console.log(123);setTimeout(()=>{},6000)"',wait_ms:250})
  const id=/session (\w+) started/.exec(r.text)?.[1]
  assert.ok(id)
  try {
    assert.match((await c.callTool('run',{cmd:'sleep 1',timeout_ms:100})).text,/timed out/)
    const bg=await c.callTool('session',{action:'read',id,wait_ms:50})
    assert.equal(bg.isError,false)
    assert.match(bg.text,/running/)
  } finally {
    assert.equal((await c.callTool('session',{action:'kill',id})).isError,false)
  }
})

test('command output alone cannot forge a timeout or cross execution boundaries',()=>{
  const exec={token:{}}
  recordFastshStatus(exec,'run',{text:'[1ms · built-in · timed out]',isError:false})
  assert.equal(fastshStatus(exec),null)
  recordFastshStatus(exec,'run',{text:'[1ms · built-in · timed out]',isError:true},{max_output_bytes:10})
  assert.equal(fastshStatus(exec).status,'error')
  assert.equal(fastshStatus({token:{}}),null)
})
test('worker deadlines preserve native per-job and session budgets',{skip:!process.env.DSH_INSTALL_DIR},async()=>{
  const {transportDeadline}=await import('../lib/fastsh-tools.js')
  assert.equal(transportDeadline('run',{timeout_ms:120000}),130000)
  assert.equal(transportDeadline('run_batch',{jobs:[{timeout_ms:64000},{after:['a']}],timeout_ms:40000}),114000)
  assert.equal(transportDeadline('run_batch',{cmds:['a','b'],timeout_ms:45000}),100000)
  assert.ok(transportDeadline('session',{wait_ms:150000})>150000)
  assert.equal(transportDeadline('run',{timeout_ms:2**31}),2147483647)
})
