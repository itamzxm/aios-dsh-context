import { activeBuild, agentLoopUnavailableReason, knownUnsignedReplay, protectsReplayPrefix, registerRuntimeContextRequestPruning, writeRequestProjection } from './agent-loop.js'
import { official } from './host.js'
import { registerPathGroups } from './lib/path-groups.js'
import { createReceiptSources, registerRecoveryTool } from './lib/receipt-source.js'
import { historySource } from './lib/receipt-contract.js'
import { registerDiscoveryLists } from './lib/discovery-lists.js'
import { probeCapabilities, isRouteEnabled } from './lib/capabilities.js'
import { registerImmediatePreviews } from './lib/receipt-store.js'
import { createReadDedup } from './lib/read-dedup.js'
import { registerFastshTools } from './lib/fastsh-tools.js'
import { registerReceiptPresentation } from './lib/receipt-presentation.js'
import { registerRequestImageHandles } from './lib/request-image-handles.js'
import { registerJobWait } from './lib/job-wait.js'
import { registerOpsSearchScope } from './lib/ops-search-scope.js'
import { defaultResidentTools, installToolSchemas } from './lib/tool-schemas.js'
import { installTextAudit } from './lib/text-audit.js'
import { createSwitches, readPath, readPlain, snapshotSwitches, switchFields } from './lib/switches.js'
import { registerSettingsPage } from './lib/settings-page.js'
import { packageVersion } from './lib/package-version.js'
import { readOverrides, overridePath } from './lib/override-store.js'
import { registerStepMeter } from './lib/step-meter.js'
import { drainMetadata, projectEpoch } from './lib/epoch-drain.js'
import { committedMessages, projectionDropIds } from './lib/request-maintenance.js'
import { cleanupUsage, registerReceiptHints } from './lib/working-history.js'
import { registerSelfTrimTool } from './lib/self-trim.js'
import { registerWake } from './lib/wake.js'

export const inject = ['tools', 'webServer', 'systemPrompt']
export const name = 'aios-context-policy'

async function loadConfigSchema() {
  try {
    const z = (await official('@deepseek-ai/schemastery')).default
    if (typeof z?.object !== 'function') return undefined
    return z.object({
      enabled: z.boolean().default(true).volatile(),
      textAudit: z.boolean().default(false).volatile(),
      disabledRoutes: z.array(z.string()).default([]).volatile(),
      fastsh: z.object({
        ...switchFields(z, 'exec'),
        binaryPath: z.string(),
        rootDir: z.string(),
      }).default({}),
      toolSchemas: z.object({
        enabled: z.boolean().default(true).volatile(),
        resident: z.array(z.string()).default([...defaultResidentTools]).volatile(),
      }).default({}),
      ...switchFields(z, 'context'),
    })
  } catch {
    return undefined
  }
}

export const Config = await loadConfigSchema()

export async function apply(ctx, config = {}) {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new TypeError('aios-context policy config must be an object')
  }
  const enabled = readPath(config, ['enabled'], undefined)
  const textAudit = readPath(config, ['textAudit'], undefined)
  const disabledRoutes = readPath(config, ['disabledRoutes'], undefined)
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new TypeError('aios-context enabled must be a boolean')
  }
  if (textAudit !== undefined && typeof textAudit !== 'boolean') {
    throw new TypeError('aios-context textAudit must be a boolean')
  }
  if (disabledRoutes !== undefined && (!Array.isArray(disabledRoutes)
    || disabledRoutes.some(route => typeof route !== 'string' || !route.trim()))) {
    throw new TypeError('aios-context disabledRoutes must be an array of non-empty route strings')
  }
  if (enabled === false) return
  const path = overridePath(ctx)
  let overrideValues = path ? await readOverrides(path) : {}
  const switches = createSwitches(config, () => overrideValues)
  const permit = selection => isRouteEnabled(selection, { enabled: enabled !== false, disabledRoutes: disabledRoutes ?? [] })
  const capabilities = probeCapabilities(ctx, typeof registerRuntimeContextRequestPruning === 'function')
  // Agent-specific tools have not been observed at mount time.
  capabilities.nativeRecovery = null
  const diagnostic = JSON.stringify({ event: 'aios-context/capabilities', activeBuild, ...capabilities,
    ...(agentLoopUnavailableReason && { agentLoopUnavailableReason }) })
  if (!capabilities.buildRequest || !capabilities.postExecute) ctx.logger.warn(diagnostic)
  else ctx.logger.info(diagnostic)
  // Only store size estimates. The settings page is shared by all agents on this mount.
  let lastCleanup
  function reportCleanup({ kind, before, after }) {
    if (['prune', 'summary', 'trim'].includes(kind) && Number.isFinite(before)
        && Number.isFinite(after) && before > after && after >= 0) {
      lastCleanup = { kind, before, after }
    }
  }
  ctx.provide?.('aiosContextCleanupReport', reportCleanup)
  const mountSettingsPage = sctx => sctx.effect(() => registerSettingsPage(sctx, {
    switches,
    config,
    configSchema: Boolean(Config),
    overrides: () => overrideValues,
    path,
    reloadOverrides: async () => { overrideValues = await readOverrides(path, true) },
    runtime: () => ({
      version: packageVersion,
      activeBuild,
      agentLoopUnavailableReason,
      capabilities,
      fastsh: fastshStatus,
      selfTrim: selfTrimStatus,
      receiptHints: hintStatus,
      lastCleanup,
    }),
  }), 'aios context settings page')
  if (ctx.get?.('webServer')) mountSettingsPage(ctx)
  let appendPluginRecord
  let sources, drainOptions
  const readDedup = createReadDedup(switches.readDedup, committedMessages)
  registerOpsSearchScope(ctx, permit)
  ctx.provide?.('aiosContextPolicyStatus', () => ({
    activeBuild,
    agentLoopUnavailableReason,
    capabilities,
    switches: switches.all(),
    fastsh: ctx.get?.('aiosContextFastshStatus')?.(),
    selfTrim: selfTrimStatus,
    receiptHints: hintStatus,
    lastCleanup,
  }))
  let fastshStatus
  let selfTrimStatus
  let hintStatus
  if (capabilities.buildRequest) {
    const tools = await official('@deepseek-ai/dsh-tools')
    ;({ appendPluginRecord } = await official('@deepseek-ai/dsh-session-store'))
    if (textAudit === true) installTextAudit(ctx, appendPluginRecord, permit)
    installToolSchemas(ctx, tools.defineTool, appendPluginRecord, permit, readPlain(config, ['toolSchemas'], undefined))
    registerWake(ctx, tools.defineTool, permit)
    sources = createReceiptSources(ctx, appendPluginRecord, ctx.get('aiosContextRecoveryBudget'))
    registerRecoveryTool(ctx, tools.defineTool, agent => !probeCapabilities(ctx, true, agent).nativeRecovery, sources, permit)
    fastshStatus = registerFastshTools(ctx, tools.defineTool, permit, {
      binaryPath: readPath(config, ['fastsh', 'binaryPath'], undefined),
      rootDir: readPath(config, ['fastsh', 'rootDir'], undefined),
      env: readPlain(config, ['fastsh', 'env'], undefined),
      enabled: switches.fastshEnabled(),
      replacePwsh: switches.replacePwsh(),
    })
    ctx.provide?.('aiosContextFastshStatus', () => fastshStatus)
    const meter = ctx.get('tokenMeter')
    drainOptions = {
      estimate: meter?.estimateMessage?.bind(meter),
      canRecover: (agent, toolStep) => sources.canRecover({ agent, toolStep }),
      canRotateSource: sources.canRotateSource,
      fitsPreview: sources.fitsPreview,
      saveSource(input) {
        if (!sources.canRecover({ agent: input.scope, toolStep: input.toolStep })) return
        const prepared = historySource(input)
        if (prepared) return sources.save(prepared)
      },
    }
    hintStatus = registerReceiptHints(ctx, tools.defineTool, {
      appendPluginRecord, permit, enabled: switches.receiptHints, committedMessages,
    })
    const selfTrim = registerSelfTrimTool(ctx, tools.defineTool, {
      ...drainOptions,
      committedMessages,
      enabled: switches.selfManagedContext,
      reportCleanup,
      appendPluginRecord,
      projectEpoch,
      drainMetadata,
      omitSafe: projectionDropIds,
      protectsPrefix: protectsReplayPrefix,
      permit,
    })
    selfTrimStatus = {
      tool: selfTrim.tool,
      registered: selfTrim.registered === true,
      get enabled() { return switches.selfManagedContext() },
      stats: selfTrim.stats,
    }
  }
  if (capabilities.postExecute) {
    registerJobWait(ctx, permit)
    registerReceiptPresentation(ctx, { appendPluginRecord, sources, permit })
    registerImmediatePreviews(ctx, sources, appendPluginRecord, permit, readDedup, {
      previewBudget: switches.previewBudget,
      pathGroups: switches.pathGroups,
    })
    registerPathGroups(ctx, registerDiscoveryLists(ctx, permit), permit, switches.pathGroups)
  }
  if (!capabilities.buildRequest) return
  try { await registerRequestImageHandles(ctx, permit, { knownUnsignedReplay }) }
  catch (error) { ctx.logger.warn('aios-context: request image compaction unavailable: ' + String(error)) }

  const stepMeter = registerStepMeter(ctx, {
    cleanupTools: () => ({ history: switches.receiptHints(), trim: switches.selfManagedContext() }),
    usageHint: agent => switches.receiptHints() ? cleanupUsage(agent.session, committedMessages(agent)) : '',
    config: () => ({
      enabled: switches.meter(),
      minStepGap: readPath(config, ['meter', 'minStepGap']),
      minWaterMarkDelta: readPath(config, ['meter', 'minWaterMarkDelta']),
    }),
    permit,
  })

  const registrations = new Map()
  ctx.on('agent/disposed', ({ agent }) => {
    registrations.get(agent)?.()
    registrations.delete(agent)
  }, { global: true })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    capabilities.nativeRecovery = permit(agent.model?.current?.() ?? agent.options ?? {}) && sources.availability(agent)
    if (registrations.has(agent)) return decision
    const dispose = registerRuntimeContextRequestPruning(agent, ({ config }) => permit(config), audit => writeRequestProjection(agent.session, audit), {
      ...drainOptions,
      warn: message => ctx.logger.warn(message),
      drainEnabled: switches.epochDrain,
      hintsEnabled: switches.receiptHints,
    })
    registrations.set(agent, dispose)
    return decision
  }, { global: true })
  ctx.effect(() => () => {
    for (const dispose of registrations.values()) dispose()
    stepMeter.dispose()
  }, 'aios runtime context policy')
}

export { snapshotSwitches }
