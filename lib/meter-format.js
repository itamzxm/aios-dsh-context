// Peak-band CNY per million tokens, aligned with usage-stats/pricing.js.
export const meterLinePrefix = '[meter]'

export const meterPrices = Object.freeze([
  Object.freeze({ match: /(?:^|\/)deepseek-v4(?:\.1)?[-.]pro$/i, currency: 'CNY', input: 9, cacheRead: 0.3, output: 27 }),
  Object.freeze({ match: /(?:^|\/)deepseek-v4(?:\.1)?[-.]flash$/i, currency: 'CNY', input: 2, cacheRead: 0.04, output: 8 }),
])

export function priceFor(model) {
  if (typeof model !== 'string' || model.length === 0) return
  const entry = meterPrices.find(candidate => candidate.match.test(model))
  return entry && { currency: entry.currency, input: entry.input, cacheRead: entry.cacheRead, output: entry.output }
}

export function formatCount(value) {
  if (!Number.isFinite(value)) return
  const rounded = Math.round(value)
  const sign = rounded < 0 ? '-' : ''
  return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function token(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function usageFields(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return
  const input = token(usage.inputTokens)
  const cached = token(usage.cacheReadTokens)
  const output = token(usage.outputTokens)
  const context = token(usage.totalTokens)
  if (input === undefined && cached === undefined && output === undefined && context === undefined) return
  return { input, cached, output, context }
}

export function stepCost(usage, price) {
  return costOf(usageFields(usage), price)
}

function costOf(fields, price) {
  if (!fields || !price || [fields.input, fields.cached, fields.output].some(v => v === undefined)) return
  return (fields.input * price.input + fields.cached * price.cacheRead + fields.output * price.output) / 1e6
}

export function formatMoney(value, currency = 'CNY') {
  if (!Number.isFinite(value) || value < 0) return
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : ''
  const digits = value >= 1 ? 2 : 4
  return symbol + value.toFixed(digits)
}

export function formatSeconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) return
  return (Math.round(ms / 100) / 10).toFixed(1) + 's'
}

export function formatMeterLine(input) {
  const { turn, step, usage, contextWindow, elapsedMs, price } = input ?? {}
  const measured = usageFields(usage)
  const fields = measured ?? {}
  const segments = []

  const hasTurn = Number.isSafeInteger(turn) && turn > 0
  const hasStep = Number.isSafeInteger(step) && step > 0
  if (hasTurn && hasStep) segments.push(turn > 1 ? `turn ${turn} step ${step}` : `step ${step}`)
  else if (hasStep) segments.push(`step ${step}`)
  else if (hasTurn) segments.push(`turn ${turn}`)

  const context = fields.context
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined
  if (context !== undefined) {
    const used = formatCount(context)
    if (window === undefined) segments.push(`ctx ${used}`)
    else {
      const percent = Math.round((context / window) * 100)
      segments.push(`ctx ${used}/${formatCount(window)} (${percent}%)`)
    }
  }

  const counts = []
  if (fields.input !== undefined) counts.push(`in ${formatCount(fields.input)}`)
  if (fields.cached !== undefined) {
    if (fields.input !== undefined) counts[counts.length - 1] += ` (cached ${formatCount(fields.cached)})`
    else counts.push(`cached ${formatCount(fields.cached)}`)
  }
  if (fields.output !== undefined) counts.push(`out ${formatCount(fields.output)}`)
  if (counts.length) segments.push(counts.join(' '))

  const seconds = formatSeconds(elapsedMs)
  if (seconds) segments.push(seconds)

  const cost = formatMoney(costOf(measured, price), price?.currency)
  if (cost) segments.push(cost)

  return segments.length ? `${meterLinePrefix} ${segments.join(' | ')}` : meterLinePrefix
}
