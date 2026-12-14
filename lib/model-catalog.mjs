export const currentSelection = (agent, selection) => selection ?? agent?.model?.current?.() ?? agent?.session.requestHeader?.()?.config ?? agent?.options

export function sessionAuthorization(agent, selection, ctx) {
  if (!agent?.session) return { known: false, routes: [], reason: 'skill discovery has no calling session' }
  const native = ctx?.get('subagentModelSelection')
  if (typeof native?.allowedRoutes === 'function') {
    try {
      const routes = native.allowedRoutes()
      if (routes !== undefined) {
        if (!Array.isArray(routes) || routes.some(route => typeof route?.provider !== 'string' || !route.provider || typeof route?.model !== 'string' || !route.model)) return { known: false, routes: [], reason: 'unreadable current host model-selection policy' }
        return { known: true, routes: routes.map(route => `${route.provider}/${route.model}`), reason: 'current host model-selection settings' }
      }
      const parent = currentSelection(agent, selection)
      return parent?.provider && parent?.model ? { known: true, routes: [`${parent.provider}/${parent.model}`], reason: 'host explicit selection disabled; parent route only' }
        : { known: false, routes: [], reason: 'host explicit selection disabled and parent route unavailable' }
    } catch { return { known: false, routes: [], reason: 'current host model-selection settings unavailable' } }
  }
  const policy = agent.session.snapshotEvents?.().find(event => event.type === 'subagent/model-selection-policy')
  if (policy) {
    const routes = policy.data?.allowedModels
    if (!Array.isArray(routes) || !routes.length || routes.some(route => typeof route.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model)) {
      return { known: false, routes: [], reason: 'unreadable host model-selection policy' }
    }
    return { known: true, routes: routes.map(route => `${route.provider}/${route.model}`), reason: 'recorded session allowlist' }
  }
  const parent = currentSelection(agent, selection)
  return parent?.provider && parent?.model
    ? { known: true, routes: [`${parent.provider}/${parent.model}`], reason: 'no recorded policy; only the current parent route is authorized' }
    : { known: false, routes: [], reason: 'parent route unavailable' }
}

export async function routeHealth(ctx, settings, agent, selection) {
  const authorization = sessionAuthorization(agent, selection, ctx)
  const rows = []
  for (const route of routesInUse(settings)) {
    if (!route.includes('/')) continue
    const info = await routeEfforts(ctx, route)
    rows.push({
      route,
      served: info.error === '',
      efforts: info.efforts,
      defaultEffort: info.defaultEffort ?? '',
      error: info.error,
      authorized: authorization.known ? authorization.routes.includes(route) : null,
      status: info.error ? 'unavailable' : !authorization.known ? 'unknown' : authorization.routes.includes(route) ? 'available' : 'blocked',
      reason: info.error || authorization.reason,
    })
  }
  return rows
}

export async function collectCatalogue(ctx) {
  const llm = ctx.get('llm')
  const providers = []
  const errors = []
  if (llm === undefined) {
    return { providers: [], errors: [{ provider: '*', message: 'this profile exposes no llm service' }] }
  }
  let declared
  try {
    declared = llm.listProviders()
  } catch (error) {
    return { providers: [], errors: [{ provider: '*', message: String(error?.message ?? error) }] }
  }
  for (const entry of declared) {
    const provider = typeof entry === 'string' ? entry : entry.id
    try {
      const models = await llm.listModels(provider)
      providers.push({
        provider,
        models: models.map((model) => (typeof model === 'string' ? model : model.id)),
      })
    } catch (error) {
      errors.push({ provider, message: String(error?.message ?? error) })
    }
  }
  return { providers, errors }
}

/** Flatten a catalogue into `provider/model` routes. */
export function routesOf(catalogue) {
  const routes = []
  for (const entry of catalogue.providers) {
    for (const model of entry.models) routes.push(`${entry.provider}/${model}`)
  }
  return routes
}

/**
 * What one model advertises for reasoning effort, or why it could not say.
 * @param ctx - Cordis context.
 * @param route - `provider/model`.
 */
export async function routeEfforts(ctx, route) {
  const llm = ctx.get('llm')
  const cut = route.indexOf('/')
  if (llm === undefined || cut === -1) return { efforts: [], defaultEffort: '', error: 'no llm service' }
  try {
    const info = await llm.resolveModelInfo(route.slice(0, cut), route.slice(cut + 1))
    if (!info) return { efforts: [], defaultEffort: '', error: 'model is not reported by the catalogue' }
    return {
      efforts: (info.reasoning?.efforts ?? []).map((effort) => effort.id),
      defaultEffort: info.reasoning?.defaultEffort ?? '',
      error: '',
    }
  } catch (error) {
    return { efforts: [], defaultEffort: '', error: String(error?.message ?? error) }
  }
}

/** Routes the current settings actually name, so effort lookups stay bounded. */
export function routesInUse(settings) {
  const found = new Set()
  for (const value of [...Object.values(settings.models ?? {}), ...Object.values(settings.additionalModels ?? {}), ...Object.values(settings.pools ?? {})]) {
    if (typeof value !== 'string') continue
    for (const part of value.split(',')) {
      const route = part.trim().split('@')[0]
      if (!route.startsWith('cli:') && /^[^/\s]+\/\S+$/.test(route)) found.add(route)
    }
  }
  return [...found]
}
