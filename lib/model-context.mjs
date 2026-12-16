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
  return [
    'pstack session preflight. Numbers index routes from 0. Only available or inherit can run. Empty pools inherit. A prior spawn does not prove current work.',
    JSON.stringify(view),
    result.status !== 'ready' && result.message,
    entering && entry && 'Repeat entryAuthorization.message and any issues publicly.',
    'Use pstack_implement for writes, pstack_subagent for research. Record fallbackReason for substitutes. Never silently inherit blocked routes. After code, run configured pstack_verify then pstack_closeout. Report actualRoutes and degradation.',
  ].filter(Boolean).join('\n')
}

export function reviewNotice(args, value) {
  // Keep findings, timings and errors inline. Only elide the ordered event
  // stream when the receipt points to the full evidence on disk.
  if (!value.evidence || !Array.isArray(value.diagnostics?.recentEvents)) return value
  const { recentEvents, ...diagnostics } = value.diagnostics
  const view = { ...value, diagnostics: { ...diagnostics, eventsInEvidence: recentEvents.length } }
  if (args?.scope === value.taskScope) delete view.taskScope
  return view
}
