// Unit test owner only. Use actual rc.1 Cordis, ToolsService, ToolStep,
// AgentToolRegistry and native/PTC roots; no model, session store or execution.
import { official } from '../../host.js'
const { Context } = await official('@deepseek-ai/cordis')
const { ToolsService, defineTool } = await official('@deepseek-ai/dsh-tools')
const { NativeToolRegistry, ToolStep } = await official('@deepseek-ai/dsh-tools/pipeline')
const { PtcToolRegistry } = await official('@deepseek-ai/dsh-tool-registry-ptc')
export { ToolStep, defineTool }

export function registryFixture() {
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {}, getSectionOrder: () => 80 })
  const tools = new ToolsService(ctx)
  const unmount = tools.setRoot(new NativeToolRegistry('rc.1 unit fixture'))
  const refresh = agent => ctx.emit('agent/created', { agent })
  const visible = (name, agent) => {
    refresh(agent)
    return tools.get(name, agent) !== undefined
  }
  function activatePtc() {
    unmount()
    const root = new PtcToolRegistry(ctx, { name: 'run_code', runtime: {
      language: 'typescript', programFormat: 'scoped-repl',
    } })
    tools.setRoot(root)
    return root
  }
  return { ctx, tools, refresh, visible, activatePtc }
}

