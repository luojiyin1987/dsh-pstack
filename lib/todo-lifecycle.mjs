/** Replay the host's last-write-wins todo projection, including its turn reset. */
function snapshot(session) {
  let todos = [], seq = -1, turn = -1
  for (const event of session.snapshotEvents?.() ?? []) {
    if (session.isOwnSeq && !session.isOwnSeq(event.seq)) continue
    if (event.type === 'turn/start') { todos = []; seq = -1; turn = event.seq }
    if (event.type === 'todo/write') { todos = event.data.todos; seq = event.seq }
  }
  return { todos, seq, turn }
}

export function readTodos(session) {
  return snapshot(session).todos.map(({ content, status }) => ({ content, status }))
}

/** The host has no paused status. Return active items to pending, never completed. */
export function settleTodos(session) {
  const before = readTodos(session)
  const paused = before.filter(item => item.status === 'in_progress').length
  const items = before.map(item => item.status === 'in_progress' ? { ...item, status: 'pending' } : item)
  if (paused) session.append('todo/write', { todos: items })
  return { items, paused, inProgress: 0, completed: items.filter(item => item.status === 'completed').length,
    pending: items.filter(item => item.status === 'pending').length,
    unfinished: items.filter(item => item.status !== 'completed').length }
}

/** Reconcile committed lifecycle boundaries, even if no audit tool was called. */
export function registerTodoLifecycle(ctx, isActive) {
  if (typeof ctx.on !== 'function') return
  let stopped = false
  ctx.effect?.(() => () => { stopped = true })
  const schedule = session => {
    const expected = snapshot(session)
    // Session observers cannot append reentrantly. A newer turn or manual todo
    // update wins over this deferred reconciliation.
    queueMicrotask(() => {
      if (stopped) return
      const current = snapshot(session)
      if (current.seq !== expected.seq || current.turn !== expected.turn) return
      try { settleTodos(session) }
      catch (error) { ctx.logger?.warn?.(`pstack todo reconciliation failed: ${error.message}`) }
    })
  }
  ctx.on('session/event', (session, event) => {
    if (session.header?.origin === 'subagent') return
    if (event.type === 'turn/end' && isActive(session)) schedule(session)
    if (event.type === 'user/message' && event.data.source?.kind === 'skill-invocation'
      && event.data.source.name === 'pstack-off' && event.data.source.form === 'instructions') schedule(session)
  })
}
