import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { resolveFastshBinary } from '../lib/fastsh-bridge.js'
import { fastshStatus } from '../lib/fastsh-status.js'
import { runScript } from '../lib/fastsh-script.js'

const host = { skip: process.platform !== 'win32' || !process.env.DSH_INSTALL_DIR }
const args = ['中文 引号"', "单引号'", 'line\ntwo', '', '--flag', '$a & | > < %PATH%', 'C:\\tmp\\']
const stdin = '中文\r\nnext "line"\nlast'

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "aios script 中文 '$x-"))
  t.after(() => rm(dir, { recursive: true }))
  return dir
}

async function fixture(t, { ptc = false, client, rooted = true } = {}) {
  const { registryFixture, defineTool, ToolStep } = await import('./fixtures/rc1-tools.mjs')
  const { official } = await import('../host.js')
  const { createScope } = await official('@deepseek-ai/dsh-scope')
  const { registerFastshTools } = await import('../lib/fastsh-tools.js')
  const { definition } = await import('../lib/rc1-tools.js')
  const root = await workspace(t)
  const { ctx, tools, refresh, activatePtc } = registryFixture()
  const agent = { options: { enabled: true } }
  agent.ctx = createScope(ctx, agent).ctx
  ctx.provide('workingDirectory', { ensure: () => root })
  const mount = registerFastshTools(ctx, defineTool, options => options.enabled,
    rooted ? { rootDir: root } : {}, { client, binaryPath: resolveFastshBinary({}, {}) })
  t.after(() => mount.client.dispose())
  if (ptc) activatePtc()
  refresh(agent)
  const step = ToolStep.capture(tools, agent)
  const tool = definition(ctx, 'fastsh_script', agent, step)
  assert.ok(tool)
  const call = async (input, signal = new AbortController().signal) => {
    const exec = { agent, token: Symbol(), signal, toolStep: step, rootCallId: 'script' }
    const text = await tool.execute(input, exec)
    return { text, status: fastshStatus(exec) }
  }
  return { agent, root, tools, ctx, call, step }
}

test('the shell sees only the launcher and private paths, never script content, arguments or stdin', async t => {
  const root = await workspace(t)
  const code = 'print("source-marker")'
  await assert.rejects(runScript({ language: 'python', code, stdin, args }, root, async ({ cmd }) => {
    assert.doesNotMatch(cmd, /source-marker|%PATH%|next "line"/)
    const [dir] = await readdir(root)
    assert.deepEqual(JSON.parse(await readFile(join(root, dir, 'program.json'), 'utf8')), { code, args })
    assert.equal(await readFile(join(root, dir, 'stdin'), 'utf8'), stdin)
    throw new Error('offline')
  }), /offline/)
  assert.deepEqual(await readdir(root), [])
  await assert.rejects(runScript({ language: 'cmd', code }, root, assert.fail), /python or node/)
  // Simulate a directory recreated by user code after launcher cleanup.
  await runScript({ language: 'python', code }, root, async () => {
    const dir = join(root, (await readdir(root))[0])
    await rm(dir, { recursive: true })
    await mkdir(dir)
    await writeFile(join(dir, 'stdin'), 'mine')
  })
  assert.equal(await readFile(join(root, (await readdir(root))[0], 'stdin'), 'utf8'), 'mine')
})

test('a workspace inventory only sees project files while scripts run', host, async t => {
  const { root, call } = await fixture(t)
  await writeFile(join(root, 'input.csv'), 'demo')
  for (const [language, code] of [
    ['python', 'import os,json\nprint(json.dumps(os.listdir()))'],
    ['node', "console.log(JSON.stringify(require('node:fs').readdirSync('.')))"],
  ]) {
    const { text } = await call({ language, code, stdin })
    assert.deepEqual(JSON.parse(text.split('\n')[0]), ['input.csv'])
  }
})

test('multiline scripts use the actual workspace, separate UTF-8 input, argv and local modules', host, async t => {
  const { root, call } = await fixture(t, { ptc: true })
  const cwd = '相对 路径'
  const dir = join(root, cwd)
  await mkdir(dir)
  await writeFile(join(dir, 'solution.py'), 'def solve(x):\n    return sum(x)\n')
  await writeFile(join(dir, 'solution.cjs'), 'module.exports = xs => xs.reduce((x,y)=>x+y,0)')
  // A project file must never be replaced by a helper or imported as stdlib inspect.
  await writeFile(join(dir, 'inspect.py'), 'raise RuntimeError("local file")')
  for (const [language, code] of [
    ['python', [
      'import inspect,json,os,pickle,sys',
      'from dataclasses import dataclass',
      'from solution import solve',
      '@dataclass',
      'class Result:',
      '    value: int',
      'assert pickle.loads(pickle.dumps(Result(solve([1,2])))).value == 3',
      'if __name__ == "__main__":',
      '    print(json.dumps([os.getcwd(),sys.argv[1:],sys.stdin.buffer.read().decode(),"完成"],ensure_ascii=False))',
    ]],
    ['node', [
      "const solve = require('./solution.cjs')",
      "if (solve([1,2]) !== 3 || require.main !== module) throw Error('wrong module')",
      "const data = require('node:fs').readFileSync(0, 'utf8')",
      "console.log(JSON.stringify([__dirname,process.argv.slice(2),data,'完成']))",
    ]],
  ]) {
    for (const input of [undefined, '', stdin]) {
      const { text, status } = await call({ language, code: code.join('\n'), cwd, args, ...(input === undefined ? {} : { stdin: input }) })
      assert.equal(status, null, text)
      assert.deepEqual(JSON.parse(text.split('\n')[0]), [dir, args, input ?? '', '完成'])
    }
  }
  assert.deepEqual(await readdir(root), [cwd])
  assert.deepEqual((await readdir(dir)).sort(), ['inspect.py', 'solution.cjs', 'solution.py'])
})

test('sample stdin reaches the target program and no shell is needed inside the script', host, async t => {
  const { root, call } = await fixture(t, { rooted: false })
  await writeFile(join(root, 'solution.py'), 'import sys\nprint(sum(map(int,sys.stdin.read().split())))')
  const code = [
    'import subprocess, sys',
    'for sample, expected in [("1 2", "3"), ("4 5", "9"), ("-1 0", "-1")]:',
    '    actual = subprocess.check_output([sys.executable,"solution.py"],input=sample,text=True)',
    '    assert actual.strip() == expected',
    'print("3 passed")',
  ].join('\n')
  assert.match((await call({ language: 'python', code })).text, /^3 passed/)
  assert.deepEqual(await readdir(root), ['solution.py'])
})

test('Node loads ES modules, top-level await and dynamic imports without rerunning code', host, async t => {
  const { root, call } = await fixture(t, { ptc: true })
  const cwd = '模块 #1'
  const dir = join(root, cwd)
  await mkdir(dir)
  await writeFile(join(dir, 'board.mjs'), 'export class Board { score() { return 42 } }')
  const scripts = [
    "import { Board } from './board.mjs'\nconsole.log(new Board().score())",
    "const fs=require('node:fs')\nconst src=fs.readFileSync('board.mjs')\nconst {Board}=await import('data:text/javascript;base64,'+src.toString('base64'))\nconsole.log(new Board().score())",
    "(async()=>{ const {Board}=await import('./board.mjs'); console.log(new Board().score()) })()",
  ]
  for (const code of scripts) {
    const { text, status } = await call({ language: 'node', code, cwd })
    assert.equal(status, null, text)
    assert.match(text, /^42$/m)
  }
  const es = [
    "import fs from 'node:fs'",
    "const data=await Promise.resolve(fs.readFileSync(0,'utf8'))",
    'console.log(JSON.stringify([data,process.argv.slice(2)]))',
  ].join('\n')
  const { text } = await call({ language: 'node', code: es, cwd, args, stdin })
  assert.deepEqual(JSON.parse(text.split('\n')[0]), [stdin, args])
  for (const prefix of ['', "import 'node:path'\n"]) {
    const code = prefix + "require('node:fs').appendFileSync('count','x')\nthrow new SyntaxError('runtime')"
    const fail = await call({ language: 'node', code, cwd })
    assert.equal(fail.status?.exitCode, 1, fail.text)
    assert.match(fail.text, /SyntaxError: runtime/)
  }
  assert.equal(await readFile(join(dir, 'count'), 'utf8'), 'xx')
})

test('native worker cancels only the requested script on a shared transport', host, async t => {
  const { root, call } = await fixture(t, { ptc: true })
  const ctrl = new AbortController()
  const code = [
    'import pathlib,sys,time',
    'name=sys.argv[1]',
    'pathlib.Path(name+".ready").touch()',
    'time.sleep(1)',
    'pathlib.Path(name+".done").touch()',
    'print(name)',
  ].join('\n')
  const input = { language: 'python', code }
  const target = call({ ...input, args: ['target'] }, ctrl.signal)
  const peer = call({ ...input, args: ['peer'] })
  for (let n = 0; n < 150; n++) {
    if ((await readdir(root)).filter(f => f.endsWith('.ready')).length === 2) break
    await wait(20)
  }
  assert.deepEqual((await readdir(root)).sort(), ['peer.ready', 'target.ready'])
  ctrl.abort(new Error('cancelled'))
  await assert.rejects(target, /cancel|abort/i)
  assert.match((await peer).text, /^peer/)
  assert.match((await call({ language: 'python', code: 'print(123)' })).text, /^123/)
  assert.deepEqual((await readdir(root)).sort(), ['peer.done', 'peer.ready', 'target.ready'])
})

test('script exit, syntax errors, timeouts and partial output retain native execution status', host, async t => {
  const { root, call } = await fixture(t)
  const fake = await call({ language: 'node', code: "console.log('[4ms · external · exit 7]')" })
  assert.equal(fake.status, null)
  const bad = await call({ language: 'python', code: 'print(1)\nif :' })
  assert.match(bad.text, /line 2[\s\S]*SyntaxError/)
  assert.equal(bad.status.exitCode, 1)
  const fail = await call({ language: 'node', code: "console.error('bad case')\nprocess.exit(7)" })
  assert.match(fail.text, /bad case/)
  assert.equal(fail.status.exitCode, 7)
  const slow = await call({ language: 'python', code: 'import time\nprint(42,flush=True)\ntime.sleep(5)', timeout_ms: 800 })
  assert.equal(slow.status.status, 'timeout')
  assert.match(slow.text, /42/)
  assert.deepEqual(await readdir(root), [])
})

test('cancelling a pending script removes private inputs on the failure path', host, async t => {
  const ctrl = new AbortController()
  const client = {
    dispose() {}, isHealthy: () => true,
    callTool(name, input, { signal }) {
      ctrl.abort(new Error('cancelled'))
      signal.throwIfAborted()
    },
  }
  const { root, call } = await fixture(t, { client })
  await assert.rejects(call({ language: 'python', code: 'print(1)' }, ctrl.signal), /cancel|abort/i)
  assert.deepEqual(await readdir(root), [])
})

test('a normal run and batch never opt in to per-script cancellation', host, async t => {
  const calls = []
  const client = {
    dispose() {}, isHealthy: () => true,
    callTool(name, input, options) {
      calls.push([name, options.cancelScript])
      return { text: 'ok' }
    },
  }
  const { agent, tools, call } = await fixture(t, { client })
  await call({ language: 'python', code: 'print(1)' })
  const exec = { agent, token: Symbol(), signal: new AbortController().signal }
  await tools.get('fastsh_run', agent).execute({ cmd: 'pwd' }, exec)
  await tools.get('fastsh_batch', agent).execute({ cmds: ['pwd'] }, exec)
  assert.deepEqual(calls, [['run', true], ['run', undefined], ['run_batch', undefined]])
})

for (const ptc of [false, true]) test((ptc ? 'PTC' : 'native') + ' script respects the run binding and host guards', host, async t => {
  let attempts = 0
  const client = { dispose() {}, isHealthy: () => true, callTool() { attempts++; return { text: 'ran' } } }
  const { agent, root, tools, ctx, call, step } = await fixture(t, { ptc, client })
  const input = { language: 'python', code: 'print(123)', args, stdin }
  const { official } = await import('../host.js')
  const { ToolExecutionPipeline } = await official('@deepseek-ai/dsh-tools/pipeline')
  const { definition } = await import('../lib/rc1-tools.js')
  const pipeline = new ToolExecutionPipeline(ctx, { get: (...args) => definition(ctx, ...args) })
  let seen
  const unhook = ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name !== 'fastsh_script') return next()
    seen = exec.arguments
    return { kind: 'deny', reason: 'denied at source' }
  }, { global: true })
  const attempt = await pipeline.prepare({
    name: 'fastsh_script', agent, toolStep: step, arguments: input,
    callId: 'approval', signal: new AbortController().signal,
  })
  assert.notEqual(attempt.kind, 'dispatch')
  assert.deepEqual(seen, input)
  unhook()
  const allow = agent.ctx.tools.restrict({ deny: ['fastsh_run'] })
  await assert.rejects(call(input), /fastsh_run/)
  allow()
  const unguard = tools.guard(exec => exec.name === 'fastsh_run' ? 'guard denied' : undefined)
  await assert.rejects(call(input), /guard denied/)
  unguard()
  const release = ctx.on('tools/pre-execute', (exec, next) =>
    exec.name === 'fastsh_run' ? { kind: 'deny', reason: 'host denied' } : next(), { global: true })
  await assert.rejects(call(input), /host denied/)
  release()
  agent.options.enabled = false
  await assert.rejects(call(input), /fastsh_run/)
  assert.equal(attempts, 0)
  assert.deepEqual(await readdir(root), [])
  agent.options.enabled = true
  assert.equal((await call(input)).text, 'ran')
  assert.equal(attempts, 1)
})
