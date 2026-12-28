// selectBaseRoot is an internal DSH hook. PTC exposes only run_code at root.
import { official } from '../host.js'
const [{ AgentToolRegistry }, { projectToolSchema }, { renderToolsSdk }] = await Promise.all([
  official('@deepseek-ai/dsh-tools/pipeline'),
  official('@deepseek-ai/dsh-tools'),
  official('@deepseek-ai/dsh-tool-registry-ptc'),
])

export function registry(ctx, agent, toolStep) {
  if (toolStep && toolStep.agent !== agent) throw new Error('AIOS tool step does not belong to this Agent')
  const root = ctx.tools.selectBaseRoot(agent)
  if (toolStep && root.bindings && !root.declaredBy(toolStep)) throw new Error('AIOS PTC root changed during this step')
  return root
}

export function definitions(ctx, agent, toolStep) {
  const root = registry(ctx, agent, toolStep)
  if (root.bindings) return root.bindings(agent, toolStep)
  return toolStep?.declarations ?? ctx.tools.getAll(agent)
}

export function definition(ctx, name, agent, toolStep) {
  const root = registry(ctx, agent, toolStep)
  if (root.bindings) {
    // Live lookup plus exact identity pins: removed or replaced bindings
    // cannot be authorized with an earlier step's saved description.
    return root.binding(name, agent, toolStep)
  }
  const current = ctx.tools.get(name, agent)
  return current && (!toolStep || toolStep.declares(current)) ? current : undefined
}

export function renderSdk(root, definitions) {
  const runtime = root.options?.runtime ?? root.ctx.get('ptcRuntime')
  if (!runtime) throw new Error('AIOS cannot render PTC declarations without its owning runtime')
  return renderToolsSdk(definitions.map(definition => ({
    ...projectToolSchema(definition, false), output: definition.output.schema,
  })), runtime.programFormat)
}

// Never query ctx.tools from inside a registry lookup. Activation predicates
// may consult siblings, so update the provider outside registry composition.
export function registerWhen(ctx, def, predicate) {
  return ctx.effect(function* () {
    const tools = new AgentToolRegistry()
    yield tools.register(def)
    yield ctx.tools.include(tools)
    const refresh = agent => {
      if (agent) tools.set(agent, predicate(agent) ? [def.name] : [])
    }
    const refreshId = id => refresh(ctx.get('agents')?.get(id))
    yield ctx.on('agent/created', ({ agent }) => { refresh(agent) }, { global: true })
    yield ctx.on('agent-preset/selected', refreshId, { global: true })
    yield ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start' || event.type === 'model/selected' || event.type === 'step/end') refreshId(session.id)
    }, { global: true })
    for (const agent of ctx.get('agents')?.list() ?? []) refresh(agent)
  }, 'AIOS scoped tool: ' + def.name)
}
