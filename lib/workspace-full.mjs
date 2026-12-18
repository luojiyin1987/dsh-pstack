import { nativeApprovals } from './workspace-approvals.mjs'
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import { registerPublicTool, isInternal } from './tool-surface.mjs'
import { projectFingerprint } from './project-checks.mjs'
import { find, summary } from './workspace-batches.mjs'
import { RUNNING, SAFE_ID, unfinished, occupied } from './workspace-lifecycle.mjs'
import { current, decide, dependency, lookup, intake, newTask, record, stage, registerPlan, requestDecision, advanceGoals } from './workspace-goals.mjs'
import { hasScopeBarrier } from './workspace-scheduler.mjs'
import { resourceIssue, resourcePoolsSchema } from './workspace-resources.mjs'
import { runCheck, suiteNames, isCheck } from './workspace-checks.mjs'

const text = { type: 'string', minLength: 1 }
const strings = { type: 'array', items: text }
const spec = { title: text, prompt: text, criteria: strings }
export const intakeProperties = { ...spec, constraints: strings, tasks: { type: 'array', minItems: 1,
  items: { type: 'object', additionalProperties: false, properties: spec, required: ['title','prompt'] } } }
export const coordinatorNotice = [
  'FULL COORDINATOR. This replaces the ordinary pstack workflow for this turn. Stay available for new requests.',
  'For an engineering request call pstack_task_create ONCE immediately with a short title, interpreted objective in prompt, constraints, testable criteria and optional independent tasks. Include all slices in this one call. No code exploration, plans, file allocation, subagents, verification, waiting or polling. Announce dispatch before calling. The receipt ends this turn and is not delivery.',
  'Use pstack_task_control revise with goalId, affected taskIds and changes, decide for delegated questions. No privilege changes. Answer informational requests directly. Use status/output only on request, batch for legacy tasks.',
].join('\n')
const clone = value => JSON.parse(JSON.stringify(value))
const readers = new Set(['read','read_file','grep','glob','ls','list_directory','search_files','todo_write'])
const writers = new Set(['write','edit','write_file','edit_file'])
const delegate = new Set(['subagent','subagent_fork','pstack_delegate','pstack_implement','pstack_subagent','workflow'])
function safePath(cwd, path) {
  if (typeof path !== 'string') return false
  const rel = relative(cwd, resolve(cwd, path))
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) return false
  let cursor = cwd
  for (const name of rel.split(sep)) {
    cursor = resolve(cursor, name)
    const stat = lstatSync(cursor, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) return false
  }
  return true
}

export function fullService({ ctx, runtime, tools, guard, assignment, load, locked, save, schedule, wake, trees,
  visible, scopes, cancelTask, stopTasks, stateOf, controller, signal, writing, updateWorker, warn,
  withCwdLock = async (_cwd, action) => action(), wakePeers = async (_cwd, _except) => {} }) {
  const requests = new Map()
  const notifications = new Set()
  const native = nativeApprovals({ ctx, controller, signal, control, warn, wake })
  // Tasks from every other coordinator sharing this workspace directory. Grants
  // are serialized per cwd by withCwdLock, so peers here are a stable snapshot.
  const peerTasks = tree => {
    const peers = []
    for (const other of trees.values()) {
      if (other !== tree && other.cwd === tree.cwd) peers.push(...other.data.tasks)
    }
    return peers
  }
  const open = async id => {
    if (!SAFE_ID.test(id ?? '')) throw new Error('Invalid session')
    const tree = await load(id)
    if (!tree?.data.enabled || assignment(tree.session) || tree.session.header?.parentSession) throw new Error('Coordinator unavailable')
    return tree
  }
  function notice(agent, messages) {
    const info = assignment(agent.session)
    if (info?.goalId) return info.mode === 'lite' ? 'Lite worker. Follow the assignment. Use pstack_work to register before writing or request an upgrade. Never delegate.' :
      info.role === 'acceptance' ? 'Read-only Standard acceptance. No edits. Test via pstack_check. Submit pstack_work report, verify, close out.' : undefined
    if (!visible(agent, true)) return
    const user = messages.findLast(m => m.source?.kind === 'user')
    const original = user?.content?.filter?.(p => p.type === 'text').map(p => p.text).join('\n')
    if (trees.get(agent.session.id)?.data.tasks.some(t => t.goalId && unfinished(t))) wake(agent.session.id)
    requests.set(agent.session.id, original)
    return coordinatorNotice
  }
  async function dispatch(agent, args, callId) {
    return locked(agent.session.id, async () => {
      const tree = await guard(agent)
      const taskId = runtime.taskId?.(agent.session)
      const existing = tree.data.goals?.find(g => (callId && g.callId === callId) || (taskId && g.coordinatorTaskId === taskId))
      if (existing) return receipt(existing, current(tree, existing))
      const { data, goal, tasks } = intake(tree, args, requests.get(agent.session.id), taskId, callId)
      await schedule(tree, data)
      wake(tree.session.id)
      return receipt(goal, tasks)
    })
  }
  function receipt(goal, tasks) {
    return { ...summary(tasks[0]), accepted: true, goalId: goal.id, tasks: tasks.map(t => summary(t)),
      message: '已接单 ' + goal.id + '，后台执行中，可继续提交需求。' }
  }

  function denial(exec, root) {
    if (!exec.agent?.session) return
    const session = exec.agent.session
    if (session.header?.origin === 'subagent' && (delegate.has(exec.name) || /^(?:spawn_agent|pstack_task_)/.test(exec.name)) &&
        (!root || assignment(root)?.goalId || visible({ session: root }))) return 'Nested delegation is disabled in Full'
    const job = root && assignment(root)
    const name = exec.name
    if (!job?.goalId) {
      if (root && !job && visible({ session: root }) && !readers.has(name) &&
          !/^pstack_task_(create|status|control|batch|output)$/.test(name) && !['ask_user_question','pstack_pill'].includes(name)) {
        return 'Full coordinator: dispatch through pstack_task_create. Use task center controls for background work.'
      }
      return
    }
    const task = trees.get(job.coordinatorSessionId)?.data.tasks.find(t => t.sessionId === root.id)
    if (!task || !RUNNING.has(task.status) || task.park || task.paused) return 'Inactive or parked task'
    if (readers.has(name) || isCheck(exec)) return
    if (task.phase === 'reported' && task.mode === 'lite') return 'Task report already submitted'
    const own = session.id === root.id
    if (own && ['pstack_work','pstack_check','pstack_resource'].includes(name)) return
    if (task.mode === 'standard' && own) {
      if (['pstack_verify','pstack_closeout','pstack_collaboration','wait_agent','close_agent'].includes(name)) return
      if (task.granted || task.role === 'acceptance') {
        if (name === 'pstack_subagent' || (task.role !== 'acceptance' && name === 'pstack_implement')) return
        if (name === 'pstack_delegate' && isInternal(exec.agent)) return
      }
    }
    if (writers.has(name) && task.granted && task.role !== 'acceptance' && safePath(job.cwd, exec.arguments?.path ?? exec.arguments?.file_path)) return
    if (own && task.granted && task.resourcePools?.some(p => p.guardTools?.includes(name)) && /^(?:artemis_|mobile_|browser_)/.test(name)) return
    return 'Full worker policy: register first. Use scoped write/edit and pstack_check only. Delegation requires an approved Standard worker.'
  }

  async function worker(args, exec) {
    const job = assignment(exec.agent?.session)
    if (!job?.goalId) throw new Error('Task tools require an active worker assignment')
    const id = job.coordinatorSessionId
    const active = tree => {
      const t = find(tree, job.taskId)
      if (!RUNNING.has(t.status) || t.sessionId !== exec.agent.session.id || t.park || t.paused || writing(t)) throw new Error('Task inactive or writing')
      return t
    }
    if (args.action === 'check') {
      const tree = await open(id)
      // Invalidate a previous pass before starting the same suite. Timeouts,
      // missing terminal results and host restarts must never restore old proof.
      const attempt = { id: randomUUID(), suite: args.suite, at: Date.now(), passed: false, output: 'No terminal result' }
      const task = await locked(id, async () => {
        const t = active(tree)
        if (!t.granted && t.role !== 'acceptance') throw new Error('Register a plan before tests')
        t.checks ??= []
        t.checks.push(attempt)
        await save(tree)
        return t
      })
      let result, failure
      try { result = await runCheck(tools(), exec, tree.cwd, task, args.suite) }
      catch (error) { failure = error }
      return locked(id, async () => {
        const t = active(tree)
        const record = t.checks?.find(item => item.id === attempt.id)
        if (!record) throw new Error('Task plan changed during test')
        if (failure) record.output = String(failure.message).slice(0, 600)
        else Object.assign(record, result)
        await save(tree)
        if (failure) throw failure
        return result
      })
    }
    return locked(id, async () => {
      const tree = await open(id), task = active(tree), goal = lookup(tree, task.goalId)
      if (task.resourceLease) throw new Error('Release leases first')
      if (task.phase === 'reported' && !(task.role === 'acceptance' && args.action === 'report' && task.report.verdict === 'PASS')) throw new Error('Already reported')
      const before = clone(task), previous = clone(goal)
      try {
        if (args.action === 'register') {
          await withCwdLock(tree.cwd, () => registerPlan(tree, task, args, scopes, peerTasks(tree)))
        } else if (['question','upgrade','conflict'].includes(args.action)) {
          requestDecision(goal, task, args)
          task.granted = false
        } else if (args.action === 'report') {
          if (!args.evidence?.trim() || !['PASS','ISSUES','BLOCKED'].includes(args.verdict)) throw new Error('Verdict and evidence required')
          // Acceptance ISSUES must name a real, completed deliverable in this
          // revision. An unknown owner would otherwise block the goal with no
          // repair path, so reject the report and let acceptance re-submit.
          if (task.role === 'acceptance' && args.verdict === 'ISSUES') {
            const owner = current(tree, goal).find(t => t.id === args.taskId && t.role !== 'acceptance' && t.status === 'completed')
            if (!owner) throw new Error('ISSUES must name a completed deliverable taskId')
          }
          if (args.verdict === 'PASS') {
            if (!task.granted && task.role !== 'acceptance') throw new Error('Unregistered worker')
            if (resourceIssue(task)) throw new Error(resourceIssue(task))
            const hash = await projectFingerprint(tree.cwd, task.auditLog, task.writeScopes)
            const latest = new Map(task.checks?.map(c => [c.suite, c]))
            if (!latest.size || [...latest.values()].some(c => !c.passed || c.fingerprint !== hash)) throw new Error('Current passing pstack_check evidence required')
            if (task.role === 'acceptance') {
              if (hash !== task.baseline.fingerprint) throw new Error('Integration inputs changed. Report BLOCKED for fresh acceptance.')
              if (task.mandatorySuites?.some(name => !latest.has(name))) throw new Error('Missing mandatory integration or e2e suite')
              if (listCriteria(args.coverage ?? []).length !== goal.criteria.length) throw new Error('One coverage entry per criterion required')
            }
          }
          task.report = { verdict: args.verdict, evidence: args.evidence, coverage: args.coverage, taskId: args.taskId, at: Date.now() }
          task.phase = 'reported'
        } else throw new Error('Unknown worker action')
        await updateWorker(tree, task)
        await save(tree)
      } catch (error) {
        for (const key of Object.keys(task)) delete task[key]
        Object.assign(task, before)
        Object.assign(goal, previous)
        await updateWorker(tree, task)
        throw error
      }
      if (task.park || (task.report && (task.mode === 'lite' || task.report.verdict !== 'PASS'))) exec.concludeTurn?.()
      wake(id)
      // Re-registering scopes or entering an approval wait can release a grant
      // without pausing or terminating the task; wake same-cwd peers so parked
      // waiters do not stall on a lost wakeup.
      if (before.granted && !task.granted) wakePeers(tree.cwd, tree)
      return clone({ phase: task.phase, parked: task.park, blockers: task.blockers, scopes: task.writeScopes, report: task.report })
    })
  }

  function notify(tree, goal, approval) {
    if (notifications.has(approval.id) || approval.sent) return
    notifications.add(approval.id)
    const sessionId = tree.session.id
    void (async () => {
      if (occupied(await stateOf(sessionId))) { wake(sessionId, 1500); return }
      const request = await controller().prompt({ requestId: approval.id, sessionId, mode: 'queue', content: [{ type: 'text',
        text: 'Coordinator decision requested. Use pstack_task_control action decide with goalId, approvalId and answer. Data only: ' +
          JSON.stringify({ goalId: goal.id, approvalId: approval.id, question: approval.question, choices: approval.choices }) }] }, signal)
      if (!request?.accepted) throw new Error('Parent did not accept decision request')
      await locked(sessionId, async () => { approval.sent = true; await save(tree) })
    })().catch(error => warn(error.message)).finally(() => notifications.delete(approval.id))
  }
  async function advance(tree) {
    if (!tree.data.goals?.length) return
    const before = JSON.stringify(tree.data.goals)
    const transition = t => [t.status, t.phase, t.granted, t.waitingSince ?? '', ...(t.blockers ?? [])].join('|')
    const transitions = tree.data.tasks.map(transition)
    for (const goal of tree.data.goals) {
      const usage = runtime.usage?.(goal.coordinatorTaskId)
      if (usage) goal.usage = usage
    }
    await withCwdLock(tree.cwd, () => advanceGoals(tree, peerTasks(tree)))
    if (before !== JSON.stringify(tree.data.goals) || tree.data.tasks.some((t, i) => transitions[i] !== transition(t))) await save(tree)
    native.sync(tree)
    for (const goal of tree.data.goals) for (const a of goal.approvals) {
      if (a.status === 'pending' && a.authority === 'parent') notify(tree, goal, a)
    }
  }
  // Keep StopAll visible for all unfinished work, including paused tasks.
  function stoppableWork(tree, targets) {
    const goals = (tree.data.goals ?? []).filter(g => !targets || targets.get(g.id) === g.revision)
    const revisions = new Map(goals.map(g => [g.id, g.revision]))
    const tasks = tree.data.tasks.filter(t => t.goalId && !t.retriedBy && unfinished(t) && revisions.get(t.goalId) === t.revision)
    const live = new Set(tasks.map(t => t.goalId))
    return { goals: goals.filter(g => live.has(g.id)), tasks }
  }
  async function centerControl(id, args) {
    if (['delegate','decide'].includes(args.action)) throw new Error('Answer through DSH only')
    if (args.action === 'stop-all') {
      const tree = await open(id)
      const targets = stoppableWork(tree).goals.map(g => [g.id, g.revision])
      if (!targets.length || !await native.confirmPause(id, targets.length)) return { paused: [] }
      return control(id, { action: 'stop-all', targets }, 'user')
    }
    return control(id, args, 'user')
  }
  async function control(id, args, actor = 'parent') {
    return locked(id, async () => {
      const tree = await open(id)
      if (args.action === 'stop-all') {
        if (actor !== 'user') throw new Error('User approval required')
        const targets = args.targets && new Map(args.targets)
        const { goals, tasks } = stoppableWork(tree, targets)
        await stopTasks(tree, tasks.filter(t => !t.paused), { pause: true })
        native.sync(tree)
        wakePeers(tree.cwd, tree)
        return { paused: goals.map(g => g.id) }
      }
      const goal = lookup(tree, args.goalId)
      if (args.revision !== undefined && args.revision !== goal.revision) throw new Error('Stale goal revision')
      if (args.action === 'reopen') {
        const a = goal.approvals.find(a => a.id === args.approvalId)
        if (actor !== 'user' || a?.status !== 'pending' || a.authority !== 'user' || a.revision !== goal.revision) throw new Error('Stale approval')
        native.reopen(id, a.id)
        return { pending: true }
      }
      if (args.action === 'revise') {
        if (args.criteria) listCriteria(args.criteria)
        const affected = new Set(args.taskIds ?? [])
        const group = current(tree, goal)
        const changes = args.prompt?.trim()
        // Re-plan dependents too. They cannot keep using a superseded interface.
        for (let size = -1; size !== affected.size;) {
          size = affected.size
          for (const t of group) if (t.dependencies?.some(key => affected.has(dependency(tree, key).id))) affected.add(t.id)
        }
        if (!changes || !affected.size || [...affected].some(key => !group.some(t => t.id === key && t.role !== 'acceptance'))) throw new Error('Select affected tasks and supply changes')
        const targets = group.filter(t => t.role === 'acceptance' || affected.has(t.id))
        for (const t of targets) if (unfinished(t)) await cancelTask(tree, t)
        // A pending approval that only references unaffected tasks stays valid
        // across the revision. Any approval touching an affected task (or one
        // that no longer participates) is expired so it cannot bypass consent.
        const preserve = new Set()
        for (const a of goal.approvals) {
          if (a.status !== 'pending') continue
          const owners = a.taskIds.map(id => group.find(t => t.id === id && t.role !== 'acceptance'))
          if (!a.taskIds.length || owners.some(t => !t) || a.taskIds.some(id => affected.has(id))) a.status = 'expired'
          else preserve.add(a.id)
        }
        goal.versions ??= []
        goal.versions.push({ revision: goal.revision, criteria: goal.criteria, objective: goal.objective, at: Date.now() })
        goal.revision++
        goal.repairs = 0
        ;(goal.changes ??= []).push(changes)
        if (args.criteria?.length) goal.criteria = listCriteria(args.criteria)
        // Preserved approvals keep pace with the new revision so decide() still accepts them.
        for (const id of preserve) {
          const approval = goal.approvals.find(item => item.id === id)
          if (approval) approval.revision = goal.revision
        }
        for (const t of group) {
          if (t.role === 'acceptance') continue
          if (affected.has(t.id)) {
            newTask(tree.data, goal, { title: t.title, prompt: t.prompt + '\nAmendment: ' + changes, criteria: t.criteria })
          } else {
            t.revision = goal.revision
            // Only re-request an approval that this revision invalidated (e.g. a
            // mixed approval shared with an affected task). Preserved approvals
            // keep their original pending state and single answer.
            if (t.approvalId && !preserve.has(t.approvalId)) {
              const old = goal.approvals.find(a => a.id === t.approvalId)
              if (old && old.status === 'expired') requestDecision(goal, t, { action: old.kind, question: old.question, choices: old.choices })
            }
          }
        }
        stage(goal, 'dispatched')
        record(goal, 'revision', changes)
      } else if (['delegate','decide'].includes(args.action)) {
        decide(tree, goal, args, actor)
      } else if (args.action === 'cancel-goal') {
        await stopTasks(tree, tree.data.tasks.filter(t => t.goalId === goal.id && unfinished(t)))
        markCancelled(goal)
      } else {
        const t = find(tree, args.taskId)
        const mismatched = t.goalId !== goal.id || t.revision !== goal.revision || t.retriedBy
        // An already-cancelled goal may still hold a nonterminal task from a
        // failed earlier stop; only an idempotent cancel of that task is allowed.
        if (mismatched || (goal.status === 'cancelled' && (args.action !== 'cancel' || !unfinished(t)))) throw new Error('Stale task')
        if (args.action === 'retry' && t.status === 'failed' && (t.retryCount ?? 0) < 2) {
          const next = newTask(tree.data, goal, { title: t.title, prompt: t.prompt + '\nPrevious failure: ' + t.error, criteria: t.criteria }, t.role)
          if (t.role === 'acceptance') next.readFiles = t.readFiles
          next.repairOf = t.repairOf
          next.retryOf = t.id
          next.retryCount = (t.retryCount ?? 0) + 1
          t.retriedBy = next.id
        } else if (args.action === 'cancel' && unfinished(t)) {
          await cancelTask(tree, t)
        } else if (args.action === 'pause' && unfinished(t)) {
          if (t.status === 'starting' || writing(t)) throw new Error('Wait until launch or write completes before pausing')
          await stopTasks(tree, [t], { pause: true })
        } else if (args.action === 'resume' && t.paused) delete t.paused
        else throw new Error('Unsupported task transition')
      }
      await save(tree)
      await advance(tree)
      await schedule(tree)
      wake(id)
      wakePeers(tree.cwd, tree)
      return { goalId: goal.id, status: goal.status }
    })
  }
  async function center(id) {
    const tree = await open(id)
    return clone({ goals: (tree.data.goals ?? []).map(goal => ({ ...goal,
      approvals: goal.approvals.map(a => ({ ...a, dismissed: native.dismissed(a.id) })),
      tasks: tree.data.tasks.filter(t => t.goalId === goal.id).map(t => ({ ...summary(t, true), plan: t.plan,
        readFiles: t.readFiles, interfaces: t.interfaces, progress: t.progress, blockers: t.blockers, checks: t.checks,
        report: t.report, paused: t.paused, waitingSince: t.waitingSince, barrier: hasScopeBarrier(t),
        createdAt: t.createdAt, startedAt: t.startedAt, tokens: goal.usage?.buckets[t.id] })) })) })
  }
  if (tools()?.register) {
    const register = (name, description, properties, required, execute) => registerPublicTool(tools(), {
      name, description, parameters: { type: 'object', additionalProperties: false, properties, required },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute,
    }, agent => !!assignment(agent.session)?.goalId)
    register('pstack_work', 'Register plan and scopes before edits, re-register additions. Request upgrade, ask user question with options/recommendation or send technical conflict. Report verdict plus test evidence and responsible taskId for issues.',
      { action: { type: 'string', enum: ['register','upgrade','question','conflict','report'] }, plan: text, writeScopes: strings,
        dependencies: strings, readFiles: strings, interfaces: strings, resourcePools: resourcePoolsSchema,
        question: text, choices: strings, verdict: { type: 'string', enum: ['PASS','ISSUES','BLOCKED'] }, evidence: text, coverage: strings, taskId: text },
      ['action'], worker)
    register('pstack_check', 'Run a read-only project test suite. Inspect output. Missing or failed checks block delivery.',
      { suite: { type: 'string', enum: suiteNames } }, ['suite'], (args, exec) => worker({ action: 'check', suite: args.suite }, exec))
  }
  function status(id) {
    const tree = trees.get(id)
    const goals = tree?.data.goals
    if (!goals?.length) return
    return { pending: goals.flatMap(g => g.approvals).filter(a => a.status === 'pending').length,
      canStop: stoppableWork(tree).tasks.length > 0,
      active: goals.filter(g => !['verified','cancelled','blocked'].includes(g.status)).length,
      verified: goals.filter(g => g.status === 'verified').length, blocked: goals.filter(g => g.status === 'blocked').length }
  }
  return { dispatch, advance, notice, denial, control, centerControl, center, status }
}
function markCancelled(goal) {
  stage(goal, 'cancelled')
  for (const a of goal.approvals) if (a.status === 'pending') a.status = 'cancelled'
}
function listCriteria(values) {
  if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim())) throw new Error('Invalid criteria')
  return values
}
