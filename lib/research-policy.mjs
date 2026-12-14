import { READONLY_PRESET } from './delegation.mjs'

export const name = 'pstack-research-policy'
export const inject = ['sandboxPolicy', 'tools']

/** The host's registered sandbox event; never a custom session-log type. */
export function apply(ctx) {
  if (!ctx.get('sandboxPolicy')) throw new Error('Read-only research requires the DSH sandbox policy service')
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.agentPreset === READONLY_PRESET) agent.session.append('sandbox/mode', { mode: 'read-only' })
  })
  ctx.get('tools')?.guard?.(exec => {
    if (exec.agent?.session.header.agentPreset !== READONLY_PRESET) return
    if (exec.arguments?.sandbox_permissions !== undefined) return { reason: '只读研究代理不能申请扩大沙箱权限。', info: { code: 'PSTACK_READONLY' } }
    if (/^(?:write|edit|apply_patch|write_file|edit_file|subagent(?:_fork)?|pstack_delegate|pstack_subagent)$/.test(exec.name)) {
      return { reason: '只读研究代理不能写入文件或继续委派。', info: { code: 'PSTACK_READONLY' } }
    }
  })
}
