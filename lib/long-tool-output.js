import { legacyPreviews, recoveryTool as recoverTool, trimTrailingBlankLines } from './receipt-contract.js'
export { requestProjectionRecord } from './receipt-contract.js'
const minChars = 8_192
const headLines = 12
const tailLines = 8
const maxExcerptChars = 2400

function singleText(content) {
  return content?.length === 1 && content[0].type === 'text' ? content[0].text : undefined
}

function boundedLines(lines, size, fromEnd = false) {
  const text = lines.join('\n')
  const characters = Array.from(text)
  if (characters.length <= size) return text
  return fromEnd ? '…' + characters.slice(1 - size).join('') : characters.slice(0, size - 1).join('') + '…'
}

// Kept deterministic so any recorded attempt can be rebuilt from its native event.
export function previewToolOutput(message, eventSeq) {
  const text = singleText(message.content)
  if (message.role !== 'tool' || message.isError || typeof text !== 'string' || text.length < minChars) return
  const lines = trimTrailingBlankLines(text)
  const totalLines = lines.length
  const headCount = Math.min(headLines, totalLines)
  const tailCount = Math.min(tailLines, Math.max(0, totalLines - headCount))
  const omittedLines = Math.max(0, totalLines - headCount - tailCount)
  const notice = `[Output shortened: ${omittedLines} of ${totalLines} lines omitted. Read via ${recoverTool}(event=${eventSeq}, offset?, query?).]`
  const parts = [
    boundedLines(lines.slice(0, headCount), maxExcerptChars / 2),
    notice,
  ]
  if (tailCount > 0) {
    parts.push(boundedLines(lines.slice(-tailCount), maxExcerptChars / 2, true))
  }
  return {
    ...message,
    content: [{
      type: 'text',
      text: parts.join('\n'),
    }],
  }
}

export function projectLegacyPreviews(session, messages) {
  const { previews: lookup } = legacyPreviews(session)
  if (!lookup.size) return
  const surface = new Set(session.surface.nodes)
  const entries = []
  const modified = messages.map(message => {
    const seq = lookup.get(message.id)
    if (seq === undefined || !surface.has(seq)) return message
    const preview = previewToolOutput(message, seq)
    if (!preview) return message
    entries.push({ id: message.id, seq })
    return preview
  })
  if (entries.length) return { messages: modified, toolResultPreviews: entries }
}
