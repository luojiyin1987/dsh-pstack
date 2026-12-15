import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { join, dirname, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { appendModeInstruction } from './mode-command.mjs'
import { fileURLToPath } from 'node:url'

const workerInstructions = fileURLToPath(new URL('../assets/worker.md', import.meta.url))

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const LIVE = new Set(['starting', 'running', 'waiting'])
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const SWITCH_LOCK_REASON = '任务执行中，暂不能切换多会话任务模式'
const UNKNOWN_SWITCH_REASON = '执行状态暂不可确认，暂不能切换多会话任务模式'
const clone = value => JSON.parse(JSON.stringify(value))
const message = error => String(error?.message ?? error)
const taskLabels = { queued: '排队中', starting: '启动中', running: '执行中', waiting: '等待输入' }

// A completed turn only says that the model stopped normally. Require the
// latest turn's own closeout receipt and its final public delivery report.
function delivery(child) {
  const events = child?.snapshotEvents?.() ?? []
  let callId, verdict, report, end, lastToolIsCloseout = false
  for (let i = events.findLastIndex(event => event.type === 'turn/start') + 1; i < events.length; i++) {
    const { type, data, seq } = events[i]
    if (child.isOwnSeq && !child.isOwnSeq(seq)) continue
    if (type === 'turn/end') end = data.reason
    if (type === 'tool/call') lastToolIsCloseout = data.name === 'pstack_closeout'
    if (type === 'tool/call' && data.name === 'pstack_closeout') {
      callId = data.callId
      verdict = report = undefined
    }
    if (type === 'tool/result' && callId && data.message?.source?.callId === callId) {
      const parts = data.message.content.flatMap(part => part.type === 'tool-result' ? part.content : [part])
      if (!data.message.isError && !data.message.content.some(part => part.isError)) {
        const text = parts.filter(part => part.type === 'text').map(part => part.text).join('')
        try { verdict = JSON.parse(text).verdict } catch { /* Missing evidence cannot pass. */ }
      }
      report = undefined
    }
    if (type === 'assistant/message') {
      report = data.message.content.filter(part => part.type === 'text').map(part => part.text).join('').trim()
    }
  }
  if (end?.kind !== 'completed') throw new Error(end?.error?.message ?? `Child idle without successful completion: ${end?.kind ?? 'no turn result'}`)
  if (callId && !lastToolIsCloseout) throw new Error('Child delivery not confirmed: pstack_closeout must be the last tool call in the current turn; a later tool call invalidated its receipt')
  if (!['VERIFIED', 'VERIFIED_WITH_DEGRADATION'].includes(verdict) || report?.split('\n', 1)[0].trim() !== 'PASS') {
    throw new Error(`Child delivery not confirmed (closeout: ${verdict ?? 'missing'}): ${report?.slice(0, 500) || 'missing PASS report'}`)
  }
  return verdict
}

function worker(cwd) {
  if (!cwd || !isAbsolute(cwd)) return true
  for (let path = cwd; ; path = dirname(path)) {
    if (existsSync(join(path, '.pstack', 'task-session.json'))) return true
    if (dirname(path) === path) return false
  }
}

/** Durable, per-coordinator task trees. Scheduling and observation are demand driven. */
export function registerWorkspaceTasks(ctx, settings, runtime) {
  const controller = () => ctx.get('sessionController')
  const sessions = () => ctx.get('sessions')
  const worktrees = () => ctx.get('worktrees')
  const tools = () => ctx.get('tools')
  const workingDirectory = () => ctx.get('workingDirectory')
  const trees = new Map(), locks = new Map(), loads = new Map()
  const unfinished = task => !TERMINAL.has(task.status)
  function syncHold(tree) {
    if (tree.data.tasks.some(unfinished)) runtime.retain?.(tree.session, 'workspace-tasks')
    else runtime.release?.(tree.session, 'workspace-tasks')
  }
  const shutdown = new AbortController()
  function unavailableReason() {
    const currentController = controller(), currentWorktrees = worktrees()
    const reasons = []
    if (runtime?.enabled !== true) reasons.push('pstack runtime unavailable')
    if (['create', 'resolveAgent', 'prompt', 'state', 'wait', 'cancel'].some(name => typeof currentController?.[name] !== 'function')) {
      reasons.push('session controller unavailable')
    }
    if (typeof currentWorktrees?.create !== 'function') {
      reasons.push('DSH worktree service (@deepseek-ai/dsh-experimental-tool-worktree) is not loaded; install/enable it and restart DSH')
    }
    return reasons.length ? reasons.join('; ') : null
  }
  function isEnabledNow() {
    return unavailableReason() === null
  }
  const concurrency = Math.max(1, Math.min(8, Math.trunc(settings.taskConcurrency ?? 4)))

  const cwdOf = session => workingDirectory()?.get?.(session) ?? session.header?.cwd
  function validateSession(session, id) {
    if (!session || typeof session !== 'object' || Array.isArray(session) || session.id !== id
      || !session.header || typeof session.header !== 'object' || Array.isArray(session.header)) {
      throw Object.assign(new Error(UNKNOWN_SWITCH_REASON), { code: 'PSTACK_TASK_MODE_LOCKED' })
    }
    return session
  }
  async function resolveSession(id) {
    if (!SAFE_ID.test(id ?? '')) return null
    return bounded(async () => {
      const live = sessions()?.get?.(id)
      if (live != null) return validateSession(live, id)
      try {
        const result = await controller()?.resolveAgent?.(id)
        const session = result?.agent?.session
        return session == null ? null : validateSession(session, id)
      } catch (error) {
        if (error?.code === 'session/not-found') return null
        throw error
      }
    })
  }
  async function load(id) {
    if (trees.has(id)) return trees.get(id)
    if (loads.has(id)) return loads.get(id)
    const operation = loadTree(id)
    loads.set(id, operation)
    try { return await operation } finally { if (loads.get(id) === operation) loads.delete(id) }
  }
  async function loadTree(id) {
    const session = await resolveSession(id)
    if (!session) return null
    if (workingDirectory()?.host?.(session)) throw new Error('Workspace tasks require a local coordinator workspace')
    if (trees.has(id)) return trees.get(id)
    let cwd = cwdOf(session)
    // Current directory can differ from the immutable Session header after worktree entry.
    if (typeof workingDirectory()?.ensure === 'function') {
      cwd = await bounded(async signal => {
        const result = await controller().resolveAgent(id)
        validateSession(result?.agent?.session, id)
        return workingDirectory().ensure(result.agent, signal)
      })
    }
    if (!cwd || !isAbsolute(cwd)) throw new Error('Coordinator workspace directory is unavailable')
    const path = join(cwd, '.pstack', 'workspace-tasks', `${id}.json`)
    let data
    try {
      data = JSON.parse(await readFile(path, 'utf8'))
      if (data.version !== 1 || data.coordinatorSessionId !== id || typeof data.enabled !== 'boolean' || !Array.isArray(data.tasks)
        || data.tasks.length > 32 || !Number.isSafeInteger(data.nextId) || data.nextId < 1) throw new Error('Invalid workspace task store')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      data = { version: 1, coordinatorSessionId: id, enabled: false, nextId: 1, tasks: [] }
    }
    const tree = { data, path, cwd, session }
    trees.set(id, tree)
    syncHold(tree)
    return tree
  }
  async function prepare(tree) {
    await mkdir(dirname(tree.path), { recursive: true })
    const temporary = `${tree.path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(tree.data, null, 2) + '\n', { mode: 0o600 })
      return temporary
    } catch (error) {
      try { unlinkSync(temporary) } catch { /* The write may not have created a file. */ }
      throw error
    }
  }
  async function save(tree) {
    const temporary = await prepare(tree)
    try { await rename(temporary, tree.path) }
    catch (error) {
      try { unlinkSync(temporary) } catch { /* Preserve the original persistence error. */ }
      throw error
    }
    syncHold(tree)
  }
  function locked(id, action) {
    const operation = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(action)
    locks.set(id, operation)
    void operation.finally(() => { if (locks.get(id) === operation) locks.delete(id) }).catch(() => {})
    return operation
  }
  async function bounded(action, timeoutMs = 500) {
    const abort = new AbortController()
    const signal = AbortSignal.any([shutdown.signal, abort.signal])
    let timer
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('Task state query timed out')
          abort.abort(error); reject(error)
        }, timeoutMs)
      })
      const result = action(signal)
      return await Promise.race([result, timeout])
    } finally { clearTimeout(timer); abort.abort() }
  }
  function validateState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.running !== 'boolean'
      || (state.queue !== null && !Array.isArray(state.queue))
      || (state.pendingInput !== null && !Array.isArray(state.pendingInput))) throw new Error('Session state snapshot is invalid or unavailable')
    return state
  }
  const stateOf = id => bounded(async signal => {
    const current = controller()
    if (typeof current?.state !== 'function') throw new Error('Coordinator state service unavailable')
    return validateState(await current.state({ sessionId: id }, signal))
  })
  const occupied = state => state?.running === true || state?.queue?.length > 0 || state?.pendingInput?.length > 0
  async function coordinatorOf(id) {
    try {
      const session = await resolveSession(id)
      if (session) return session
    } catch { /* Failed resolution is unknown, including when a tree is cached. */ }
    throw Object.assign(new Error(UNKNOWN_SWITCH_REASON), { code: 'PSTACK_TASK_MODE_LOCKED' })
  }
  function executionOf(id) {
    if (typeof runtime?.execution !== 'function') throw new Error('Execution service unavailable')
    const execution = runtime.execution(id)
    if (!execution || typeof execution !== 'object' || Array.isArray(execution) || !Array.isArray(execution.participants)) {
      throw new Error('Execution snapshot invalid or unavailable')
    }
    return execution
  }
  const hasWork = (tree, id) => (tree?.data.tasks.some(task => !TERMINAL.has(task.status)) ?? false)
    || executionOf(id).participants.length > 0
  async function switchLock(tree, id) {
    if (!tree) return { locked: true, reason: '执行状态暂不可确认，暂不能切换多会话任务模式' }
    return executionLock(id, tree)
  }
  async function executionLock(id, tree) {
    try {
      if (hasWork(tree, id)) return { locked: true, reason: SWITCH_LOCK_REASON }
      // Sample state immediately, before yielding to coordinator resolution.
      const [, state] = await Promise.all([coordinatorOf(id), stateOf(id)])
      if (occupied(state) || hasWork(tree, id)) {
        return { locked: true, reason: SWITCH_LOCK_REASON }
      }
    } catch { return { locked: true, reason: '执行状态暂不可确认，暂不能切换多会话任务模式' } }
    return { locked: false, reason: '' }
  }
  function visible(agent) {
    try {
      const session = agent?.session
      if (!isEnabledNow() || !session || session.header?.origin === 'subagent' || session.header?.parentSession
        || !runtime.isActive(session)) return false
      const cwd = cwdOf(session)
      if (worker(cwd)) return false
      const cached = trees.get(session.id)
      if (cached) return cached.data.enabled === true
      if (!SAFE_ID.test(session.id)) return false
      const data = JSON.parse(readFileSync(join(cwd, '.pstack', 'workspace-tasks', `${session.id}.json`), 'utf8'))
      return data.version === 1 && data.coordinatorSessionId === session.id && data.enabled === true
    } catch { return false }
  }
  async function guard(agent) {
    const tree = await load(agent?.session?.id)
    const isVisible = visible(agent)
    if (!isVisible || !tree?.data.enabled || worker(tree.cwd)) {
      const reason = !isEnabledNow() ? unavailableReason() : null
      throw new Error(`Task tools require an active root /pstack session with multi-session task mode enabled; task workers and subagents are excluded.${reason ? ` ${reason}` : ''}`)
    }
    return tree
  }
  function brief(task) {
    return `Read ${workerInstructions} before anything else.\nMulti-session pstack task: ${task.title}\n${task.prompt}\n\nWorktree: ${task.worktreePath}\nBranch: ${task.branch}\nBase commit: ${task.baseCommit}\nWrite scopes: ${JSON.stringify(task.writeScopes)}\nCommit all implementation work on this branch. Never push. Do not commit .pstack or decisions.tsv. Leave the worktree and branch for coordinator review; do not merge. Decompose this subtask using pstack_subagent with access=workspace-write and scoped briefs. Inspect the skill catalog and use task-matched skills and host tools. Run pstack_verify and pstack_closeout before reporting completion. Start your final answer with PASS, ISSUES or BLOCKED on its own line, then give evidence. Use PASS only for a delivered task with VERIFIED or VERIFIED_WITH_DEGRADATION closeout. Do not create more multi-session tasks.`
  }
  async function start(tree, task) {
    task.status = 'starting'
    await save(tree)
    try {
      if (!isEnabledNow()) throw new Error('Session controller or worktree service unavailable')
      const created = await controller().create({ cwd: tree.cwd,
        ...(tree.session.header?.agentPreset ? { agentPreset: tree.session.header.agentPreset } : {}) })
      if (!created?.sessionId) throw new Error('Session creation returned no session identity')
      task.sessionId = created.sessionId
      await save(tree)
      const resolved = await controller().resolveAgent(task.sessionId)
      if (!resolved?.agent?.session) throw new Error(resolved?.error?.message ?? 'Child session resolution failed')
      const agent = resolved.agent
      const checkout = await worktrees().create(agent, { name: `pstack-${randomUUID()}`, from: task.base ?? 'HEAD', fetch: false }, shutdown.signal)
      if (!checkout?.path || !checkout.branch || !checkout.baseCommit) throw new Error('Worktree creation returned incomplete checkout metadata')
      Object.assign(task, { worktreePath: checkout.path, branch: checkout.branch, baseCommit: checkout.baseCommit })
      await save(tree)
      await mkdir(join(checkout.path, '.pstack'), { recursive: true })
      await writeFile(join(checkout.path, '.pstack', 'task-session.json'), JSON.stringify({ taskId: task.id,
        coordinatorSessionId: tree.data.coordinatorSessionId, storePath: tree.path }) + '\n', { mode: 0o600 })
      appendModeInstruction(agent.session, 'pstack', 'Enter pstack for this independent worktree task. Follow the task brief and use native pstack delegation and verification.')
      await sessions()?.flush?.(agent.session)
      if (!runtime.isActive(agent.session)) throw new Error('Child pstack mode activation failed')
      const accepted = await controller().prompt({ requestId: randomUUID(), sessionId: task.sessionId, mode: 'queue',
        content: [{ type: 'text', text: brief(task) }] }, shutdown.signal)
      if (accepted?.accepted !== true) throw new Error('Child session rejected task prompt')
      task.status = 'running'
    } catch (error) {
      task.status = 'failed'; task.error = message(error)
    }
    task.updatedAt = Date.now()
    await save(tree)
  }
  async function schedule(tree) {
    if (!tree.data.enabled || shutdown.signal.aborted) return
    let slots = concurrency - tree.data.tasks.filter(task => LIVE.has(task.status)).length
    for (const task of tree.data.tasks) {
      if (slots <= 0) break
      if (task.status !== 'queued') continue
      await start(tree, task)
      if (LIVE.has(task.status)) slots--
    }
  }
  async function observe(tree, task, timeoutMs = 0, persist = true) {
    if (!LIVE.has(task.status)) return
    let confirmedFailure = false
    try {
      if (!task.sessionId) {
        confirmedFailure = true
        throw new Error('Interrupted task startup; child session identity was not persisted')
      }
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(Math.max(1000, timeoutMs + 1000))])
      // A local race bounds even a faulty provider that ignores cancellation.
      let timer
      const observation = timeoutMs > 0
        ? controller().wait({ sessionId: task.sessionId, timeoutMs, maxMessages: 10 }, signal)
        : stateOf(task.sessionId).then(state => ({ state }))
      const result = await Promise.race([observation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Task observation timed out')), timeoutMs + 1000)
      })]).finally(() => clearTimeout(timer))
      const state = validateState(result.state)
      if (result.output) task.output = result.output
      if (state.pendingInput?.length || result.reason === 'input-required') task.status = 'waiting'
      else if (state.running || state.queue?.length || result.reason === 'timeout') task.status = 'running'
      else {
        const child = sessions()?.get?.(task.sessionId) ?? (await bounded(() => controller().resolveAgent(task.sessionId)))?.agent?.session
        confirmedFailure = true
        if (task.status === 'starting') throw new Error('Interrupted task startup; prompt admission was not confirmed')
        const verdict = delivery(child)
        if (runtime.query?.(task.sessionId)?.closeout?.verdict === 'NOT_VERIFIED') throw new Error('Child final closeout: NOT_VERIFIED')
        task.verdict = verdict
        task.status = 'completed'
      }
      delete task.error
    } catch (error) {
      if (confirmedFailure) {
        task.status = 'failed'
        // A worker can finish during a later coordinator turn or after reload.
        task.failureTaskId = runtime.taskId?.(tree.session) ?? null
      }
      task.error = message(error)
    }
    task.updatedAt = Date.now()
    if (persist) await save(tree)
  }
  async function refresh(tree) {
    for (const task of tree.data.tasks) await observe(tree, task)
    await schedule(tree)
  }
  // Observation for the UI and closeout must never dispatch queued work.
  async function observeAvailable(tree, id) {
    if (tree && !locks.has(id) && tree.data.tasks.some(task => LIVE.has(task.status))) {
      await locked(id, async () => {
        await Promise.all(tree.data.tasks.map(task => observe(tree, task, 0, false)))
        await save(tree)
      })
    }
  }
  function find(tree, id) {
    const task = tree.data.tasks.find(task => task.id === id)
    if (!task) throw new Error(`Unknown task: ${id}`)
    return task
  }
  const service = {
    get enabled() { return isEnabledNow() },
    unavailableReason,
    participants(id) {
      return (trees.get(id)?.data.tasks ?? []).filter(unfinished).map(task => ({
        id: task.sessionId ?? task.id, label: `${task.id} ${taskLabels[task.status] ?? '状态未知'}`,
      }))
    },
    async closeoutIssues(session, taskId) {
      const id = session.id
      if (!SAFE_ID.test(id)) return []
      if (!trees.has(id) && !locks.has(id) && !existsSync(join(cwdOf(session) ?? process.cwd(), '.pstack', 'workspace-tasks', `${id}.json`))) return []
      const tree = await load(id)
      if (!tree) throw new Error('Coordinator session unavailable')
      await observeAvailable(tree, id)
      const issues = tree.data.tasks.filter(task => unfinished(task) ||
        (task.status === 'failed' && (task.coordinatorTaskId === taskId || task.failureTaskId === taskId))).map(task => ({
        kind: 'workspace', id: task.id, message: `多会话任务 ${task.id} ${task.status}。 ${task.error ?? task.title}`,
      }))
      if (locks.has(id)) issues.push({ kind: 'workspace', id: 'workspace-busy', message: '多会话任务状态正在更新，请稍后重新收尾。' })
      return issues
    },
    async isEnabled(id) { return (await load(id))?.data.enabled === true },
    async taskSwitchLock(id) {
      try { await coordinatorOf(id) } catch {
        return { locked: true, reason: UNKNOWN_SWITCH_REASON,
          ...(trees.has(id) ? { code: 'PSTACK_COORDINATOR_UNAVAILABLE' } : {}) }
      }
      const tree = await load(id)
      await observeAvailable(tree, id)
      return switchLock(tree, id)
    },
    async setEnabled(id, value) {
      if (typeof value !== 'boolean') throw new Error('enabled must be boolean')
      const cached = trees.get(id)
      if (cached) {
        if (cached.data.enabled === value) {
          const session = await coordinatorOf(id)
          if (session.header?.origin === 'subagent' || session.header?.parentSession || worker(cached.cwd) || worker(cwdOf(session))) throw new Error('Task mode is available only in coordinator sessions')
          return value
        }
      }
      if (!cached && locks.has(id)) throw Object.assign(new Error(SWITCH_LOCK_REASON), { code: 'PSTACK_TASK_MODE_LOCKED' })
      let immediate
      try { immediate = { locked: hasWork(cached, id), reason: SWITCH_LOCK_REASON } }
      catch { immediate = { locked: true, reason: '执行状态暂不可确认，暂不能切换多会话任务模式' } }
      if (cached && immediate.locked) throw Object.assign(new Error(immediate.reason), { code: 'PSTACK_TASK_MODE_LOCKED' })
      // Start arrival-state sampling and reserve the queue without yielding between them.
      const initial = immediate.locked ? Promise.resolve(immediate) : executionLock(id, cached)
      const operation = locked(id, async () => {
        const arrival = await initial
        const tree = await load(id)
        if (!tree) return null
        const session = await coordinatorOf(id)
        if (session.header?.origin === 'subagent' || session.header?.parentSession || worker(tree.cwd) || worker(cwdOf(session))) throw new Error('Task mode is available only in coordinator sessions')
        if (tree.data.enabled === value) return value
        if (arrival.locked) throw Object.assign(new Error(arrival.reason), { code: 'PSTACK_TASK_MODE_LOCKED' })
        const lock = await switchLock(tree, id)
        if (lock.locked) throw Object.assign(new Error(lock.reason), { code: 'PSTACK_TASK_MODE_LOCKED' })
        let temporary = await prepare({ ...tree, data: { ...tree.data, enabled: value } })
        try {
          const final = await switchLock(tree, id)
          if (final.locked) throw Object.assign(new Error(final.reason), { code: 'PSTACK_TASK_MODE_LOCKED' })
          try {
            if (hasWork(tree, id)) throw Object.assign(new Error(SWITCH_LOCK_REASON), { code: 'PSTACK_TASK_MODE_LOCKED' })
          } catch (error) {
            throw Object.assign(new Error(error?.code === 'PSTACK_TASK_MODE_LOCKED' ? error.message : '执行状态暂不可确认，暂不能切换多会话任务模式'), { code: 'PSTACK_TASK_MODE_LOCKED' })
          }
          // Publish disk and cache without yielding after the final execution check.
          renameSync(temporary, tree.path)
          temporary = null
          tree.data.enabled = value
          return value
        } finally {
          if (temporary) unlinkSync(temporary)
        }
      })
      const admission = initial.then(async arrival => {
        if (!arrival.locked) return operation
        if (!cached) {
          const tree = await load(id)
          if (!tree) return null
          const session = await coordinatorOf(id)
          if (session.header?.origin === 'subagent' || session.header?.parentSession || worker(tree.cwd) || worker(cwdOf(session))) throw new Error('Task mode is available only in coordinator sessions')
          if (tree.data.enabled === value) return value
        }
        throw Object.assign(new Error(arrival.reason), { code: 'PSTACK_TASK_MODE_LOCKED' })
      })
      return Promise.race([operation, admission])
    },
    visible,
    async create(agent, args) {
      return locked(agent?.session?.id, async () => {
        const tree = await guard(agent)
        if (typeof args?.title !== 'string' || !args.title.trim() || typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('title and prompt are required')
        if (args.base !== undefined && (typeof args.base !== 'string' || !args.base.trim() || args.base.startsWith('-'))) throw new Error('base must name a local Git revision')
        if (args.writeScopes !== undefined && (!Array.isArray(args.writeScopes) || args.writeScopes.some(path => typeof path !== 'string' || !path || isAbsolute(path) || path.split(/[\\/]/).includes('..')))) throw new Error('writeScopes must contain relative paths within the worktree')
        if (tree.data.tasks.length >= 32) throw new Error('A task tree supports at most 32 tasks')
        const task = { id: `task-${tree.data.nextId}`, title: args.title, prompt: args.prompt,
          coordinatorTaskId: runtime.taskId?.(agent.session) ?? null,
          writeScopes: args.writeScopes ?? [], ...(args.base ? { base: args.base } : {}), status: 'queued', createdAt: Date.now() }
        const data = { ...tree.data, nextId: tree.data.nextId + 1, tasks: [...tree.data.tasks, task] }
        await save({ ...tree, data })
        tree.data = data
        await refresh(tree)
        return clone(task)
      })
    },
    async list(agent) { return locked(agent?.session?.id, async () => { const tree = await guard(agent); await refresh(tree); return clone(tree.data.tasks) }) },
    async get(agent, id) { return locked(agent?.session?.id, async () => { const tree = await guard(agent); find(tree, id); await refresh(tree); return clone(find(tree, id)) }) },
    async wait(agent, args = {}) {
      const id = agent?.session?.id
      const seconds = Number.isFinite(args.timeoutSeconds) ? Math.max(0, Math.min(120, args.timeoutSeconds)) : 30
      let timer
      const operation = locked(id, async () => {
        const tree = await guard(agent)
        if (args.taskId) find(tree, args.taskId)
        await refresh(tree)
        const task = args.taskId ? find(tree, args.taskId) : tree.data.tasks.find(task => LIVE.has(task.status))
        if (task && seconds > 0) await observe(tree, task, seconds * 1000)
        await schedule(tree)
        return clone(args.taskId ? find(tree, args.taskId) : tree.data.tasks)
      })
      // Bound the entire call, including queue admission and slow worktree startup.
      // The serialized operation may finish persisting its result after this snapshot.
      return Promise.race([operation, new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            if (!visible(agent)) throw new Error('Task mode is disabled or unavailable')
            const tree = trees.get(id)
            if (!tree) throw new Error('Task observation timed out before workspace resolution')
            resolve(clone(args.taskId ? find(tree, args.taskId) : tree.data.tasks))
          } catch (error) { reject(error) }
        }, seconds * 1000 + 1000)
      })]).finally(() => clearTimeout(timer))
    },
    async cancel(agent, id) {
      return locked(agent?.session?.id, async () => {
        const tree = await guard(agent), task = find(tree, id)
        if (task.status === 'queued' || LIVE.has(task.status)) {
          if (task.sessionId) {
            const accepted = await bounded(() => controller().cancel({ sessionId: task.sessionId }))
            if (accepted?.accepted !== true) throw new Error('Child session rejected cancellation')
            await bounded(async signal => {
              while (true) {
                signal.throwIfAborted()
                const state = await stateOf(task.sessionId)
                if (state?.running === false && !occupied(state)) return
                await new Promise(resolve => setTimeout(resolve, 25))
              }
            }, 1000)
          }
          task.status = 'cancelled'; task.updatedAt = Date.now(); await save(tree); await schedule(tree)
        }
        return clone(task)
      })
    },
  }
  if (typeof tools()?.register === 'function') {
    const string = { type: 'string', minLength: 1 }
    const register = (suffix, properties, required, execute) => tools().register({
      name: `pstack_task_${suffix}`, description: `Manage independent pstack worktree tasks: ${suffix}. Branches remain for coordinator review; no automatic merge or push.`,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) { await guard(exec.agent); exec.signal?.throwIfAborted(); return execute(exec.agent, args) },
    })
    register('create', { title: string, prompt: string, writeScopes: { type: 'array', items: string }, base: string }, ['title', 'prompt'], service.create)
    register('list', {}, [], async agent => ({ tasks: await service.list(agent) }))
    register('get', { taskId: string }, ['taskId'], (agent, args) => service.get(agent, args.taskId))
    register('wait', { taskId: string, timeoutSeconds: { type: 'number', minimum: 0, maximum: 120 } }, [], async (agent, args) => {
      const result = await service.wait(agent, args)
      return args.taskId ? result : { tasks: result }
    })
    register('cancel', { taskId: string }, ['taskId'], (agent, args) => service.cancel(agent, args.taskId))
  }
  runtime?.attachWorkspaceTasks?.(service)
  ctx.effect?.(() => () => { shutdown.abort(new Error('pstack task service unloaded')) })
  return service
}
