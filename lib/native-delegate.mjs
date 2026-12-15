import { hostModule } from './host-module.mjs'
import { DELEGATE_TOOL } from './delegation.mjs'
import { isInternal } from './tool-surface.mjs'

const entry = hostModule('@deepseek-ai/dsh-tool-subagent')
if (!entry) throw new Error('pstack requires the DSH native subagent plugin')
const native = await import(entry)
export const { Config, inject } = native
export const name = 'pstack-native-delegate'

export function apply(ctx, config) {
  const tools = ctx.tools
  // Adapt this instance's registration only. The host still owns the
  // definition, lifecycle, approvals and model-selection checks.
  const scoped = Object.create(ctx, { tools: { value: {
    register(definition) {
      if (definition.name !== DELEGATE_TOOL) throw new Error('Unexpected pstack delegation tool')
      return tools.include({
        getAll: agent => isInternal(agent) ? [definition] : [],
        get: (key, agent) => key === DELEGATE_TOOL && isInternal(agent) ? definition : undefined,
      })
    },
  } } })
  return native.apply(scoped, config)
}
