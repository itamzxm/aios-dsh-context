import { SWITCH_BY_ID } from './switches.js'
import { cleanupDue, cleanupSummary, markCleanup, newCleanupState, observePhase, observeUsage } from './cleanup-meter.js'
import { formatCount, formatMeterLine, priceFor, stepCost } from './meter-format.js'

export const meterSourceKind = 'aios-meter'

export const meterDefaults = Object.freeze({
  enabled: SWITCH_BY_ID.get('meter').fallback,
  minStepGap: 20,
  minWaterMarkDelta: 0.05,
})

const isCount = value => Number.isSafeInteger(value) && value >= 0

export function resolveMeterConfig(config = {}) {
  const raw = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : { enabled: false }
  const gap = Number(raw.minStepGap)
  const delta = Number(raw.minWaterMarkDelta)
  return {
    enabled: raw.enabled === undefined ? meterDefaults.enabled : raw.enabled === true,
    minStepGap: Number.isFinite(gap) && gap >= 1 ? Math.floor(gap) : meterDefaults.minStepGap,
    minWaterMarkDelta: Number.isFinite(delta) && delta > 0 && delta < 1 ? delta : meterDefaults.minWaterMarkDelta,
  }
}

export function isMeterMessage(message) {
  return message?.role === 'user' && message.source?.kind === meterSourceKind
}

export function isMeterDue(state, config = meterDefaults) {
  const { stepIndex, watermark, contextWindow, last } = state ?? {}
  if (!isCount(stepIndex) || stepIndex < 1) return false
  if (!last) return true
  if (stepIndex <= last.stepIndex) return false
  const gap = stepIndex - last.stepIndex
  if (gap >= config.minStepGap) return true
  if (watermark === undefined || last.watermark === undefined) return false
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false
  return Math.abs(watermark - last.watermark) / contextWindow >= config.minWaterMarkDelta
}

export function createSessionLedger() {
  return { next: 0, starts: new Map(), stepIndex: 0, final: undefined, context: undefined,
    cleanup: newCleanupState(), emitted: undefined }
}

export function observeSession(session, ledger = createSessionLedger(), seq = session.seq) {
  if (ledger.next > seq) Object.assign(ledger, createSessionLedger())
  const live = session.requestContext?.()
  for (; ledger.next < seq; ledger.next++) {
    const event = session.eventAt(ledger.next)
    if (event?.type === 'user/message' && isMeterMessage(event.data) && ledger.final) {
      ledger.emitted = { stepIndex: ledger.stepIndex, watermark: ledger.final.usage.totalTokens }
      if (event.data.source.summary === cleanupSummary) markCleanup(ledger.cleanup)
    } else if (event?.type === 'tool/ptc-dispatch' || event?.type === 'tool/call' || event?.type === 'tool/result') {
      observePhase(event, ledger.cleanup)
    }
    if (event?.type === 'request/context') ledger.context = event.data
    else if (event?.type === 'step/start') {
      const { turn, step } = event.data ?? {}
      if (Number.isSafeInteger(turn) && Number.isSafeInteger(step)) ledger.starts.set(turn + ':' + step, event.time)
    } else if (event?.type === 'assistant/message') {
      const data = event.data ?? {}
      if (data.interrupted || !data.usage || typeof data.usage !== 'object') continue
      const { turn, step } = data
      if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) continue
      const context = ledger.context ?? live
      const model = data.message?.source?.model ?? context?.model
      if (ledger.final?.turn === turn && ledger.final.step === step && ledger.final.model === model
          && ledger.final.contextWindow === context?.contextWindow) continue
      const key = turn + ':' + step
      const started = ledger.starts.get(key)
      ledger.starts.delete(key)
      ledger.stepIndex++
      ledger.final = {
        stepIndex: ledger.stepIndex,
        turn,
        step,
        usage: data.usage,
        model,
        contextWindow: model === context?.model ? context?.contextWindow : undefined,
        elapsedMs: typeof started === 'number' && typeof event.time === 'number' && event.time >= started
          ? event.time - started : undefined,
      }
      observeUsage(ledger.cleanup, ledger.final)
    }
  }
  const last = ledger.final
  if (!last) return
  const context = typeof live?.model === 'string' ? live : ledger.context
  return { ...last, model: last.model ?? context?.model,
    contextWindow: last.contextWindow ?? (last.model === undefined || last.model === context?.model ? context?.contextWindow : undefined) }
}

export function meterTextFor(observation) {
  if (!observation) return
  const { step, turn, usage, contextWindow } = observation
  const total = usage?.totalTokens
  const position = formatMeterLine({ step, turn })
  if (!isCount(total)) return position + ' | ctx ?'
  const used = position + ' | ctx ' + formatCount(total)
  if (!isCount(contextWindow) || !contextWindow) return used
  const left = Math.max(0, contextWindow - total)
  return used + '/' + formatCount(contextWindow) + ' (' + Math.round(100 * total / contextWindow) + '%) ' + formatCount(left) + ' left'
}

const detailLedgers = new WeakMap()
export function latestMeterDetails(session, billing = false) {
  let ledger = detailLedgers.get(session)
  if (!ledger) detailLedgers.set(session, ledger = createSessionLedger())
  const observation = observeSession(session, ledger)
  if (!observation) return null
  if (!billing) return { model: observation.model, details: meterTextFor(observation) }
  const price = priceFor(observation.model)
  const cost = stepCost(observation.usage, price)
  return { model: observation.model, details: formatMeterLine(observation),
    ...(cost === undefined ? {} : { estimatedCost: { currency: price.currency, amount: cost, basis: 'peak rates' } }) }
}

export function meterMessage(observation, createUserMessage, reminder) {
  if (!observation || typeof createUserMessage !== 'function') return
  return createUserMessage({
    source: { kind: meterSourceKind, form: 'notice', summary: reminder ? cleanupSummary : 'step meter', version: 1 },
    content: [{ type: 'text', text: meterTextFor(observation) + (reminder ? '\n' + reminder : '') }],
  })
}

let userMessageFactory

async function loadUserMessageFactory() {
  if (userMessageFactory) return userMessageFactory
  const { official } = await import('../host.js')
  const module = await official('@deepseek-ai/dsh-llm')
  if (typeof module.createUserMessage !== 'function') throw new Error('dsh-llm has no createUserMessage')
  return (userMessageFactory = module.createUserMessage)
}

export function registerStepMeter(ctx, { config: readConfig, permit = () => true, createUserMessage, usageHint, cleanupTools } = {}) {
  const ledgers = new WeakMap()
  const stats = { steps: 0, emitted: 0, lastLine: undefined }

  const handler = async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter' || signal?.aborted) return decision
    const settings = resolveMeterConfig(typeof readConfig === 'function' ? readConfig() : readConfig)
    if (!settings.enabled) return decision
    const session = agent?.session
    if (!session) return decision
    try {
      if (!permit(agent.model?.current?.() ?? agent.options ?? {})) return decision
    } catch { return decision }
    let ledger = ledgers.get(session)
    if (!ledger || ledger.next > session.seq) ledgers.set(session, ledger = createSessionLedger())
    const observation = observeSession(session, ledger)
    if (!observation) return decision
    stats.steps = observation.stepIndex
    if (ledger.emitted?.stepIndex === observation.stepIndex) return decision
    let reminder = cleanupDue(ledger.cleanup, cleanupTools?.())
    if (!reminder && !isMeterDue({
      stepIndex: observation.stepIndex,
      watermark: observation.usage?.totalTokens,
      contextWindow: observation.contextWindow,
      last: ledger.emitted,
    }, settings)) return decision
    let factory = createUserMessage
    if (typeof factory !== 'function') {
      try { factory = await loadUserMessageFactory() }
      catch (error) {
        ctx.logger?.warn('aios-context: step meter unavailable: ' + String(error))
        return decision
      }
    }
    if (signal?.aborted || ledger.stepIndex !== observation.stepIndex || ledger.emitted?.stepIndex === observation.stepIndex) return decision
    if (reminder && usageHint) {
      try { reminder += usageHint(agent) }
      catch (error) { ctx.logger?.warn('aios-context: cleanup usage unavailable: ' + String(error)) }
    }
    const message = meterMessage(observation, factory, reminder)
    if (!message) return decision
    if (reminder) markCleanup(ledger.cleanup)
    ledger.emitted = { stepIndex: observation.stepIndex, watermark: observation.usage?.totalTokens }
    stats.emitted++
    stats.lastLine = message.content[0].text
    return { ...decision, messages: [...decision.messages, message] }
  }

  ctx.on('agent/pre-step', handler, { global: true })
  return { stats, dispose: () => { /* the host owns handler lifetime through ctx */ } }
}
