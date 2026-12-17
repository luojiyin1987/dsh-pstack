import { LIVE } from './workspace-lifecycle.mjs'

// Unscoped writers take the whole directory. Use path boundaries, so a and ab can run together.
export function overlaps(a = [], b = []) {
  const paths = list => list.map(path => path.normalize('NFC').toLowerCase() + '/')
  return !a.length || !b.length || paths(a).some(x => paths(b).some(y => x.startsWith(y) || y.startsWith(x)))
}
// Two tasks may overlap only when every overlapping scope pair is the exact
// same preemptive file on both tasks. Directories, prefixes, unscoped tasks and
// shared exact files not marked preemptive by both stay serialized.
function conflicts(a, b) {
  // New workers start read-only. Their scopes are checked at registration.
  if (a.goalId || (b.goalId && !b.granted)) return false
  if (!overlaps(a.writeScopes, b.writeScopes)) return false
  const aFiles = new Set(a.preemptiveFiles ?? [])
  const bFiles = new Set(b.preemptiveFiles ?? [])
  const aScopes = a.writeScopes ?? []
  const bScopes = b.writeScopes ?? []
  if (!aScopes.length || !bScopes.length) return true
  for (const sa of aScopes) for (const sb of bScopes) {
    if (!overlaps([sa], [sb])) continue
    if (sa !== sb || !aFiles.has(sa) || !bFiles.has(sb)) return true
  }
  return false
}

// The caller owns the coordinator lock for schedule and refresh. The wakeup
// timer acquires it independently, and never holds it while waiting for a host launch.
export function createTaskScheduler({ concurrency, lifecycle, save, locked, trees, visible, signal, warn, advance }) {
  const { abortRequested, observeAll } = lifecycle
  // Reserve all eligible slots in one durable commit. No host startup call
  // is awaited by the lock holder, including on a queued replacement.
  async function schedule(tree, data = tree.data) {
    const reserved = []
    if (data.enabled && !abortRequested(tree) && visible({ session: tree.session })) {
      const live = data.tasks.filter(task => LIVE.has(task.status))
      for (const task of data.tasks) {
        if (live.length >= concurrency) break
        if (task.status !== 'queued' || live.some(peer => conflicts(peer, task))) continue
        if (task.goalId && !data.goals?.some(g => g.id === task.goalId && g.revision === task.revision && g.status !== 'cancelled')) continue
        reserved.push(task)
        live.push(task)
      }
    }
    if (!reserved.length && data === tree.data) return
    for (const task of reserved) task.status = 'starting'
    try { await save({ ...tree, data }) }
    catch (error) {
      for (const task of reserved) task.status = 'queued'
      throw error
    }
    tree.data = data
    for (const task of reserved) {
      if (abortRequested(tree)) break
      lifecycle.launch(tree, task, schedule)
    }
  }
  async function refresh(tree) {
    await observeAll(tree)
    await advance?.(tree)
    await schedule(tree)
  }
  // A worker can finish while the coordinator is doing something else.
  // Defer until the controller publishes idle. Never dispatch during a UI read.
  const wakeups = new Map()
  function wake(id, delay = 750) {
    if (signal.aborted) return
    if (wakeups.has(id)) {
      if (delay >= wakeups.get(id).delay) return
      clearTimeout(wakeups.get(id).timer)
    }
    const timer = setTimeout(async () => {
      wakeups.delete(id)
      const tree = trees.get(id)
      if (!tree || !visible({ session: tree.session })) return
      try {
        await locked(id, () => refresh(tree))
        if (tree.data.tasks.some(t => t.status === 'queued') && tree.data.tasks.some(t => LIVE.has(t.status))) wake(id)
        else if (tree.waiters?.size || tree.data.tasks.some(t => t.goalId && LIVE.has(t.status))) wake(id, 5000)
      } catch (error) { warn(String(error?.message ?? error)) }
    }, delay)
    timer.unref?.()
    wakeups.set(id, { timer, delay })
  }
  signal.addEventListener('abort', () => {
    for (const { timer } of wakeups.values()) clearTimeout(timer)
    wakeups.clear()
  }, { once: true })
  return { schedule, refresh, wake }
}
