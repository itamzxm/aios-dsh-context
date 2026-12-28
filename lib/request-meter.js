import { isDeepStrictEqual } from 'node:util'
import { official } from '../host.js'
import { reconstructProjectedRequest, requestProjectionRecord } from './request-audit.js'

// Match the same route, adapter defaults and ordered tool schemas as TokenMeter.
// Pure Node replays without a DSH installation can still use literal headers.
let sameHeader = isDeepStrictEqual
try {
  const { canonicalHeader, headerEquals } = await official('@deepseek-ai/dsh-session-store')
  if (canonicalHeader && headerEquals) sameHeader = (a, b) => headerEquals(canonicalHeader(a), canonicalHeader(b))
} catch { /* DSH unavailable */ }

// A calculated view may be replaced before submission. Only the matching
// projection record can attach its adjustment to a subsequent usage anchor.
const proposals = new WeakMap()
const costs = new WeakMap()
const anchors = new WeakMap()

export function recordProjectedCost(session, record, messages) {
  const proposal = proposals.get(messages)
  if (proposal && proposal.session === session && record?.type === requestProjectionRecord && record.ignorable === true) {
    costs.set(record, proposal.adjustment)
  }
}

// Follow the host's anchor (assistant/message), not the last sent attempt.
// A rejection may have its own newer projection but supplies no baseline.
function previousRequest(session) {
  if (!Number.isSafeInteger(session.seq) || typeof session.eventAt !== 'function') return
  let state = anchors.get(session)
  if (!state || state.next > session.seq) {
    state = { next: 0 }
    anchors.set(session, state)
  }
  for (; state.next < session.seq; state.next++) {
    const event = session.eventAt(state.next)
    switch (event.type) {
      case 'request/header': state.header = event.data.header; break
      case 'step/start':
      case 'assistant/attempt': state.projection = undefined; break
      case requestProjectionRecord: state.projection = event.ignorable === true ? event : undefined; break
      case 'assistant/message': {
        const { turn, step, usage } = event.data
        const { header, projection } = state
        state.previous = projection && projection.data?.turn === turn && projection.data?.step === step
          ? { header, projection, usage } : undefined
        state.projection = undefined
        break
      }
    }
  }
  return state.previous
}

// Existing logs carry the exact projection, not a token price. Reconstruct it
// once on resume, with the same checks as the request audit. No new log format.
function projectedCost(meter, session, projection) {
  if (costs.has(projection)) return costs.get(projection)
  try {
    const end = projection.seq + 1
    const events = session.snapshotEvents?.(0, end) ?? Array.from({ length: end }, (_, i) => session.eventAt(i))
    let original
    const { messages } = reconstructProjectedRequest(events, projection.seq, [], raw => { original = raw })
    const onWire = new Map(messages.map(message => [message.id, message]))
    let cost = 0
    for (const raw of original) {
      const message = onWire.get(raw.id)
      if (raw !== message) cost += (message ? meter.estimateMessage(message) : 0) - meter.estimateMessage(raw)
      onWire.delete(raw.id)
    }
    for (const message of onWire.values()) cost += meter.estimateMessage(message)
    costs.set(projection, cost)
    return cost
  } catch (error) {
    meter.ctx?.logger?.warn?.('AIOS cannot price prior projection #' + projection.seq + ': ' + String(error))
    costs.set(projection, undefined)
  }
}

function adjustedTotal(meter, session, header, measurement, adjustment) {
  const { baseline, surfaceDeltaTokens, totalTokens } = measurement
  const unanchored = totalTokens + adjustment
  if (!baseline || !Number.isFinite(surfaceDeltaTokens)) return unanchored
  const prior = previousRequest(session)
  const current = header ?? session.requestHeader?.()
  if (!prior?.usage || !prior.header || !current || !sameHeader(prior.header, current)) return unanchored
  const usage = prior.usage
  const reported = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
  if (!Number.isSafeInteger(reported) || reported <= 0) return unanchored
  const previous = projectedCost(meter, session, prior.projection)
  if (previous === undefined) return Math.max(totalTokens, unanchored)
  // The host compares the provider's usage with the unprojected estimate.
  // Price both on that same raw basis, then apply the current view once.
  const anchor = baseline.kind === 'usage' ? baseline.tokens - previous
    : Math.max(baseline.tokens, reported - previous)
  return anchor + surfaceDeltaTokens + adjustment
}

export function measureRequest(meter, session, header, projected, base) {
  const measurement = meter.measure(session, header)
  if (!projected) return measurement
  const currentBase = base?.baseNodeCount === measurement.nodes.length
    && base.baseGeneration === session.surface.contentGeneration ? base.baseMessages : undefined
  // Session projection omits empty assistant events, so positional access
  // is valid only when every measured node yielded a message.
  const aligned = currentBase?.length === measurement.nodes.length ? currentBase : undefined
  let nodes = measurement.nodes
  let adjustment = 0
  if (currentBase !== projected) {
    const onWire = new Map()
    for (const message of projected) onWire.set(message.id, message)
    for (const [index, node] of measurement.nodes.entries()) {
      const raw = aligned?.[index] ?? session.deriveEventMessage(session.eventAt(node.seq))
      if (!raw) continue
      const message = onWire.get(raw.id)
      const tokens = !message ? 0 : message === raw ? node.tokens
        : Math.max(0, node.tokens + meter.estimateMessage(message) - meter.estimateMessage(raw))
      adjustment += tokens - node.tokens
      onWire.delete(raw.id)
      if (tokens !== node.tokens) {
        if (nodes === measurement.nodes) nodes = measurement.nodes.slice()
        nodes[index] = { ...node, tokens }
      }
    }
    for (const message of onWire.values()) adjustment += meter.estimateMessage(message)
  }
  proposals.set(projected, { session, adjustment })
  const totalTokens = Math.max(0, adjustedTotal(meter, session, header, measurement, adjustment))
  return totalTokens === measurement.totalTokens && nodes === measurement.nodes
    ? measurement : { ...measurement, totalTokens, nodes }
}
