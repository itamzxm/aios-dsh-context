import { instructionText } from './exchange-reference.js'

// In DSH the Responses phase travels with the aligned replay block, not
// the text delta. Keep all unphased text and final answers in stream order.
function phaseOf(block, replay) {
  const phase = block.phase ?? replay?.phase
  if (phase) return phase
  const signature = replay?.textSignature
  if (typeof signature !== 'string' || !signature.startsWith('{')) return
  return JSON.parse(signature)?.phase
}

const apology = /^(?:(?:i(?:['’]m| am) )?(?:sorry|unfortunately|apologies)[,\s.!]*(?:but )?|(?:很|非常)?(?:抱歉|对不起|遗憾)[，。！,\s]*)/i
const refusedEnglish = /^i (?:cannot|can['’]t|am unable to|won['’]t) (?:summari[sz]e|(?:provide|generate|write) (?:a |the )?summary)\b/i
const refusedChinese = /^(?:我|本人)?(?:目前|暂时)?(?:不能|无法|没法|做不到)[^。！？\n]*?(?:总结|摘要|概括|归纳|压缩|交接)/

function refusal(text) {
  const body = text.replace(apology, '')
  return refusedEnglish.test(body) || refusedChinese.test(body)
}

export function summaryBody(blocks, replay, choice) {
  const visible = []
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'reasoning') continue
    if (block.type !== 'text') throw new Error('unexpected non-text summary content')
    const phase = phaseOf(block, replay?.blocks?.[index])
    if (phase === 'commentary' || !block.text.trim()) continue
    if (phase && phase !== 'final_answer') throw new Error('unknown summary phase')
    visible.push(block.text.trim())
  }
  const archived = !!choice && visible.length === 1 && visible[0] === choice.marker
  if (!archived && blocks.some(b => b.type === 'text' && b.text.includes('ARCHIVE_COMPLETED_'))) {
    throw new Error('invalid archive choice')
  }
  let text = visible.join('\n').replace(/^<compacted-summary>\s*([\s\S]*?)\s*<\/compacted-summary>$/, '$1').trim()
  let selection
  if (/AIOS_QUOTES/i.test(text)) {
    const marker = /\nAIOS_QUOTES=([^\r\n]+)$/.exec(text)
    if (!marker || /AIOS_QUOTES/i.test(text.slice(0, marker.index))) throw Error('invalid quote directive')
    try { selection = JSON.parse(marker[1]) } catch { throw Error('invalid quote directive') }
    if (!Array.isArray(selection)) throw Error('invalid quote list')
    text = text.slice(0, marker.index).trim()
  }
  if (!text || refusal(text) || visible.some(refusal)) {
    throw new Error('AIOS summarizer refused to produce a handoff')
  }
  return { text, archived, selection }
}

const permission = /批准|同意|允许|授权|就按|可以(?:发布|发送|执行)|\b(?:approved?|authorized?|go ahead|permission granted)\b/i
const withdrawal = /撤[销回]|作废|取消|拒绝|禁止|不(?:要|得|可|许|准|允许|同意|批准)|\b(?:revok\w*|withdraw\w*|cancel\w*|don't|do not|never)\b/i

function superseded(approval, later) {
  if (!withdrawal.test(later)) return false
  if (/撤[销回]|作废|取消|revok|withdraw|cancel/i.test(later)) return true
  const actions = text => text.toLowerCase().replace(/发出|外发|寄出/g, '发送')
    .match(/发布|发送|删除|部署|执行|归档|推送|提交|上传|publish|send|delete|deploy|execute|archive|push|commit|upload/g)
  const previous = actions(approval)
  const next = actions(later)
  return !previous || !next || previous.some(word => next.includes(word))
}

// Look up literal text within one visible span, then slice the immutable
// source. Never put model-generated text in a historical quote block.
export function selectQuotes(session, items, selection, visibleInstructions) {
  if (!selection?.length) return []
  const selected = []
  const bySeq = Map.groupBy(items.filter(row => !row.assistant), row => row.seq)
  for (const choice of selection) {
    if (!Number.isSafeInteger(choice?.seq) || !bySeq.has(choice.seq)
        || Object.keys(choice).some(key => key !== 'seq' && key !== 'text')) throw Error('unknown quote source')
    const { seq, text } = choice
    if (text !== undefined && (typeof text !== 'string' || !text.trim() || !text.isWellFormed())) throw Error('empty or invalid quote')
    let found
    for (const row of bySeq.get(seq)) {
      const body = row.parts[0].text
      const at = text === undefined ? row.partial ? -1 : 0 : body.indexOf(text)
      if (at < 0) continue
      if (found || text && body.indexOf(text, at + 1) >= 0) throw Error('ambiguous quote')
      const start = row.start + at, end = start + (text?.length ?? body.length)
      const original = session.eventAt(seq).data.content.filter(b => b.type === 'text').map(b => b.text).join('')
      const exact = original.slice(start, end)
      const partial = exact.length !== original.length
      if (partial && /(?:不|勿|别|禁止|拒绝|未经|不得|不能|\bnot|\bnever|\bdon't)\s*$/i.test(original.slice(0, start))) {
        throw Error('quote omits a negation')
      }
      for (const clause of exact.split(/[。；，！\n;,!]|\.(?=\s|$)/)) {
        if (!clause.trim() || withdrawal.test(clause) || !(permission.test(clause) || row.proposal !== undefined)) continue
        if (partial && !instructionText(original).includes(clause)
            || superseded(clause, instructionText(original.slice(end)))
            || visibleInstructions().some(item => item.seq > seq && superseded(clause, instructionText(item.parts[0].text)))) {
          throw Error('quoted permission is untrusted or superseded')
        }
        if (row.proposal !== undefined) break
      }
      found = { ...row, start, end, partial, parts: [{ type: 'text', text: exact }] }
    }
    if (!found) throw Error('quote does not match visible user text')
    selected.push(found)
  }
  selected.sort((a, b) => a.seq - b.seq || a.start - b.start)
  if (selected.some((item, i) => item.seq === selected[i - 1]?.seq && item.start < selected[i - 1].end)) {
    throw Error('overlapping quotes')
  }
  return selected
}

// Only compare explicit commands on identical targets and literal numeric
// settings. A missing claim or a paraphrase is not evidence of a contradiction.
function claims(text) {
  const result = new Map()
  for (const clause of text.split(/[\n。；，！;,!]|\.(?=\s|$)/)) {
    const body = clause.trim().replace(/^[-*]\s+/, '')
      .replace(/^(?:用户(?:要求|指示|已明确)?|user (?:requests?|requires?)?)[:：]?\s*/i, '')
      .replace(/^(?:请|please )/i, '')
    const deny = /^(?:禁止|不要|别|不得|不许|不允许|切勿|do not |never |must not )/i
    const command = body.replace(deny, '').replace(/^(?:允许|必须|可以|must |may )/i, '')
    const action = /^(删除|发布|提交|推送|上传|发送|覆盖|修改|部署|执行|(?:delete|publish|commit|push|upload|send|overwrite|modify|deploy|execute)\b)(.*)$/i.exec(command)
    if (action) {
      result.set(action[1].toLowerCase() + action[2], deny.test(body) ? 'deny' : 'allow')
    }
    const setting = /^([\p{L}_][\p{L}\p{N}_.-]*?)\s*(?:=|设为|设置为|为|[:：])\s*(\d+(?:\.\d+)?)\s*([\p{L}%]*)$/u.exec(body)
    if (setting) result.set('setting:' + setting[1], setting[2] + setting[3])
  }
  return result
}

export function checkHandoff(summary, visibleInstructions) {
  const written = claims(summary)
  if (!written.size) return
  const instructions = new Map()
  for (const { assistant, parts } of visibleInstructions()) {
    if (assistant || !parts) continue
    for (const [key, value] of claims(instructionText(parts.map(p => p.text).join('')))) instructions.set(key, value)
  }
  for (const [key, value] of written) {
    if (instructions.has(key) && instructions.get(key) !== value) {
      throw new Error('summary contradicts an explicit user instruction')
    }
  }
}
