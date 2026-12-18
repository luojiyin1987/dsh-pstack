// These projections are only for model input. Runtime authorization, routing,
// audit, the native tool value and verification files retain the full records.
export function preflightNotice(result, entering) {
  const { authorization, project, entryAuthorization: entry } = result
  const routes = []
  const indices = new Map()
  const catalogue = new Map(result.health?.map(row => [row.route, row]))
  function reference(row) {
    if (row.status === 'inherit') return 'inherit'
    // A provider can have different eligibility for different efforts, or
    // return a different error on a later check. Only intern identical rows.
    const info = catalogue.get(row.route)
    const item = {
      route: row.route, effort: row.effort || undefined, status: row.status,
      defaultEffort: info?.defaultEffort || undefined,
      advertisedEfforts: row.status === 'available' ? undefined : info?.efforts,
      mechanism: row.mechanism, path: row.path,
      reason: row.reason === authorization.reason ? undefined : row.reason,
      spawnVerified: row.spawnVerified, observed: row.spawnObservation ?? undefined,
    }
    const key = JSON.stringify(item)
    if (!indices.has(key)) indices.set(key, routes.push(item) - 1)
    return indices.get(key)
  }
  const bindings = rows => Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, reference(row)]))
  const view = {
    status: result.status, authorization,
    roles: bindings(result.roles),
    extraBindings: Object.keys(result.extraBindings).length ? bindings(result.extraBindings) : undefined,
    pools: Object.fromEntries(Object.entries(result.pools).map(([tier, pool]) => [tier,
      pool.status === 'empty' ? 'empty' : { status: pool.status, candidates: pool.candidates.map(reference),
        selected: pool.selected ? reference(pool.selected) : null }])),
    routes: routes.length ? routes : undefined,
    project,
    entryAuthorization: entry,
  }
  // Host allowlists can contain thousands of unrelated models. Only the
  // configured candidates can be selected through pstack bindings.
  const bound = new Set(routes.map(row => row.route))
  function scoped(policy) {
    if (!Array.isArray(policy?.routes) || policy.routes.length <= 16) return policy
    const { routes: allowed, ...rest } = policy
    return { ...rest, configuredRoutes: allowed.filter(route => bound.has(route)), totalRoutes: allowed.length }
  }
  view.authorization = scoped(authorization)
  view.entryAuthorization = scoped(entry)
  return [
    'pstack preflight. Only available/inherit. Empty pools inherit.' + (routes.length ? ' Zero-based routes. Past spawns prove no current work.' : ''),
    JSON.stringify(view),
    result.status !== 'ready' && result.message,
    entering && entry && 'Repeat entryAuthorization.message and any issues publicly.',
    'Disclose substitutes via fallbackReason. Report actualRoutes and degradation. After code run configured pstack_verify then pstack_closeout.',
  ].filter(Boolean).join('\n')
}

export function reviewNotice(args, value) {
  // Keep failures and findings inline. Elide diagnostics only when
  // the receipt points to the full evidence on disk.
  if (!value.evidence || !Array.isArray(value.diagnostics?.recentEvents)) return value
  const { recentEvents, ...diagnostics } = value.diagnostics
  const view = { ...value, diagnostics: { ...diagnostics, eventsInEvidence: recentEvents.length } }
  if (args?.scope === value.taskScope) delete view.taskScope
  if (value.verdict === 'PASS' && !value.reused && diagnostics.exitCode === 0 &&
      !diagnostics.signal && !diagnostics.spawnError && !diagnostics.categories?.length) {
    // Successful runs still point to exact timings and identities on disk.
    view.diagnostics = { eventsInEvidence: recentEvents.length, durationMs: diagnostics.durationMs,
      commandCount: diagnostics.timings?.commandCount, exitCode: 0 }
    delete view.cacheKey
  }
  return view
}

// Match the latest full notice still in model history, never a process cache.
// A changed binding, workspace, error, approval or native compaction forces a refresh.
const unchanged = 'pstack preflight unchanged.'
export function retainedNotice(session, text, entering) {
  if (entering) return text
  const messages = session.deriveMessages()
  for (let i = messages.length - 1; i >= 0; i--) {
    const { source, content } = messages[i]
    if (source?.kind === 'compact-checkpoint' || source?.kind === 'skill-invocation') break
    if (source?.kind !== 'pstack-audit' || source.archive) continue
    const previous = content?.[0]?.text
    if (previous === unchanged) continue
    return previous === text ? unchanged : text
  }
  return text
}

// Worker delivery reads hashes from rendered JSON. Only root receipts can
// collapse the per-write hash chain, keeping every route, actor and path.
export function closeoutNotice(value) {
  if (!value.coordinator || !value.writingEvidence?.length) return value
  const { writingEvidence, ...receipt } = value
  const groups = new Map()
  for (const { route, actor, path, tool, sessionId } of writingEvidence) {
    const key = JSON.stringify([route, actor, path, tool, sessionId])
    if (!groups.has(key)) groups.set(key, { route, actor, path, tool, sessionId, count: 0 })
    groups.get(key).count++
  }
  return { ...receipt, writes: [...groups.values()] }
}

// DSH injects the skill body separately from the user's own message. Reuse
// only an identical, still-visible instructions block in the active mode.
const reentry = 'Reapply the identical /pstack instructions and settings above.'
export function retainedEntry(session, incoming, aliases) {
  const history = session.deriveMessages()
  const names = new Set(['pstack', ...aliases])
  return incoming.map(message => {
    const { source, content } = message
    if (source?.kind !== 'skill-invocation' || source.form !== 'instructions' || !names.has(source.name) ||
        content?.length !== 1 || content[0].type !== 'text' || !content[0].text.includes('## Active settings')) return message
    for (let i = history.length - 1; i >= 0; i--) {
      const previous = history[i]
      if (previous.source?.kind === 'compact-checkpoint') break
      if (previous.source?.kind !== 'skill-invocation') continue
      if (previous.source.name !== source.name || previous.source.form !== 'instructions') break
      if (previous.content?.length !== 1 || previous.content[0].type !== 'text') break
      if (previous.content[0].text === reentry) continue
      if (previous.content[0].text !== content[0].text) break
      return { ...message, content: [{ type: 'text', text: reentry }] }
    }
    return message
  })
}
