import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { unfinished } from './workspace-lifecycle.mjs'
import { resourceStatus } from './workspace-resources.mjs'

const clone = value => JSON.parse(JSON.stringify(value))
const BATCH_LIMIT = 32
const MAX_RETRIES = 2
export function recovery(task) {
  if (task.status !== 'failed' || task.retriedBy) return undefined
  const remaining = Math.max(0, MAX_RETRIES - (task.retryCount ?? 0))
  return { remaining, action: remaining ? 'inspect-before-retry' : 'report-blocked', taskId: task.id }
}
export function summary(task, detail = false) {
  const { id, status, sessionId, title, verdict, verificationId, error, retryOf, retriedBy, updatedAt, writeScopes, result, model, auditLog } = task
  return clone({ id, status, goalId: task.goalId, revision: task.revision, mode: task.mode, phase: task.phase, role: task.role, sessionId, title: title?.slice(0, 120), verdict, model, retryOf, retriedBy, updatedAt,
    recovery: recovery(task), resource: resourceStatus(task), error: error?.slice(0, detail ? 700 : 180), ...(detail ? { diagnostics: task.diagnostics, resourcePools: task.resourcePools, writeScopes, preemptiveFiles: task.preemptiveFiles, batchId: task.batchId, auditLog, verificationId, result: result?.slice(0, 1200) } : {}) })
}
export const snapshot = (tree, task) => task ? summary(task, true) : tree.data.tasks.map(item => summary(item))

export function allTasks(tree) {
  return tree ? [...tree.history.values(), ...tree.data.tasks] : []
}
function lookup(tree, id) {
  return tree.history.get(id) ?? tree.data.tasks.find(task => task.id === id)
}
export function find(tree, id) {
  const task = lookup(tree, id)
  if (!task) throw new Error(`Unknown task: ${id}`)
  return task
}
export function recovered(tree, task) {
  let next = task
  for (let n = 0; next?.retriedBy && n < MAX_RETRIES; n++) {
    const successor = lookup(tree, next.retriedBy)
    if (successor?.retryOf !== next.id) return false
    next = successor
    if (next?.status === 'completed' && ['VERIFIED', 'VERIFIED_WITH_DEGRADATION'].includes(next.verdict)) return true
  }
  return false
}
// Aggregate for the coordinator's active intake batch. reviewScope is prose
// for the coordinator's normal pstack_verify CR, never run here.
function batchAggregate(tree, batchId) {
  if (!batchId) return { batchId: null, status: 'none',
    counts: { total: 0, completed: 0, failed: 0, cancelled: 0, unfinished: 0 }, tasks: [], files: [], reviewScope: '' }
  const source = batchId === tree.data.activeBatchId ? tree.data.tasks : allTasks(tree)
  const tasks = source.filter(task => task.batchId === batchId)
  const counts = { total: tasks.length,
    completed: tasks.filter(task => task.status === 'completed').length,
    failed: tasks.filter(task => task.status === 'failed' && !recovered(tree, task)).length,
    cancelled: tasks.filter(task => task.status === 'cancelled').length,
    unfinished: tasks.filter(unfinished).length }
  const files = []
  for (const path of [...new Set(tasks.flatMap(task => task.preemptiveFiles ?? []))]) {
    files.push({ path, tasks: tasks.filter(task => task.preemptiveFiles?.includes(path)).map(task => ({ id: task.id, status: task.status })) })
  }
  const modules = [...new Set(tasks.flatMap(task => task.writeScopes ?? []))].join(', ')
  const preemptive = [...new Set(tasks.flatMap(task => task.preemptiveFiles ?? []))].join(', ')
  const reviewScope = [
    `Intake ${batchId}: ${tasks.length} task(s) — ${counts.completed} completed, ${counts.failed} failed, ${counts.cancelled} cancelled.`,
    ...tasks.map(task => `- ${task.id} ${task.title?.slice(0, 120)}: ${task.status}${task.verdict ? ' ' + task.verdict : ''}`),
    modules && `Modules: ${modules}.`,
    preemptive && `Preemptive files: ${preemptive}.`,
  ].filter(Boolean).join('\n')
  return { batchId, status: counts.unfinished ? 'open' : (counts.failed || counts.cancelled ? 'blocked' : 'ready'),
    counts, tasks: tasks.map(task => summary(task)), files, reviewScope }
}

export function checkCapacity(data) {
  if (data.tasks.filter(task => task.batchId === data.activeBatchId).length >= BATCH_LIMIT) {
    throw new Error('An intake batch supports at most 32 tasks. Close the batch before creating another task.')
  }
}

function archivePath(tree, batchId) {
  if (!/^batch-\d+$/.test(batchId)) throw new Error('Invalid workspace batch id')
  return join(tree.cwd, '.pstack', 'workspace-tasks', tree.session.id, batchId + '.json')
}

function remember(tree, task) {
  tree.history.set(task.id, task)
  if (task.sessionId) tree.archivedSessions.add(task.sessionId)
}

// Only archives referenced by the atomic coordinator record are committed.
// A crash between the two renames leaves the original tasks authoritative.
export async function restoreBatches(tree, persist) {
  const { data } = tree
  data.archivedBatches ??= []
  if (!Array.isArray(data.archivedBatches)) throw new Error('Invalid workspace batch index')
  const seen = new Set()
  for (const batchId of data.archivedBatches) {
    if (typeof batchId !== 'string' || seen.has(batchId) || batchId === data.activeBatchId) throw new Error('Invalid workspace batch index')
    seen.add(batchId)
    const archive = JSON.parse(await readFile(archivePath(tree, batchId), 'utf8'))
    if (archive.version !== 1 || archive.coordinatorSessionId !== tree.session.id || archive.batchId !== batchId ||
        !Array.isArray(archive.tasks) || !archive.tasks.length || archive.tasks.length > BATCH_LIMIT) throw new Error('Invalid workspace batch archive')
    for (const task of archive.tasks) {
      if (task.batchId !== batchId || unfinished(task) || tree.history.has(task.id)) throw new Error('Invalid archived task')
      remember(tree, task)
    }
  }
  // Old stores kept closed batches inline. Migrate them before publishing
  // the new index. Unbatched legacy work must still be observable and closable.
  const inline = new Map()
  const current = []
  const ids = new Set()
  for (const task of data.tasks) {
    if (ids.has(task.id)) throw new Error('Duplicate workspace task')
    ids.add(task.id)
    if (tree.history.has(task.id)) {
      // A late prompt can reopen a cancelled task for another cancel attempt.
      const original = tree.history.get(task.id)
      if (task.batchId !== original.batchId || original.status !== 'cancelled' ||
          !['cancelling', 'cancelled'].includes(task.status)) throw new Error('Duplicate workspace task')
      tree.history.delete(task.id)
    } else if (task.batchId && task.batchId !== data.activeBatchId) {
      if (seen.has(task.batchId) || unfinished(task)) throw new Error('Invalid closed workspace batch')
      if (!inline.has(task.batchId)) inline.set(task.batchId, [])
      inline.get(task.batchId).push(task)
      continue
    }
    current.push(task)
  }
  for (const id of [...seen, ...inline.keys(), data.activeBatchId]) {
    if (id === null) continue
    if (typeof id !== 'string' || !/^batch-\d+$/.test(id)) throw new Error('Invalid workspace batch id')
    data.nextBatchId = Math.max(data.nextBatchId, Number(id.slice(6)) + 1)
  }
  if (!Number.isSafeInteger(data.nextBatchId)) throw new Error('Invalid workspace batch counter')
  if (!data.activeBatchId && current.some(task => !task.batchId && !task.goalId)) data.activeBatchId = 'batch-' + data.nextBatchId++
  for (const task of current) if (!task.goalId) task.batchId ??= data.activeBatchId
  if (current.filter(task => task.batchId === data.activeBatchId).length > BATCH_LIMIT) throw new Error('Invalid workspace task store')
  for (const [batchId, tasks] of inline) {
    await writeArchive(tree, batchId, tasks, persist)
    data.archivedBatches.push(batchId)
    for (const task of tasks) remember(tree, task)
  }
  data.tasks = current
  // Archived snapshots are immutable. The successor is the durable source of
  // the reverse link when a retry starts in a later batch.
  for (const task of allTasks(tree)) {
    if (task.retryOf && tree.history.has(task.retryOf)) tree.history.get(task.retryOf).retriedBy = task.id
  }
  return inline.size > 0
}

async function writeArchive(tree, batchId, tasks, persist) {
  if (!tasks.length || tasks.length > BATCH_LIMIT || tasks.some(unfinished)) throw new Error('Invalid closed workspace batch')
  await persist({ path: archivePath(tree, batchId), data: {
    version: 1, coordinatorSessionId: tree.session.id, batchId, tasks,
  } })
}

export async function manageBatch(tree, args, { observeAll, save, persist }) {
  const { activeBatchId, archivedBatches } = tree.data
  if (args.action === 'history') {
    const offset = args.offset ?? 0
    const ids = archivedBatches.slice().reverse().slice(offset, offset + BATCH_LIMIT)
    return { batchIds: ids, nextOffset: offset + ids.length < archivedBatches.length ? offset + ids.length : null }
  }
  if (!['status', 'close'].includes(args.action)) throw new Error('Expected status, history or close')
  const batchId = args.batchId ?? activeBatchId
  if (batchId !== activeBatchId) {
    if (!archivedBatches.includes(batchId)) throw new Error(`Unknown batch: ${batchId}`)
    if (args.action === 'close') throw new Error('Only the active batch can be closed')
    return batchAggregate(tree, batchId)
  }
  if (batchId) await observeAll(tree)
  const aggregate = batchAggregate(tree, batchId)
  if (!batchId || args.action === 'status') return aggregate
  const tasks = tree.data.tasks.filter(task => task.batchId === batchId)
  const pending = tasks.filter(unfinished).map(task => task.id)
  if (pending.length) throw new Error(`Intake batch ${batchId} is still running: ${pending.join(', ')}`)
  await writeArchive(tree, batchId, tasks, persist)
  const data = { ...tree.data, activeBatchId: null, archivedBatches: [...archivedBatches, batchId],
    tasks: tree.data.tasks.filter(task => task.batchId !== batchId) }
  await save({ ...tree, data })
  tree.data = data
  for (const task of tasks) remember(tree, task)
  return aggregate
}
