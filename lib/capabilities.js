import { definition } from './rc1-tools.js'
export function probeCapabilities(ctx, loop, scope, toolStep) {
  const fs = ctx.get?.('fs')
  const spillStore = ctx.get?.('spillStore')
  const postExecute = typeof ctx.on === 'function' && typeof ctx.tools?.get === 'function'
  const buildRequest = loop === true
  const saveText = typeof spillStore?.saveText === 'function'
  const processPathFromHostPath = typeof fs?.processPathFromHostPath === 'function'
  // Preset roots may not exist until the Agent is created.
  let read = false
  if (scope && postExecute) {
    try { read = Boolean(definition(ctx, 'read', scope, toolStep)) }
    catch (error) { if (error?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error }
  }
  return { postExecute, buildRequest, saveText, processPathFromHostPath, read,
    nativeRecovery: saveText && processPathFromHostPath && read }
}

export function isRouteEnabled({ provider, model }, { enabled = true, disabledRoutes = [] } = {}) {
  return enabled && !disabledRoutes.includes(provider) && !disabledRoutes.includes(provider + '/' + model)
}
