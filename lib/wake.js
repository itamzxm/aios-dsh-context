import { randomUUID } from 'node:crypto'
import { official } from '../host.js'
import { registerWhen } from './rc1-tools.js'

const { createUserMessage } = await official('@deepseek-ai/dsh-llm')
const marker = '[AIOS self-wake v1] '
const budget = 8
const active = row => ['scheduled', 'waiting', 'deferred'].includes(row.status)
const liveRow = row => active(row) || row.status === 'queued'
const ours = m => m.source?.kind === 'schedule' && m.content?.[0]?.text?.startsWith(marker)
function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error(`Expected integer ${min}..${max}`)
  return value
}
function absolute(value, now) {
  const parts = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.exec(value)
  const time = Date.parse(value)
  if (!parts || !(time > now) || +parts[3] > new Date(Date.UTC(+parts[1], +parts[2], 0)).getUTCDate()) {
    throw Error('Expected a future ISO timestamp with Z or explicit offset')
  }
  return time
}

// State belongs to an exact live Agent, never to a resumable session id.
export function registerWake(ctx, defineTool, permit, clock = { now: Date.now, setTimeout, clearTimeout }) {
  const states = new Map()
  const current = id => ctx.get('agents')?.get(id)
  const eligible = agent => {
    try {
      const header = agent?.session?.header
      // A rewind gets fresh state and can only schedule against its own live agent.
      return !!header && current(agent.id) === agent && !header.delegationDepth &&
        (header.origin === undefined || header.origin === 'rewind') &&
        !agent.lifetimeSignal?.aborted && typeof agent.followup === 'function' &&
        permit(agent.model?.current?.() ?? agent.options ?? {})
    } catch { return false }
  }
  function pending(state, id) {
    if (!state || !id) return
    for (const row of state.rows.values()) if (row.pending === id) return row
  }
  function withdraw(agent, row, status) {
    clock.clearTimeout(row.timer)
    row.status = status
    const id = row.pending
    delete row.pending
    if (id) {
      try { agent.inbox.remove(id) } catch { /* claimed messages are checked again at pre-step */ }
    }
  }
  function stop(agent, reason = 'stopped') {
    const state = states.get(agent)
    if (!state) return
    for (const row of state.rows.values()) if (liveRow(row)) withdraw(agent, row, reason)
  }
  function dispose(agent) {
    stop(agent)
    const state = states.get(agent)
    state?.restore?.()
    states.delete(agent)
  }
  function getState(agent) {
    if (states.has(agent)) return states.get(agent)
    const state = { rows: new Map(), left: budget }
    // RC3 cancel() while idle emits no turn/end. Keep the hook instance-local.
    const cancel = agent.cancel
    const own = Object.getOwnPropertyDescriptor(agent, 'cancel')
    function wrapped(...args) {
      stop(agent)
      return cancel.apply(this, args)
    }
    if (typeof cancel !== 'function') throw Error('Missing agent cancellation hook')
    Object.defineProperty(agent, 'cancel', { configurable: true, writable: true, value: wrapped })
    state.restore = () => {
      if (agent.cancel !== wrapped) return
      if (own) Object.defineProperty(agent, 'cancel', own)
      else delete agent.cancel
    }
    states.set(agent, state)
    return state
  }
  function queue(state, row) {
    const text = marker + '内部提醒，无新用户指令或授权。按原任务和当前权限处理，停止要求优先。' +
      (row.quiet ? '无实质变化时请勿主动汇报。' : '') + JSON.stringify({ id: row.id, job_id: row.job_id, text: row.text })
    const message = createUserMessage({ source: { kind: 'schedule', form: 'notice', summary: 'AIOS self-wake' }, content: [{ type: 'text', text }] })
    row.pending = message.id
    state.left--
    row.remaining--
    row.last = clock.now()
    row.status = 'queued'
    clock.clearTimeout(row.timer)
    return message
  }
  function arm(agent, state, row, at) {
    const delay = Math.max(0, Math.min(2147483647, at - clock.now()))
    const timer = row.timer = clock.setTimeout(() => {
      if (row.timer !== timer || states.get(agent) !== state || state.rows.get(row.id) !== row || !active(row)) return
      try {
        if (!eligible(agent)) return dispose(agent)
        if (clock.now() < at) return arm(agent, state, row, at)
        if (row.status === 'waiting') { row.status = 'expired'; return }
        if (state.left <= 0) return stop(agent, 'limit')
        if (agent.status !== 'idle' || agent.phase?.kind === 'maintenance' || agent.inbox.hasPending || [...state.rows.values()].some(r => r.pending)) {
          // One pending occurrence per wake. Maintenance can outlast any fixed retry count.
          row.status = 'deferred'
          arm(agent, state, row, clock.now() + 5000 * 2 ** Math.min(row.retries++, 5))
          return
        }
        // followup commits before dispatching the driver. Never replay an ambiguous throw.
        agent.followup(queue(state, row))
      } catch (error) {
        if (liveRow(row)) withdraw(agent, row, 'failed')
        stop(agent)
        ctx.logger?.warn?.(`AIOS wake ${row.id} failed: ${String(error)}`)
      }
    }, delay)
    row.timer?.unref?.()
  }
  function run(input, { agent, signal }) {
    signal?.throwIfAborted()
    if (!eligible(agent)) throw Error('Wake needs the live original main agent')
    const { action, id, after_s, every_s, at, count, job_id } = input
    const allowed = ['action']
    if (action === 'cancel' || action === 'reschedule') allowed.push('id')
    if (action === 'create' || action === 'reschedule') allowed.push('after_s', 'every_s', 'at', 'count', 'job_id', 'text', 'quiet')
    for (const key of Object.keys(input)) if (!allowed.includes(key)) throw Error(`Unexpected ${action} field: ${key}`)
    if (action === 'list' && !states.has(agent)) return { left: budget, wakes: [] }
    const state = getState(agent)
    const old = state.rows.get(id)
    const view = ({ timer, key, pending, ...row }) => ({ ...row, due: active(row) ? new Date(row.due).toISOString() : undefined })
    const result = row => ({ left: state.left, wake: view(row) })
    if (action === 'list') return { left: state.left, wakes: Array.from(state.rows.values(), view) }
    if (action !== 'create' && (!old || !liveRow(old))) throw Error('No active wake with this id')
    if (action === 'cancel') {
      withdraw(agent, old, 'cancelled')
      return result(old)
    }
    if (!['create', 'reschedule'].includes(action)) throw Error('Invalid wake action')
    if (!state.left) throw Error('Wake budget exhausted until the next human message')
    const text = input.text ?? old?.text
    const quiet = input.quiet ?? old?.quiet ?? true
    if (typeof text !== 'string' || !text.trim() || text.length > 500 || typeof quiet !== 'boolean') throw Error('Expected text (1..500) and optional quiet boolean')
    if ([after_s, every_s, at, job_id].filter(v => v !== undefined).length !== 1) throw Error('Choose exactly one trigger')
    if (count !== undefined && every_s === undefined) throw Error('count requires every_s')
    const now = clock.now()
    const interval = every_s === undefined ? undefined : integer(every_s, 60, 2592000) * 1000
    const remaining = interval ? integer(count ?? Math.min(3, state.left), 1, state.left) : 1
    let due
    if (job_id !== undefined) {
      const job = ctx.get('jobs')?.list(agent.id).find(j => j.owner === agent.id && j.id === job_id)
      if (!job) throw Error('Expected a job owned by this session')
      if (!['running', 'stopping'].includes(job.status)) {
        return { left: state.left, job_id, status: job.status, scheduled: false, hint: '作业已结束，可用 job_output 读取结果。未创建或改动提醒。' }
      }
      due = now + 86400000
    } else if (at !== undefined) due = absolute(at, now)
    else due = now + (interval ?? integer(after_s, 1, 2592000) * 1000)
    const key = JSON.stringify([text, quiet, after_s, every_s, at && due, job_id, count])
    const live = [...state.rows.values()].filter(liveRow)
    const duplicate = live.find(r => r.key === key && r !== old)
    if (duplicate && !old) return result(duplicate)
    if (duplicate || live.reduce((n, r) => n + (r === old ? 0 : r.remaining), remaining) > state.left) throw Error('Duplicate or exceeds remaining wake budget')
    const row = { id: id ?? randomUUID(), text, quiet, due, interval, job_id, remaining, key, retries: 0, status: job_id ? 'waiting' : 'scheduled' }
    arm(agent, state, row, due)
    if (old) withdraw(agent, old, 'rescheduled')
    state.rows.set(row.id, row)
    if (state.rows.size > 16) state.rows.delete([...state.rows.values()].find(r => !liveRow(r)).id)
    return result(row)
  }
  const on = (name, fn) => ctx.on(name, fn, { global: true })
  on('agent/disposed', ({ agent }) => dispose(agent))
  on('agent/error', ({ agent }) => stop(agent))
  on('agent/inbox/discarded', ({ agent, message }) => {
    const row = pending(states.get(agent), message.id)
    if (row) { delete row.pending; row.status = 'discarded' }
  })
  on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const state = states.get(agent)
    if (!state) return
    // Recheck on the next tick so queued human input retains priority.
    for (const row of state.rows.values()) if (row.status === 'deferred') {
      clock.clearTimeout(row.timer)
      arm(agent, state, row, clock.now())
    }
  })
  on('workspace/session-stop', ({ sessionId }) => stop(current(sessionId)))
  on('goal/changed', ({ agent, change }) => { if (change.operation === 'pause') stop(agent) })
  on('session/event', (session, { type, data }) => {
    const agent = current(session.id)
    const state = states.get(agent)
    if (!state || agent.session !== session) return
    if (type === 'turn/end' && data.reason.kind !== 'completed') stop(agent)
    if (type === 'user/message') {
      if (data.source.kind === 'user') state.left = budget
      const row = pending(state, data.id)
      if (!row || !ours(data)) return
      delete row.pending
      row.status = 'delivered'
      if (row.remaining && row.interval) {
        row.status = 'scheduled'
        row.due = clock.now() + row.interval
        row.retries = 0
        arm(agent, state, row, row.due)
      }
    }
    if (type === 'job/settled' && data.owner === agent.id) for (const row of state.rows.values()) {
      if (row.status !== 'waiting' || row.job_id !== data.jobId) continue
      clock.clearTimeout(row.timer)
      row.status = 'scheduled'
      row.due = clock.now()
      arm(agent, state, row, row.due)
    }
  })
  on('agent/pre-step', async ({ agent, messages }, next) => {
    const native = m => m.source?.kind === 'tool-jobs'
    if (!messages.some(ours) && !(states.has(agent) && messages.some(native))) return next()
    const valid = m => !ours(m) || (eligible(agent) && pending(states.get(agent), m.id))
    if (!messages.some(valid)) return { kind: 'reject' }
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const keep = decision.messages.filter(valid)
    // Meter and runtime context are not independent reasons to start a step.
    if (!keep.some(m => messages.some(claim => claim.id === m.id))) return { kind: 'reject' }
    // Tiny output caps can reduce a native notice to 'job_list'. Only attach
    // reminders independently confirmed by this session's own settlement events.
    const state = states.get(agent)
    const notices = keep.filter(native).map(m => m.content?.[0]?.text)
    if (state && eligible(agent)) for (const row of state.rows.values()) {
      if (!row.job_id || row.status === 'waiting' || !active(row) || !state.left) continue
      const match = notices.some(text => /^background job (\S+)/.exec(text)?.[1] === row.job_id ||
        text === 'background job ended; use job_list for id.' || (typeof text === 'string' && 'job_list'.startsWith(text)))
      if (match) keep.push(queue(state, row))
    }
    return { ...decision, messages: keep }
  })
  ctx.effect(() => () => { for (const agent of states.keys()) dispose(agent) }, 'AIOS live wakes')
  registerWhen(ctx, defineTool({
    name: 'aios_wake',
    description: '仅在原任务需稍后继续时唤醒，可能收费。主会话停止或卸载即失效。create 需 text，另选 after_s 延迟秒数、at 带时区 ISO 时间、every_s 周期秒数（≥60，count 默认3）或 job_id 本会话作业完成（等24h）。忙时顺延，错过多次只补一次。list 查询，reschedule/cancel 按 id 改期或取消。每次真人输入后最多8次。quiet 默认只提示无变化不汇报，仍会启动模型，回复可能可见。',
    parameters: {
      action: { type: 'string', required: true, enum: ['create', 'list', 'cancel', 'reschedule'] },
      id: { type: 'string' }, text: { type: 'string', description: 'create 必填，内部备注，最多500字符' },
      after_s: { type: 'integer' }, at: { type: 'string' }, every_s: { type: 'integer' }, count: { type: 'integer' },
      job_id: { type: 'string' }, quiet: { type: 'boolean' },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: async (input, exec) => JSON.stringify(run(input, exec)),
  }), eligible)
}
