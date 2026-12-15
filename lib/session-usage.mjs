/**
 * Fold token usage for a conversation tree.
 *
 * The host's tokenUsage projection covers one session log. A conversation is
 * spread across the root session and its subagent sessions, so this module
 * reads the whole subtree through sessionQuery and folds each log with the
 * same replacement rules the host projection uses.
 */

const BUCKETS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const UNKNOWN_ROUTE = { provider: 'unknown', model: '', key: 'unknown' }
const conversationLocks = new Map()

function normalizeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null
}

/** Return a usage sample in projection buckets, or null when it is not usable. */
export function bucketsFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const input = normalizeNumber(usage.inputTokens)
  const output = normalizeNumber(usage.outputTokens)
  if (input === null || output === null) return null
  const cacheRead = usage.cacheReadTokens === undefined ? 0 : normalizeNumber(usage.cacheReadTokens)
  const cacheWrite = usage.cacheWriteTokens === undefined ? 0 : normalizeNumber(usage.cacheWriteTokens)
  if (cacheRead === null || cacheWrite === null) return null
  return {
    uncachedInputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  }
}

function zeroBuckets() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function addBuckets(target, source, sign = 1) {
  for (const key of BUCKETS) target[key] += sign * source[key]
}

function bucketsEqual(left, right) {
  return BUCKETS.every((key) => left[key] === right[key])
}

function lastUsageChunk(stream) {
  if (!Array.isArray(stream)) return null
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type !== 'chunk' || record.chunk?.type !== 'usage') continue
    const sample = bucketsFromUsage(record.chunk.usage)
    if (sample !== null) return sample
  }
  return null
}

/** Match the host projection's usage sampling for assistant events. */
export function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return null
  if (event.type === 'assistant/message') {
    const direct = bucketsFromUsage(event.data?.usage)
    if (direct !== null) return direct
  }
  return lastUsageChunk(event.data?.stream)
}

function routeOf(provider, model) {
  if (typeof provider !== 'string' || provider === '') return null
  if (typeof model !== 'string' || model === '') return null
  return { provider, model, key: `${provider}/${model}` }
}

/**
 * A rolling fold for one session log.
 *
 * inherited events are read for route context, but never counted: a seeded
 * session inherits event rows from its parent and must not bill them twice.
 */
export function createUsageAccumulator({ inherited = 0 } = {}) {
  return {
    inherited: Number.isInteger(inherited) && inherited > 0 ? inherited : 0,
    last: null,
    route: null,
    byRoute: new Map(),
    byTurn: new Map(),
    catalogTurn: new Map(),
    currentTurn: null,
    label: '',
    catalog: new Map(),
  }
}

function addToRoute(accumulator, route, sample, sign = 1) {
  let target = accumulator.byRoute.get(route.key)
  if (target === undefined) {
    target = zeroBuckets()
    accumulator.byRoute.set(route.key, target)
  }
  addBuckets(target, sample, sign)
}

function addToTurnRoute(accumulator, turn, routeKey, sample, sign = 1) {
  if (typeof turn !== 'number' || !Number.isFinite(turn)) return
  let byRoute = accumulator.byTurn.get(turn)
  if (byRoute === undefined) {
    byRoute = new Map()
    accumulator.byTurn.set(turn, byRoute)
  }
  let target = byRoute.get(routeKey)
  if (target === undefined) {
    target = zeroBuckets()
    byRoute.set(routeKey, target)
  }
  addBuckets(target, sample, sign)
}

function updateRouteHints(accumulator, event) {
  let route = null
  if (event.type === 'request/header') {
    route = routeOf(event.data?.header?.config?.provider, event.data?.header?.config?.model)
  } else if (event.type === 'request/context' || event.type === 'model/selection') {
    route = routeOf(event.data?.provider, event.data?.model)
  } else if (event.type === 'assistant/message') {
    route = routeOf(event.data?.message?.source?.provider, event.data?.message?.source?.model)
  }
  if (route !== null) accumulator.route = route
}

function updateTurnHints(accumulator, event) {
  if (event.type === 'turn/start') {
    const turn = event.data?.turn
    if (typeof turn === 'number' && Number.isFinite(turn)) accumulator.currentTurn = turn
    return
  }
  if (event.type === 'turn/end') {
    accumulator.currentTurn = null
    return
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt' || event.type === 'llm/retry-started') {
    const turn = event.data?.turn
    if (typeof turn === 'number' && Number.isFinite(turn)) accumulator.currentTurn = turn
  }
}

/** Apply one event to the accumulator. Events must be in seq order. */
export function applyUsageEvent(accumulator, event) {
  if (!event || typeof event !== 'object') return accumulator
  updateRouteHints(accumulator, event)
  updateTurnHints(accumulator, event)
  const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : 0
  if (seq < accumulator.inherited) return accumulator

  if (event.type === 'subagent/descriptor') {
    if (typeof event.data?.label === 'string') accumulator.label = event.data.label
    return accumulator
  }
  if (event.type === 'subagent/catalog') {
    const childId = event.data?.childId
    const label = event.data?.label
    if (typeof childId === 'string' && childId !== '') {
      if (typeof label === 'string') accumulator.catalog.set(childId, label)
      if (accumulator.currentTurn !== null && !accumulator.catalogTurn.has(childId)) {
        accumulator.catalogTurn.set(childId, accumulator.currentTurn)
      }
    }
    return accumulator
  }
  if (event.type === 'llm/retry-started') {
    if (accumulator.last !== null
      && accumulator.last.turn === event.data?.turn
      && accumulator.last.step === event.data?.step) {
      accumulator.last = null
    }
    return accumulator
  }

  const sample = usageOfEvent(event)
  if (sample === null) return accumulator
  const route = accumulator.route ?? UNKNOWN_ROUTE
  const turn = event.data?.turn
  const step = event.data?.step
  const previous = accumulator.last

  if (previous !== null && previous.turn === turn && previous.step === step) {
    if (previous.routeKey === route.key && bucketsEqual(previous.buckets, sample)) return accumulator
    addToRoute(accumulator, { key: previous.routeKey }, previous.buckets, -1)
    addToRoute(accumulator, route, sample)
    addToTurnRoute(accumulator, previous.turn, previous.routeKey, previous.buckets, -1)
    addToTurnRoute(accumulator, turn, route.key, sample, 1)
    accumulator.last = { turn, step, buckets: sample, routeKey: route.key }
    return accumulator
  }

  addToRoute(accumulator, route, sample)
  addToTurnRoute(accumulator, turn, route.key, sample, 1)
  accumulator.last = { turn, step, buckets: sample, routeKey: route.key }
  return accumulator
}

export function foldSessionUsage(events, inheritedEventCount = 0) {
  const accumulator = createUsageAccumulator({ inherited: inheritedEventCount })
  for (const event of events ?? []) applyUsageEvent(accumulator, event)
  return accumulator
}

function cleanBuckets(buckets) {
  return {
    uncachedInputTokens: Math.max(0, buckets.uncachedInputTokens),
    outputTokens: Math.max(0, buckets.outputTokens),
    cacheReadTokens: Math.max(0, buckets.cacheReadTokens),
    cacheWriteTokens: Math.max(0, buckets.cacheWriteTokens),
  }
}

function cacheHitPercent(cacheReadTokens, billedInputTokens) {
  if (billedInputTokens <= 0) return null
  if (cacheReadTokens >= billedInputTokens) return 100
  const percent = (cacheReadTokens / billedInputTokens) * 100
  return Math.min(99.9, Math.round(percent * 10) / 10)
}

/** Convert raw buckets to API totals (billed input, total, cache hit). */
export function totalsOfBuckets(rawBuckets) {
  const buckets = cleanBuckets(rawBuckets)
  const billedInputTokens = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens
  return {
    ...buckets,
    billedInputTokens,
    totalTokens: billedInputTokens + buckets.outputTokens,
    cacheHitPercent: cacheHitPercent(buckets.cacheReadTokens, billedInputTokens),
  }
}

function routeInfo(key) {
  if (key === UNKNOWN_ROUTE.key) return { provider: 'unknown', model: '', route: key }
  const slash = key.indexOf('/')
  return { provider: key.slice(0, slash), model: key.slice(slash + 1), route: key }
}

function routeList(byRoute) {
  const rows = []
  for (const [key, buckets] of byRoute) {
    const totals = totalsOfBuckets(buckets)
    if (totals.totalTokens <= 0) continue
    rows.push({ ...routeInfo(key), ...totals })
  }
  rows.sort((left, right) => right.totalTokens - left.totalTokens || left.route.localeCompare(right.route))
  return rows
}

function sumRoutes(byRoute) {
  const total = zeroBuckets()
  for (const buckets of byRoute.values()) addBuckets(total, buckets, 1)
  return total
}

function summarizeAccumulator(accumulator) {
  const totals = totalsOfBuckets(sumRoutes(accumulator.byRoute))
  return { ...totals, routes: routeList(accumulator.byRoute) }
}

function resolveSessionTurn(session, rootId, rawById, rootAccumulator) {
  let current = session
  const seen = new Set()
  while (current) {
    const id = current.header.id
    if (id === rootId || seen.has(id)) return null
    seen.add(id)
    const parentId = current.header.parentSession
    if (parentId === rootId) return rootAccumulator?.catalogTurn?.get(id) ?? null
    if (typeof parentId !== 'string' || parentId === '') return null
    current = rawById.get(parentId)?.session ?? null
  }
  return null
}

function collectNodes(trace, rootId) {
  const nodes = []
  const issues = []
  const target = trace?.target ?? null
  if (target?.header) nodes.push(target)
  if (trace?.complete === false) {
    issues.push({
      kind: 'incomplete-lineage',
      message: trace.unresolvedParentId
        ? `unresolved parent session ${trace.unresolvedParentId}`
        : 'session lineage is incomplete',
    })
  }
  const visit = (list) => {
    for (const node of list ?? []) {
      const session = node?.session
      if (!session?.header) continue
      // parentSession is shared with side/rewind sessions. Only subagent
      // children belong to this conversation tree.
      if (session.header.origin !== 'subagent') continue
      nodes.push(session)
      visit(node.descendants)
    }
  }
  visit(trace?.descendants)
  if (nodes.length === 0) issues.push({ kind: 'session-not-found', message: `session ${rootId} was not found` })
  return { nodes, issues }
}

function disposeObservation(observation) {
  if (!observation) return
  if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
  else if (typeof observation.dispose === 'function') observation.dispose()
}

function readTitleFromSnapshot(snapshot) {
  if (typeof snapshot?.title === 'string') return snapshot.title
  if (typeof snapshot?.title?.title === 'string') return snapshot.title.title
  if (typeof snapshot?.value?.title?.title === 'string') return snapshot.value.title.title
  return ''
}

async function readTree({ sessionQuery, sessionId, signal, cache }) {
  const trace = await sessionQuery.traceSession(sessionId, signal)
  const rootId = trace?.target?.header?.id ?? sessionId
  const { nodes, issues } = collectNodes(trace, rootId)
  if (nodes.length === 0) {
    const error = new Error(`session ${sessionId} was not found`)
    error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
    throw error
  }

  let title = ''
  if (typeof sessionQuery.readTitleSnapshot === 'function') {
    try {
      title = readTitleFromSnapshot(await sessionQuery.readTitleSnapshot(rootId, signal))
    } catch {
      title = ''
    }
  }

  const catalogs = new Map()
  const rawSessions = []
  for (const session of nodes) {
    const id = session.header.id
    const isRoot = id === rootId
    let observation
    try {
      observation = await sessionQuery.observeSession(id, { projectionMode: 'none', signal })
      const data = observation?.data
      if (!data || typeof data.readEvents !== 'function') throw new Error('session data is unavailable')
      const inherited = Number.isInteger(observation.inheritedEventCount)
        ? observation.inheritedEventCount
        : (Number.isInteger(data.inheritedEventCount) ? data.inheritedEventCount : 0)
      const seq = Number.isInteger(data.seq) ? data.seq : 0
      let entry = cache.get(id)
      if (!entry || entry.inherited !== inherited || entry.nextSeq > seq) {
        entry = { inherited, nextSeq: 0, accumulator: createUsageAccumulator({ inherited }) }
        cache.set(id, entry)
      }
      if (seq > entry.nextSeq) {
        const start = entry.nextSeq
        const events = await data.readEvents(start, seq)
        let progressed = start
        for (const event of events ?? []) {
          applyUsageEvent(entry.accumulator, event)
          const eventSeq = Number(event?.seq)
          if (Number.isFinite(eventSeq) && eventSeq + 1 > progressed) progressed = eventSeq + 1
          else if (!Number.isFinite(eventSeq)) progressed += 1
        }
        if (progressed < seq) progressed = seq
        entry.nextSeq = Math.max(start, Math.min(seq, progressed))
      }
      for (const [childId, label] of entry.accumulator.catalog) catalogs.set(childId, label)
      rawSessions.push({ session, accumulator: entry.accumulator, isRoot })
    } catch (error) {
      if (isRoot) throw error
      issues.push({
        kind: 'session-read-failed',
        sessionId: id,
        message: String(error?.message ?? error),
      })
    } finally {
      disposeObservation(observation)
    }
  }

  const globalRoutes = new Map()
  const sessions = []
  const rawById = new Map(rawSessions.map(entry => [entry.session.header.id, entry]))
  const rootAccumulator = rawSessions.find(entry => entry.isRoot)?.accumulator ?? null
  const sessionTurns = new Map()
  const turnState = new Map()
  const ensureTurn = (turn) => {
    let entry = turnState.get(turn)
    if (entry === undefined) {
      entry = { byRoute: new Map(), sessionIds: [] }
      turnState.set(turn, entry)
    }
    return entry
  }
  if (rootAccumulator) {
    for (const [turn, byRoute] of rootAccumulator.byTurn) {
      const entry = ensureTurn(turn)
      for (const [key, buckets] of byRoute) {
        let combined = entry.byRoute.get(key)
        if (combined === undefined) {
          combined = zeroBuckets()
          entry.byRoute.set(key, combined)
        }
        addBuckets(combined, buckets, 1)
      }
    }
  }
  let totalBuckets = zeroBuckets()
  for (const { session, accumulator, isRoot } of rawSessions) {
    const summary = summarizeAccumulator(accumulator)
    for (const [key, buckets] of accumulator.byRoute) {
      let combined = globalRoutes.get(key)
      if (combined === undefined) {
        combined = zeroBuckets()
        globalRoutes.set(key, combined)
      }
      addBuckets(combined, buckets, 1)
    }
    addBuckets(totalBuckets, sumRoutes(accumulator.byRoute), 1)
    const header = session.header
    const label = accumulator.label
      || catalogs.get(header.id)
      || (isRoot ? (title || '当前对话') : header.id.slice(0, 8))
    const turn = isRoot ? null : resolveSessionTurn(session, rootId, rawById, rootAccumulator)
    sessionTurns.set(header.id, turn)
    if (!isRoot && turn !== null) {
      const turnEntry = ensureTurn(turn)
      for (const [key, buckets] of accumulator.byRoute) {
        let combined = turnEntry.byRoute.get(key)
        if (combined === undefined) {
          combined = zeroBuckets()
          turnEntry.byRoute.set(key, combined)
        }
        addBuckets(combined, buckets, 1)
      }
      if (summary.totalTokens > 0) turnEntry.sessionIds.push(header.id)
    }
    sessions.push({
      id: header.id,
      parentSession: header.parentSession ?? null,
      origin: header.origin ?? null,
      delegationDepth: header.delegationDepth ?? 0,
      createdAt: header.createdAt ?? null,
      isRoot,
      turn,
      label,
      ...summary,
    })
  }

  const turns = []
  for (const [turn, entry] of turnState) {
    const totals = totalsOfBuckets(sumRoutes(entry.byRoute))
    if (totals.totalTokens <= 0) continue
    turns.push({ turn, ...totals, routes: routeList(entry.byRoute), sessionIds: entry.sessionIds })
  }
  turns.sort((left, right) => Number(left.turn) - Number(right.turn))

  const totals = totalsOfBuckets(totalBuckets)
  return {
    ok: true,
    sessionId: rootId,
    generatedAt: Date.now(),
    totals,
    routes: routeList(globalRoutes),
    sessions,
    turns,
    sessionCount: sessions.length,
    subagentCount: sessions.filter((entry) => !entry.isRoot).length,
    complete: trace?.complete !== false && issues.length === 0,
    issues,
  }
}

/**
 * Collect token usage for a conversation tree. Per-root calls are serialized
 * so two concurrent polls cannot apply the same new events twice to the cache.
 */
export async function collectConversationUsage({
  sessionQuery,
  sessionId,
  signal,
  cache = new Map(),
} = {}) {
  if (sessionQuery === undefined || sessionQuery === null
    || typeof sessionQuery.traceSession !== 'function'
    || typeof sessionQuery.observeSession !== 'function') {
    throw new Error('session query service unavailable')
  }
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session id required')
  const previous = conversationLocks.get(sessionId) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => readTree({ sessionQuery, sessionId, signal, cache }))
  conversationLocks.set(sessionId, run)
  try {
    return await run
  } finally {
    if (conversationLocks.get(sessionId) === run) conversationLocks.delete(sessionId)
  }
}
