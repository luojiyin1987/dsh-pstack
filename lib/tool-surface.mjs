import { AsyncLocalStorage } from 'node:async_hooks'

// Each step captures a fresh tool list. Execution guards still apply if
// a session changes state after capture.
export function registerPublicTool(tools, definition, when) {
  const visible = agent => !!agent?.session && agent.session.header?.origin !== 'subagent' && when(agent)
  if (typeof tools.include !== 'function') return tools.register(definition, { when: ({ agent }) => visible(agent) })
  return tools.include({
    getAll: agent => visible(agent) ? [definition] : [],
    get: (name, agent) => name === definition.name && visible(agent) ? definition : undefined,
  })
}

// Limit native lookup to the resolving wrapper and its own agent.
const delegation = new AsyncLocalStorage()
export const withDelegate = (agent, callback) => delegation.run(agent, callback)
export const isInternal = agent => !!agent && delegation.getStore() === agent
