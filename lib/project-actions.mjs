/**
 * Project-local quick actions for the composer.
 *
 * Actions live with the project instead of in the user's global profile:
 * `pstack.actions.json` in the workspace root, or `.pstack/actions.json`.
 * The host reads and validates the file per request; a click runs the
 * configured shell command under the session's working directory and
 * sandbox policy.
 */

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const PROJECT_ACTION_FILES = ['pstack.actions.json', '.pstack/actions.json']

/** Where global pills live, shared across workspaces. */
export const GLOBAL_ACTION_FILE_NAME = 'actions.json'

/**
 * Resolve the global pill store path. `$PSTACK_GLOBAL_ACTIONS` overrides for
 * tests and integrations; otherwise the store is `$DSH_HOME/pstack/actions.json`
 * with a `~/.dsh` fallback.
 */
export function globalActionsPath() {
  const override = process.env.PSTACK_GLOBAL_ACTIONS
  if (typeof override === 'string' && override.trim() !== '') return resolve(override)
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? resolve(process.env.DSH_HOME)
    : join(homedir(), '.dsh')
  return join(dshHome, 'pstack', GLOBAL_ACTION_FILE_NAME)
}

const MAX_ACTIONS = 8
const MAX_ID_LENGTH = 64
const MAX_LABEL_LENGTH = 24
const MAX_COMMAND_LENGTH = 4000
const MAX_PROMPT_LENGTH = 8000
const MAX_DESCRIPTION_LENGTH = 200
const MAX_OUTPUT_LENGTH = 12000
const DEFAULT_TIMEOUT_MS = 120000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 600000
const DEFAULT_WAIT_MS = 600000
const MIN_WAIT_MS = 10000
const MAX_WAIT_MS = 1200000
const MAX_REMOTE_NAME_BYTES = 220
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const activeWorkspaces = new Set()

/** Project skill roots, in priority order (highest first). */
const PROJECT_SKILL_ROOTS = ['.dsh/skills', '.agents/skills']
const MAX_DISCOVERED_SKILLS = 8
const SKILL_ID_PREFIX = 'skill-'

/** A project action request failed in a way the route can report. */
export class ProjectActionError extends Error {
  constructor(message, status = 500, code = 'PROJECT_ACTION_ERROR') {
    super(message)
    this.name = 'ProjectActionError'
    this.status = status
    this.code = code
  }
}

function inside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function clipOutput(value) {
  const text = typeof value === 'string' ? value : ''
  if (text.length <= MAX_OUTPUT_LENGTH) return { text, truncated: false }
  const half = Math.floor(MAX_OUTPUT_LENGTH / 2)
  return {
    text: `${text.slice(0, half)}\n…（输出已截断）…\n${text.slice(-half)}`,
    truncated: true,
  }
}

function outputText(value) {
  if (typeof value === 'string') return value
  return typeof value?.text === 'string' ? value.text : ''
}

function randomId8() {
  return randomBytes(4).toString('hex')
}

/** Split a Markdown document into YAML frontmatter fields and the remaining body. */
function splitFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source)
  if (!match) return { fields: {}, body: source }
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const entry = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line)
    if (!entry) continue
    let value = entry[2]
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1)
    }
    fields[entry[1]] = value.trim()
  }
  return { fields, body: source.slice(match[0].length) }
}

/** Read a boolean-ish flag; omitted or unrecognized means "on" (user-invocable). */
function userInvocable(value) {
  if (value === undefined) return true
  const text = String(value).trim().toLowerCase()
  if (['false', 'no', 'off', '0'].includes(text)) return false
  return true
}

/** First level-1 heading after the frontmatter, skipping fenced code blocks. */
function firstH1(text) {
  let fenced = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue }
    if (fenced) continue
    const match = /^#\s+(.+?)\s*$/.exec(line)
    if (match) return match[1].trim()
  }
  return ''
}

/** Turn an arbitrary skill name into a stable `skill-*` action id. */
function skillActionId(name) {
  const sanitized = String(name)
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, MAX_ID_LENGTH - SKILL_ID_PREFIX.length)
  return `${SKILL_ID_PREFIX}${sanitized || 'skill'}`
}

/**
 * Discover user-invocable project skills under `.dsh/skills` and
 * `.agents/skills`. Both `<name>/SKILL.md` bundles and flat `<name>.md`
 * entries are accepted; the higher-priority root wins on a name clash.
 */
export async function discoverProjectSkills(cwd) {
  const root = resolve(cwd)
  const skills = []
  const seen = new Set()
  for (const skillRoot of PROJECT_SKILL_ROOTS) {
    if (skills.length >= MAX_DISCOVERED_SKILLS) break
    const directory = join(root, skillRoot)
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (skills.length >= MAX_DISCOVERED_SKILLS) break
      const file = entry.isDirectory()
        ? join(directory, entry.name, 'SKILL.md')
        : entry.isFile() && entry.name.endsWith('.md')
          ? join(directory, entry.name)
          : null
      if (file === null) continue
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch {
        continue
      }
      const { fields, body } = splitFrontmatter(text)
      const name = typeof fields.name === 'string' ? fields.name.trim() : ''
      const description = typeof fields.description === 'string' ? fields.description.trim() : ''
      if (name === '' || description === '') continue
      if (!userInvocable(fields['user-invocable'])) continue
      if (seen.has(name)) continue
      const h1 = firstH1(body)
      const label = h1 !== '' && h1.length <= MAX_LABEL_LENGTH ? h1 : name
      seen.add(name)
      skills.push({ name, label, description })
    }
  }
  return skills
}

/** Replace `{key}` placeholders; leave unknown placeholders untouched. */
function renderTemplate(template, vars) {
  return String(template).replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole)
}

/** Quote a value for POSIX shells; bare safe tokens pass through unchanged. */
function shellQuote(value) {
  const text = String(value)
  if (text !== '' && !/[^\w@%+=:,./-]/.test(text)) return text
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/** A remote filename must be a single path-free name of at most 220 bytes. */
function assertRemoteFileName(name, id) {
  if (typeof name !== 'string' || name === '') {
    throw new ProjectActionError(`动作 ${id} 渲染后的远程文件名是空的。`, 503, 'BUNDLE_NAME_INVALID')
  }
  if (/[\\/:]/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new ProjectActionError(`动作 ${id} 渲染后的远程文件名包含斜杠、冒号或控制字符。`, 503, 'BUNDLE_NAME_INVALID')
  }
  if (Buffer.byteLength(name, 'utf8') > MAX_REMOTE_NAME_BYTES) {
    throw new ProjectActionError(`动作 ${id} 渲染后的远程文件名超过 ${MAX_REMOTE_NAME_BYTES} 字节。`, 503, 'BUNDLE_NAME_INVALID')
  }
  return name
}

/** `/mnt/f/foo/bar.bundle` becomes `F:\foo\bar.bundle`; anything else is returned as-is. */
function convertWindowsPath(path) {
  const text = String(path)
  const match = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(text)
  if (!match) return text
  return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, '\\')}`
}

/** Collect the concatenated text blocks of every assistant message in a read result. */
function assistantMessages(records) {
  const messages = []
  for (const record of records ?? []) {
    let parsed
    if (typeof record?.json === 'string') {
      try { parsed = JSON.parse(record.json) } catch { continue }
    } else if (record?.json && typeof record.json === 'object') {
      parsed = record.json
    } else {
      continue
    }
    const event = parsed?.event
    if (!event || event.type !== 'assistant/message') continue
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
    messages.push({ seq: event.seq, text })
  }
  return messages
}

/** Highest assistant-message sequence number in a read result (0 when none). */
function maxAssistantSeq(records) {
  let max = 0
  for (const message of assistantMessages(records)) {
    if (typeof message.seq === 'number' && Number.isFinite(message.seq) && message.seq > max) max = message.seq
  }
  return max
}

/** Newest assistant message whose sequence is strictly newer than `minSeq`. */
function newestAssistantMessage(records, minSeq) {
  let newest = null
  for (const message of assistantMessages(records)) {
    if (typeof message.seq !== 'number' || !Number.isFinite(message.seq) || message.seq <= minSeq) continue
    if (newest === null || message.seq > newest.seq) newest = message
  }
  return newest
}

/** Parse a final `OK ...`/`FAIL ...` message into a tagged shape. */
function parseFinalMessage(text) {
  const trimmed = String(text ?? '').trim()
  const ok = /^OK\s+(\S+)\s+(.+?)\s+([0-9a-fA-F]{64})\s*$/.exec(trimmed)
  if (ok) return { status: 'ok', commit: ok[1], archivePath: ok[2], sha256: ok[3].toLowerCase() }
  const fail = /^FAIL\s*(.*)$/.exec(trimmed)
  if (fail) return { status: 'fail', reason: fail[1].trim() || '远程构建失败。' }
  return { status: 'unrecognized', text: trimmed }
}

/** Run one shell command under the session cwd and sandbox policy. */
async function executeShell(ctx, session, { command, workdir, timeoutMs }) {
  const shell = ctx.get('shell')
  if (typeof shell?.resolve !== 'function' || typeof shell?.execute !== 'function') {
    throw new ProjectActionError('当前 DSH 没有可用的 shell 执行器。', 503, 'SHELL_UNAVAILABLE')
  }
  let sandboxPolicy
  const policyService = ctx.get('sandboxPolicy')
  if (typeof policyService?.resolve === 'function') sandboxPolicy = policyService.resolve({ session })
  const request = { command, workdir, timeoutMs }
  if (sandboxPolicy !== undefined) request.sandboxPolicy = sandboxPolicy
  const spec = shell.resolve(request)
  const execution = await shell.execute(spec)
  return execution.result()
}

function publicAction(action) {
  const value = {
    id: action.id,
    label: action.label,
    scope: action.scope ?? 'workspace',
    ...(action.description === '' ? {} : { description: action.description }),
    confirm: action.confirm,
    kind: action.kind,
  }
  if (action.kind === 'prompt') value.prompt = action.prompt
  else if (action.kind === 'command') {
    value.command = action.command
    value.timeoutMs = action.timeoutMs
  } else if (action.kind === 'skill') {
    value.skill = action.skill
  }
  return value
}

/** Validate a `kind: "remote-package"` entry's extra fields, or report and skip. */
function validateRemotePackageFields(raw, id, issues) {
  const fail = (message) => {
    issues.push(message)
    return null
  }

  const bundleCommand = typeof raw.bundleCommand === 'string' ? raw.bundleCommand.trim() : ''
  if (bundleCommand === '' || bundleCommand.includes('\0') || bundleCommand.length > MAX_COMMAND_LENGTH) {
    return fail(`动作 ${id} 的 bundleCommand 需要是非空字符串，且最多 ${MAX_COMMAND_LENGTH} 个字符。`)
  }

  const bundleName = typeof raw.bundleName === 'string' ? raw.bundleName : ''
  if (bundleName === '' || bundleName.includes('\0') || bundleName.length > 256 || !bundleName.includes('{sha8}')) {
    return fail(`动作 ${id} 的 bundleName 需要是包含 {sha8} 占位符的非空模板字符串。`)
  }

  const buildMessage = typeof raw.buildMessage === 'string' ? raw.buildMessage.trim() : ''
  if (buildMessage === '' || buildMessage.includes('\0') || buildMessage.length > MAX_PROMPT_LENGTH) {
    return fail(`动作 ${id} 的 buildMessage 需要是非空字符串，且最多 ${MAX_PROMPT_LENGTH} 个字符。`)
  }

  const deployCommand = typeof raw.deployCommand === 'string' ? raw.deployCommand.trim() : ''
  if (deployCommand === '' || deployCommand.includes('\0') || deployCommand.length > MAX_COMMAND_LENGTH || !deployCommand.includes('{localPath}')) {
    return fail(`动作 ${id} 的 deployCommand 需要是包含 {localPath} 占位符的非空字符串。`)
  }

  const remote = raw.remote
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
    return fail(`动作 ${id} 的 remote 需要是包含 backend、hostId、workspaceId、sessionId 的对象。`)
  }
  const remoteFields = {}
  for (const key of ['backend', 'hostId', 'workspaceId', 'sessionId']) {
    const value = typeof remote[key] === 'string' ? remote[key].trim() : ''
    if (value === '' || value.includes('\0') || value.length > 128) {
      return fail(`动作 ${id} 的 remote.${key} 需要是非空字符串，且不能包含 NUL。`)
    }
    remoteFields[key] = value
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(remoteFields.sessionId)) {
    return fail(`动作 ${id} 的 remote.sessionId 格式无效。`)
  }

  const waitMs = raw.waitMs === undefined ? DEFAULT_WAIT_MS : raw.waitMs
  if (!Number.isInteger(waitMs) || waitMs < MIN_WAIT_MS || waitMs > MAX_WAIT_MS) {
    return fail(`动作 ${id} 的 waitMs 需要是 ${MIN_WAIT_MS}–${MAX_WAIT_MS} 的整数。`)
  }

  return { bundleCommand, bundleName, buildMessage, deployCommand, remote: remoteFields, waitMs }
}

/**
 * Validate one already-identified action entry and return its normalized shape,
 * or null when the entry is invalid (issues are appended). Shared by the parser
 * and duplicate-id repair so both agree on exactly which entries are exposed.
 */
function normalizeActionEntry(raw, id, { global, root, issues }) {
  const label = typeof raw.label === 'string' ? raw.label.trim() : ''
  if (label === '' || label.length > MAX_LABEL_LENGTH) {
    issues.push(`动作 ${id} 的 label 需要是 1–${MAX_LABEL_LENGTH} 个字符。`)
    return null
  }

  const description = raw.description === undefined ? '' : raw.description
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
    issues.push(`动作 ${id} 的 description 需要是字符串，且最多 ${MAX_DESCRIPTION_LENGTH} 个字符。`)
    return null
  }

  const confirm = raw.confirm === undefined ? true : raw.confirm
  if (typeof confirm !== 'boolean') {
    issues.push(`动作 ${id} 的 confirm 需要是 true 或 false。`)
    return null
  }

  const skill = typeof raw.skill === 'string' ? raw.skill.trim() : ''

  const timeoutMs = raw.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : raw.timeoutMs
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    issues.push(`动作 ${id} 的 timeoutMs 需要是 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 的整数。`)
    return null
  }

  if (raw.kind === 'remote-package') {
    const fields = validateRemotePackageFields(raw, id, issues)
    if (fields === null) return null
    return { id, label, description: description.trim(), kind: 'remote-package', confirm, timeoutMs, ...fields, ...(skill === '' ? {} : { skill }) }
  }

  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
  if ((command === '') === (prompt === '')) {
    issues.push(`动作 ${id} 需要且只能设置 command 或 prompt 之一。`)
    return null
  }
  if (command !== '' && (command.length > MAX_COMMAND_LENGTH || command.includes('\0'))) {
    issues.push(`动作 ${id} 的 command 最多 ${MAX_COMMAND_LENGTH} 个字符，且不能包含 NUL。`)
    return null
  }
  if (prompt !== '' && (prompt.length > MAX_PROMPT_LENGTH || prompt.includes('\0'))) {
    issues.push(`动作 ${id} 的 prompt 最多 ${MAX_PROMPT_LENGTH} 个字符，且不能包含 NUL。`)
    return null
  }

  let workdir
  if (command !== '' && !global) {
    const rawCwd = raw.cwd === undefined ? '.' : raw.cwd
    if (typeof rawCwd !== 'string' || rawCwd.includes('\0')) {
      issues.push(`动作 ${id} 的 cwd 需要是相对工作区的路径。`)
      return null
    }
    workdir = resolve(root, rawCwd)
    if (!inside(root, workdir)) {
      issues.push(`动作 ${id} 的 cwd 超出了当前工作区。`)
      return null
    }
  }

  if (command !== '') {
    return { id, label, description: description.trim(), kind: 'command', command, confirm, timeoutMs, ...(global ? {} : { workdir }), ...(skill === '' ? {} : { skill }) }
  }
  return { id, label, description: description.trim(), kind: 'prompt', prompt, confirm, timeoutMs, ...(skill === '' ? {} : { skill }) }
}

/**
 * Validate one JSON document. Invalid entries are reported and skipped so a
 * typo in one action does not hide the other project shortcuts.
 */
export function parseProjectActions(text, cwd, options = {}) {
  const global = options.global === true
  const root = resolve(global ? '/' : cwd)
  let parsed
  try {
    parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''))
  } catch {
    return { actions: [], issues: ['pstack.actions.json 不是有效 JSON。'] }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.actions)
      ? parsed.actions
      : null
  if (list === null) return { actions: [], issues: ['格式应为 { "actions": [...] } 或动作数组。'] }

  const actions = []
  const issues = []
  const seen = new Set()
  for (const [index, raw] of list.entries()) {
    if (actions.length >= MAX_ACTIONS) {
      issues.push(`最多显示 ${MAX_ACTIONS} 个项目动作，其余条目已忽略。`)
      break
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push(`第 ${index + 1} 项不是对象。`)
      continue
    }

    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!ID_PATTERN.test(id) || id.length > MAX_ID_LENGTH) {
      issues.push(`第 ${index + 1} 项的 id 只能包含字母、数字、下划线和连字符。`)
      continue
    }
    if (seen.has(id)) {
      issues.push(`动作 id 重复：${id}。`)
      continue
    }

    const action = normalizeActionEntry(raw, id, { global, root, issues })
    if (action === null) continue
    seen.add(id)
    actions.push(action)
  }
  return { actions, issues }
}

/**
 * Read the first project action file that exists. `pstack.actions.json` wins
 * over `.pstack/actions.json`; a missing file is an empty, healthy config.
 */
export async function readProjectActions(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return { file: null, actions: [], issues: ['当前工作区目录不可用。'] }
  }
  for (const file of PROJECT_ACTION_FILES) {
    const path = join(cwd, file)
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      return { file, actions: [], issues: [`${file}: ${String(error?.message ?? error)}`] }
    }
    const parsed = parseProjectActions(text, cwd)
    return { file, ...parsed }
  }
  return { file: null, actions: [], issues: [] }
}

function resolveSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sessionId)) {
    throw new ProjectActionError('无效的会话 id。', 400, 'INVALID_SESSION')
  }
  const sessions = ctx.get('sessions')
  const session = sessions?.get?.(sessionId)
  if (!session) throw new ProjectActionError('找不到当前会话。', 404, 'SESSION_NOT_FOUND')
  const directory = ctx.get('workingDirectory')?.get?.(session) ?? session.header?.cwd
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new ProjectActionError('当前会话的工作区目录不可用。', 409, 'WORKSPACE_UNAVAILABLE')
  }
  return { session, cwd: directory }
}

/**
 * Read the global pill store. A missing file is an empty, healthy config; an
 * invalid file is reported as issues but never hides valid workspace actions.
 * Global commands are validated without a workspace `cwd`, so they stay
 * portable and are executed in whatever workspace the user clicks from.
 */
export async function readGlobalActions() {
  const path = globalActionsPath()
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { file: path, actions: [], issues: [] }
    return { file: path, actions: [], issues: [`全局动作文件读取失败：${String(error?.message ?? error)}`] }
  }
  const parsed = parseProjectActions(text, path, { global: true })
  return { file: path, ...parsed }
}

/** Case-insensitive, whitespace-trimmed label key for local-over-global precedence. */
function normalizeLabel(value) {
  return String(value ?? '').trim().toLowerCase()
}

/**
 * The set of kind+value signatures an action carries, used to match equivalent
 * actions across scopes. An action with a nonempty `skill` target signs as
 * `skill:<name>` so a workspace action or discovered skill targeting a skill
 * shadows a global pill targeting the same skill regardless of its id, label,
 * command, or kind. It still also signs as `command:<value>`/`prompt:<value>`
 * when present, so command/prompt precedence is preserved when the skill
 * target alone would not match.
 */
function actionSignatures(action) {
  const signatures = new Set()
  const skill = typeof action?.skill === 'string' ? action.skill.trim() : ''
  if (skill !== '') signatures.add(`skill:${skill}`)
  if (action?.kind === 'command') signatures.add(`command:${String(action.command ?? '')}`)
  else if (action?.kind === 'prompt') signatures.add(`prompt:${String(action.prompt ?? '')}`)
  else if (action?.kind === 'skill') signatures.add(`skill:${String(action.skill ?? '')}`)
  if (signatures.size === 0) signatures.add(`${String(action?.kind ?? '')}:`)
  return signatures
}

/**
 * A local action shadows a global one on id, on label, or on any overlapping
 * signature. The id check is exact: ids are case-sensitive identifiers, and a
 * global pill must never reuse an id that any effective local action owns.
 */
function shadowsGlobal(local, global) {
  if (local.id === global.id) return true
  if (normalizeLabel(local.label) === normalizeLabel(global.label)) return true
  const localSignatures = actionSignatures(local)
  const globalSignatures = actionSignatures(global)
  for (const signature of localSignatures) {
    if (globalSignatures.has(signature)) return true
  }
  return false
}

/**
 * Keep global actions that no local workspace action or discovered skill
 * overrides. A discovered skill also shadows by its derived `skill-*` id, even
 * when a configured action targets it instead of listing it standalone.
 */
function mergeGlobalActions(localActions, globalActions, discovered = []) {
  // Every discovered skill shadows globals by its derived id, displayed label,
  // and skill signature — even when a configured action targets it and removes
  // it from `localActions`.
  const discoveredShadows = discovered.map((skill) => ({
    id: skillActionId(skill.name),
    label: skill.label,
    kind: 'skill',
    skill: skill.name,
  }))
  const visible = []
  for (const global of globalActions) {
    const shadowed = localActions.some((local) => shadowsGlobal(local, global))
      || discoveredShadows.some((shadow) => shadowsGlobal(shadow, global))
    if (!shadowed) {
      visible.push({ ...global, scope: 'global' })
    }
  }
  // Global shortcuts stay in front of workspace-local ones in the composer.
  return [...visible, ...localActions]
}

/** Resolve the effective actions a session sees: unshadowed global first, then local. */
async function collectEffectiveActions(cwd) {
  const [config, global] = await Promise.all([readProjectActions(cwd), readGlobalActions()])
  const targeted = new Set()
  for (const action of config.actions) {
    if (typeof action.skill === 'string' && action.skill !== '') targeted.add(action.skill)
  }
  const discovered = await discoverProjectSkills(cwd)
  const skillActions = discovered
    .filter((skill) => !targeted.has(skill.name))
    .map((skill) => ({
      id: skillActionId(skill.name),
      label: skill.label,
      description: skill.description,
      kind: 'skill',
      skill: skill.name,
      confirm: false,
    }))
  const localActions = [
    ...config.actions.map((action) => ({ ...action, scope: 'workspace' })),
    ...skillActions.map((action) => ({ ...action, scope: 'workspace' })),
  ]
  return {
    file: config.file,
    actions: mergeGlobalActions(localActions, global.actions, discovered),
    issues: [...config.issues, ...global.issues],
    discovered,
  }
}

/** Return the project actions visible to one session. */
export async function listProjectActions(ctx, sessionId) {
  const { cwd } = resolveSession(ctx, sessionId)
  const collected = await collectEffectiveActions(cwd)
  return {
    file: collected.file,
    actions: collected.actions.map(publicAction),
    issues: collected.issues,
  }
}

/**
 * Run a `remote-package` action end to end on the host: bundle locally, upload
 * to the remote, ask it to build, wait for and read its result, download the
 * archive, then deploy. The visible local conversation receives no message.
 */
async function runRemotePackageAction(ctx, session, cwd, action, startedAt) {
  const remote = ctx.get('dsHarnessRemoteClient')
  if (!remote || typeof remote.runSessionTool !== 'function') {
    throw new ProjectActionError('当前 DSH 没有可用的远程执行服务，无法直接运行打包流程。', 503, 'REMOTE_UNAVAILABLE')
  }
  const runTool = (operation, args, signal) => remote.runSessionTool(operation, args, signal)

  // 1. Bundle locally and read the last nonempty stdout line as JSON.
  const bundleExecution = await executeShell(ctx, session, { command: action.bundleCommand, workdir: cwd, timeoutMs: action.timeoutMs })
  const bundleLines = outputText(bundleExecution?.stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  let bundle
  try {
    bundle = JSON.parse(bundleLines[bundleLines.length - 1] ?? '')
  } catch {
    throw new ProjectActionError('打包命令没有在最后一行输出合法的 JSON 结果。', 503, 'BUNDLE_PARSE_FAILED')
  }
  if (!bundle || typeof bundle !== 'object' || bundle.ok !== true
    || typeof bundle.sha !== 'string' || bundle.sha === ''
    || typeof bundle.sha8 !== 'string' || bundle.sha8 === ''
    || typeof bundle.bundle !== 'string' || bundle.bundle === ''
    || typeof bundle.sha256 !== 'string' || bundle.sha256 === '') {
    throw new ProjectActionError('打包结果缺少 ok/sha/sha8/bundle/sha256 字段。', 503, 'BUNDLE_RESULT_INVALID')
  }
  if (bundle.sha8 !== bundle.sha.slice(0, 8)) {
    throw new ProjectActionError('打包结果的 sha8 与 sha 不一致。', 503, 'BUNDLE_RESULT_INVALID')
  }

  const vars = { sha: bundle.sha, sha8: bundle.sha8, bundle: bundle.bundle, sha256: bundle.sha256 }
  const bundleName = assertRemoteFileName(renderTemplate(action.bundleName, vars), action.id)
  const buildMessage = renderTemplate(action.buildMessage, { ...vars, bundleName })
  const remoteTarget = action.remote

  const steps = []

  // 2. Upload the local bundle to the remote workspace.
  const uploadOperationId = `pstack-${action.id}-${bundle.sha8}-${randomId8()}-upload`
  const upload = await runTool('remote_upload_file', {
    ...remoteTarget,
    operationId: uploadOperationId,
    localPath: bundle.bundle,
    name: bundleName,
  }, AbortSignal.timeout(action.timeoutMs))
  if (upload?.status !== 'accepted') {
    throw new ProjectActionError('远程上传没有被接受。', 503, 'REMOTE_UPLOAD_REJECTED')
  }
  steps.push(`upload: accepted (${bundleName})`)

  // 3. Capture the assistant-message baseline before the build message so a
  //    stale receipt from a previous build cannot be mistaken for this one.
  const baselineRead = await runTool('remote_read_session', { ...remoteTarget, maxMessages: 50 }, AbortSignal.timeout(action.timeoutMs))
  const baselineSeq = maxAssistantSeq(baselineRead?.records)

  // 4. Ask the remote session to build.
  const sendOperationId = `pstack-${action.id}-${bundle.sha8}-${randomId8()}-build`
  const sent = await runTool('remote_send_message', {
    ...remoteTarget,
    operationId: sendOperationId,
    message: buildMessage,
  }, AbortSignal.timeout(action.timeoutMs))
  if (sent?.status !== 'accepted') {
    throw new ProjectActionError('远程构建消息没有被接受。', 503, 'REMOTE_SEND_REJECTED')
  }
  steps.push('build: message sent')

  // 5. Wait for the remote session to leave the running state, then read its
  //    tail. An individual wait timing out only means the build is still
  //    running; keep polling until the overall deadline.
  const deadline = Date.now() + action.waitMs
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const pollTimeout = Math.min(60000, Math.max(1, remaining))
    const wait = await runTool('remote_wait_sessions', { targets: [remoteTarget], timeoutMs: pollTimeout }, AbortSignal.timeout(pollTimeout + 5000))
    const status = wait?.sessions?.[0]?.status
    if (typeof status === 'string' && status !== 'running') break
    // Pace the next poll so a fast-polling remote cannot busy-spin the host.
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  const read = await runTool('remote_read_session', { ...remoteTarget, maxMessages: 50 }, AbortSignal.timeout(action.timeoutMs))
  const last = newestAssistantMessage(read?.records, baselineSeq)
  if (!last) {
    if (Date.now() >= deadline) {
      throw new ProjectActionError('等待远程构建超时，且没有读取到新的结果消息。', 503, 'REMOTE_WAIT_TIMEOUT')
    }
    throw new ProjectActionError('远程会话没有返回新的结果消息。', 503, 'REMOTE_NO_RESULT')
  }
  const final = parseFinalMessage(last.text)
  if (final.status === 'fail') {
    throw new ProjectActionError(`远程构建失败：${final.reason}`, 503, 'REMOTE_BUILD_FAILED')
  }
  if (final.status !== 'ok') {
    throw new ProjectActionError('远程会话的最后一条消息不是预期的 OK/FAIL 格式。', 503, 'REMOTE_RESULT_UNRECOGNIZED')
  }
  if (final.commit !== bundle.sha) {
    throw new ProjectActionError(`远程构建清单提交 ${final.commit} 与本地打包 SHA ${bundle.sha} 不一致。`, 503, 'REMOTE_COMMIT_MISMATCH')
  }
  if (final.sha256 !== bundle.sha256.toLowerCase()) {
    throw new ProjectActionError('远程构建归档的 sha256 与本地打包结果不一致。', 503, 'REMOTE_CHECKSUM_MISMATCH')
  }
  steps.push(`build: OK ${final.commit} ${final.archivePath} ${final.sha256}`)

  // 6. Download the archive to a local path.
  const download = await runTool('remote_download_file', { ...remoteTarget, path: convertWindowsPath(final.archivePath) }, AbortSignal.timeout(action.timeoutMs))
  const localPath = download?.localPath
  if (download?.status !== 'downloaded' || typeof localPath !== 'string' || localPath === '') {
    throw new ProjectActionError('远程下载失败或没有返回本地路径。', 503, 'REMOTE_DOWNLOAD_FAILED')
  }
  steps.push(`download: ${localPath}`)

  // 7. Deploy with the downloaded path shell-quoted into the template.
  const deployCommand = renderTemplate(action.deployCommand, { ...vars, bundleName, localPath: shellQuote(localPath) })
  const deployExecution = await executeShell(ctx, session, { command: deployCommand, workdir: cwd, timeoutMs: action.timeoutMs })
  const deployExitCode = typeof deployExecution?.exitCode === 'number' ? deployExecution.exitCode : null
  const stderr = clipOutput(outputText(deployExecution?.stderr))
  steps.push(`deploy: exit ${deployExitCode ?? '?'}`)

  return {
    action: publicAction(action),
    durationMs: Date.now() - startedAt,
    exitCode: deployExitCode,
    signal: typeof deployExecution?.signal === 'string' ? deployExecution.signal : null,
    timedOut: false,
    aborted: false,
    stdout: steps.join('\n'),
    stderr: stderr.text,
    stdoutTruncated: false,
    stderrTruncated: stderr.truncated,
    ...(deployExecution?.sandbox && typeof deployExecution.sandbox === 'object' ? { sandbox: deployExecution.sandbox } : {}),
  }
}

/**
 * Execute one project action under the session's cwd and sandbox policy.
 * One workspace runs at most one project action at a time so a double-click
 * cannot start two builds or two pushes side by side.
 */
export async function runProjectAction(ctx, sessionId, actionId, { confirmed = false, scope } = {}) {
  if (typeof actionId !== 'string' || !ID_PATTERN.test(actionId) || actionId.length > MAX_ID_LENGTH) {
    throw new ProjectActionError('无效的项目动作 id。', 400, 'INVALID_ACTION')
  }
  const { session, cwd } = resolveSession(ctx, sessionId)
  const key = cwd
  if (activeWorkspaces.has(key)) {
    throw new ProjectActionError('当前工作区已有项目动作正在运行，请等待它结束。', 409, 'ACTION_RUNNING')
  }

  activeWorkspaces.add(key)
  const startedAt = Date.now()
  try {
    const collected = await collectEffectiveActions(cwd)
    const action = collected.actions.find((item) => item.id === actionId)
    if (!action) {
      if (collected.discovered.some((skill) => skillActionId(skill.name) === actionId)) {
        throw new ProjectActionError('这个项目技能需要在输入框中通过 /技能名 调用，不能由宿主直接执行。', 400, 'SKILL_ACTION')
      }
      throw new ProjectActionError('找不到这个项目动作，请刷新按钮列表。', 404, 'ACTION_NOT_FOUND')
    }
    if (scope !== undefined && action.scope !== scope) {
      throw new ProjectActionError('这个动作已过期，请刷新按钮列表后重试。', 409, 'SCOPE_MISMATCH')
    }
    if (action.kind === 'prompt') {
      throw new ProjectActionError('这个项目动作需要在输入框中发送，不能由宿主直接执行。', 400, 'PROMPT_ACTION')
    }
    if (action.kind === 'skill') {
      throw new ProjectActionError('这个项目技能需要在输入框中通过 /技能名 调用，不能由宿主直接执行。', 400, 'SKILL_ACTION')
    }
    if (action.confirm && confirmed !== true) {
      throw new ProjectActionError('这个项目动作需要确认后才能执行。', 409, 'CONFIRM_REQUIRED')
    }

    if (action.kind === 'remote-package') {
      return await runRemotePackageAction(ctx, session, cwd, action, startedAt)
    }
    const workdir = action.kind === 'command' ? (action.workdir ?? cwd) : cwd
    const result = await executeShell(ctx, session, { command: action.command, workdir, timeoutMs: action.timeoutMs })
    const stdout = clipOutput(outputText(result?.stdout))
    const stderr = clipOutput(outputText(result?.stderr))
    return {
      action: publicAction(action),
      durationMs: Date.now() - startedAt,
      exitCode: typeof result?.exitCode === 'number' ? result.exitCode : null,
      signal: typeof result?.signal === 'string' ? result.signal : null,
      timedOut: result?.timedOut === true,
      aborted: result?.aborted === true,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      ...(result?.sandbox && typeof result.sandbox === 'object' ? { sandbox: result.sandbox } : {}),
    }
  } catch (error) {
    if (error instanceof ProjectActionError) throw error
    throw new ProjectActionError(String(error?.message ?? error), 503, 'ACTION_FAILED')
  } finally {
    activeWorkspaces.delete(key)
  }
}

/**
 * Validate a to-be-appended action entry and return a normalized copy carrying
 * only the fields the project action format accepts. Existing entries are
 * preserved verbatim; only the new entry is validated here.
 */
function normalizeAppendEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new ProjectActionError('项目动作条目不是对象。', 400, 'ENTRY_INVALID')
  }
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (!ID_PATTERN.test(id) || id.length > MAX_ID_LENGTH) {
    throw new ProjectActionError(`动作 id 只能包含字母、数字、下划线和连字符，且最多 ${MAX_ID_LENGTH} 个字符。`, 400, 'ENTRY_INVALID')
  }
  const label = typeof entry.label === 'string' ? entry.label.trim() : ''
  if (label === '' || label.length > MAX_LABEL_LENGTH) {
    throw new ProjectActionError(`动作 label 需要是 1–${MAX_LABEL_LENGTH} 个字符。`, 400, 'ENTRY_INVALID')
  }
  const confirm = entry.confirm
  if (typeof confirm !== 'boolean') {
    throw new ProjectActionError('动作 confirm 需要是 true 或 false。', 400, 'ENTRY_INVALID')
  }
  if (entry.kind === 'command') {
    const command = typeof entry.command === 'string' ? entry.command.trim() : ''
    if (command === '' || command.includes('\0') || command.length > MAX_COMMAND_LENGTH) {
      throw new ProjectActionError(`动作 command 需要是非空字符串，最多 ${MAX_COMMAND_LENGTH} 个字符，且不能包含 NUL。`, 400, 'ENTRY_INVALID')
    }
    return { id, label, kind: 'command', command, confirm }
  }
  if (entry.kind === 'prompt') {
    const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : ''
    if (prompt === '' || prompt.includes('\0') || prompt.length > MAX_PROMPT_LENGTH) {
      throw new ProjectActionError(`动作 prompt 需要是非空字符串，最多 ${MAX_PROMPT_LENGTH} 个字符，且不能包含 NUL。`, 400, 'ENTRY_INVALID')
    }
    return { id, label, kind: 'prompt', prompt, confirm }
  }
  throw new ProjectActionError('动作 kind 需要是 command 或 prompt。', 400, 'ENTRY_INVALID')
}

/** Parse the raw document while preserving every entry and extra field as-is. */
function parseRawDocument(text, file) {
  let document
  try {
    document = JSON.parse(String(text).replace(/^\uFEFF/, ''))
  } catch {
    throw new ProjectActionError(`${file} 不是有效 JSON。`, 400, 'INVALID_JSON')
  }
  const actions = Array.isArray(document)
    ? document
    : document && typeof document === 'object' && !Array.isArray(document) && Array.isArray(document.actions)
      ? document.actions
      : null
  if (actions === null) {
    throw new ProjectActionError('格式应为 { "actions": [...] } 或动作数组。', 400, 'INVALID_SHAPE')
  }
  return { document, actions }
}

/** Write `content` to `path` via a same-directory temp file and an atomic rename. */
async function atomicWrite(path, content) {
  const temporary = join(dirname(path), `.${basename(path)}.${randomId8()}.tmp`)
  try {
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Per-workspace queues serialize the read/append/write sequence. */
const mutationQueues = new Map()

function serializeMutation(cwd, operation) {
  const previous = mutationQueues.get(cwd) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(operation)
  mutationQueues.set(cwd, run)
  run.finally(() => {
    if (mutationQueues.get(cwd) === run) mutationQueues.delete(cwd)
  }).catch(() => {})
  return run
}

/** Read the winning action document, creating an empty root document if none exists. */
async function readActionDocument(cwd) {
  let file = null
  let path = null
  let text = null
  for (const candidate of PROJECT_ACTION_FILES) {
    const candidatePath = join(cwd, candidate)
    try {
      text = await readFile(candidatePath, 'utf8')
      file = candidate
      path = candidatePath
      break
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw new ProjectActionError(`${candidate}: ${String(error?.message ?? error)}`, 503, 'ACTION_READ_FAILED')
    }
  }
  if (file === null) {
    file = PROJECT_ACTION_FILES[0]
    path = join(cwd, file)
  }

  let document
  let actions
  if (text === null) {
    document = { actions: [] }
    actions = document.actions
  } else {
    const parsed = parseRawDocument(text, file)
    document = parsed.document
    actions = parsed.actions
  }
  return { file, path, document, actions }
}

/** Append a normalized entry, refusing duplicates and the action cap. */
async function appendNormalized(cwd, normalized) {
  const { file, path, document, actions } = await readActionDocument(cwd)
  if (actions.length >= MAX_ACTIONS) {
    throw new ProjectActionError(`项目动作已达上限 ${MAX_ACTIONS} 个，无法继续添加。`, 409, 'MAX_ACTIONS_REACHED')
  }
  for (const existing of actions) {
    if (existing && typeof existing === 'object' && !Array.isArray(existing) && existing.id === normalized.id) {
      throw new ProjectActionError(`动作 id 重复：${normalized.id}。`, 409, 'DUPLICATE_ID')
    }
  }

  actions.push(normalized)
  await atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`)
  return { file, path, id: normalized.id, label: normalized.label }
}

/** Return the id when syntactically valid and within the length cap, else ''. */
function validActionId(value) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return (ID_PATTERN.test(trimmed) && trimmed.length <= MAX_ID_LENGTH) ? trimmed : ''
}

/**
 * Choose an id for the entry at `index` that no other entry uses. Prefer the
 * existing id when valid and unique, then the normalized id when unique, then a
 * fresh random id. This keeps an upsert from persisting a duplicate id that the
 * parser would later drop, which could make `run` resolve the wrong command.
 */
function uniqueActionId(actions, index, existingId, normalizedId) {
  const used = new Set()
  for (let i = 0; i < actions.length; i++) {
    if (i === index) continue
    const id = validActionId(actions[i]?.id)
    if (id !== '') used.add(id)
  }
  const preferred = validActionId(existingId)
  if (preferred !== '' && !used.has(preferred)) return preferred
  const fallback = validActionId(normalizedId)
  if (fallback !== '' && !used.has(fallback)) return fallback
  let fresh = `pill-${randomId8()}`
  while (used.has(fresh)) fresh = `pill-${randomId8()}`
  return fresh
}

/**
 * Whether the parser would expose this raw entry, independent of id dedup
 * ordering. Duplicate-id repair uses this to find the true id owner so an
 * invalid earlier entry cannot later claim an id the parser already exposed
 * from a later valid entry.
 */
function isParserValidAction(raw, { global, root }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const id = validActionId(raw.id)
  if (id === '') return false
  return normalizeActionEntry(raw, id, { global, root, issues: [] }) !== null
}

/**
 * Repair duplicate ids so the parser exposes every valid entry under a unique
 * id. When a duplicated id has a parser-valid owner, that first valid entry
 * keeps the id and every other occurrence — including invalid earlier entries
 * that would otherwise later claim it when repaired — is rekeyed. When none of
 * the duplicated entries is valid yet, the first syntactic occurrence keeps the
 * id so a later repair can still adopt it in place. Entries with valid unique
 * ids are preserved.
 */
function repairDuplicateIds(actions, { global, root }) {
  const counts = new Map()
  for (const action of actions) {
    const id = validActionId(action?.id)
    if (id !== '') counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const used = new Set(counts.keys())

  // The first parser-valid occurrence owns each duplicated id.
  const owners = new Map()
  for (let index = 0; index < actions.length; index++) {
    const id = validActionId(actions[index]?.id)
    if (id === '' || (counts.get(id) ?? 0) < 2 || owners.has(id)) continue
    if (isParserValidAction(actions[index], { global, root })) owners.set(id, index)
  }
  // Fall back to the first syntactic occurrence when none is valid yet.
  for (let index = 0; index < actions.length; index++) {
    const id = validActionId(actions[index]?.id)
    if (id === '' || (counts.get(id) ?? 0) < 2) continue
    if (!owners.has(id)) owners.set(id, index)
  }

  for (let index = 0; index < actions.length; index++) {
    const id = validActionId(actions[index]?.id)
    if (id === '' || (counts.get(id) ?? 0) < 2) continue
    if (owners.get(id) === index) continue
    let fresh = `pill-${randomId8()}`
    while (used.has(fresh)) fresh = `pill-${randomId8()}`
    used.add(fresh)
    actions[index].id = fresh
  }
}

/**
 * The set of entry indices the parser would expose from a raw `actions` array,
 * applying the same id validation, duplicate-id dedup, entry normalization, and
 * `MAX_ACTIONS` cap as `parseProjectActions`. Used after a duplicate-id repair
 * so a replacement that would land past the parser cap is never reported as a
 * silent success.
 */
function parserVisibleIndices(actions, { global, root }) {
  const visible = new Set()
  const seen = new Set()
  for (const [index, raw] of actions.entries()) {
    if (visible.size >= MAX_ACTIONS) break
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const id = validActionId(raw.id)
    if (id === '' || seen.has(id)) continue
    if (normalizeActionEntry(raw, id, { global, root, issues: [] }) === null) continue
    seen.add(id)
    visible.add(index)
  }
  return visible
}

/**
 * Build the parser-valid replacement for an existing entry during an upsert.
 * Preserves valid metadata and unrelated extra fields; repairs invalid optional
 * metadata (description, timeoutMs, workspace cwd, skill) by dropping it so the
 * parser applies its default instead of hiding the replaced entry. Throws a
 * clear error when a valid replacement still cannot be formed, so an upsert can
 * never report a successful replacement that the parser would reject.
 */
export function buildReplacement(existing, normalized, preservedId, { global, root }) {
  const merged = { ...existing, id: preservedId, label: normalized.label, kind: normalized.kind, confirm: normalized.confirm }
  delete merged.command
  delete merged.prompt
  if (normalized.kind === 'command') merged.command = normalized.command
  else merged.prompt = normalized.prompt

  // Always sanitize known optional metadata before validating. The parser
  // tolerates some values (a non-string `skill` normalizes to empty, and global
  // `cwd` is ignored entirely), so dropping them only when validation fails
  // would let an invalid value survive an otherwise successful replacement.
  if (merged.description !== undefined
    && (typeof merged.description !== 'string' || merged.description.length > MAX_DESCRIPTION_LENGTH)) {
    delete merged.description
  }
  if (merged.skill !== undefined && typeof merged.skill !== 'string') {
    delete merged.skill
  }
  if (merged.timeoutMs !== undefined
    && (!Number.isInteger(merged.timeoutMs) || merged.timeoutMs < MIN_TIMEOUT_MS || merged.timeoutMs > MAX_TIMEOUT_MS)) {
    delete merged.timeoutMs
  }
  // Global pills are portable and never carry a workspace cwd. A prompt entry
  // never consumes `cwd` either, so any cwd inherited from the entry being
  // replaced must be dropped rather than persisted as dead metadata. Only a
  // workspace command may preserve a cwd that the parser accepts.
  if (global) {
    delete merged.cwd
  } else if (merged.kind === 'command') {
    if (merged.cwd !== undefined
      && (typeof merged.cwd !== 'string' || merged.cwd.includes('\0') || !inside(root, resolve(root, merged.cwd)))) {
      delete merged.cwd
    }
  } else {
    delete merged.cwd
  }

  if (normalizeActionEntry(merged, preservedId, { global, root, issues: [] }) === null) {
    throw new ProjectActionError(`动作 ${preservedId} 合并后无法形成有效条目。`, 400, 'REPLACEMENT_INVALID')
  }
  return merged
}

/**
 * After a duplicate-id repair and an in-place replacement, reject before any
 * write when the updated entry would be dropped past the `MAX_ACTIONS` cap
 * (`REPLACEMENT_INVISIBLE`), or when repairing a duplicate turned a previously
 * hidden entry into a valid one and pushed a previously visible entry out of
 * view (`REPLACEMENT_HIDES_VISIBLE`). `beforeVisible`/`afterVisible` are the
 * `parserVisibleIndices` sets before and after the mutation, so an upsert can
 * never silently hide an unrelated pill the parser previously exposed.
 */
function assertVisibleAfterReplacement(beforeVisible, afterVisible, index, normalized, prefix) {
  if (!afterVisible.has(index)) {
    throw new ProjectActionError(
      `${prefix} ${normalized.label} 更新后超出 ${MAX_ACTIONS} 个可显示动作的上限，未保存。`,
      409,
      'REPLACEMENT_INVISIBLE',
    )
  }
  for (const visibleIndex of beforeVisible) {
    if (!afterVisible.has(visibleIndex)) {
      throw new ProjectActionError(
        `${prefix} ${normalized.label} 更新后会挤掉之前可见的动作，未保存。`,
        409,
        'REPLACEMENT_HIDES_VISIBLE',
      )
    }
  }
}

async function upsertNormalized(cwd, normalized) {
  const { file, path, document, actions } = await readActionDocument(cwd)
  const options = { global: false, root: resolve(cwd) }
  const beforeVisible = parserVisibleIndices(actions, options)
  repairDuplicateIds(actions, options)
  const index = actions.findIndex((existing) =>
    existing && typeof existing === 'object' && !Array.isArray(existing)
    && typeof existing.label === 'string' && existing.label.trim() === normalized.label)
  if (index === -1) {
    if (actions.length >= MAX_ACTIONS) {
      throw new ProjectActionError(`项目动作已达上限 ${MAX_ACTIONS} 个，无法继续添加。`, 409, 'MAX_ACTIONS_REACHED')
    }
    const id = uniqueActionId(actions, -1, '', normalized.id)
    actions.push(id === normalized.id ? normalized : { ...normalized, id })
    await atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`)
    return { file, path, id, label: normalized.label, replaced: false }
  }
  const existing = actions[index]
  const preservedId = uniqueActionId(actions, index, existing.id, normalized.id)
  actions[index] = buildReplacement(existing, normalized, preservedId, options)
  assertVisibleAfterReplacement(beforeVisible, parserVisibleIndices(actions, options), index, normalized, '动作')
  await atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`)
  return { file, path, id: preservedId, label: normalized.label, replaced: true }
}

/**
 * Append one project action to the workspace's project action file, preserving
 * every existing entry and any extra document fields. `pstack.actions.json`
 * wins over `.pstack/actions.json`; a missing file creates the root file.
 *
 * @returns the updated file path, display name and normalized entry id.
 */
export function appendProjectAction(cwd, entry) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return Promise.reject(new ProjectActionError('当前工作区目录不可用。', 409, 'WORKSPACE_UNAVAILABLE'))
  }
  return serializeMutation(cwd, () => appendNormalized(cwd, normalizeAppendEntry(entry)))
}

/**
 * Persist a project action by label: update an existing label in place or add a
 * new one. Existing ids and unrelated fields are preserved on replacement.
 */
export function upsertProjectAction(cwd, entry) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return Promise.reject(new ProjectActionError('当前工作区目录不可用。', 409, 'WORKSPACE_UNAVAILABLE'))
  }
  return serializeMutation(cwd, () => upsertNormalized(cwd, normalizeAppendEntry(entry)))
}

/** Read the winning global document, creating an empty root if none exists. */
async function readGlobalDocument() {
  const path = globalActionsPath()
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const document = { actions: [] }
      return { path, document, actions: document.actions, exists: false }
    }
    throw new ProjectActionError(`全局动作文件读取失败：${String(error?.message ?? error)}`, 503, 'ACTION_READ_FAILED')
  }
  const parsed = parseRawDocument(text, path)
  return { path, document: parsed.document, actions: parsed.actions, exists: true }
}

/** A single cross-workspace queue serializes the read/append/write sequence. */
const globalMutationQueue = { current: Promise.resolve() }

function serializeGlobalMutation(operation) {
  const previous = globalMutationQueue.current
  const run = previous.catch(() => {}).then(operation)
  globalMutationQueue.current = run
  run.finally(() => {
    if (globalMutationQueue.current === run) globalMutationQueue.current = Promise.resolve()
  }).catch(() => {})
  return run
}

/** Write the global document, creating its parent directory first. */
async function writeGlobalDocument(path, document) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`)
}

/** Upsert a global pill by label, preserving ids, unrelated fields and extra document fields. */
async function upsertGlobalNormalized(normalized) {
  const { path, document, actions } = await readGlobalDocument()
  const options = { global: true, root: resolve('/') }
  const beforeVisible = parserVisibleIndices(actions, options)
  repairDuplicateIds(actions, options)
  const index = actions.findIndex((existing) =>
    existing && typeof existing === 'object' && !Array.isArray(existing)
    && typeof existing.label === 'string' && existing.label.trim() === normalized.label)
  if (index === -1) {
    if (actions.length >= MAX_ACTIONS) {
      throw new ProjectActionError(`全局动作已达上限 ${MAX_ACTIONS} 个，无法继续添加。`, 409, 'MAX_ACTIONS_REACHED')
    }
    const id = uniqueActionId(actions, -1, '', normalized.id)
    actions.push(id === normalized.id ? normalized : { ...normalized, id })
    await writeGlobalDocument(path, document)
    return { file: path, id, label: normalized.label, replaced: false }
  }
  const existing = actions[index]
  const preservedId = uniqueActionId(actions, index, existing.id, normalized.id)
  actions[index] = buildReplacement(existing, normalized, preservedId, options)
  assertVisibleAfterReplacement(beforeVisible, parserVisibleIndices(actions, options), index, normalized, '全局动作')
  await writeGlobalDocument(path, document)
  return { file: path, id: preservedId, label: normalized.label, replaced: true }
}

/**
 * Persist a global pill by label in the shared global store, preserving every
 * existing entry and any extra document fields. Unlike workspace actions,
 * global commands are portable and have no workspace `cwd`.
 */
export function upsertGlobalAction(entry) {
  return serializeGlobalMutation(() => upsertGlobalNormalized(normalizeAppendEntry(entry)))
}
