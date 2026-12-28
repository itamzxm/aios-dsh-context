import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { createFastshClient,resolveFastshBinary } from '../lib/fastsh-bridge.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'

function probe(t, answer) {
  let stopped=0
  const client=createFastshClient({binaryPath:'fake',spawnImpl(){
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),kill(){stopped++}})
    p.stdin.on('data',line=>{
      const {method,id,params}=JSON.parse(line)
      const ok=()=>p.stdout.write(JSON.stringify({id,result:{content:[{type:'text',text:'ok'}]}})+'\n')
      if(method==='initialize') ok()
      if(method==='tools/call' && answer && params.arguments.cmd==='B') setTimeout(ok,40)
    })
    return p
  }})
  t.after(()=>client.dispose())
  return {client,count:()=>stopped}
}
test('transport timeout respects peer deadlines and retires only on complete silence', async t=>{
  for (const canReply of [true,false]) {
    const {client,count}=probe(t,canReply)
    const [a,b]=await Promise.allSettled(['A','B'].map(cmd=>client.callTool('run',{cmd},{timeoutMs:cmd==='A'?10:100})))
    assert.match(a.reason.message,/10ms/)
    if(canReply) assert.equal(b.value?.text,'ok')
    else assert.match(b.reason.message,/100ms/)
    assert.equal(count(),canReply?0:1)
  }
})

test('fastsh follows each session workspace unless an explicit worker root is set', {skip:!process.env.DSH_INSTALL_DIR}, async t => {
  const {registryFixture,defineTool}=await import('./fixtures/rc1-tools.mjs')
  const {registerFastshTools}=await import('../lib/fastsh-tools.js')
  const {ctx,tools,refresh}=registryFixture()
  const a={cwd:resolve('tests')}, b={cwd:resolve('lib')}
  const signal = new AbortController().signal
  ctx.provide('workingDirectory', { async ensure(agent, control) {
    assert.equal(control, signal)
    if (!agent.cwd) throw Error('workspace unavailable')
    return agent.cwd
  } })
  const {client}=registerFastshTools(ctx,defineTool,()=>true)
  t.after(()=>{for(const agent of [a,b])ctx.emit('agent/disposed',{agent});client.dispose()})
  refresh(a);refresh(b)
  const call=(agent, tool, args)=>tools.get(tool,agent).execute(args,{agent,token:{},signal})
  const pwd=async (agent, cwd)=>(await call(agent,'fastsh_run',{cmd:'pwd',...(cwd && {cwd})})).split(/\r?\n/)[0]
  assert.deepEqual(await Promise.all([pwd(a),pwd(b)]),[a.cwd,b.cwd])
  assert.equal(await pwd(a,'fixtures'),resolve('tests/fixtures'))
  assert.equal(await pwd(a,b.cwd),b.cwd)
  if (process.platform === 'win32') {
    const drivePath=b.cwd.replaceAll('\\','/').replace(/^([a-z]):/i,'/$1')
    assert.equal(await pwd(a,drivePath),b.cwd)
  }
  const batch=await call(a,'fastsh_batch',{jobs:[{cmd:'pwd'},{cmd:'pwd',cwd:'fixtures'},{cmd:'pwd',cwd:b.cwd}]})
  assert.deepEqual(batch.split(/\r?\n/).filter(line=>line.startsWith(process.cwd())),[a.cwd,resolve('tests/fixtures'),b.cwd])
  const started=await call(a,'fastsh_session',{action:'start',cmd:'node -p "process.cwd()"',wait_ms:1500})
  assert.ok(started.includes(a.cwd),started)
  a.cwd=b.cwd
  assert.equal(await pwd(a),b.cwd)
  a.cwd=null
  await assert.rejects(pwd(a),/workspace unavailable/)
  const rooted=registryFixture()
  const rootDir=resolve('tests')
  const worker=registerFastshTools(rooted.ctx,defineTool,()=>true,{rootDir})
  t.after(()=>worker.client.dispose())
  rooted.refresh(b)
  const result=await rooted.tools.get('fastsh_run',b).execute({cmd:'pwd'},{agent:b,signal})
  assert.equal(result.split(/\r?\n/)[0],rootDir)
})

test('agent sessions are scoped, independent and reclaimed',{skip:!process.env.DSH_INSTALL_DIR},async t=>{
  const {registryFixture,defineTool}=await import('./fixtures/rc1-tools.mjs')
  const {registerFastshTools}=await import('../lib/fastsh-tools.js')
  const {ctx,tools,refresh}=registryFixture()
  ctx.provide('workingDirectory', { ensure: () => process.cwd() })
  const a={},b={}
  const {client}=registerFastshTools(ctx,defineTool,()=>true,{enabled:true,replacePwsh:false})
  t.after(()=>{for(const agent of [a,b])ctx.emit('agent/disposed',{agent});client.dispose()})
  refresh(a);refresh(b)
  const call=(agent,action,id)=>tools.get('fastsh_session',agent).execute({action,...(id?{id}:{}),...(action==='start'?{cmd:'node -e "setTimeout(()=>{},12000)"'}:{}),wait_ms:60,input:'abc'},{agent,token:{},signal:new AbortController().signal})
  const info=async agent=>{
    const r=await call(agent,'start')
    const [,id,pid]=/session (\S+) started \(pid (\d+)\)/.exec(r)
    return {id,pid:+pid}
  }
  const A=await info(a), B=await info(b)
  assert.notEqual(A.id,B.id)
  for(const op of ['read','write','kill']) assert.match(await call(b,op,A.id),/unknown session/)
  assert.match(await call(a,'read',A.id),/running/)
  ctx.emit('agent/disposed',{agent:a})
  await new Promise(r=>setTimeout(r,300))
  assert.throws(()=>process.kill(A.pid,0),{code:'ESRCH'})
  assert.match(await call(b,'read',B.id),/running/)
  assert.match(await call(b,'kill',B.id),/killed/)
})
test('real worker accepts a slow peer while first timeout expires',{skip:process.platform!=='win32'},async t=>{
  const c=createFastshClient({binaryPath:resolveFastshBinary()})
  t.after(()=>c.dispose())
  const [a,b]=await Promise.allSettled([
    c.callTool('run',{cmd:'sleep 1'},{timeoutMs:50}),
    c.callTool('run',{cmd:'sleep 0.3 && echo peer'},{timeoutMs:3000})])
  assert.match(a.reason.message,/50ms/)
  assert.match(b.value.text,/peer/)
})

test('after natural exit worker is reclaimed but owner can still read final output',{skip:!process.env.DSH_INSTALL_DIR},async t=>{
  const {spawn}=await import('node:child_process')
  const {registryFixture,defineTool}=await import('./fixtures/rc1-tools.mjs')
  const {registerFastshTools}=await import('../lib/fastsh-tools.js')
  const {ctx,tools,refresh}=registryFixture()
  ctx.provide('workingDirectory', { ensure: () => process.cwd() })
  const agent={}
  let worker
  const {client}=registerFastshTools(ctx,defineTool,()=>true,{enabled:true,replacePwsh:false},{sessionPollMs:40,spawnImpl:(...args)=>worker=spawn(...args)})
  t.after(()=>{ctx.emit('agent/disposed',{agent});client.dispose()})
  refresh(agent)
  const invoke=args=>tools.get('fastsh_session',agent).execute(args,{agent,token:{},signal:new AbortController().signal})
  const started=await invoke({action:'start',cmd:'node -e "setTimeout(()=>console.log(111222),500)"',wait_ms:30})
  const id=started.split(' ')[1]
  const exited=await new Promise(resolve=>{
    const timer=setTimeout(()=>resolve(false),3500)
    worker.once('exit',()=>{clearTimeout(timer);resolve(true)})
  })
  assert.equal(exited,true)
  assert.match(await invoke({action:'read',id}),/111222[\s\S]*exited 0/)
})
test('stdin EPIPE rejects its request without uncaught stream errors',async t=>{
  const c=createFastshClient({binaryPath:'fake',spawnImpl(){
    const p=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),kill(){}})
    p.stdin.on('data',line=>{
      const {method,id}=JSON.parse(line)
      if(method==='initialize') p.stdout.write(JSON.stringify({id,result:{}})+'\n')
      if(method==='tools/call') setImmediate(()=>p.stdin.emit('error',Object.assign(new Error('EPIPE'),{code:'EPIPE'})))
    })
    return p
  }})
  t.after(()=>c.dispose())
  await assert.rejects(c.callTool('run',{}, {timeoutMs:200}),/EPIPE/)
  assert.equal(c.getStats().totalCrashes,1)
})

test('cancelled read preserves late output exactly once',{skip:!process.env.DSH_INSTALL_DIR},async t=>{
  const {registryFixture,defineTool}=await import('./fixtures/rc1-tools.mjs')
  const {registerFastshTools}=await import('../lib/fastsh-tools.js')
  const {ctx,tools,refresh}=registryFixture()
  ctx.provide('workingDirectory', { ensure: () => process.cwd() })
  const agent={}
  const {client}=registerFastshTools(ctx,defineTool,()=>true,{enabled:true,replacePwsh:false})
  t.after(()=>{ctx.emit('agent/disposed',{agent});client.dispose()})
  refresh(agent)
  const invoke=(args,signal=new AbortController().signal)=>tools.get('fastsh_session',agent).execute(args,{agent,token:{},signal})
  const started=await invoke({action:'start',cmd:'node -e "setTimeout(()=>console.log(654321),420);setTimeout(()=>{},6000)"',wait_ms:20})
  const id=started.split(' ')[1]
  const ac=new AbortController()
  const read=invoke({action:'read',id,wait_ms:1200},ac.signal)
  setTimeout(()=>ac.abort(new Error('cancel test')),40)
  await assert.rejects(read,/cancel test/)
  await new Promise(r=>setTimeout(r,800))
  assert.match(await invoke({action:'read',id,wait_ms:50}),/654321/)
  assert.doesNotMatch(await invoke({action:'read',id,wait_ms:50}),/654321/)
})

test('foreground quarantine never hides sessions or another agent',{skip:!process.env.DSH_INSTALL_DIR},async t=>{
  const {registryFixture,defineTool}=await import('./fixtures/rc1-tools.mjs')
  const {registerFastshTools}=await import('../lib/fastsh-tools.js')
  const {ctx,tools,refresh}=registryFixture()
  ctx.provide('workingDirectory', { ensure: () => process.cwd() })
  const a={},b={}
  let count=0
  const failing={isHealthy:()=>count<3,callTool:async()=>{count++;throw Error('offline')},dispose(){}}
  const reg=registerFastshTools(ctx,defineTool,()=>true,{enabled:true,replacePwsh:false},{client:failing,cooldownMs:100})
  t.after(()=>{for(const agent of [a,b])ctx.emit('agent/disposed',{agent});reg.client.dispose()})
  refresh(a);refresh(b)
  const invoke=(agent,tool,args)=>tools.get(tool,agent).execute(args,{agent,token:{},signal:new AbortController().signal})
  const id=(await invoke(b,'fastsh_session',{action:'start',cmd:'node -e "setTimeout(()=>{},7000)"',wait_ms:100})).split(' ')[1]
  for(let i=0;i<3;i++) await assert.rejects(invoke(a,'fastsh_run',{cmd:'echo test'}),/offline/)
  refresh(a);refresh(b)
  assert.ok(tools.get('fastsh_session',a))
  assert.equal(tools.get('fastsh_run',a),undefined)
  assert.ok(tools.get('fastsh_run',b))
  assert.match(await invoke(b,'fastsh_session',{action:'kill',id}),/killed/)
  await new Promise(r=>setTimeout(r,150))
  refresh(a)
  assert.match(await invoke(a,'fastsh_run',{cmd:'echo restored'}),/restored/)
  assert.equal(count,3)
})
