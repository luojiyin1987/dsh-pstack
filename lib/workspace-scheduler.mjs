import { LIVE, TERMINAL, unfinished } from './workspace-lifecycle.mjs'

// Unscoped writers take the whole directory. Use path boundaries, so a and ab can run together.
export function overlaps(a = [], b = []) {
  const paths = list => list.map(path => path.normalize('NFC').toLowerCase() + '/')
  return !a.length || !b.length || paths(a).some(x => paths(b).some(y => x.startsWith(y) || y.startsWith(x)))
}
// Symmetric write/read conflict shared by the scheduler and blockedBy. A Full
// (goal) task is read-only until granted, and only its own write scopes count.
// A legacy task without write scopes owns the whole directory, so its effective
// scopes are the empty list (which `overlaps` treats as everything) rather than
// "no scopes", keeping the check symmetric in either argument order.
export function scopedConflict(a, b) {
  const writes = task => task.goalId ? task.writeScopes?.length > 0 : true
  const scopes = task => task.goalId ? (task.writeScopes ?? []) : (task.writeScopes?.length ? task.writeScopes : [])
  return !!(
    (writes(a) && writes(b) && overlaps(scopes(a), scopes(b))) ||
    (a.readFiles?.length && writes(b) && overlaps(a.readFiles, scopes(b))) ||
    (writes(a) && b.readFiles?.length && overlaps(scopes(a), b.readFiles))
  )
}
// A Full worker parked purely on scope contention (with all explicit
// dependencies already satisfied) raises a writer barrier so younger
// overlapping tasks cannot repeatedly cut ahead and starve it.
export function hasScopeBarrier(task) {
  return Boolean(
    task?.goalId && task.role !== 'acceptance' && unfinished(task) &&
    !task.granted && !task.paused && !task.approvalId && !task.replan && task.plan &&
    ((task.status === 'parked' && task.phase === 'resources') || task.park === 'resources') &&
    Number.isFinite(task.waitingSince) &&
    (task.writeScopes?.length > 0 || task.readFiles?.length > 0),
  )
}
// Two tasks may overlap only when every overlapping scope pair is the exact
// same preemptive file on both tasks. Directories, prefixes, unscoped tasks and
// shared exact files not marked preemptive by both stay serialized.
function conflicts(a, b) {
  // Ungranted Full tasks are read-only and cannot conflict yet.
  if ((a.goalId && !a.granted) || (b.goalId && !b.granted)) return false
  // A granted Full task serializes symmetrically by write/read scopes, so a
  // legacy retry can never overlap a live granted worker.
  if (a.goalId || b.goalId) return scopedConflict(a, b)
  // Legacy tasks keep the preemptive-file rules.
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
// Scheduling also serializes per cwd through withCwdLock so a legacy writer can
// never be reserved against an already granted overlapping Full worker in a peer
// coordinator sharing the same directory.
export function createTaskScheduler({ concurrency, lifecycle, save, locked, trees, visible, signal, warn, advance,
  withCwdLock = async (_cwd, action) => action() }) {
  const { abortRequested, observeAll } = lifecycle
  // Live tasks owned by other coordinators in the same workspace directory.
  // They compete for the same files, so scheduling must treat them as peers.
  const peers = tree => {
    const list = []
    for (const other of trees.values()) {
      if (other !== tree && other.cwd === tree.cwd) list.push(...other.data.tasks)
    }
    return list
  }
  // Reserve all eligible slots in one durable commit. No host startup call
  // is awaited by the lock holder, including on a queued replacement.
  async function schedule(tree, data = tree.data) {
    return withCwdLock(tree.cwd, async () => {
      const reserved = []
      if (data.enabled && !abortRequested(tree) && visible({ session: tree.session })) {
        const live = data.tasks.filter(task => LIVE.has(task.status))
        // Peers conflict exactly like a local live task: a granted Full worker
        // blocks overlapping legacy work, and a live legacy peer blocks it too.
        const peerList = peers(tree)
        const crossTree = peerList.filter(task => unfinished(task) && (task.goalId ? task.granted : LIVE.has(task.status)))
        const barriers = [...data.tasks, ...peerList].filter(hasScopeBarrier)
        for (const task of data.tasks) {
          if (live.length >= concurrency) break
          if (task.status !== 'queued') continue
          if (live.some(peer => conflicts(peer, task)) || crossTree.some(peer => conflicts(peer, task))) continue
          if (!task.goalId && barriers.some(waiter => scopedConflict(waiter, task))) continue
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
    })
  }
  async function refresh(tree) {
    const terminal = new Set(tree.data.tasks.filter(task => TERMINAL.has(task.status)).map(task => task.id))
    await observeAll(tree)
    await advance?.(tree)
    await schedule(tree)
    // A completed/failed/cancelled task can no longer block a peer coordinator
    // parked on the same cwd, so wake it to re-run advanceGoals/grant.
    if (tree.data.tasks.some(task => TERMINAL.has(task.status) && !terminal.has(task.id))) wakePeers(tree.cwd, tree)
  }
  // Wake every other coordinator sharing this cwd. Used after a grant is
  // released so a parked peer resumes without manual polling. `except` may be a
  // single tree (the coordinator that just transitioned) or, from the coalesced
  // save wake, a Set of every tree that saved a terminal transition in the same
  // tick. A lone saver has nothing new to observe in a peer and its own refresh
  // already advanced it, so it is skipped; with two or more savers each must
  // observe the others, so none is excluded.
  function wakePeers(cwd, except) {
    const excluded = except instanceof Set ? except : except ? new Set([except]) : new Set()
    const skipSelf = excluded.size === 1
    for (const other of trees.values()) {
      if (skipSelf && excluded.has(other)) continue
      if (other.cwd === cwd) wake(other.session.id)
    }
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
  return { schedule, refresh, wake, wakePeers }
}
