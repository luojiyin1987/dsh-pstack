import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { appendProjectAction, ProjectActionError } from './project-actions.mjs'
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
    description: 'Persist a user-requested /pill in the current workspace. Prefer kind command (a local shell action that consumes no model tokens); use prompt only when no safe command exists.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['label', 'kind'],
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 24 },
        kind: { type: 'string', enum: ['command', 'prompt'] },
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
      const session = exec.agent?.session
      if (!session) throw new Error('Current session is unavailable.')
      const cwd = ctx.get('workingDirectory')?.get?.(session) ?? session.header?.cwd
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
        throw new Error('Current workspace directory is unavailable.')
      }
      const payload = args.kind === 'command' ? { command: args.command } : { prompt: args.prompt }
      const entry = {
        id: `pill-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
        label: args.label,
        kind: args.kind,
        ...payload,
        confirm: args.confirm === true,
      }
      try {
        const result = await appendProjectAction(cwd, entry)
        return { ok: true, file: result.file, id: result.id, label: result.label, kind: args.kind }
      } catch (error) {
        throw new Error(error instanceof ProjectActionError ? error.message : String(error?.message ?? error))
      }
    },
  }, agent => agent?.session?.header?.origin !== 'subagent')
}
