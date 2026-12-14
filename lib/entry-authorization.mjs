import { routeEfforts, routesInUse } from './model-catalog.mjs'
import { syncHostAuthorization } from './host-authorization.mjs'

const POLICY = 'subagent/model-selection-policy'

/** Only a committed, live entry starts a job. Preflight awaits that same job. */
export function createEntryAuthorization(ctx, settings) {
  const pending = new WeakMap(), disposed = new WeakSet()
  let stopped = false
  const controller = new AbortController()
  ctx.effect?.(() => () => { stopped = true; controller.abort() })
  // Wait for native services instead of racing their startup. This subscription
  // is owned by the plugin and never grants through a removed Session event.
  if (settings.autoAuthorizeModels !== false && typeof ctx.inject === 'function') {
    ctx.inject(['settings', 'subagentModelSelection', 'llm'], () => {
      void syncHostAuthorization(ctx, settings, { signal: controller.signal }).then(result => {
        if (result.status === 'failed') ctx.logger?.warn?.(result.message)
      })
    })
  }
  ctx.on?.('session/disposed', session => disposed.add(session))
  const existing = session => session.snapshotEvents().find(event => event.type === POLICY)
  const retained = () => ({ status: 'existing', routes: [], issues: [],
    message: '本会话沿用宿主已有的模型授权，未修改授权列表。' })
  const authorize = async session => {
    try {
      // 0.3 owns live model-selection settings and no longer registers the
      // legacy session policy event. Never append that event on this host.
      if (typeof ctx.get('subagentModelSelection')?.allowedRoutes === 'function') return syncHostAuthorization(ctx, settings, {
        agent: ctx.get('agents')?.get?.(session.id) ?? { session }, signal: controller.signal,
      })
      if (ctx.get('sessionData')) return {
        status: 'skipped', routes: [], issues: ['当前宿主未提供可读取的子模型授权设置；请检查宿主模型选择配置。'],
        message: '当前宿主不使用旧版会话授权事件，未自动写入授权；请在宿主中配置子模型权限。',
      }
      if (existing(session)) return retained()
      const candidates = routesInUse(settings)
      const skipped = [...new Set([
        ...Object.values(settings.models ?? {}), ...Object.values(settings.additionalModels ?? {}), ...Object.values(settings.pools ?? {}),
      ].flatMap(value => String(value).split(',')).map(value => value.trim()).filter(value => value.startsWith('cli:')))]
      const checked = await Promise.all(candidates.map(async route => ({ route, ...await routeEfforts(ctx, route) })))
      const routes = checked.filter(row => !row.error).map(row => row.route)
      const issues = checked.filter(row => row.error).map(row => `未授权 ${row.route}：${row.error}`)
      // Catalogue lookup yields: another entry or the host may have written first.
      if (existing(session)) return retained()
      if (stopped || disposed.has(session)) return { status: 'cancelled', routes: [], issues: [], message: '会话已释放或插件已停止，未写入模型授权。' }
      if (!routes.length) {
        const message = `没有通过目录验证的原生模型路由，未写入授权；子代理仍受宿主现有权限限制（无策略时仅限父模型）。${skipped.length ? `已跳过 CLI：${skipped.join('、')}。` : ''}`
        return { status: 'skipped', routes: [], issues: [...issues, message], message }
      }
      const allowedModels = routes.map(route => {
        const cut = route.indexOf('/')
        return { provider: route.slice(0, cut), model: route.slice(cut + 1) }
      })
      session.append(POLICY, { allowedModels })
      return { status: 'authorized', routes, issues, message: `本会话已授权子模型：${routes.join('、')}。` }
    } catch (error) {
      const message = `自动授权未完成：${error?.message ?? error}。进入 pstack 不受影响；子代理继续受宿主现有权限限制。`
      return { status: 'failed', routes: [], issues: [message], message }
    }
  }
  return {
    enter(session) {
      if (session.header?.origin === 'subagent') return Promise.resolve(null)
      const prior = pending.get(session)
      if (prior && !prior.done) return prior.promise
      const job = { done: false }
      pending.set(session, job)
      job.promise = authorize(session).finally(() => { job.done = true })
      return job.promise
    },
    async ready(session) { return pending.get(session)?.promise ?? null },
  }
}
