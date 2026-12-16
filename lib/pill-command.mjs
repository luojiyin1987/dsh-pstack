import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { appendProjectAction, ProjectActionError } from './project-actions.mjs'

const USAGE = [
  '用法：',
  '  /pill <label> <command>    标签是第一个空白分隔的词，其后内容作为 shell 命令',
  '  /pill <label> -- <command> 标签可含空格，` -- ` 之后的内容作为 shell 命令',
  '  /pill <label> :: <prompt>  标签可含空格，` :: ` 之后的内容作为提示',
].join('\n')

/**
 * Parse a `/pill` invocation into a label plus a command or prompt payload.
 * Prompts are explicit: `::` wins over the `--` marker and the default split.
 */
export function parsePillInput(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (text === '') return { error: USAGE }

  const promptIndex = text.indexOf(' :: ')
  if (promptIndex !== -1) {
    const label = text.slice(0, promptIndex).trim()
    const prompt = text.slice(promptIndex + 4).trim()
    if (label === '' || prompt === '') return { error: USAGE }
    return { label, kind: 'prompt', payload: prompt }
  }

  const commandIndex = text.indexOf(' -- ')
  if (commandIndex !== -1) {
    const label = text.slice(0, commandIndex).trim()
    const command = text.slice(commandIndex + 4).trim()
    if (label === '' || command === '') return { error: USAGE }
    return { label, kind: 'command', payload: command }
  }

  const match = /^\s*(\S+)\s+([\s\S]+)\s*$/.exec(text)
  if (match === null) return { error: USAGE }
  const label = match[1].trim()
  const command = match[2].trim()
  if (label === '' || command === '') return { error: USAGE }
  return { label, kind: 'command', payload: command }
}

function resolveWorkspace(ctx, agent) {
  const session = agent?.session
  if (session === undefined || session === null) return null
  const cwd = ctx.get('workingDirectory')?.get?.(session) ?? session.header?.cwd
  return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : null
}

async function pillHandler(ctx, invocation) {
  try {
    const parsed = parsePillInput(invocation.rawInput)
    if (parsed.error !== undefined) return { kind: 'error', text: parsed.error }

    const cwd = resolveWorkspace(ctx, invocation.agent)
    if (cwd === null) {
      return { kind: 'error', text: '当前会话的工作区目录不可用，无法保存 pill。' }
    }

    const id = `pill-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const entry = parsed.kind === 'command'
      ? { id, label: parsed.label, kind: 'command', command: parsed.payload, confirm: false }
      : { id, label: parsed.label, kind: 'prompt', prompt: parsed.payload, confirm: false }

    const result = await appendProjectAction(cwd, entry)
    return { kind: 'success', text: `已保存 pill「${parsed.label}」到 ${result.file}。` }
  } catch (error) {
    const message = error instanceof ProjectActionError ? error.message : String(error?.message ?? error)
    return { kind: 'error', text: `保存 pill 失败：${message}` }
  }
}

/** Register the human-invocable `/pill` command through the host commands service. */
export function registerPillCommand(ctx) {
  const commands = ctx.get('commands')
  if (typeof commands?.register !== 'function') return false
  const dispose = commands.register({
    definitionId: 'dsh-pstack/pill',
    name: 'pill',
    description: '把当前工作区的快捷动作保存为可复用的 pill',
    input: { hint: '/pill <label> <command> · /pill <label> -- <command> · /pill <label> :: <prompt>' },
    handler(invocation) {
      return pillHandler(ctx, invocation)
    },
  })
  ctx.effect(() => () => { dispose() })
  return true
}
