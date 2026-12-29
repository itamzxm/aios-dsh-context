import { hostResolutionError, official } from './host.js'
import { packageVersion } from './lib/package-version.js'
import { reconstructProjectedRequest, writeRequestProjection } from './lib/request-audit.js'

async function loadImplementation() {
  if (hostResolutionError) return { reason: hostResolutionError }
  try {
    const [stock, { ToolExecutionPipeline }, session] = await Promise.all([
      official('@deepseek-ai/dsh-agent-loop'), official('@deepseek-ai/dsh-tools/pipeline'),
      official('@deepseek-ai/dsh-session-store'),
    ])
    if (typeof stock.default?.prototype?.initializeAgent !== 'function'
        || typeof ToolExecutionPipeline?.prototype?.postExecute !== 'function'
        || typeof session.appendPluginRecord !== 'function') {
      throw new Error('missing native AgentLoop/Session/ToolExecutionPipeline capabilities')
    }
    const audited = await import('./lib/agent-loop.js')
    if (typeof audited.registerRuntimeContextRequestPruning !== 'function' || audited.buildRequestProjectionAvailable !== true) {
      throw new Error('missing buildRequest projection hook')
    }
    return { implementation: audited }
  } catch (error) {
    return { reason: String(error) }
  }
}

const { implementation, reason } = await loadImplementation()

class UnavailableAgentLoop {
  constructor() {
    throw new Error('AIOS cannot activate the audited Agent Loop: ' + reason
      + '. Restore the previous bundle or use a compatible host to enable automatic compaction and overflow recovery.')
  }
}

export default implementation?.default ?? (hostResolutionError ? undefined : UnavailableAgentLoop)
export const registerRuntimeContextRequestPruning = implementation?.registerRuntimeContextRequestPruning
export const protectsReplayPrefix = implementation?.protectsReplayPrefix
export const knownUnsignedReplay = implementation?.knownUnsignedReplay
export const activeBuild = implementation ? 'audited-' + packageVersion : 'audited-unavailable'
export const agentLoopUnavailableReason = reason
export { reconstructProjectedRequest, writeRequestProjection }
