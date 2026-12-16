import { READONLY_PRESET } from './delegation.mjs'

export const name = 'pstack-research-policy'
export const inject = ['sandboxPolicy', 'tools']
export const READONLY_CODE = 'PSTACK_READONLY'

/** Shared predicate for preset enforcement, quota precedence and audit classification. */
export function readonlyDenial(exec) {
  if (exec.agent?.session.header.agentPreset !== READONLY_PRESET) return
  const reason = exec.arguments?.sandbox_permissions !== undefined
    ? '只读研究代理不能申请扩大沙箱权限。'
    : /^(?:write|edit|apply_patch|write_file|edit_file|subagent(?:_fork)?|pstack_delegate|pstack_subagent|pstack_implement|pstack_resource|pstack_task_\w+|pstack_pill)$/.test(exec.name)
      ? '只读研究代理不能写入文件或继续委派。' : ''
  if (reason) return { reason: `[${READONLY_CODE}] ${reason}`, info: { code: READONLY_CODE } }
}

/** The host's registered sandbox event; never a custom session-log type. */
export function apply(ctx) {
  if (!ctx.get('sandboxPolicy')) throw new Error('Read-only research requires the DSH sandbox policy service')
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.agentPreset === READONLY_PRESET) agent.session.append('sandbox/mode', { mode: 'read-only' })
  })
  ctx.get('tools')?.guard?.(readonlyDenial)
}
