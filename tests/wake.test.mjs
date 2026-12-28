import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { official, officialUrl } from '../host.js'
import { registerWake } from '../lib/wake.js'

// Expose three private RC3 types in a separate in-memory module. No disk patches.
const url = officialUrl('@deepseek-ai/dsh-agent-loop') + '?wake-test'
const hook = registerHooks({ load(id, context, next) {
  if (id !== url) return next(id, context)
  const source = readFileSync(new URL(id), 'utf8') + '\nexport { ReactLoopAgent, ReactLoopInbox, inboxProjectionDefinition }'
  return { shortCircuit: true, format: 'module', source }
} })
const { ReactLoopAgent, ReactLoopInbox, inboxProjectionDefinition: projection } = await import(url).finally(() => hook.deregister())
const { defineTool } = await official('@deepseek-ai/dsh-tools')
const { apply: registerJobs } = await official('@deepseek-ai/dsh-tool-jobs')

function fixture() {
  const timers = new Map(), events = [], delivered = [], handlers = {}, cleanup = []
  let now = Date.parse('2030-01-01T00:00:00Z'), seq = 0, state = projection.init(), tool
  const clock = { now: () => now, setTimeout(fn, ms) { timers.set(fn, now + ms); return fn }, clearTimeout(fn) { timers.delete(fn) } }
  const emit = (key, ...args) => handlers[key]?.forEach(fn => fn(...args))
  const session = { id: 'root', header: {}, append(type, data) {
    const event = { type, data, seq: ++seq }
    state = projection.apply(state, event)
    events.push(event)
    emit('session/event', session, event)
    return event
  } }
  const dispatch = { emit: (key, data) => emit(key, {agent, ...data}), serial: async () => {} }
  const agent = Object.assign(Object.create(ReactLoopAgent.prototype), {
    session, id: session.id, lifetimeSignal: new AbortController().signal, phase: { kind: 'idle', lastTurn: 0 },
    dispatch, inbox: new ReactLoopInbox(() => state, session, dispatch),
    loopCtx: { agents: { withInitiator: (_, fn) => fn() } }, ctx: { on: () => () => {} },
    async preStep(target, pos) {
      const messages = this.inbox.claim(target, pos.turn)
      return handlers['agent/pre-step'][0]({ agent, messages }, async () => ({ kind: 'enter', messages }))
    },
    async step({ messages }) {
      for (const message of messages) { delivered.push(message); session.append('user/message', message) }
      return { kind: 'completed' }
    },
  })
  const agents = new Map([[agent.id, agent]])
  agents.list = () => [...agents.values()]
  const ctx = {
    agents, jobs: { list: () => ['j','jj'].map(id => ({id, owner: agent.id, status:'running'})) },
    get(key) { return this[key] }, tools: { include: () => () => {} },
    on(key, fn) { (handlers[key] ??= []).push(fn); return () => {} },
    effect(setup) { const value = setup(); if (typeof value === 'function') cleanup.push(value); else [...value] },
  }
  registerWake(ctx, options => (tool = defineTool(options)), () => true, clock)
  const run = async (action, args = {}) => JSON.parse(await tool.execute({ action, ...args }, { agent }))
  const create = args => run('create', { text: '检查原任务', ...args })
  function advance(ms) {
    now += ms
    for (const [fn, due] of [...timers]) if (now >= due && timers.delete(fn)) fn()
  }
  async function tick(ms) { advance(ms); await agent.whenIdle() }
  function nativeJobs(status = 'running') {
    let notify
    const list = ctx.jobs.list
    ctx.jobs.list = () => list().map(job => ({...job,status}))
    ctx.jobs.read = id => ({ job:{id,output:{}}, chunks:[], result:'native output 42' })
    ctx.jobs.events = { subscribe(_, fn) { notify = fn } }
    ctx.jobs.attachController = ctx.tools.register = () => {}
    ctx.systemPrompt = { section() {}, getSectionOrder() { return 1 } }
    registerJobs(ctx, {})
    return (id, extra = {}, awaited = false) => notify({type:'settled', cause:'producer', awaited,
      job:{id,owner:agent.id,kind:'test',label:'native',status:'completed',output:{total:3000},...extra}})
  }
  const turns = () => events.filter(e => e.type === 'turn/start').length
  return { agent, agents, session, emit, timers, delivered, events, run, create, advance, tick, cleanup, nativeJobs, turns, pre: handlers['agent/pre-step'][0] }
}

test('RC3 followup → durable inbox → wakeDriver → turn → step, internal source only', async () => {
  const f = fixture()
  const a = await f.create({ after_s: 5 })
  assert.equal((await f.create({ after_s: 5 })).wake.id, a.wake.id)
  await f.tick(4999)
  assert.equal(f.events.length, 0)
  await f.tick(1)
  assert.deepEqual(f.events.map(e => e.type), ['agent/inbox/spliced','turn/start','agent/inbox/spliced','step/start','user/message','step/end','turn/end'])
  const [m] = f.delivered
  assert.equal(m.source.kind, 'schedule')
  assert.match(m.content[0].text, /无新用户指令或授权.*无实质变化.*检查原任务/)
  assert.equal((await f.run('list')).left, 7)
  assert.equal((await f.run('list')).wakes[0].status, 'delivered')
})

test('absolute time, invalid date, atomic reschedule, stale callback and cancellation', async () => {
  const f = fixture()
  for (const at of ['2030-01-02T12:00', '2030-02-30T12:00Z', '2029-12-31T23:59Z']) await assert.rejects(f.create({ at }))
  const { wake: { id } } = await f.create({ at: '2030-01-01T08:00:03+08:00' })
  const [stale] = f.timers.keys()
  await assert.rejects(f.run('reschedule', { id, after_s: 0 }))
  await f.run('reschedule', { id, after_s: 4 })
  stale()
  await f.tick(3000)
  await f.run('cancel', { id })
  await f.tick(5000)
  assert.equal(f.events.length, 0)
  await f.create({ at: '2030-01-01T00:00:10Z' })
  await f.tick(2000)
  assert.equal(f.delivered.length, 1)
})

test('periodic skips missed ticks and self-renewal stops after eight', async () => {
  const f = fixture()
  await f.create({ every_s: 60, count: 2 })
  await f.tick(600000)
  assert.equal(f.delivered.length, 1)
  assert.equal((await f.run('list')).wakes[0].status, 'scheduled')
  await f.tick(60000)
  assert.equal((await f.run('list')).wakes[0].status, 'delivered')
  for (let i = 0; i < 6; i++) { await f.create({ after_s: 1 }); await f.tick(1000) }
  assert.equal(f.delivered.length, 8)
  for (const kind of ['goal','schedule','agent-message','runtime-context']) f.session.append('user/message', { source: { kind } })
  assert.equal((await f.run('list')).left, 0)
  await assert.rejects(f.create({ after_s: 1 }), /budget/)
  f.session.append('user/message', { source: { kind: 'user' } })
  assert.equal((await f.run('list')).left, 8)
})

test('job/settled: exact owner, single trigger, rejects foreign jobs', async () => {
  const f = fixture()
  await assert.rejects(f.create({ job_id: 'unknown' }))
  await f.create({ job_id: 'j' })
  const [oldExpiry] = f.timers.keys()
  for (const owner of ['foreign','root','root']) {
    f.session.append('job/settled', { owner, jobId: 'j' })
    if (owner === 'root') oldExpiry()
    await f.tick(0)
    assert.equal(f.delivered.length, owner === 'root' ? 1 : 0)
  }
})

test('queued is not accepted until consumption; stop, discard and cancel reject late receipts', async () => {
  for (const reason of ['stopped','discarded','cancelled']) {
    const f = fixture()
    let queued
    f.agent.followup = m => { queued = m }
    const {wake:{id}} = await f.create({after_s:1})
    await f.tick(1000)
    assert.equal((await f.run('list')).wakes[0].status, 'queued')
    if (reason === 'cancelled') await f.run('cancel',{id})
    if (reason === 'stopped') f.agent.cancel({kind:'user'})
    if (reason === 'discarded') f.emit('agent/inbox/discarded',{agent:f.agent,message:queued})
    f.session.append('user/message',queued)
    assert.equal((await f.run('list')).wakes[0].status,reason)
  }
})

test('RC3 native job wake carries custom reminder in one turn and leaves result intact', async () => {
  const f = fixture(), notify = f.nativeJobs()
  await f.create({job_id:'j'})
  f.session.append('job/settled',{owner:'root',jobId:'j'})
  notify('j')
  await f.agent.whenIdle()
  await f.tick(60000)
  assert.equal(f.turns(),1)
  assert.deepEqual(f.delivered.map(m => m.source.kind),['tool-jobs','schedule'])
  assert.match(f.delivered[0].content[0].text,/background job j .*job_output/)
  assert.equal((await f.run('list')).wakes[0].status,'delivered')
})

test('terminal job registration and reschedule return job_output guidance, no new turn', async () => {
  const f = fixture()
  f.nativeJobs('completed')
  const result = await f.create({job_id:'j'})
  assert.equal(result.scheduled,false)
  assert.match(result.hint,/job_output/)
  assert.equal(f.timers.size,0)
  const {wake:{id}} = await f.create({after_s:60})
  assert.equal((await f.run('reschedule',{id,job_id:'j'})).scheduled,false)
  await f.tick(0)
  assert.equal(f.turns(),0)
  assert.equal((await f.run('list')).wakes[0].status,'scheduled')
  await f.run('cancel',{id})
})

test('inline and truncated native notices share one turn; suppressed notice uses fallback once', async () => {
  for (const mode of ['inline','truncated','suppressed']) {
    const f = fixture(), notify = f.nativeJobs()
    await f.create({job_id:'j'})
    f.session.append('job/settled',{owner:'root',jobId:'j'})
    notify('j',mode === 'inline' ? {output:{total:8}} : {outputLimitBytes:8},mode === 'suppressed')
    await f.agent.whenIdle()
    await f.tick(0)
    await f.tick(60000)
    assert.equal(f.turns(),1)
    assert.equal(f.delivered.filter(m => m.source.kind === 'schedule').length,1)
    if (mode === 'inline') assert.match(f.delivered[0].content[0].text,/native output 42/)
    if (mode === 'truncated') assert.equal(f.delivered[0].content[0].text,'job_list')
    if (mode === 'suppressed') assert.equal(f.delivered.length,1)
    assert.equal((await f.run('list')).wakes[0].status,'delivered')
  }
})

test('busy native injection handles concurrent jobs and unrelated notices in the existing turn', async () => {
  const f = fixture(), notify = f.nativeJobs()
  for (const id of ['j','jj']) await f.create({job_id:id})
  const step = f.agent.step.bind(f.agent)
  f.agent.step = async decision => {
    if (!f.delivered.length) {
      for (const id of ['j','jj']) f.session.append('job/settled',{owner:'root',jobId:id})
      for (const id of ['other','jj','j']) notify(id)
      f.advance(0)
    }
    return step(decision)
  }
  f.agent.followup({id:'human',source:{kind:'user'}})
  await f.agent.whenIdle()
  await f.tick(60000)
  assert.equal(f.turns(),1)
  assert.equal(f.delivered.filter(m => m.source.kind === 'tool-jobs').length,3)
  assert.deepEqual((await f.run('list')).wakes.map(r => r.status),['delivered','delivered'])
  assert.equal(f.delivered.filter(m => m.source.kind === 'schedule').length,2)
})

test('cancel before or during native wake preserves original notification and unrelated job', async () => {
  for (const before of [true,false]) {
    const f = fixture(), notify = f.nativeJobs()
    const {wake:{id}} = await f.create({job_id:'j'})
    await f.create({job_id:'jj'})
    f.session.append('job/settled',{owner:'root',jobId:'j'})
    if (before) await f.run('cancel',{id})
    notify('j')
    if (!before) await f.run('cancel',{id})
    await f.agent.whenIdle()
    await f.tick(60000)
    assert.equal(f.turns(),1)
    assert.deepEqual(f.delivered.map(m => m.source.kind),['tool-jobs'])
    assert.deepEqual((await f.run('list')).wakes.map(r => r.status),['cancelled','waiting'])
  }
})

test('idle cancellation, paused goal, archive, disposal and identity replacement invalidate timers', async () => {
  for (const stop of [f => f.agent.cancel({kind:'user'}), f => f.emit('goal/changed', { agent: f.agent, change: {operation:'pause'} }),
    f => f.emit('workspace/session-stop', {sessionId:'root'}), f => f.emit('agent/disposed',{agent:f.agent}),
    f => f.agents.set('root',{}), f => f.cleanup.forEach(fn => fn())]) {
    const f = fixture()
    await f.create({ after_s: 1 })
    stop(f)
    await f.tick(1000)
    assert.equal(f.events.length, 0)
    assert.equal(f.timers.size, 0)
  }
})

test('cancel after claim, reject stale replay, preserve unrelated input', async () => {
  const f = fixture()
  await f.create({ every_s: 60 })
  f.advance(60000)
  const message = f.events[0].data.inserted[0]
  f.agent.cancel({kind:'user'}, {keepInbox:true})
  await f.agent.whenIdle()
  await f.tick(60000)
  assert.equal(f.delivered.length, 0)
  f.agent.followup(message)
  await f.agent.whenIdle()
  assert.equal(f.delivered.length, 0)
  f.agent.followup({ ...message, id: 'human', source: {kind:'user'} })
  await f.agent.whenIdle()
  assert.equal(f.delivered[0].id, 'human')
})

test('empty list leaves agent untouched, cancellation during pre-step drops attached meter', async () => {
  const f = fixture()
  await f.run('list')
  assert.equal(Object.hasOwn(f.agent, 'cancel'), false)
  let queued
  f.agent.followup = message => { queued = message }
  await f.create({after_s: 1})
  await f.tick(1000)
  const result = await f.pre({agent: f.agent, messages: [queued]}, async () => {
    f.agent.cancel({kind:'user'})
    return {kind:'enter', messages: [queued, {id: 'meter', source:{kind:'aios-meter'}}]}
  })
  assert.equal(result.kind, 'reject')
})

test('long maintenance coalesces missed periods, keeps budget and caps retry delay at 160s', async () => {
  const f = fixture()
  await f.create({ every_s: 60, count: 3 })
  f.agent.phase = { kind: 'maintenance' }
  for (const delay of [60,5,10,20,40,80,160,160]) {
    await f.tick(delay * 1000)
    assert.equal(f.timers.size, 1)
  }
  const { left, wakes: [row] } = await f.run('list')
  assert.deepEqual([left, row.remaining, row.status, row.retries], [8,3,'deferred',8])
  f.agent.phase = { kind: 'idle', lastTurn: 0 }
  await f.tick(3600000)
  assert.equal(f.delivered.length, 1)
  await f.tick(59999)
  assert.equal(f.delivered.length, 1)
  await f.tick(1)
  await f.tick(60000)
  assert.equal(f.delivered.length, 3)
  assert.equal((await f.run('list')).left, 5)
  assert.equal(f.timers.size, 0)
})

test('deferred one-shot wakes on idle, cancel and stop disarm stale retries', async () => {
  for (const action of ['idle','cancel','stop']) {
    const f = fixture()
    const {wake:{id}} = await f.create({after_s: 1})
    f.agent.phase = {kind:'maintenance', abort: new AbortController()}
    for (const delay of [1,5,10,20,40,80,160,160]) await f.tick(delay * 1000)
    const [stale] = f.timers.keys()
    if (action === 'cancel') await f.run('cancel',{id})
    if (action === 'stop') f.agent.cancel({kind:'user'})
    f.agent.phase = {kind:'idle', lastTurn:0}
    f.emit('agent/status',{agent:f.agent,status:'idle'})
    stale()
    await f.tick(0)
    await f.tick(3600000)
    assert.equal(f.delivered.length, action === 'idle' ? 1 : 0)
    assert.equal((await f.run('list')).left, action === 'idle' ? 7 : 8)
    assert.equal(f.timers.size, 0)
  }
})

test('side and delegated sessions cannot arm, rewind remains local, wrong fields fail', async () => {
  const f = fixture()
  for (const origin of ['side','subagent']) {
    f.session.header.origin = origin
    await assert.rejects(f.create({after_s:1}))
  }
  f.session.header.origin = 'rewind'
  await assert.rejects(f.create({after_s:1,other:true}))
  await assert.rejects(f.run('list',{after_s:1}))
  assert.equal(f.timers.size, 0)
  await f.create({after_s:1})
  await f.tick(1000)
  assert.equal(f.delivered.length, 1)
})

test('no duplicate replay after ambiguous delivery failure', async () => {
  const f = fixture()
  let calls = 0
  f.agent.followup = () => { calls++; throw Error('unknown delivery') }
  await f.create({ every_s: 60 })
  await f.tick(60000)
  await f.tick(60000)
  assert.equal(calls, 1)
  assert.equal((await f.run('list')).wakes[0].status, 'failed')
})
