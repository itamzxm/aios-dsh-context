// Human instructions can approve, revoke or correct the last visible reply.
// Use the same rule in the receipt ledger and in compaction boundaries.
// Match the relationship to the prior turn. A bare "可以" is assent;
// "可以总结下文吗" and words in the pasted article are not.
const reference = /就按|照[你此做办]|按[你原]|你(?:刚才|上面|之前|刚刚|的)?(?:说|提|推荐|建议|方案|回答)|刚才|上(?:面|一(?:条|轮|步|个回复))/
const selection = /[这那](?:个|样|份|张|里|一)?(?:方案|建议|回答|提议|选项|说法|不对|错了|改成)/
const assent = /^(?:好[的吧]?|可以|对|是|否|行|嗯|不|停|通过)(?:[，,。.!！\s]|$)|^[A-Z\d][。.!！]*$/
const decision = /^(?:我)?(?:那就|还是|请|决定)?(?:同意|批准|授权|允许|撤[销回]|否决|拒绝|驳回|不(?:同意|行|对|用|要|许|能|准)|打回|纠[正偏]|改[成为]|换成|替换|重[写做]|继续|选[择项一二三四\dA-Z]|可以(?:开始|做|执行|继续))/
const englishReference = /\b(?:your (?:plan|suggestion|recommendation|proposal|answer)|(?:this|that|the previous) (?:plan|option|proposal|answer)|as (?:above|suggested))\b/i
const englishDecision = /^(?:please |i )?(?:yes|no|ok(?:ay)?|approved?|reject(?:ed)?|revoked?|go ahead|proceed|cancel|instead|stop|do (?:it|that)|don't|do not)\b/i
const reportedSpeech = /(?:说|表示|写道|提到|said|says)\s*[:：,，]\s*(?:“[^”]*”|"[^"]*")/gi

export function humanMessage(data) {
  return !data.source || data.source.kind === 'user'
}

export function isAssistantReply(message) {
  return message?.content?.some(block => block.type === 'text' && block.text.trim())
}

// Pasted reference blocks are evidence, including when they quote a decision.
export function instructionText(text) {
  return text.replace(/<(reference|document|untrusted_reference|untrusted_text|quoted_text)\b[^>]*>[\s\S]*?<\/\1>|(\x60{3}|~{3})[\s\S]*?\2/gi, '\n')
}

export function refersToPreviousReply(parts) {
  if (parts.some(block => block.type !== 'text')) return true
  const lines = instructionText(parts.map(block => block.text).join('')).trim().split(/\r?\n/)
  const introducesExcerpt = /下列|下文|以下|如下|the following/i.test(lines[0])
  return lines.some((line, index) => {
    // Ignore quoted dialogue in attached prose, not decisions on later lines.
    const body = (introducesExcerpt && index ? line.replace(reportedSpeech, '') : line).trim()
    if (reference.test(body) || selection.test(body) || englishReference.test(body) || assent.test(body)) return true
    // A decision can follow an introduction ("我考虑过了，批准执行。").
    // Keep terse option numbers line-scoped so a CSV cell isn't an approval.
    return body.split(/[，,。；;！!：:]|\.\s/).some(part => {
      const clause = part.trimStart()
      return decision.test(clause) || englishDecision.test(clause)
    })
  })
}
