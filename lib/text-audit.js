import { createHash } from 'node:crypto'

export const textExposureRecord = 'plugin:aios-dsh-context/text-exposure'
export const readReturnRecord = 'plugin:aios-dsh-context/read-return'
export const digestText = text => ({ bytes: Buffer.byteLength(text, 'utf8'),
  sha256: createHash('sha256').update(text, 'utf8').digest('hex') })

const contentText = content => content.filter(block => block.type === 'text').map(block => block.text).join('')

/** Counts the DSH transport handoff, not provider tokenization or network acceptance. */
export function createTextAudit(appendPluginRecord) {
  const messages = new WeakMap()
  const tools = new WeakMap()
  function messageMetadata(message) {
    let value = messages.get(message)
    if (!value) {
      value = { id: message.id ?? null, role: message.role, sourceKind: message.source?.kind ?? null,
        ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
        text: digestText(contentText(message.content)), content: digestText(JSON.stringify(message.content)) }
      if (Object.isFrozen(message)) messages.set(message, value)
    }
    return value
  }
  return {
    submitted(session, request, position, systemSections, runtimeSections) {
      const systemTexts = request.messages.filter(message => message.role === 'system').map(message => contentText(message.content))
      const contextTexts = request.messages.filter(message => message.source?.kind === 'runtime-context').map(message => contentText(message.content))
      const section = (entry, candidates) => ({ nameHash: digestText(entry.name).sha256, ...digestText(entry.text),
        observedInHandoff: candidates.some(text => text.includes(entry.text)), sourceFile: 'unknown' })
      const definitions = (request.tools ?? []).map(tool => {
        let value = tools.get(tool)
        if (!value) {
          value = { nameHash: digestText(tool.name).sha256, ...digestText(JSON.stringify(tool)) }
          if (Object.isFrozen(tool)) tools.set(tool, value)
        }
        return value
      })
      appendPluginRecord(session, textExposureRecord, { version: 1, ...position, boundary: 'dsh-transport-handoff',
        messages: request.messages.map(messageMetadata), tools: definitions,
        systemSections: systemSections.map(entry => section(entry, systemTexts)),
        runtimeSections: runtimeSections.map(entry => section(entry, contextTexts)),
        fileCoverage: 'native-read-return-only; shell, skills and indirect reads unknown' })
    },
    readReturned(exec, result, decision) {
      if (exec.name !== 'read' || !exec.agent || exec.signal?.aborted || result.isError || decision.kind !== 'accept') return
      const value = result.value
      if (typeof value?.path !== 'string' || !Array.isArray(value.lines)) return
      const content = decision.content ?? result.content
      if (!Array.isArray(content)) return
      appendPluginRecord(exec.agent.session, readReturnRecord, { version: 1, callId: exec.callId,
        outerCallId: exec.rootCallId ?? exec.callId, nested: Boolean(exec.parent),
        pathHash: digestText(value.path.replaceAll('\\', '/')).sha256,
        pathBasis: 'native-read-returned-path',
        ...(value.lines.length ? { first: value.lines[0].number, last: value.lines.at(-1).number } : {}),
        sourceWindow: digestText(value.lines.map(line => line.text).join('\n')),
        returnedText: digestText(contentText(content)),
        providerExposure: 'unknown-until-matched-to-handoff' })
    },
  }
}

export function installTextAudit(ctx, appendPluginRecord, permit) {
  const audit = createTextAudit(appendPluginRecord)
  ctx.provide('aiosContextTextAudit', {
    submitted(agent, ...args) {
      if (permit(agent.model?.current?.() ?? agent.options ?? {})) audit.submitted(agent.session, ...args)
    },
    compactionSubmitted(session, request, position) {
      if (permit(request)) audit.submitted(session, request, { purpose: 'compaction', ...position }, [], [])
    },
  })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.agent && permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {})) audit.readReturned(exec, result, decision)
    return decision
  }, { global: true })
}
