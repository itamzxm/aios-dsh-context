// Only completed tool events carry phase evidence. Never parse model prose or run_code source.
function phaseOf(call) {
  const name = call?.name
  if (['subagent', 'subagent_fork', 'write', 'edit', 'apply_patch'].includes(name)) return '执行'
  if (name !== 'aios_guide' && name !== 'fastsh_run' && name !== 'pwsh') return
  let args = call.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return }
  }
  if (name === 'fastsh_run' || name === 'pwsh') {
    const command = name === 'pwsh' ? args?.command : args?.cmd
    if (typeof command !== 'string') return
    if (/^\s*(?:node\s+--test|(?:npm|pnpm|yarn|cargo|go)\s+test|(?:python\s+-m\s+)?pytest)(?:\s|$)/.test(command)
      || /^\s*ELECTRON_RUN_AS_NODE=1\s+"[^"]*DeepSeek Harness\.exe"\s+--test(?:\s|$)/i.test(command)) return '验证'
    return
  }
  switch (args?.guide) {
    case 'research': return '取证'
    case 'execute': case 'team-lead-execute': return '执行'
    case 'optimizer': case 'red-team': case 'red-team-user': case 'red-team-expert': return '验证'
    case 'delivery': return '交付'
    case 'closeout': return '收尾'
  }
}

export function observePhase(event, state) {
  let phase
  const data = event?.data
  if (event?.type === 'tool/call' && data?.callId) {
    const pending = phaseOf(data)
    if (pending) state.calls.set(data.callId, pending)
  }
  if (event?.type === 'tool/ptc-dispatch' && data?.isError === false) phase = phaseOf(data)
  if (event?.type === 'tool/result') {
    const id = data?.message?.toolCallId
    if (!data?.error && !data?.message?.isError) phase = state.calls.get(id)
    state.calls.delete(id)
  }
  if (phase && !state.seen.has(phase)) {
    state.seen.add(phase)
    state.phase = phase
  }
}

export function newCleanupState() {
  return { calls: new Map(), seen: new Set(), growth: 0, started: false, deep: false }
}

// Sample each completed step, including those skipped by the ordinary numeric meter.
// A negative delta never pays down earlier growth. Concurrent edits and additions
// in a single provider sample are only visible as their net change.
export function observeUsage(state, observation) {
  const { turn, model, contextWindow: size, usage } = observation
  if (state.turn !== turn) {
    state.turn = turn
    state.seen.clear()
  }
  state.phase = undefined
  const total = usage.totalTokens
  if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(size) || size <= 0) {
    state.previous = undefined
    return
  }
  const prior = state.previous
  // Rearm after a full 10-point retreat, never on jitter around 80%.
  if (total * 10 <= size * 7) state.deep = false
  // Tokens from one route cannot be compared with a different tokenizer/window.
  if (prior && (prior.size !== size || prior.model !== model)) state.growth = 0
  if (state.started && prior?.size === size && prior.model === model) {
    state.growth += Math.max(0, total - Math.max(prior.total, Math.ceil(size * 0.4)))
  }
  state.previous = { total, size, model }
}

export const cleanupSummary = 'step meter · context review'

export function cleanupDue(state, { history = true, trim = false } = {}) {
  if (!state.previous || (!history && !trim)) return
  const { total, size } = state.previous
  if (total * 10 < size * 4) return
  const deep = total * 10 >= size * 8
  if (state.started && state.growth * 5 < size && !state.phase && (!deep || state.deep)) return
  const phase = state.phase ? state.phase + '阶段 · ' : ''
  const action = trim
    ? '用 aios_trim_context 自动清理过期快照和可恢复回执' + (history ? '，仅需定向编辑时用 aios_context_history' : '')
    : '用 aios_context_history 集中批量清理失效或重复信息'
  return `[内部提醒] ${phase}${deep ? '深入检查上下文。' : ''}${action}，避免频繁小额清理破坏缓存。保留有效需求、关键证据和未完事项，无需清理可跳过。`
}

export function markCleanup(state) {
  const sample = state.previous
  if (!sample || sample.total * 10 < sample.size * 4) return
  state.started = true
  if (sample.total * 10 >= sample.size * 8) state.deep = true
  state.growth = 0
  state.phase = undefined
}
