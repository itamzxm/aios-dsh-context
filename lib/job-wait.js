import { registry } from './rc1-tools.js'
import { isFiberReady, official } from '../host.js'

const jobsPlugin = '@deepseek-ai/dsh-tool-jobs'
const positiveMs = value => Number.isFinite(value) && value > 0

function outerTimeout(ctx, exec) {
  const requested = exec.arguments?.timeoutMs
  if (requested !== undefined && !positiveMs(requested)) return
  try {
    const executor = registry(ctx, exec.agent, exec.toolStep)
    const timeout = executor.ctx?.get('ptcRuntime')?.timeout
    if (positiveMs(timeout?.defaultMs) && positiveMs(timeout.maxMs)) {
      return Math.min(requested ?? timeout.defaultMs, timeout.maxMs)
    }
  } catch { /* The host will diagnose an unavailable executor. */ }
}

function activeJobsConfig(tree) {
  for (const entry of tree?.entries?.() ?? []) {
    const name = entry.options?.name
    if ((name === jobsPlugin || name?.startsWith('file:') && name.includes(`/node_modules/${jobsPlugin}/`))
      && !entry.disabled && isFiberReady(entry.fiber)) return entry.fiber.effectiveConfig ?? {}
  }
}

function waitDefault(ctx, agent) {
  const tree = ctx.get('agentPresets')?.generationFor?.(agent.ctx)?.mount?.tree
  return (activeJobsConfig(tree) ?? activeJobsConfig(ctx.get('loader')))?.waitTimeoutMs
}

export function registerJobWait(ctx, permit = () => true) {
  const runs = new Map()
  let stockDefault
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.agent || !permit(exec.agent.model?.current?.() ?? exec.agent.options ?? {})) return next()
    if (exec.name === 'run_code' && exec.parent === undefined) {
      const timeout = outerTimeout(ctx, exec)
      if (timeout === undefined) return next()
      // Leave time for the official result to get back through the worker and wrapper.
      const reserve = Math.min(1_000, Math.max(50, Math.ceil(timeout * 0.1)))
      runs.set(exec.token, performance.now() + timeout - reserve)
      try { return await next() } finally { runs.delete(exec.token) }
    }
    if (exec.name !== 'job_output' || exec.arguments?.wait !== true) return next()
    if (exec.parent === undefined) {
      const result = await next()
      const job = result.value?.job
      if (result.isError || exec.signal.aborted || !['running', 'stopping'].includes(job?.status)
        || job.id !== exec.arguments.job_id) return result
      const tag = 'job_id=' + job.id
      const detail = job.detail ? `${job.detail}, ${tag}` : tag
      // The host rerenders this value before applying its normal spill and output caps.
      return { ...result, value: { ...result.value, job: { ...job, detail } } }
    }
    if (!runs.has(exec.parent.token)) return next()
    const original = exec.arguments
    let requested = original.timeout_ms
    if (requested === undefined) {
      requested = waitDefault(ctx, exec.agent)
      if (requested === undefined) {
        stockDefault ??= official(jobsPlugin).then(({ Config }) => Config({}).waitTimeoutMs, () => undefined)
        requested = await stockDefault
      }
    }
    if (!positiveMs(requested)) return next()
    const available = Math.max(1, Math.floor(runs.get(exec.parent.token) - performance.now()))
    if (!positiveMs(available) || requested <= available) return next()
    // Only change the wait passed to the native tool, preserving its output and consuming cursor.
    exec.arguments = Object.freeze({ ...original, timeout_ms: available })
    try { return await next() } finally { exec.arguments = original }
  }, { global: true, prepend: true })

}
