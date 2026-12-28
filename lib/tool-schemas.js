import { definitions as visibleDefinitions, registry, renderSdk, registerWhen } from './rc1-tools.js'
const helpName = 'aios_tool_help'
const recordType = 'plugin:aios-dsh-context/loaded-tool-schemas'
const nativeDiscoveryInstruction = '首次使用下列工具时用 aios_tool_help 按准确名称加载，可用 tools 批量、group 查看组内清单。随后按 API 提供的定义调用。'

const essential = [
  helpName, 'run_code', 'skill', 'load_skill', 'ask_user_question',
  'list_agents', 'send_message', 'wait_agent', 'interrupt_agent', 'subagent', 'subagent_fork',
  'group_subagent', 'list_subagent_models', 'subagent_rounds', 'subagent_round_result',
  'job_output', 'job_list', 'job_kill', 'aios_guide', 'aios_read_tool_output', 'aios_context_history', 'aios_trim_context',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'mcp__taskbook-mcp__find_projects', 'mcp__taskbook__find_projects',
]

export const defaultResidentTools = [
  'read', 'read_files', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ls',
  'pwsh', 'fastsh_run', 'fastsh_batch', 'fastsh_session', 'bash', 'ops_bash', 'ops_glob', 'ops_grep', 'ops_read_files', 'ops_inspect_local_file', 'working_directory',
  'web_fetch', 'web_search', 'todo_write', 'todo_write_plus', 'present',
  'load_workspace_dependencies', 'load_image', 'mcp__knowledge-base__search_kb',
  'mcp__taskbook-mcp__list_projects', 'mcp__taskbook-mcp__add_task', 'mcp__taskbook-mcp__set_task_status',
  'mcp__web-ai__web_ai_ask', 'mcp__web-ai__web_ai_read_reply',
  ...['js', 'open', 'borrow', 'shot', 'click', 'page_status', 'type', 'wait', 'tabs', 'new_tab', 'close_tab']
    .map(name => 'mcp__browser-automation__' + name),
  ...['observe', 'tap', 'screenshot', 'act', 'swipe', 'back', 'status', 'text']
    .map(name => 'mcp__phone__' + name),
]

// Groups that have no MCP server prefix and therefore cannot be discovered from
// tool names. The Balance preset supplies the same shape through useToolGroups;
// this built-in copy is only the fallback when that plugin is absent.
const builtinGroups = {
  cua: { prefix: 'cua_' },
  'delegation-models': { tools: ['list_subagent_models'] },
}

const purposeLimit = 44
const summaryLimit = 60
const groupListLimit = 8
const representativeLimit = 4

const sentenceSplit = /(?<=[。！？])|(?<=[.!?])\s+/u
const abbreviationEnd = /(?:^|[\s(（])(?:e\.g|i\.e|eg|ie|etc|vs|no|inc|ltd|dr|mr|ms|prof|fig)\.$/iu
const trailingPunctuation = /[\s,;:，、；：.\-—–([{'"`]+$/u
const trailingStopword = /(?:^|[\s,;:，、；：.\-—–])(?:a|an|the|to|of|for|and|or|but|with|in|on|at|by|from|as|that|which|who|whose|this|these|those|its|their|his|her|via|into|onto|over|under|per|one|two|three)$/iu
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

// Only generic English function words. Server-specific words must never be
// added here: unknown MCP servers have to produce a summary from their own
// descriptions without a per-server registration.
const summaryStopwords = new Set(String(
  'a an the to of for and or but with in on at by from as that which who whom whose this these those ' +
  'its their his her via into onto over under per is are was were be been being it tool tools use used ' +
  'using user users can could will would may might must should shall do does did done make makes made ' +
  'take takes give gives get gets got set sets put puts run runs read reads write writes call calls ' +
  'return returns returned provide provides provided allow allows allowed need needs needed want wants ' +
  'like such when where while then than there here also just only not never no yes all any each every ' +
  'some most more much many few own same other another new old current currently default optional ' +
  'required true false string number boolean object array null mode type name id value values path file ' +
  'files text data result results response request error errors one two three first last next previous ' +
  'following based within without between across through during before after above below up down out off ' +
  'again further once about against among around because until unless since very well back even still ' +
  'already always often sometimes usually exact exactly instead pass visible top full itself manage manages managed server servers operation operations'
).split(/\s+/u))

function normalized(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function firstSentence(description) {
  const text = normalized(String(description ?? '').replace(/`([^`]*)`/gu,
    (_, inner) => /^[\w.-]+$/u.test(inner) ? inner : ' '))
  if (!text) return ''
  let candidate = ''
  for (const part of text.split(sentenceSplit)) {
    candidate = candidate ? candidate + ' ' + part : part
    const trimmed = candidate.trim()
    if (!/[。！？.!?]$/u.test(trimmed)) continue
    if (abbreviationEnd.test(trimmed)) continue
    return trimmed
  }
  return candidate.trim()
}

function truncateWords(text, limit) {
  let out = ''
  for (const part of wordSegmenter.segment(text)) {
    const next = out + part.segment
    if (Array.from(next).length > limit) break
    out = next
  }
  out = out.replace(trailingPunctuation, '').trim()
  while (out && trailingStopword.test(out)) {
    out = out.replace(trailingStopword, '').replace(trailingPunctuation, '').trim()
  }
  out = out.replace(/\s*(?:e\.g|i\.e|etc)\.?$/iu, '').replace(trailingPunctuation, '').trim()
  // A single token longer than the budget has no word boundary to honour.
  if (!out) out = Array.from(text).slice(0, limit).join('').trim()
  return out
}

/**
 * One-line purpose for a tool. A short first sentence is returned whole; a long
 * one is shortened to whole words, never sliced mid-word and never suffixed
 * with an ellipsis.
 */
export function purpose(description) {
  const first = firstSentence(description)
  if (!first) return '查看此工具的参数与用途'
  return Array.from(first).length <= purposeLimit ? first : truncateWords(first, purposeLimit)
}

// Parameter names travel with the index row because a folded tool has no schema
// left anywhere else. Without them the model has to guess, and the guesses split
// on exactly the pairs this host ships: read/write/edit take `file_path` while
// glob/grep take `path`. One wrong guess costs a whole extra round trip.
const paramHintLimit = 5
export function paramHint(parameters) {
  const properties = parameters?.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return ''
  const names = Object.keys(properties)
  if (!names.length) return ''
  const shown = names.slice(0, paramHintLimit)
  return ' (' + shown.join(', ') + (names.length > paramHintLimit ? ', …' : '') + ')'
}

function clipSummary(text) {
  const line = normalized(text)
  return Array.from(line).length <= summaryLimit ? line : truncateWords(line, summaryLimit)
}

function mcpParts(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const separator = rest.indexOf('__')
  if (separator <= 0 || separator + 2 >= rest.length) return null
  return { server: rest.slice(0, separator), short: rest.slice(separator + 2) }
}

function configuredGroup(hints, tool) {
  const parts = mcpParts(tool.name)
  return hints.find(group =>
    group.tools.includes(tool.name) ||
    (parts && group.tools.includes(parts.short)) ||
    (parts && group.servers.includes(parts.server)))
}

function describeGroups(tools, hints, definitions) {
  // Short names are safe only when unique across the entire SDK, including resident tools.
  const seen = new Set(), ambiguous = new Set()
  for (const tool of definitions) {
    const key = mcpParts(tool.name)?.short ?? tool.name
    if (seen.has(key)) ambiguous.add(key)
    seen.add(key)
  }
  const groups = new Map()
  const singles = []
  for (const tool of tools) {
    const parts = mcpParts(tool.name)
    if (!parts) {
      singles.push(tool)
      continue
    }
    const hint = configuredGroup(hints, tool)
    const key = hint?.name ?? parts.server
    let group = groups.get(key)
    if (!group) {
      group = { name: key, ambiguous, summary: hint?.summary ?? '', frequent: hint?.frequent ?? [], tools: [] }
      groups.set(key, group)
    }
    group.tools.push(tool)
  }
  return {
    groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)),
    singles,
  }
}

function autoSummary(tools, groupName) {
  const serverWords = new Set(String(groupName).toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean))
  const counts = new Map()
  for (const tool of tools) {
    const seen = new Set()
    for (const part of wordSegmenter.segment(firstSentence(tool.description))) {
      if (!part.isWordLike) continue
      let word = part.segment.toLowerCase()
      if (word.length < 3 || /^\d+$/u.test(word) || summaryStopwords.has(word)) continue
      if (word.endsWith('s') && word.length > 4 && !word.endsWith('ss')) word = word.slice(0, -1)
      if (serverWords.has(word) || seen.has(word)) continue
      seen.add(word)
      const short = (mcpParts(tool.name)?.short ?? tool.name).toLowerCase()
      const inName = short.split('_').includes(word) ? 1 : 0
      const prior = counts.get(word) ?? { df: 0, inName: 0 }
      counts.set(word, { df: prior.df + 1, inName: prior.inName + inName })
    }
  }
  const threshold = Math.max(2, Math.ceil(tools.length * 0.1))
  const top = [...counts.entries()]
    .filter(([, count]) => count.df >= threshold)
    .sort((a, b) => (b[1].df + b[1].inName * 2) - (a[1].df + a[1].inName * 2) || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([word]) => word)
  return top.length ? 'MCP 工具（' + top.join('、') + '）' : 'MCP 工具'
}

function actionScore(short) {
  const tokens = short.split('_')
  const verbs = new Set(['get', 'list', 'read', 'search', 'find', 'query', 'open', 'create', 'write',
    'edit', 'update', 'delete', 'remove', 'run', 'start', 'stop', 'launch', 'click', 'type', 'press',
    'send', 'observe', 'screenshot', 'snapshot', 'navigate', 'invoke', 'set', 'verify', 'check', 'call', 'use'])
  let score = verbs.has(tokens[0]) ? 3 : 0
  if (verbs.has(tokens.at(-1))) score += 2
  if (tokens.some(token => verbs.has(token))) score += 1
  if (short.length <= 18) score += 1
  if (short.length > 30) score -= 1
  return score
}

function pickRepresentatives(tools, frequent) {
  const byShort = new Map(tools.map(tool => [mcpParts(tool.name)?.short ?? tool.name, tool]))
  const picked = []
  for (const name of frequent) {
    const tool = byShort.get(name)
    if (tool && !picked.includes(tool)) picked.push(tool)
    if (picked.length >= representativeLimit) return picked
  }
  const ranked = tools
    .map((tool, index) => ({ tool, index, score: actionScore(mcpParts(tool.name)?.short ?? tool.name) }))
    .filter(item => !picked.includes(item.tool))
    .sort((a, b) => b.score - a.score || a.index - b.index)
  for (const item of ranked) {
    if (picked.length >= representativeLimit) break
    picked.push(item.tool)
  }
  return picked
}

function groupRow(group) {
  const count = group.tools.length
  const displayName = tool => {
    const short = mcpParts(tool.name)?.short
    return short && !group.ambiguous.has(short) ? short : tool.name
  }
  const names = group.tools.map(displayName)
  const shown = count <= groupListLimit
    ? [...names].sort((a, b) => a.localeCompare(b))
    : pickRepresentatives(group.tools, group.frequent).map(displayName)
  if (!shown.length) shown.push(...names.slice(0, representativeLimit))
  return group.name + ' · ' + clipSummary(group.summary || autoSummary(group.tools, group.name)) +
    ' · ' + shown.join('、') + '（共 ' + count + '）'
}

function renderIndexRows(groups, singles, loaded = new Set()) {
  const rows = []
  for (const group of groups) {
    const remaining = group.tools.filter(tool => !loaded.has(tool.name))
    if (remaining.length) rows.push(groupRow({ ...group, tools: remaining }))
  }
  for (const tool of singles) {
    if (!loaded.has(tool.name)) rows.push(tool.name + ' · ' + purpose(tool.description) + paramHint(tool.parameters))
  }
  return rows.sort()
}

export function resolveHelpTool(definitions, exactNames, name) {
  const exact = exactNames.get(name)
  if (exact) return exact
  const suffix = '__' + name
  const candidates = definitions.filter(tool => tool.name.startsWith('mcp__') && tool.name.endsWith(suffix)
    && tool.name.split('__').at(-1) === name)
  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) {
    throw new Error('工具短名不唯一：' + name + '。请使用完整名称：' + candidates.map(tool => tool.name).join('、'))
  }
  throw new Error('未找到工具：' + name + '。可用 group 查看本会话挂载的工具名。')
}

export function installToolSchemas(ctx, defineTool, appendPluginRecord, permit, config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      (config.enabled !== undefined && typeof config.enabled !== 'boolean') ||
      (config.resident !== undefined && (!Array.isArray(config.resident) ||
        config.resident.some(name => typeof name !== 'string' || !name || name.trim() !== name)))) {
    throw new TypeError('aios-context toolSchemas requires enabled?: boolean and resident?: string[]')
  }
  if (config.enabled === false) return
  const resident = new Set([...essential, ...(config.resident ?? defaultResidentTools)])
  const loadedBySession = new WeakMap()
  const presentations = new WeakMap()
  const ptcDescriptions = new WeakMap()
  let groupHints = []
  let groupHintsSignature = ''
  let groupHintsVersion = 0

  function setToolGroups(next) {
    const list = Array.isArray(next) ? next : []
    const signature = JSON.stringify(list)
    if (signature === groupHintsSignature) return
    groupHintsSignature = signature
    groupHints = list
      .filter(group => group && typeof group.name === 'string' && group.name.trim())
      .map(group => ({
        name: group.name.trim(),
        summary: typeof group.summary === 'string' ? normalized(group.summary) : '',
        servers: Array.isArray(group.servers) ? group.servers.filter(server => typeof server === 'string') : [],
        tools: Array.isArray(group.tools) ? group.tools.filter(name => typeof name === 'string') : [],
        frequent: Array.isArray(group.frequent) ? group.frequent.filter(name => typeof name === 'string') : [],
      }))
    groupHintsVersion++
  }

  function groupTools(name, definitions) {
    const hint = groupHints.find(group => group.name === name) ??
      (Object.hasOwn(builtinGroups, name) ? builtinGroups[name] : undefined)
    if (!hint) return definitions.filter(tool => mcpParts(tool.name)?.server === name)
    return definitions.filter(tool => {
      const parts = mcpParts(tool.name)
      // Native CUA names are exact. Do not alias a different MCP server's short names.
      if (hint.prefix) return tool.name.startsWith(hint.prefix) || parts?.server === name
      return parts?.server === name || (hint.tools ?? []).includes(tool.name) ||
        (parts && (hint.tools ?? []).includes(parts.short)) ||
        (parts && (hint.servers ?? []).some(server => parts.server === server))
    })
  }

  const enabledFor = (agent, selection = agent?.model?.current?.() ?? agent?.options ?? {}) =>
    Boolean(agent && permit(selection))

  function loadedNames(session) {
    let state = loadedBySession.get(session)
    if (!state) {
      state = { seq: session.inheritedEventCount ?? 0, names: new Set() }
      loadedBySession.set(session, state)
    }
    for (; state.seq < session.seq; state.seq++) {
      const event = session.eventAt(state.seq)
      if (event?.type === recordType && event.ignorable === true && Array.isArray(event.data?.names)) {
        for (const name of event.data.names) if (typeof name === 'string') state.names.add(name)
      }
    }
    return state.names
  }

  function lookup(args, { agent, toolStep }) {
    if (!toolStep || !enabledFor(agent)) throw new Error('当前执行范围无法查询工具定义。')
    // The step snapshot may include bindings withdrawn or replaced during execution.
    const declared = visibleDefinitions(ctx, agent, toolStep)
    const live = new Set(visibleDefinitions(ctx, agent))
    const visible = declared.filter(tool => live.has(tool))
    const rewrite = ptcDescriptions.get(toolStep)
    // Reuse this step's role-specific help without mutating live tool bindings.
    const definitions = rewrite ? rewrite(visible, visible) : visible
    const found = new Map(definitions.map(tool => [tool.name, tool]))
    if (Number(args.group !== undefined) + Number(args.tool !== undefined) + Number(args.tools !== undefined) !== 1) {
      throw new Error('请指定一个工具名、一组工具名，或一个工具组。')
    }
    if (args.group !== undefined) {
      const list = groupTools(args.group, definitions)
      if (!list.length) {
        const available = [...new Set([
          ...Object.keys(builtinGroups), ...groupHints.map(group => group.name),
          ...definitions.map(tool => mcpParts(tool.name)?.server).filter(Boolean),
        ])].filter(name => groupTools(name, definitions).length).sort()
        throw new Error('本会话未挂载工具组：' + args.group + '。' +
          (available.length ? '可用组：' + available.join('、') : '当前无可查询的工具组。'))
      }
      return page(list.map(tool => tool.name + ' · ' + purpose(tool.description)).join('\n'), args.offset)
    }
    const names = [...new Set(args.tools ?? [args.tool])]
    if (!names.length) throw new Error('请至少提供一个工具名。')
    const selected = [...new Set(names.map(name => {
      if (typeof name === 'string' && !found.has(name) && groupTools(name, definitions).length &&
          !definitions.some(tool => mcpParts(tool.name)?.short === name)) {
        throw new Error('这是工具组，请用 group=' + JSON.stringify(name) + ' 查询组内工具名。')
      }
      return resolveHelpTool(definitions, found, name)
    }))]
    const fullNames = selected.map(tool => tool.name)
    const executor = registry(ctx, agent, toolStep)
    if (typeof executor?.bindings !== 'function') {
      const prior = loadedNames(agent.session)
      const additions = fullNames.filter(name => !resident.has(name) && !prior.has(name))
      if (additions.length) appendPluginRecord(agent.session, recordType, { names: additions })
      return JSON.stringify({ available: fullNames, loaded: additions })
    }
    const assistance = ctx.get('aiosContextToolPresentation')
    const schemas = selected.map(tool => {
      const ptc = assistance?.screenshotHelp?.(tool.name, { agent, toolStep })
      return { name: tool.name, description: tool.description, parameters: tool.parameters,
        output: tool.output.schema, ...(ptc ? { ptc } : {}) }
    })
    return args.tool !== undefined
      ? page(JSON.stringify(schemas[0]), args.offset)
      : JSON.stringify({ tools: schemas })
  }

  const helpDefinition = defineTool({
    name: helpName,
    description: '按完整工具名或唯一 MCP 短名加载定义。用 tools 一次加载多个，用 tool 加载一个，用 group 查组内工具名。PTC 返回定义，原生模式把定义加入下一次模型请求。',
    parameters: {
      tool: { type: 'string' },
      tools: { type: 'array', items: { type: 'string' } },
      group: { type: 'string' },
      offset: { type: 'integer' },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: lookup,
  })

  // The Balance preset's existing scoped helper shadows this global fallback.
  registerWhen(ctx, helpDefinition, agent => enabledFor(agent))

  function project(assembly, agent, selection, toolStep) {
    if (!enabledFor(agent, selection)) return assembly
    const definitions = visibleDefinitions(ctx, agent, toolStep)
    if (!definitions.some(tool => tool.name === helpName)) return assembly
    const executor = registry(ctx, agent, toolStep)
    const ptc = typeof executor?.bindings === 'function'
    const rewrite = ptcDescriptions.get(toolStep)
    let presentation = presentations.get(agent)
    if (!presentation || presentation.executor !== executor || presentation.rewrite !== rewrite ||
        presentation.groupHintsVersion !== groupHintsVersion ||
        presentation.definitions.length !== definitions.length ||
        !definitions.every((tool, index) => tool === presentation.definitions[index])) {
      const deferred = definitions.filter(tool => !resident.has(tool.name))
      const immediate = definitions.filter(tool => resident.has(tool.name))
      const read = ptc && immediate.find(tool => tool.name === 'read')?.output?.schema?.properties
      const line = read?.lines?.items?.properties
      const lineRead = line?.text?.type === 'string' && line?.number?.type === 'integer'
        && read.offset?.type === 'integer' && read.totalLines?.type === 'integer'
      const { groups, singles } = describeGroups(deferred, groupHints, definitions)
      presentation = {
        executor, definitions, rewrite, groupHintsVersion,
        names: new Set(deferred.map(tool => tool.name)),
        groups, singles,
        text: [
          '### 按需工具',
          ptc
            ? '用 inspect(await tools.aios_tool_help({tools:[准确名称]})) 批量取定义，用 {group:"组名"} 列组内全部工具名。已知参数可直接调用，工具名含连字符时用 tools["准确名称"]。'
            : nativeDiscoveryInstruction,
          ...(lineRead ? ["tools.read 返回对象。取本页文本用 r.lines.map(l=>l.text).join('\\n')。解析整份 JSON 前核实从第 1 行读齐 totalLines 行且无长行截断。"] : []),
          ...(ptc && deferred.some(tool => tool.name === 'cua_run_code')
            ? ['桌面工具直接用 tools.cua_run_code，按 group="cua" 查看当前入口。'] : []),
          ...renderIndexRows(groups, singles),
        ].join('\n'),
        sdk: ptc && deferred.length ? renderSdk(executor, rewrite ? rewrite(immediate, definitions) : immediate) : undefined,
      }
      presentations.set(agent, presentation)
    }
    if (!presentation.names.size) return assembly
    if (ptc) {
      if (!assembly.sections.some(section => section.name === 'tools:sdk')) return assembly
      return { ...assembly, sections: assembly.sections.map(section => section.name === 'tools:sdk'
        ? { ...section, text: presentation.sdk + '\n\n' + presentation.text } : section) }
    }
    const loaded = loadedNames(agent.session)
    nativeSteps.set(toolStep, { names: presentation.names, loaded: [...loaded] })
    // Loaded native schemas already carry their names and full descriptions.
    if (presentation.loadedCount !== loaded.size) {
      const rows = renderIndexRows(presentation.groups, presentation.singles, loaded)
      presentation.nativeIndex = rows.length ? [
        '### 按需工具',
        nativeDiscoveryInstruction,
        ...rows,
      ].join('\n') : ''
      presentation.loadedCount = loaded.size
    }
    return { ...assembly, sections: presentation.nativeIndex
      ? [...assembly.sections, { name: 'tools:aios-deferred', interpolate: false, order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'), text: presentation.nativeIndex }] : assembly.sections }
  }

  // rc.1 snapshots system sections inside assemble(), before returning tools.
  // Rewrite SDK/index in the waterfall and select Native schemas at the final header.
  const nativeSteps = new WeakMap()
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembly = await next()
    const { toolStep, modelSelection } = context
    if (!toolStep || !modelSelection || assembly.sections.some(section => section.complete)) return assembly
    return project(assembly, toolStep.agent, modelSelection, toolStep)
  }, { global: true, prepend: true })

  function projectNative(schemas, step) {
    const state = nativeSteps.get(step)
    if (!state) return schemas
    const deferred = new Map(), result = []
    for (const schema of schemas) {
      if (state.names.has(schema.name)) deferred.set(schema.name, schema)
      else result.push(schema)
    }
    // Add only still-visible, explicitly loaded declarations in discovery order.
    for (const name of state.loaded) if (deferred.has(name)) result.push(deferred.get(name))
    return result
  }

  ctx.provide('aiosToolSchemas', {
    projectNative,
    enabledFor, lookup, project, useToolGroups: setToolGroups,
    usePtcDescriptions: (toolStep, rewrite) => ptcDescriptions.set(toolStep, rewrite),
  })
}

function page(text, offset = 0) {
  const points = Array.from(text)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= points.length) throw new Error('补看位置超出范围。')
  let end = Math.min(offset + 700, points.length)
  do {
    const response = JSON.stringify({ offset, nextOffset: end < points.length ? end : null,
      text: points.slice(offset, end).join('') })
    if (Buffer.byteLength(response) <= 1180) return response
    end -= 32
  } while (end > offset)
  throw new Error('当前页无法装入工具回执。')
}
