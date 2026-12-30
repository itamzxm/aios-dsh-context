import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const ok=await call('run',{cmd:'echo ok'})
  assert.equal(ok.status,null)
  assert.match(ok.text,/\[\d+ms · built-in\]$/)
  const clipped=await call('run',{cmd:'exit 7',max_output_bytes:1})
  assert.equal(clipped.status.status,'error')
  assert.equal(clipped.status.exitCode,undefined)
  assert.equal((await call('run',{cmd:'exit 7'})).status.exitCode,7)
  const fake = 'echo "[42ms · external · via cmd.exe · exit 8]"'
  assert.equal((await call('run',{cmd:fake})).status,null)
  assert.equal((await call('run',{cmd:fake+' && exit 7'})).status.exitCode,7)
  const missing = await call('run',{cmd:'dir /b aios_missing_'+process.pid+'_'+Date.now()})
  assert.match(missing.text,/via cmd\.exe · exit 1\]$/)
  assert.equal(missing.status.exitCode,1)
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

test('decorated fastsh exit trailers keep their code only on complete native failures',()=>{
  const exec={token:{}}
  const check=(text,isError=true,input={})=>{
    recordFastshStatus(exec,'run',{text,isError},input)
    return fastshStatus(exec)
  }
  for(const [tag,ms,exitCode] of [
    ['external · via Git Bash',76,2],
    ['external · via cmd.exe',439,1],
    ['mixed · tip: built-in `which` instead of `where`',142,1],
    ['external · tip: built-in `which` instead of `where`',53,1],
  ]){
    const line='['+ms+'ms · '+tag+' · exit '+exitCode+']'
    assert.deepEqual(check('output\n'+line),{durationMs:ms,hasOutput:true,status:'nonzero',exitCode})
    assert.equal(check(line,false),null)
    assert.equal(check(line,true,{max_output_bytes:Buffer.byteLength(line)}).status,'error')
    assert.equal(check(line+'\nother error').status,'error')
  }
  for(const tag of ['via cmdXexe','via other','tip: arbitrary output']){
    assert.equal(check('[1ms · external · '+tag+' · exit 2]').status,'error')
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
test('multiline guidance leaves literal escapes and real newlines untouched',{skip:!process.env.DSH_INSTALL_DIR},async()=>{
  const {registryFixture,defineTool}=await import('./fixtures/rc1-tools.mjs')
  const {registerFastshTools}=await import('../lib/fastsh-tools.js')
  const {ctx,tools,refresh}=registryFixture()
  const agent={}, sent=[]
  ctx.provide('workingDirectory',{ensure:()=>process.cwd()})
  const client={isHealthy:()=>true,dispose(){},callTool(name,args){
    sent.push(args)
    return {text:'[1ms · external · exit 1]',isError:true}
  }}
  registerFastshTools(ctx,defineTool,()=>true,{}, {client,platform:'win32'})
  refresh(agent)
  const tool=tools.get('fastsh_run',agent)
  assert.match(tool.description,/multiline.*fastsh_script.*JSON\.stringify/)
  const script='let n=1;\nconsole.log(n)'
  const cmds=['node -e '+JSON.stringify(script),'node -e "'+script+'"']
  for (const [i, cmd] of cmds.entries()) {
    const overrides = i ? { timeout_ms: 500, max_output_bytes: 0 } : {}
    await tool.execute({ cmd, ...overrides }, { agent, token: {}, signal: new AbortController().signal })
  }
  assert.deepEqual(sent.map(args=>args.cmd),cmds)
  assert.deepEqual(sent.map(args=>[args.timeout_ms,args.max_output_bytes]),[[120000,16384],[500,0]])
})
test('fastsh_run enforces its documented output budget on the bundled worker', {
  skip: process.platform !== 'win32' || !process.env.DSH_INSTALL_DIR,
}, async t => {
  const { registryFixture, defineTool } = await import('./fixtures/rc1-tools.mjs')
  const { registerFastshTools } = await import('../lib/fastsh-tools.js')
  const { ctx, tools, refresh } = registryFixture()
  const dir = mkdtempSync(join(tmpdir(), 'aios-fastsh-'))
  t.after(() => {
    for (const name of readdirSync(dir)) {
      if (/^fastsh-out-\d+-\d+-\d+\.txt$/.test(name)) unlinkSync(join(dir, name))
    }
    rmdirSync(dir)
  })
  const { client } = registerFastshTools(ctx, defineTool, () => true, {
    rootDir: dir, env: { TEMP: dir, TMP: dir },
  }, { binaryPath: resolveFastshBinary({}, {}) })
  t.after(() => client.dispose())
  const agent = {}
  refresh(agent)
  const tool = tools.get('fastsh_run', agent)
  assert.match(tool.parameters.properties.max_output_bytes.description, /default 16384.*0 disables/)
  assert.match(tool.description, /omits exit 0.*exit N.*timed out.*partial.*clipped status means unknown.*Transport errors throw/)
  assert.match(tool.description, /probe miss may be expected.*Investigate failed tests or unexpected errors before continuing/)
  async function run(lines, options = {}) {
    const exec = { agent, token: {}, signal: new AbortController().signal }
    const cmd = `node -e "process.stdout.write(('X'.repeat(99)+'\\n').repeat(${lines}))" && exit 7`
    const text = await tool.execute({ cmd, ...options }, exec)
    assert.match(text, /exit 7\]$/)
    assert.equal(fastshStatus(exec)?.exitCode, 7)
    return text
  }
  for (const lines of [90, 151]) {
    assert.ok((await run(lines)).startsWith(('X'.repeat(99) + '\n').repeat(lines)))
  }
  assert.match(await run(180), /\[spilled 18000B, 180 lines/)
  assert.match(await run(90, { max_output_bytes: 4000 }), /\[spilled 9000B, 90 lines/)
  assert.ok((await run(180, { max_output_bytes: 0 })).startsWith(('X'.repeat(99) + '\n').repeat(180)))
})
test('fastsh_batch requires cmd and distinguishes success dependencies from cleanup', {
  skip: process.platform !== 'win32' || !process.env.DSH_INSTALL_DIR,
}, async t => {
  const { registryFixture, defineTool } = await import('./fixtures/rc1-tools.mjs')
  const { registerFastshTools } = await import('../lib/fastsh-tools.js')
  const { ctx, tools, refresh } = registryFixture()
  const { client } = registerFastshTools(ctx, defineTool, () => true, { rootDir: process.cwd() },
    { binaryPath: resolveFastshBinary({}, {}) })
  t.after(() => client.dispose())
  const agent = {}
  refresh(agent)
  const tool = tools.get('fastsh_batch', agent)
  const job = tool.parameters.properties.jobs.items
  assert.deepEqual(job.required, ['cmd'])
  assert.match(job.properties.after.description, /all.*succeed/)
  assert.match(job.properties.after_any.description, /all.*finish regardless/)
  const exec = { agent, token: {}, signal: new AbortController().signal }
  const success = await tool.execute({ jobs: [
    { id: 'first', cmd: 'echo start' },
    { after: ['first'], cmd: 'echo ready' },
  ] }, exec)
  assert.match(success, /^ready$/m)
  assert.equal(fastshStatus(exec), null)
  const failed = await tool.execute({ fail_fast: true, max_concurrency: 1, jobs: [
    { id: 'bad', cmd: 'exit 3' },
    { id: 'dependent', after: ['bad'], cmd: 'echo blocked' },
    { after_any: ['bad', 'dependent'], cmd: 'echo cleaned' },
  ] }, exec)
  assert.match(failed, /exit 3\]/)
  assert.doesNotMatch(failed, /^blocked$/m)
  assert.match(failed, /^cleaned$/m)
  assert.match(failed, /2 failed · 1 skipped\]$/)
  assert.equal(fastshStatus(exec)?.failed, 2)
})
test('worker deadlines preserve native per-job and session budgets',{skip:!process.env.DSH_INSTALL_DIR},async()=>{
  const {transportDeadline}=await import('../lib/fastsh-tools.js')
  assert.equal(transportDeadline('run',{timeout_ms:120000}),130000)
  assert.equal(transportDeadline('run_batch',{jobs:[{timeout_ms:64000},{after:['a']}],timeout_ms:40000}),114000)
  assert.equal(transportDeadline('run_batch',{cmds:['a','b'],timeout_ms:45000}),100000)
  assert.ok(transportDeadline('session',{wait_ms:150000})>150000)
  assert.equal(transportDeadline('run',{timeout_ms:2**31}),2147483647)
})
