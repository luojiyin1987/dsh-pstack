import { registerPublicTool, withDelegate } from './tool-surface.mjs'
import { fileURLToPath } from 'node:url'
import { delegationErrorMessage } from './delegation-errors.mjs'

export const DELEGATE_TOOL = 'pstack_delegate'
export const READONLY_PRESET = 'pstack-readonly'
const workerInstructions = fileURLToPath(new URL('../assets/worker.md', import.meta.url))

/** One model call resolves a binding and dispatches through the native policy pipeline. */
export function registerDelegation(ctx, runtime) {
  const tools = ctx.get('tools')
  if (!runtime.enabled || typeof tools?.execute !== 'function') return false
  for (const implement of [false, true]) registerPublicTool(tools, {
    name: implement ? 'pstack_implement' : 'pstack_subagent',
    host: 'independent',
    description: implement ? 'Start a coding agent with workspace-write access through the configured binding and normal host approvals. Specify allowed paths and tests.' : 'Start one read-only research or review agent using a configured role or pool. For writes use pstack_implement.',
    isConcurrencySafe: () => true,
    parameters: { type: 'object', additionalProperties: false, required: ['binding', 'description', 'prompt'], properties: {
      binding: { type: 'string', description: 'Configured role key or pool:strong / pool:medium / pool:weak' },
      description: { type: 'string', minLength: 1, maxLength: 200 },
      prompt: { type: 'string', minLength: 1 },
      name: { type: 'string', description: 'Optional native child name, unique across this parent conversation; omit to let the host allocate one. Correct a duplicate name without changing the model route.' },
      route: { type: 'string', description: 'Optional exact candidate in this binding' },
      fallbackReason: { type: 'string', maxLength: 2000 },
    } },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent || !runtime.isActive(exec.agent.session) || exec.agent.session.header?.origin === 'subagent') throw new Error('Load /pstack in the parent session first.')
      exec.signal.throwIfAborted()
      if (!args || !['binding', 'description', 'prompt'].every(key => typeof args[key] === 'string' && args[key].trim())) throw new Error('binding, description and prompt are required')
      if (args.access !== undefined) throw new Error('Delegation tools do not accept access overrides. Use pstack_implement for writes.')
      const access = implement ? 'workspace-write' : 'read-only'
      const native = withDelegate(exec.agent, () => tools.get(DELEGATE_TOOL, exec.agent))
      if (!native || (access === 'read-only' && !native.parameters?.properties?.agent_preset?.enum?.includes(READONLY_PRESET))) throw new Error('Native pstack delegation/research preset is unavailable; reinstall the complete bundle. No writable fallback was started.')
      const preflight = await runtime.prepare(args, exec)
      if (!['available', 'inherit'].includes(preflight.resolved?.status) || !preflight.resolved.invocation) throw new Error(`Binding ${args.binding} is blocked or is not a native LLM route; no child started.`)
      const assignment = runtime.assignment?.(exec.agent.session)
      const boundary = assignment ? `Shared directory. Only edit these module paths: ${JSON.stringify(assignment.writeScopes)}. Never stage, commit, switch branches or reset. Only the worker session handles exclusive resources. Do not access them from a delegate.\n` : ''
      const prompt = `Read ${workerInstructions} before anything else.\nBinding: ${args.binding}; route: ${preflight.resolved.route}; effort: ${preflight.resolved.effort || 'native default'}.\n${access === 'read-only' ? 'Research/review only. No writes, escalation or nested delegation.' : 'Implementation delegate. Scoped writes described by the task are allowed under the inherited native preset and permissions; no permission expansion is granted.'}\nReturn public progress and a concise conclusion with evidence.\n${boundary}\nTask:\n${args.prompt}`
      const input = { description: args.description, prompt,
        ...(args.name === undefined ? {} : { name: args.name }), ...preflight.resolved.invocation,
        ...(access === 'read-only' ? { agent_preset: READONLY_PRESET } : {}) }
      exec.signal.throwIfAborted()
      const batch = await withDelegate(exec.agent, () => tools.execute({ agent: exec.agent, signal: exec.signal,
        calls: [{ type: 'tool-call', id: `${exec.callId}:delegate`, name: DELEGATE_TOOL, arguments: JSON.stringify(input) }] }))
      for (const context of batch.additionalContexts ?? []) exec.deferContext?.(context)
      const result = batch.results[0]?.result
      if (!result || result.isError) {
        const error = new Error()
        if (result?.error?.info) Object.assign(error, result.error.info)
        error.message = delegationErrorMessage(result?.error)
        throw error
      }
      if (batch.concluded) exec.concludeTurn?.()
      return { ...result.value, binding: args.binding, route: preflight.resolved.route, access }
    },
  }, agent => runtime.canList?.(agent.session) ?? runtime.isActive(agent.session))
  return true
}
