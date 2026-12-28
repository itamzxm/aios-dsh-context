import { fastshStatus } from './fastsh-status.js'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, normalize, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { receiptUnit, recoveryTool, storedSource, validUnit, positiveIndex } from './receipt-contract.js'

const recordType = 'plugin:aios-dsh-context/receipt-presentation'
const spillRecordType = 'plugin:aios-dsh-context/spill-presentation'
const screenshots = new Set(['mcp__browser-automation__shot', 'mcp__browser-automation__screenshot'])
const commandNames = new Set(['bash', 'pwsh'])
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex')
const singleText = content => content?.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
const maxReportedCommands = 4
const normalSandboxFooter = /\nFile sandbox: (?:read-only|workspace-write|danger-full-access)(?:; enforcement: full)?\.$/
const deniedOrDegraded = /sandbox denied|denied by (?:the )?sandbox|sandbox enforcement|sandbox.*(?:reject|blocked|failure|denied)|permission denied|operation not permitted|(?:EPERM|EACCES)/i
const emptyRun = '(run_code completed with no output)'
const spillFooter = /\(Omitted ([0-9]+) bytes\. Full formatted result stored at: ([^\r\n]+)\. Use read with offset\/limit, or grep this path to search within it\.\)$/

export function structuredScreenshotHelp(toolName) {
  if (screenshots.has(toolName)) return '成功时可读取 (await tools["' + toolName + '"]({})).structuredContent 的 path、width、height。失败或格式不符时检查原 content。'
}

function validDimension(n) { return Number.isSafeInteger(n) && n > 0 }

export function structuredScreenshot(exec, result) {
  if (!screenshots.has(exec.name) || !exec.parent || result.isError || !result.value
    || Object.keys(result.value).length !== 1) return
  const { content } = result.value
  const text = singleText(content)
  if (typeof text !== 'string' || text.length > 2048 || Object.keys(content[0]).length !== 2) return
  try {
    const value = JSON.parse(text)
    if (!value || Object.keys(value).length !== (typeof value.clipped === 'boolean' ? 4 : 3) || typeof value.path !== 'string'
      || !validDimension(value.width) || !validDimension(value.height)) return
    const windows = win32.isAbsolute(value.path) && /^[a-zA-Z]:\\/.test(value.path)
    const path = windows ? win32 : { basename, dirname, isAbsolute, normalize }
    if (!path.isAbsolute(value.path) || path.normalize(value.path) !== value.path || /[\u0000-\u001f]/.test(value.path)
      || !/\.png$/i.test(path.basename(value.path)) || path.basename(path.dirname(value.path)) !== 'shots'
      || path.basename(path.dirname(path.dirname(value.path))) !== 'output'
      || exec.arguments?.file !== undefined && path.basename(value.path) !== exec.arguments.file) return
    return { ...result.value, structuredContent: value }
  } catch { /* Unknown tool shape retains the canonical MCP envelope. */ }
}

function streamInfo(stream) {
  if (typeof stream?.text !== 'string' || typeof stream.truncated !== 'boolean') return '未知'
  const size = Buffer.byteLength(stream.text, 'utf8')
  return stream.truncated ? `${size} B 可见，已截断，完整字节未知` : `${size} B 文本，未截断`
}

function commandInfo(exec, result) {
  const value = result.value
  if (result.isError || value?.kind !== 'foreground') {
    const state = value?.kind === 'background' ? '后台运行' : result.isError ? '调用失败' : '状态未知'
    return `${exec.name} ${state}，退出码未知，stdout 未知，stderr 未知`
  }
  const code = Number.isSafeInteger(value.exitCode) ? value.exitCode : '未知'
  const signal = typeof value.signal === 'string' ? value.signal.replace(/[^A-Za-z0-9]/g, '').slice(0, 16) : ''
  const status = value.sandbox?.denied ? '沙箱拒绝，'
    : value.timedOut === true ? '超时，' : value.aborted === true ? '已取消，'
      : signal ? '信号 ' + signal + '，' : typeof code === 'number' && code !== 0 ? '进程失败，' : ''
  return `${exec.name} ${status}退出码 ${code}，stdout ${streamInfo(value.stdout)}，stderr ${streamInfo(value.stderr)}`
}

function notableCommand(result) {
  const value = result.value
  return result.isError || value?.kind === 'foreground' && (value.exitCode !== 0 || value.timedOut === true
    || value.aborted === true || Boolean(value.signal) || value.sandbox?.denied || value.stdout?.truncated || value.stderr?.truncated)
}

// Summarize worker outcomes independently of JS completion. Never infer a
// failure from stdout, include command arguments, or override a handled error.
function noteDispatch(recent, run, exec, result) {
  const status = fastshStatus(exec)
  const kind = result.isError ? 'dispatch' : status?.status
  if (status && !result.isError) {
    run.notable = true
    const counts = run.fast
    counts[kind]++
    if (kind === 'timeout' && status.hasOutput) counts.partial++
    if (kind === 'batch') counts.batchLast = status.failed + '/' + status.total
    if (kind === 'nonzero') counts.exit = status.exitCode
  }

  const session = exec.agent.session
  let byTool = recent.get(session)
  if (!byTool) recent.set(session, byTool = new Map())
  const history = byTool.get(exec.name) ?? []
  byTool.delete(exec.name)
  byTool.set(exec.name, history)
  if (byTool.size > 32) byTool.delete(byTool.keys().next().value)
  history.push(kind)
  if (history.length > 6) history.shift()
  if (!['dispatch', 'timeout', 'error'].includes(kind)) return
  const times = history.filter(s => s === kind).length
  if (times < 3) return
  const tool = /^[a-zA-Z0-9_.-]{1,80}$/.test(exec.name) ? exec.name : '同一工具'
  const what = kind === 'timeout' ? '超时' : kind === 'error' ? '执行异常' : '工具错误'
  const hint = kind === 'timeout' ? '检查耗时步骤和退出清理。'
    : tool === 'mcp__browser-automation__evaluate' ? '重新检查当前页面状态和目标元素。' : '核对具体错误和调用参数。'
  run.repeat = tool + ' 最近 ' + history.length + ' 次中有 ' + times + ' 次' + what + '。若尚未解决，' + hint
}

function dispatchNotes(run) {
  const f = run.fast
  const notes = []
  if (f.timeout) notes.push(f.timeout + ' 次超时' + (f.partial ? '（其中 ' + f.partial + ' 次有部分输出）' : ''))
  if (f.nonzero) notes.push(f.nonzero + ' 次非零退出（末次非零码 ' + f.exit + '，含义取决于命令）')
  if (f.batch) notes.push(f.batch + ' 批报告异常（末次异常批 ' + f.batchLast + ' 项未通过）')
  if (f.error) notes.push(f.error + ' 次返回错误标记，详见原回执')
  return [notes.length ? 'fastsh：' + notes.join('，') + '。' : '', run.repeat].filter(Boolean)
}

function receiptSummary(exec, result, run, text) {
  if (exec.name !== 'run_code') {
    return commandNames.has(exec.name) && notableCommand(result) ? commandInfo(exec, result) : undefined
  }
  // Preserve a pure recovered page and its exact request-level protection.
  if (run?.recovery && run.recovery === run.count) return
  const value = result.value
  const silent = !result.isError && (Array.isArray(value?.logs)
    ? value.logs.length === 0 && !Object.hasOwn(value, 'result')
    : !text.trim() || text.trim() === emptyRun)
  const outer = result.isError ? 'run_code 脚本失败'
    : silent ? 'run_code 脚本已结束，未产生输出' : 'run_code 脚本已结束'
  if (!run?.count) return silent ? outer + '，未取得内层退出码或输出统计。' : undefined
  const returnedCommand = run.count === 1 && run.shells === 1 && !result.value?.logs?.length
    && run.commands[0]?.value !== undefined && isDeepStrictEqual(result.value?.result, run.commands[0].value)
  if (!silent && !run.errors && !run.notable && (!run.shells || returnedCommand)) return
  const errors = run.errors ? '，' + run.errors + ' 次派发报错' : ''
  const summary = `${outer}。内层 ${run.count} 次派发${errors}。`
  const notes = dispatchNotes(run)
  if (!run.commands.length) return [summary, ...notes].join('\n')
  return [summary, ...notes, ...run.commands.map(c => c.info), ...(run.shells > run.commands.length ? [`另有 ${run.shells - run.commands.length} 次 shell 派发。`] : [])].join('\n')
}

function sandboxFooterCanGo(exec, result, text) {
  const code = result.error?.info?.code
  if (exec.name !== 'run_code' || !result.isError || code !== 'CODE_RUN_FAILED' || !normalSandboxFooter.test(text)) return false
  const body = text.replace(normalSandboxFooter, '')
  return /^Error: code run failed \(/.test(body) && !deniedOrDegraded.test(body)
}

function registerHostSpill(ctx, appendPluginRecord, sources, permit) {
  if (!sources?.save || typeof appendPluginRecord !== 'function') return
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.parent || exec.signal.aborted || !exec.agent?.session || result.isError
      || !permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {}) || decision.kind !== 'accept') return decision
    const original = singleText(result.content), rendered = singleText(decision.content)
    const match = typeof rendered === 'string' && spillFooter.exec(rendered)
    if (typeof original !== 'string' || !match || original.includes(match[0])) return decision
    const unit = receiptUnit(original)
    try {
      const source = await sources.save({ session: exec.agent.session, scope: exec.agent, toolStep: exec.toolStep,
        signal: exec.signal, authorizationExecution: exec, toolName: exec.name, callId: exec.callId, text: original,
        unit, first: 1, hostSpill: match[2] })
      if (source && !exec.signal.aborted) appendPluginRecord(exec.agent.session, spillRecordType, {
        version: 1, callId: exec.callId, footer: match[0], omitted: match[1], sourceId: source.sourceId, unit: source.unit,
      })
    } catch (error) { ctx.logger?.warn('aios-context: host spill link left intact: ' + String(error)) }
    return decision
  }, { prepend: true, global: true })
}

export function registerReceiptPresentation(ctx, { appendPluginRecord, sources, permit = () => true } = {}) {
  const childRuns = new WeakMap()
  const recent = new WeakMap()
  ctx.provide?.('aiosContextToolPresentation', {
    screenshotHelp(name, { agent } = {}) {
      if (agent && permit(agent.model?.current?.() ?? agent.options ?? {})) return structuredScreenshotHelp(name)
    },
  })
  registerHostSpill(ctx, appendPluginRecord, sources, permit)
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.signal.aborted || !exec.agent || !permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {})
      || decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || decision.content !== undefined) return decision
    const value = structuredScreenshot(exec, result)
    return value ? { ...decision, value } : decision
  }, { global: true })

  if (typeof appendPluginRecord !== 'function') return
  ctx.on('tools/result', (exec, result) => {
    const agent = exec.agent
    if (!agent?.session || !permit(agent.model?.current?.() ?? agent.options ?? {})) return
    if (exec.parent) {
      let run = childRuns.get(exec.parent.token)
      if (!run) childRuns.set(exec.parent.token, run = { count: 0, errors: 0, shells: 0, commands: [], recovery: 0, notable: false,
        fast: { timeout: 0, nonzero: 0, batch: 0, error: 0, partial: 0 } })
      run.count++
      noteDispatch(recent, run, exec, result)
      if (result.isError) run.errors++
      if (exec.name === recoveryTool) run.recovery++
      if (commandNames.has(exec.name)) {
        run.shells++
        run.notable ||= Boolean(notableCommand(result))
        if (run.commands.length < maxReportedCommands) run.commands.push({ info: commandInfo(exec, result), value: result.value })
      }
      return
    }
    const run = childRuns.get(exec.token)
    childRuns.delete(exec.token)
    const text = singleText(result.content)
    if (typeof text !== 'string') return
    const summary = receiptSummary(exec, result, run, text) ?? ''
    const removeSandboxFooter = sandboxFooterCanGo(exec, result, text)
    if (!summary && !removeSandboxFooter) return
    try {
      appendPluginRecord(agent.session, recordType, { version: 1, callId: exec.callId, sha256: digest(text),
        summary, removeSandboxFooter })
    } catch (error) { ctx.logger?.warn('aios-context: receipt metadata was not recorded: ' + String(error)) }
  }, { global: true })
}

const recordsBySession = new WeakMap()

function presentationIndex(session) {
  let index = recordsBySession.get(session)
  if (!index || index.next > session.seq) recordsBySession.set(session, index = { next: 0, records: new Map(), spills: new Map() })
  for (; index.next < session.seq; index.next++) {
    const event = session.eventAt(index.next), value = event?.data
    if (event?.type === recordType && event.ignorable === true && value?.version === 1 && typeof value.callId === 'string'
      && typeof value.summary === 'string' && value.summary.length < 1200 && /^[\da-f]{64}$/.test(value.sha256)) index.records.set(value.callId, value)
    if (event?.type === spillRecordType && event.ignorable === true && value?.version === 1 && typeof value.callId === 'string'
      && typeof value.footer === 'string' && spillFooter.exec(value.footer)?.[1] === value.omitted
      && positiveIndex(value.sourceId) && validUnit(value.unit)) index.spills.set(value.callId, value)
  }
  return index
}

function withSpillLink(body, spill) {
  return body.slice(0, -spill.footer.length)
    + `（已省略 ${spill.omitted} B；完整回执按${spill.unit === 'line' ? '行' : '块'}补读 aios_read_tool_output({sourceId:${spill.sourceId}})）`
}

// A stored footer alone cannot establish that a spill still belongs to this session.
export async function linkSummarySpills(session, messages, boundary, canRecover) {
  let index
  for (let i = boundary + 1; i < messages.length; i++) {
    const message = messages[i]
    if (message.role !== 'tool' || message.isError) continue
    const text = singleText(message.content)
    const match = typeof text === 'string' && spillFooter.exec(text)
    if (!match) continue
    index ??= presentationIndex(session)
    const spill = index.spills.get(message.toolCallId)
    if (spill?.footer !== match[0] || spill.sourceId >= session.seq) continue
    const source = storedSource(session.eventAt(spill.sourceId), session.header.id)
    if (source?.storage !== 'host-utf8' || source.callId !== message.toolCallId ||
        source.unit !== spill.unit || source.spillPath !== match[2]) continue
    if (await canRecover({ sourceId: spill.sourceId, unit: source.unit, first: source.first, last: source.last })) {
      messages[i] = { ...message, content: [{ ...message.content[0], text: withSpillLink(text, spill) }] }
    }
  }
}

export function projectReceiptPresentation(session, messages) {
  const index = presentationIndex(session)
  let updated
  for (const [i, message] of messages.entries()) {
    const text = message.role === 'tool' ? singleText(message.content) : undefined
    const note = typeof text === 'string' && index.records.get(message.toolCallId)
    const spill = typeof text === 'string' && index.spills.get(message.toolCallId)
    let body = text
    if (note && digest(text) === note.sha256) {
      if (note.removeSandboxFooter) body = body.replace(normalSandboxFooter, '')
      if (note.summary) body = note.summary + '\n' + body
    }
    if (spill && body.endsWith(spill.footer)) body = withSpillLink(body, spill)
    if (body !== text) {
      updated ??= messages.slice(0, i)
      updated.push({ ...message, content: [{ ...message.content[0], text: body }] })
    } else updated?.push(message)
  }
  return updated
}
