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
  if (!state.rules.meterOnPhase) return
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

export function newCleanupState(rules) {
  return { rules, calls: new Map(), seen: new Set(), growth: 0, started: false, deep: false }
}

// Sample every measured step, even when it does not trigger a review.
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
  const { meterStartPercent: start, meterDeepPercent: deep } = state.rules
  // Leave a ten-point gap for jitter, but let very low thresholds rearm above zero.
  if (total * 100 <= size * Math.max(1, deep - 10)) state.deep = false
  // Tokens from one route cannot be compared with a different tokenizer/window.
  if (prior && (prior.size !== size || prior.model !== model)) state.growth = 0
  if (state.started && prior?.size === size && prior.model === model) {
    state.growth += Math.max(0, total - Math.max(prior.total, Math.ceil(size * start / 100)))
  }
  state.previous = { total, size, model }
}

export const cleanupSummary = 'step meter · context review'

export function cleanupDue(state, { history = true, trim = false } = {}) {
  if (!state.previous || (!history && !trim)) return
  const { total, size } = state.previous
  const { rules } = state
  if (total * 100 < size * rules.meterStartPercent) return
  const deep = total * 100 >= size * rules.meterDeepPercent
  if (state.started && state.growth * 100 < size * rules.meterGrowthPercent && !state.phase && (!deep || state.deep)) return
  const phase = state.phase ? state.phase + '阶段 · ' : ''
  const action = (history ? '可用 aios_context_history 预览所选内容和预计释放量，再按需整理。' : '')
    + (trim ? '可用 aios_trim_context 由系统批量收起过期快照和可恢复回执。' : '')
  return `[内部提醒] ${phase}${deep ? '深入检查上下文。' : ''}先判断哪些内容与当前任务无关，保留有效需求、关键证据和未完事项。无需清理可跳过。${action}`
}

export function markCleanup(state) {
  const sample = state.previous
  if (!sample || sample.total * 100 < sample.size * state.rules.meterStartPercent) return
  state.started = true
  if (sample.total * 100 >= sample.size * state.rules.meterDeepPercent) state.deep = true
  state.growth = 0
  state.phase = undefined
}
