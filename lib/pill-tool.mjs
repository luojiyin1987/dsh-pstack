import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { upsertProjectAction, upsertGlobalAction, ProjectActionError } from './project-actions.mjs'
import { registerPublicTool } from './tool-surface.mjs'

/**
 * Let a /pill skill persist its chosen action without coupling the skill to the
 * agent's normal filesystem tools. The skill still decides command vs prompt.
 */
export function registerPillTool(ctx) {
  const tools = ctx.get('tools')
  if (typeof tools?.register !== 'function' && typeof tools?.include !== 'function') return false
  return registerPublicTool(tools, {
    name: 'pstack_pill',
    description: 'Persist a user-requested /pill. Scope workspace saves it in the current workspace; scope global saves a portable action visible in every workspace (locally overridable). Prefer kind command (a local shell action that consumes no model tokens); use prompt only when no safe command exists.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['label', 'kind'],
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 24 },
        kind: { type: 'string', enum: ['command', 'prompt'] },
        scope: { type: 'string', enum: ['workspace', 'global'] },
        command: { type: 'string', maxLength: 4000 },
        prompt: { type: 'string', maxLength: 8000 },
        confirm: { type: 'boolean', default: false },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      if (!args || typeof args.label !== 'string' || typeof args.kind !== 'string') {
        throw new Error('label and kind are required')
      }
      if (args.kind !== 'command' && args.kind !== 'prompt') {
        throw new Error('kind must be command or prompt')
      }
      const scope = args.scope === 'global' ? 'global' : 'workspace'
      const session = exec.agent?.session
      if (!session) throw new Error('Current session is unavailable.')
      const payload = args.kind === 'command' ? { command: args.command } : { prompt: args.prompt }
      const entry = {
        id: `${scope === 'global' ? 'gpill-' : 'pill-'}${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
        label: args.label,
        kind: args.kind,
        ...payload,
        confirm: args.confirm === true,
      }
      try {
        if (scope === 'global') {
          const result = await upsertGlobalAction(entry)
          return { ok: true, scope: 'global', file: result.file, id: result.id, label: result.label, kind: args.kind }
        }
        const cwd = ctx.get('workingDirectory')?.get?.(session) ?? session.header?.cwd
        if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
          throw new Error('Current workspace directory is unavailable.')
        }
        const result = await upsertProjectAction(cwd, entry)
        return { ok: true, scope: 'workspace', file: result.file, id: result.id, label: result.label, kind: args.kind }
      } catch (error) {
        throw new Error(error instanceof ProjectActionError ? error.message : String(error?.message ?? error))
      }
    },
  }, agent => agent?.session?.header?.origin !== 'subagent')
}
