import { isDeepStrictEqual } from 'node:util'
import { ptcRow, ptcRows, purpose } from './tool-signatures.js'
import { official } from '../host.js'
import { definitions as visibleDefinitions, registry, renderSdk, registerWhen } from './rc1-tools.js'
const { ESCALATION_SCHEMA_FIELDS } = await official('@deepseek-ai/dsh-sandbox')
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

// These are additions to the essential tools above.
export const defaultResidentTools = Object.freeze([])

// Groups that have no MCP server prefix and therefore cannot be discovered from
// tool names. The Balance preset supplies the same shape through useToolGroups;
// this built-in copy is only the fallback when that plugin is absent.
const builtinGroups = {
  cua: { prefix: 'cua_' },
  'delegation-models': { tools: ['list_subagent_models'] },
}

const groupListLimit = 8
const representativeLimit = 4

const sentenceSplit = /(?<=[。！？])|(?<=[.!?])\s+/u
const abbreviationEnd = /(?:^|[\s(（])(?:e\.g|i\.e|eg|ie|etc|vs|no|inc|ltd|dr|mr|ms|prof|fig)\.$/iu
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

// PTC projects the host's escalation parameters onto run_code in confined
// runtimes. Its projectBindingSchema is private. Match only the SDK's exact pair.
function ptcDefinition(root, tool) {
  const p = tool.parameters, fields = p?.properties
  if (!fields?.sandbox_permissions || !fields.justification ||
      (root.options?.runtime ?? root.ctx?.get('ptcRuntime'))?.sandboxMode === undefined) return tool
  const { sandbox_permissions, justification, ...properties } = fields
  if (!Object.values(ESCALATION_SCHEMA_FIELDS).some(pair =>
    isDeepStrictEqual(sandbox_permissions, pair.sandbox_permissions) &&
    isDeepStrictEqual(justification, pair.justification))) return tool
  const { required, ...rest } = p
  const remaining = Array.isArray(required) && required.filter(key => Object.hasOwn(properties, key))
  return { ...tool, parameters: { ...rest, properties, ...(remaining?.length ? { required: remaining } : {}) } }
}

function readHint(tools) {
  const tool = tools.find(t => t.name === 'read')
  const read = tool?.output?.schema?.properties
  const line = read?.lines?.items?.properties
  if (line?.text?.type !== 'string' || line.number?.type !== 'integer' ||
      read.offset?.type !== 'integer' || read.totalLines?.type !== 'integer') return []
  const extract = "tools.read 返回对象。取本页文本用 r.lines.map(l=>l.text).join('\\n')。"
  if (tool.guidance?.order !== 'TOOL_READ' || tool.parameters?.properties?.file_path?.type !== 'string') {
    return [extract + '核对 totalLines，检查是否截断。']
  }
  // The host enforces the configured readLimit both as default and maximum.
  const limit = tool.parameters.properties.limit
  const cap = limit?.maximum ?? /^Maximum number of lines to return\. Defaults to (\d+)\.$/.exec(limit?.description)?.[1]
  const hints = [extract + 'limit 是行数上限' + (cap ? '（最多 ' + cap + '）' : '') +
    '，可能提前截断。未读齐 totalLines 时用 offset=r.lines.at(-1).number+1 续读。' +
    '解析整份 JSON 前核实从第 1 行读齐。行尾 ... (line truncated to N chars) 提示长行可能被截断，N 可配，翻页补不了该行。']
  const glob = tools.find(t => t.name === 'glob' && t.guidance?.order === 'TOOL_GLOB')?.output?.schema?.properties
  const grep = tools.find(t => t.name === 'grep' && t.guidance?.order === 'TOOL_GREP')?.output?.schema?.properties
  const paths = []
  if (glob?.root?.type === 'string' && glob.paths?.items?.type === 'string') paths.push('glob.paths[]')
  if (grep?.matches?.items?.properties?.path?.type === 'string') paths.push('grep.matches[].path')
  if (paths.length) hints.push(paths.join(' 和 ') + ' 原样传 read 的 file_path，无需拼接根目录。')
  return hints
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
  return group.name + ' · ' + (group.summary || autoSummary(group.tools, group.name)) +
    ' · ' + shown.join('、') + '（共 ' + count + '）'
}

function renderIndexRows(groups, singles, loaded) {
  const rows = []
  for (const group of groups) {
    const remaining = group.tools.filter(tool => !loaded.has(tool.name))
    if (remaining.length) rows.push(groupRow({ ...group, tools: remaining }))
  }
  for (const tool of singles) {
    if (!loaded.has(tool.name)) rows.push(tool.name + ' · ' + purpose(tool.description))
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
    const executor = registry(ctx, agent, toolStep)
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
      return page(list.map(tool => typeof executor?.bindings === 'function'
        ? ptcRow(ptcDefinition(executor, tool))
        : tool.name + ' · ' + purpose(tool.description)).join('\n'), args.offset)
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
    if (typeof executor?.bindings !== 'function') {
      const prior = loadedNames(agent.session)
      const additions = fullNames.filter(name => !resident.has(name) && !prior.has(name))
      if (additions.length) appendPluginRecord(agent.session, recordType, { names: additions })
      return JSON.stringify({ available: fullNames, loaded: additions })
    }
    const assistance = ctx.get('aiosContextToolPresentation')
    const schemas = selected.map(definition => {
      const tool = ptcDefinition(executor, definition)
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
    description: '用完整名或唯一 MCP 短名。tools 批量、tool 单个、group 查组，三选一。tool/group 有 nextOffset 时传 offset 续页。PTC 返回定义，原生模式查名后下一请求可用。',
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
      const described = ptc && rewrite ? rewrite(definitions, definitions) : definitions
      const indexed = ptc ? described.map(tool => ptcDefinition(executor, tool)) : definitions
      const deferred = indexed.filter(tool => !resident.has(tool.name))
      const immediate = indexed.filter(tool => resident.has(tool.name))
      const { groups, singles } = describeGroups(deferred, groupHints, indexed)
      presentation = {
        executor, definitions, rewrite, groupHintsVersion,
        names: new Set(deferred.map(tool => tool.name)),
        groups, singles,
        sdk: ptc ? [
          renderSdk(executor, []),
          '签名为 tools.名称: 参数对象 → await 返回值。? 表示可选。inspect 显示的文本可能不同。',
          ...readHint(indexed),
          ...(indexed.some(t => t.name === 'cua_run_code') ? ['桌面工具可用 group="cua" 查当前入口。'] : []),
          ...ptcRows(immediate),
          ...(singles.length ? ['### 其他可直接在 run_code 中调用的工具', ...ptcRows(singles)] : []),
          ...(groups.length ? ['MCP 组列出发现用短名。用 inspect(await tools.aios_tool_help({group:"组名"})) 查签名，调用用完整名。'] : []),
          ...groups.map(groupRow),
        ].join('\n') : undefined,
      }
      presentations.set(agent, presentation)
    }
    if (ptc) {
      if (!assembly.sections.some(section => section.name === 'tools:sdk')) return assembly
      return { ...assembly, sections: assembly.sections.map(section => section.name === 'tools:sdk'
        ? { ...section, text: presentation.sdk } : section) }
    }
    if (!presentation.names.size) return assembly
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
