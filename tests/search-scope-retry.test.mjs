import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/search-scope.js'
import { official } from '../host.js'

test('scope rejection preserves the limit and suggests a targeted explicit retry only for safe literal prefixes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-scope-'))
  t.after(() => rm(cwd, {recursive:true,force:true}))
  const hooks = {}, spawns = []
  const ctx = { subprocess: {spawn(spec){ spawns.push(spec) }}, tools:{register(){}}, on(name, fn){ hooks[name] = fn },
    get(){}, inject(){}, isolate(){ return {...this,provide(name, impl){this[name]=impl; hooks.spawn = impl.spawn}} } }
  const stock = await official('@deepseek-ai/dsh-tool-fs-search')
  await apply(ctx, {sampleOverCapGlobResults:false,globMaxResults:100,grepMaxMatches:100,grepMaxLineBytes:4096,searchMetaMaxBytes:4096,rawOutputMaxBytes:65536,graceMs:100,stderrMaxBytes:4096,timeoutMs:30000})
  async function invoke(args,name='glob') {
    return hooks['tools/execute']({name,arguments:args},async()=>{
      try{
        const argv = name==='glob'?stock.buildGlobCommand(args):stock.buildGrepCommand(args)
        await hooks.spawn({argv:['rg','--no-config',...argv],cwd,signal:new AbortController().signal})
        return {isError:false}
      }catch(error){return {isError:true,error}}
    })
  }
  await mkdir(join(cwd,'sample_workspace','示例'),{recursive:true})
  assert.equal((await invoke({pattern:'*'})).isError,false)
  assert.ok(spawns.pop().argv.includes('--max-depth=3'))
  for(let i=0;i<512;i++)await writeFile(join(cwd,String(i)),'')
  const args={pattern:'sample_workspace/示例/**/*.md'}
  const refusal=await invoke(args)
  assert.equal(refusal.error.info.code,'AIOS_SEARCH_SCOPE_LIMIT')
  assert.match(refusal.error.message,/path="sample_workspace\/示例"/)
  assert.match(refusal.error.message,/512-entry budget/)
  for(const pattern of ['**/*.md','../private/*.md','C:/private/*','.git/logs/*','a/../private/*','a/CON/*','/absolute/*','a//b/*']){
    const r=await invoke({pattern})
    assert.equal(r.error.info.code,'AIOS_SEARCH_SCOPE_LIMIT')
    assert.doesNotMatch(r.error.message,/path="/)
  }
  assert.doesNotMatch((await invoke(args,'grep')).error.message,/path="/)
  assert.equal(spawns.length,0)
  assert.equal((await invoke({...args,path:'sample_workspace/示例'})).isError,false)
  assert.equal(spawns.length,1)
  assert.deepEqual(spawns[0].argv.slice(-2),['--','sample_workspace/示例'])
})
