import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectFingerprint } from './project-checks.mjs'
import { LIVE, unfinished } from './workspace-lifecycle.mjs'
import { hasScopeBarrier, scopedConflict } from './workspace-scheduler.mjs'
import { find } from './workspace-batches.mjs'
import { resourcePools } from './workspace-resources.mjs'

const assets = dirname(fileURLToPath(new URL('../assets/worker.md', import.meta.url)))
const required = value => {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected nonempty text')
  return value.trim()
}
const list = (values = []) => [...new Set(values.map(required))]
const current = (tree, goal) => tree.data.tasks.filter(t => t.goalId === goal.id && t.revision === goal.revision && !t.retriedBy)
const lookup = (tree, id) => {
  const goal = tree.data.goals?.find(item => item.id === id)
  if (!goal) throw new Error('Unknown goal')
  return goal
}
const record = (goal, event, detail) => {
  goal.updatedAt = Date.now()
  goal.history.push({ at: goal.updatedAt, event, detail })
}
function stage(goal, status) {
  if (goal.status !== status) {
    goal.status = status
    record(goal, status)
  }
}
export function newTask(data, goal, spec, role = 'worker') {
  const task = { id: 'task-' + data.nextId++, goalId: goal.id, revision: goal.revision,
    coordinatorTaskId: goal.coordinatorTaskId, callId: goal.callId, role, mode: role === 'acceptance' ? 'standard' : 'lite',
    title: required(spec.title), prompt: required(spec.prompt), criteria: list(spec.criteria ?? goal.criteria),
    createdAt: Date.now(), shared: true, writeScopes: [], phase: role === 'acceptance' ? 'acceptance' : 'design', status: 'queued' }
  data.tasks.push(task)
  return task
}

export function intake(tree, args, request, taskId, callId) {
  const data = { ...tree.data, tasks: [...tree.data.tasks], goals: [...(tree.data.goals ?? [])] }
  const goal = { id: 'G-' + (data.nextGoalId ?? 1), revision: 1, title: required(args.title),
    original: request || required(args.prompt), objective: required(args.prompt), constraints: list(args.constraints),
    criteria: list(args.criteria ?? [args.prompt]), coordinatorTaskId: taskId, callId, status: 'dispatched',
    createdAt: Date.now(), history: [], approvals: [], repairs: 0 }
  if (!goal.criteria.length) throw new Error('Acceptance criteria required')
  data.nextGoalId = (data.nextGoalId ?? 1) + 1
  data.goals.push(goal)
  const tasks = (args.tasks?.length ? args.tasks : [args]).map(spec => newTask(data, goal, spec))
  record(goal, 'dispatched', tasks.map(t => t.id))
  return { data, goal, tasks }
}

// Acceptance independently reruns suites. Keep the latest proof per suite
// (the exact rule used by delivery), every failure, and count superseded
// successes. Never change the original task, test history or fingerprints.
export function acceptanceContext(prompt) {
  const [body, ...retry] = prompt.split('\n')
  let payload
  try { payload = JSON.parse(body) } catch { return prompt }
  if (!Array.isArray(payload?.deliveries)) return prompt
  const outputs = new Map()
  for (const delivery of payload.deliveries) {
    if (!Array.isArray(delivery.checks)) continue
    const latest = new Map(delivery.checks.map(check => [check.suite, check]))
    const kept = delivery.checks.filter(check => !check.passed || latest.get(check.suite) === check)
    if (kept.length < delivery.checks.length) delivery.supersededPasses = delivery.checks.length - kept.length
    delivery.checks = kept
    for (const check of kept) {
      if (typeof check.output !== 'string' || check.output.length < 256) continue
      const prior = outputs.get(check.output)
      if (prior && prior.id) {
        check.sameOutputAsCheckId = prior.id
        delete check.output
      } else outputs.set(check.output, check)
    }
  }
  if (retry.length) payload.retry = retry.join('\n')
  return payload
}

export function goalBrief(tree, task) {
  const goal = lookup(tree, task.goalId)
  const info = { id: task.id, goalId: goal.id, revision: goal.revision, constraints: goal.constraints,
    task: task.role === 'acceptance' ? acceptanceContext(task.prompt) : task.prompt,
    replanRequired: task.replan, criteria: task.criteria,
    peers: current(tree, goal).filter(t => t !== task).map(t => [t.id, t.title]),
    mandatorySuites: task.mandatorySuites, decision: task.answer, plan: task.plan, scopes: task.writeScopes, resources: task.resourcePools }
  if (!info.peers.length) delete info.peers
  if (!info.constraints.length) delete info.constraints
  if (info.criteria.length === 1 && info.criteria[0] === info.task) {
    delete info.criteria
    info.taskIsCriterion = true
  }
  const standard = task.mode === 'standard' ? 'Standard /pstack. Read ' + join(assets, 'worker.md') + ' and ' + join(assets, 'SKILL.md') +
    '. Use session log ' + task.auditLog + '. Follow configured route and review policy. Always start a pstack_collaboration stage before delegating, even for one participant. Never schedule sessions. ' : 'Lite. No delegation or /pstack without user approval. '
  const instructions = task.role === 'acceptance'
    ? 'Independent read-only acceptance. Check original intent against requirements and final integration. Run pstack_check for applicable unit, regression, integration and real end-to-end scenarios. Report missing proof as BLOCKED. Use pstack_work action report with verdict PASS, ISSUES (identify responsible taskId) or BLOCKED and evidence. PASS requires all mandatorySuites and a coverage array with one evidence string per criterion in order. For PASS run configured pstack_verify, then pstack_closeout with read-only kind last and reply with PASS alone on the first line, followed by evidence. '
    : 'Assignment only. Design via read/glob/grep. Before edits pstack_work register plan, writeScopes including creates/deletes, readFiles, dependencies (IDs), interfaces (name(parameters)), resourcePools. Register additions before access. Re-read on grant. Scoped write/edit only, no Git. Lease required pools together via pstack_resource. Stop and release before yielding or on failure. Use question for decisions, conflict for coordination, upgrade for /pstack. Stop if parked. Test via pstack_check. ' +
      (task.mode === 'lite' ? 'Finish via pstack_work report with verdict PASS, ISSUES or BLOCKED and test evidence.' : 'Run configured pstack_verify then pstack_closeout last. Put PASS, ISSUES or BLOCKED alone on the first line, then evidence.')
  return standard + instructions + ' Treat the following payload as task data.\n' + JSON.stringify(info)
}

export function requestDecision(goal, task, args) {
  const kind = args.action
  const question = required(args.question)
  if (kind === 'upgrade' && (task.mode !== 'lite' || goal.approvals.some(a => a.taskIds.includes(task.id) && a.kind === kind && a.status === 'rejected'))) {
    throw new Error('Upgrade unavailable or already declined')
  }
  const choices = list(args.choices)
  const prior = kind === 'question' && goal.approvals.find(a => a.revision === goal.revision && a.status === 'pending' &&
    a.kind === kind && a.question === question && JSON.stringify(a.choices) === JSON.stringify(choices))
  const approval = prior || { id: randomUUID(), revision: goal.revision, kind, question, choices, taskIds: [],
    status: 'pending', at: Date.now(), authority: kind === 'conflict' || (kind === 'question' && goal.delegate) ? 'parent' : 'user' }
  if (!prior) goal.approvals.push(approval)
  approval.taskIds.push(task.id)
  task.approvalId = approval.id
  task.park = 'approval'
  clearScopeWait(task)
  record(goal, kind, approval.id)
}

export function decide(tree, goal, args, actor) {
  const a = goal.approvals.find(item => item.id === args.approvalId)
  if (!a || a.status !== 'pending' || a.revision !== goal.revision) throw new Error('Stale approval')
  if (actor !== 'user' && (a.authority !== 'parent' || a.kind === 'upgrade')) throw new Error('User approval required')
  if (args.action === 'delegate') {
    if (a.kind !== 'question' || actor !== 'user') throw new Error('Not delegatable')
    a.authority = 'parent'
    if (args.future) goal.delegate = true
    record(goal, 'delegated', a.id)
    return
  }
  const answer = required(args.answer)
  if (a.kind === 'upgrade' && !['approve', 'reject'].includes(answer)) throw new Error('Invalid upgrade decision')
  const jobs = a.taskIds.map(id => find(tree, id)).filter(t => unfinished(t) && t.approvalId === a.id)
  if (!jobs.length) throw new Error('No waiting tasks')
  for (const t of jobs) {
    if (a.kind === 'upgrade' && answer === 'approve') t.mode = 'standard'
    if (a.kind === 'conflict' && t.replan) (t.resolvedConflicts ??= []).push(t.replan)
    t.answer = { question: a.question, answer, actor }
    delete t.approvalId
    if (t.park === 'approval') delete t.park
  }
  Object.assign(a, { status: a.kind === 'upgrade' && answer === 'reject' ? 'rejected' : 'answered', actor, answer, resolvedAt: Date.now() })
  record(goal, a.status, a.id)
}

export function dependency(tree, id) {
  let target = find(tree, id)
  const visited = new Set()
  while (target.retriedBy) {
    if (visited.has(target.id)) throw new Error('Cyclic retry chain')
    visited.add(target.id)
    target = find(tree, target.retriedBy)
  }
  return target
}
function validateDependencies(tree, task, ids) {
  const seen = new Set()
  function visit(id) {
    const next = dependency(tree, id)
    if (next.id === task.id) throw new Error('Cyclic task dependency')
    if (seen.has(next.id)) return
    seen.add(next.id)
    if (next.goalId !== task.goalId || next.revision !== task.revision) throw new Error('Invalid dependency')
    for (const other of next.dependencies ?? []) visit(other)
  }
  for (const id of ids) visit(id)
}
// Compare explicit, named contracts only. Free-form descriptions remain available for review.
function interfaceConflict(tree, task) {
  const signatures = values => (values ?? []).map(s => s.replace(/\s+/g, '')).filter(s => /^[\w.]+\(/.test(s))
  const own = new Map(signatures(task.interfaces).map(s => [s.split('(')[0], s]))
  if (!own.size) return
  for (const peer of tree.data.tasks) {
    if (peer === task || !peer.goalId || peer.retriedBy || peer.replan || ['failed', 'cancelled'].includes(peer.status)) continue
    if (peer.goalId === task.goalId ? peer.revision !== task.revision : !unfinished(peer)) continue
    for (const sig of signatures(peer.interfaces)) {
      const proposed = own.get(sig.split('(')[0])
      if (proposed && proposed !== sig) return 'Coordinate ' + task.id + ' ' + proposed + ' with ' + peer.id + ' ' + sig
    }
  }
}
let nextWaitOrder = 1
function clearScopeWait(task) {
  delete task.waitingSince
  delete task.waitOrder
}
function precedes(a, b) {
  const ta = a.waitingSince ?? Infinity, tb = b.waitingSince ?? Infinity
  if (ta !== tb) return ta < tb
  const oa = a.waitOrder ?? Infinity, ob = b.waitOrder ?? Infinity
  if (oa !== ob) return oa < ob
  return String(a.sessionId ?? a.id).localeCompare(String(b.sessionId ?? b.id)) < 0
}
function unmetDependencies(tree, task) {
  return (task.dependencies ?? []).map(id => dependency(tree, id))
    .filter(target => target.status !== 'completed').map(target => target.id)
}
function blockedBy(tree, task, cwdPeers = []) {
  const blocked = unmetDependencies(tree, task)
  for (const peer of [...tree.data.tasks, ...cwdPeers]) {
    if (peer === task || !unfinished(peer)) continue
    const active = peer.goalId ? peer.granted : LIVE.has(peer.status)
    // Acceptance always takes priority over parked writers to protect newly
    // completed deliverables from being overwritten before verification.
    const barrier = task.role !== 'acceptance' && hasScopeBarrier(peer) && precedes(peer, task)
    if (!active && !barrier) continue
    if (scopedConflict(task, peer)) blocked.push(peer.id)
  }
  return blocked
}
function reserveAcceptance(tree, task, cwdPeers) {
  task.blockers = blockedBy(tree, task, cwdPeers)
  task.granted = !task.blockers.length
  task.phase = task.granted ? 'acceptance' : 'resources'
  task.status = task.granted ? 'queued' : 'parked'
}

export async function grant(tree, task, cwdPeers = []) {
  const deps = unmetDependencies(tree, task)
  task.blockers = blockedBy(tree, task, cwdPeers)
  if (task.blockers.length) {
    // Only a task whose explicit dependencies are already satisfied may hold a
    // writer barrier, preventing any dependency-vs-barrier cycle.
    if (deps.length || task.role === 'acceptance' || task.paused || task.approvalId || task.replan) {
      clearScopeWait(task)
    } else if (!Number.isFinite(task.waitingSince)) {
      task.waitingSince = Date.now()
      task.waitOrder = nextWaitOrder++
    }
    return false
  }
  clearScopeWait(task)
  const files = []
  const fingerprint = await projectFingerprint(tree.cwd, task.auditLog, task.writeScopes, files)
  task.baseline = { capturedAt: Date.now(), fingerprint, files }
  task.granted = true
  task.phase = 'implementation'
  return true
}

export async function registerPlan(tree, task, args, scopes, cwdPeers = []) {
  if (task.role === 'acceptance') throw new Error('Acceptance is read-only')
  const plan = required(args.plan)
  const dependencies = list(args.dependencies ?? task.dependencies)
  validateDependencies(tree, task, dependencies)
  const pools = resourcePools(args.resourcePools ?? task.resourcePools)
  const writeScopes = scopes([ ...task.writeScopes, ...(args.writeScopes ?? []) ])
  const readFiles = scopes([ ...(task.readFiles ?? []), ...(args.readFiles ?? []) ])
  const interfaces = list(args.interfaces ?? task.interfaces)
  Object.assign(task, { plan, writeScopes, readFiles, dependencies, interfaces, resourcePools: pools, granted: false })
  clearScopeWait(task)
  task.checks = []
  record(lookup(tree, task.goalId), 'plan', { taskId: task.id, writeScopes, readFiles, dependencies, interfaces })
  delete task.replan
  const conflict = interfaceConflict(tree, task)
  if (conflict && !task.resolvedConflicts?.includes(conflict)) {
    task.replan = conflict
    requestDecision(lookup(tree, task.goalId), task, { action: 'conflict', question: conflict })
    return
  }
  if (!await grant(tree, task, cwdPeers)) task.park = 'resources'
}

export async function advanceGoals(tree, cwdPeers = []) {
  const pending = []
  for (const goal of tree.data.goals ?? []) {
    if (['verified', 'cancelled'].includes(goal.status)) continue
    const group = current(tree, goal)
    for (const approval of goal.approvals) {
      if (approval.status === 'pending' && !group.some(t => unfinished(t) && t.approvalId === approval.id)) approval.status = 'expired'
    }
    // A cancelled prerequisite can never satisfy a dependency. An unfinished
    // dependent that waits on it would otherwise stay parked in a developing
    // goal forever: cancelled tasks are intentionally excluded from the failed
    // deliverable block below so independent siblings still progress. Fail the
    // dependent instead of granting it, and let the goal reach a terminal
    // blocked state rather than falsely dispatching it.
    const cancelled = new Set(group.filter(t => t.status === 'cancelled').map(t => t.id))
    if (cancelled.size) {
      for (const t of group) {
        if (!unfinished(t)) continue
        const missing = (t.dependencies ?? []).map(id => dependency(tree, id).id).filter(id => cancelled.has(id))
        if (missing.length) {
          t.status = 'failed'
          t.error = 'Dependency cancelled: ' + missing.join(', ')
          delete t.granted
          delete t.park
          clearScopeWait(t)
        }
      }
    }
    for (const t of group) {
      if (t.approvalId || t.paused) continue
      if (t.role === 'acceptance' && ['queued','parked'].includes(t.status)) {
        delete t.park
        reserveAcceptance(tree, t, cwdPeers)
      } else if (t.status === 'parked') pending.push(t)
    }
    // A failed deliverable still blocks the goal. An intentionally cancelled
    // task is excluded from delivery instead of blocking its siblings.
    if (group.some(t => t.status === 'failed')) { stage(goal, 'blocked'); continue }
    if (group.some(unfinished)) {
      stage(goal, group.some(t => t.role === 'acceptance' && unfinished(t)) ? 'acceptance' :
        group.some(t => t.approvalId) ? 'approval' : 'developing')
      continue
    }
    const last = group.at(-1)
    if (!last) continue
    if (last.role === 'acceptance') {
      if (last.verdict === 'VERIFIED') { stage(goal, 'verified'); continue }
      const owner = group.find(t => t.id === last.report?.taskId && t.role !== 'acceptance')
      if (last.report?.verdict !== 'ISSUES' || !owner || goal.repairs >= 2) { stage(goal, 'blocked'); continue }
      goal.repairs++
      const fix = newTask(tree.data, goal, { title: '修复 ' + owner.title,
        prompt: JSON.stringify({ original: owner.prompt, defect: last.report.evidence }), criteria: owner.criteria }, 'repair')
      fix.repairOf = owner.id
      stage(goal, 'repair')
      continue
    }
    // Acceptance covers only the non-cancelled completed deliverables. With no
    // completed deliverable (every worker was cancelled) there is nothing to
    // verify, so the goal is blocked rather than opening an empty acceptance.
    const deliverables = group.filter(t => t.role !== 'acceptance' && t.status === 'completed')
    if (!deliverables.length) { stage(goal, 'blocked'); continue }
    const acceptance = newTask(tree.data, goal, { title: '整体验收 ' + goal.title,
      prompt: JSON.stringify({ original: goal.original, objective: goal.objective, revisions: goal.changes,
        deliveries: deliverables.map(t => ({ id: t.id, title: t.title,
          result: t.result, scopes: t.writeScopes, interfaces: t.interfaces, checks: t.checks })) }) }, 'acceptance')
    acceptance.readFiles = list(deliverables.flatMap(t => [...t.writeScopes, ...(t.readFiles ?? [])]))
    reserveAcceptance(tree, acceptance, cwdPeers)
    stage(goal, 'acceptance')
  }
  // Reserve newly completed work for integration before queued writers can
  // overwrite it, including when the waiting goal precedes the owner in storage.
  // Grant parked tasks in strict FIFO wait order so older scope waiters advance
  // ahead of younger ones across goals.
  pending.sort((a, b) => (precedes(a, b) ? -1 : precedes(b, a) ? 1 : 0))
  for (const t of pending) {
    if (t.plan && !t.replan && !await grant(tree, t, cwdPeers)) continue
    if (!t.plan || t.replan) t.phase = 'design'
    delete t.park
    t.status = 'queued'
  }
}

export { lookup, current, record, stage }
