import { createEntryAuthorization } from './entry-authorization.mjs'
import { appendModeInstruction, modeIsActive } from './mode-command.mjs'

function sessionKey(id) {
  return typeof id === 'string' && id.trim() !== ''
    ? `session-${id.trim().replace(/^session-/, '')}` : undefined
}

/** Only an exact session identity can answer which mode that conversation used. */
export function createModeState() {
  const entries = new Map()
  return {
    record(id, mode) {
      const key = sessionKey(id)
      if (key === undefined) return
      entries.set(key, { mode, at: Date.now() })
      if (entries.size > 64) {
        for (const [entryKey, value] of entries) {
          if (Date.now() - value.at > 12 * 60 * 60 * 1000) entries.delete(entryKey)
        }
      }
    },
    query(id) {
      const entry = entries.get(sessionKey(id))
      return {
        ok: true,
        mode: entry?.mode ?? '',
        at: entry?.at ?? 0,
        known: entry !== undefined,
        fallback: false,
        asked: id,
        onRecord: [...entries.keys()].slice(-3),
      }
    },
  }
}

export const modeState = createModeState()

/** Observe committed skill instructions, never skill discovery or body previews. */
export function registerModeTracking(ctx, settings = {}, state = modeState) {
  const authorization = createEntryAuthorization(ctx, settings)
  if (typeof ctx.on !== 'function') return authorization
  const names = new Set(['pstack', ...(settings.aliases ?? [])])
  const retained = new WeakMap(), closed = new WeakSet(), disposed = new WeakSet(), childOwners = new Map()
  let stopped = false
  ctx.effect?.(() => () => { stopped = true })
  const retain = (session, id, kind = 'workflow') => { if (!retained.has(session)) retained.set(session, new Map()); retained.get(session).set(id, kind) }
  const release = (session, id) => retained.get(session)?.delete(id)
  const isActive = session => !stopped && !disposed.has(session) && !closed.has(session) && modeIsActive(session, settings)
  // ToolStep captures schemas after claiming the inbox but before committing
  // instructions. Preview visibility only. Execution still requires isActive.
  const pending = new WeakMap()
  const canList = session => !stopped && !disposed.has(session) && (pending.get(session) ?? isActive(session))
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const source = message?.source
    if (source?.kind !== 'skill-invocation' || source.form !== 'instructions') return
    if (source.name === 'pstack-off' || names.has(source.name)) pending.set(agent.session, names.has(source.name))
  })
  const complete = (session, interrupted = false) => {
    const holds = [...(retained.get(session)?.values() ?? [])]
    if (settings.collaboration !== 'per-task' || session.header?.origin === 'subagent' || !isActive(session) || holds.some(kind => !interrupted || kind !== 'child')) return
    closed.add(session)
    state.record(session.id, 'off')
    try {
      appendModeInstruction(session, 'pstack-off', 'The per-task pstack workflow has ended. Handle subsequent requests normally in this agent unless the user explicitly enters /pstack again. Preserve pending work, facts and user constraints. This automatic task-scope exit does not compact history.')
    } catch (error) { ctx.logger?.warn?.(`pstack task exit could not be saved: ${error.message}`) }
  }
  const observe = (session, message, live = false) => {
    const source = message?.source
    if (source?.kind !== 'skill-invocation' || source.form !== 'instructions') return
    if (live && (source.name === 'pstack-off' || names.has(source.name))) pending.delete(session)
    if (source.name === 'pstack-off') state.record(session.id, 'off')
    else if (names.has(source.name)) {
      closed.delete(session)
      state.record(session.id, 'on')
      if (live) return authorization.enter(session)
    }
  }
  const restore = session => {
    for (const message of session.deriveMessages()) observe(session, message)
    if (settings.collaboration !== 'per-task' || session.header?.origin === 'subagent' || !isActive(session)) return
    const events = (session.snapshotEvents?.() ?? []).filter(event => !session.isOwnSeq || session.isOwnSeq(event.seq))
    const entry = events.findLastIndex(event => event.type === 'user/message' && event.data.source?.kind === 'skill-invocation' && names.has(event.data.source.name))
    const end = events.findLastIndex(event => event.type === 'turn/end')
    if (entry >= 0 && end > entry && end > events.findLastIndex(event => event.type === 'turn/start')) complete(session)
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message') return observe(session, event.data, true)
    if (event.type === 'turn/end' && session.header?.origin !== 'subagent') {
      pending.delete(session)
      // Let synchronous panel observers release interrupted rounds first. A new
      // entry committed in the meantime must not be closed by the previous turn.
      const entry = session.deriveMessages().findLast(message => message.source?.kind === 'skill-invocation' && names.has(message.source.name))
      queueMicrotask(() => {
        const latest = session.deriveMessages().findLast(message => message.source?.kind === 'skill-invocation' && names.has(message.source.name))
        if (latest === entry || (entry?.id && latest?.id === entry.id)) complete(session, event.data.reason?.kind !== 'completed')
      })
    }
  })
  ctx.on('session/created', restore)
  ctx.on('subagent/start', info => {
    let owner = ctx.get('sessions')?.get?.(info.parentSessionId)
    const visited = new Set()
    while (owner?.header?.parentSession && !visited.has(owner.id)) {
      visited.add(owner.id); owner = ctx.get('sessions')?.get?.(owner.header.parentSession)
    }
    if (!owner || !isActive(owner)) return
    const prior = childOwners.get(info.id)
    if (prior) release(prior.owner, prior.runId)
    childOwners.set(info.id, { owner, runId: info.runId })
    retain(owner, info.runId, 'child')
  })
  ctx.on('subagent/end', info => {
    const child = childOwners.get(info.id)
    if (child?.runId !== info.runId) return
    release(child.owner, child.runId); childOwners.delete(info.id)
  })
  ctx.on('session/disposed', session => {
    disposed.add(session)
    retained.delete(session)
    for (const [id, child] of childOwners) if (id === session.id || child.owner === session) {
      release(child.owner, child.runId); childOwners.delete(id)
    }
  })
  // Linked-plugin reloads can occur after sessions have already been announced.
  for (const session of ctx.get('sessions')?.list?.() ?? []) restore(session)
  return { ...authorization, isActive, canList, retain, release }
}
