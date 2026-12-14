import { routeEfforts, routesInUse, currentSelection } from './model-catalog.mjs'

const NAMESPACE = 'subagent-model-selection-settings'
const queues = new WeakMap()
const keyOf = route => `${route.provider}/${route.model}`
const parse = route => { const cut = route.indexOf('/'); return { provider: route.slice(0, cut), model: route.slice(cut + 1) } }

/** Use the host's revision-checked settings API, never a legacy session event. */
export async function syncHostAuthorization(ctx, settings, { agent, signal } = {}) {
  const untouched = message => ({ status: 'existing', routes: [], issues: [], message })
  if (settings.autoAuthorizeModels === false) return untouched('已关闭 pstack 自动授权，沿用宿主当前的子模型设置。')
  if (typeof ctx.get('subagentModelSelection')?.allowedRoutes !== 'function') return untouched('当前宿主不提供实时子模型授权设置。')
  const forms = ctx.get('settings')
  const failed = message => ({ status: 'failed', routes: [], issues: [message], message })
  if (typeof forms?.describe !== 'function' || typeof forms?.mutate !== 'function') return failed('宿主设置写入接口不可用，未能自动开启子模型选择。')
  const run = async () => {
    try {
      signal?.throwIfAborted()
      const candidates = new Set(routesInUse(settings))
      const parent = currentSelection(agent)
      if (parent?.provider && parent?.model) candidates.add(keyOf(parent))
      const checked = await Promise.all([...candidates].map(async route => ({ route, ...await routeEfforts(ctx, route) })))
      const desired = checked.filter(row => !row.error).map(row => parse(row.route))
      const issues = checked.filter(row => row.error).map(row => `未自动授权 ${row.route}：${row.error}`)
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted()
        const descriptor = forms.describe().find(row => row.ns === NAMESPACE)
        const value = descriptor?.value
        if (!value || typeof value.enabled !== 'boolean' || !Array.isArray(value.allowedModels)
          || value.allowedModels.some(route => typeof route?.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model)) {
          return failed('无法读取宿主子模型授权表，未覆盖现有设置。')
        }
        const routes = new Map(value.allowedModels.map(route => [keyOf(route), { provider: route.provider, model: route.model }]))
        for (const route of desired) routes.set(keyOf(route), route)
        if (!routes.size) return { status: 'skipped', routes: [], issues,
          message: '尚无可授权的原生模型；进入 /pstack 后将尝试加入当前会话模型，未保存无效的空授权表。' }
        const allowedModels = [...routes.values()]
        if (value.enabled && JSON.stringify(value.allowedModels) === JSON.stringify(allowedModels)) {
          const live = ctx.get('subagentModelSelection').allowedRoutes()
          if (!Array.isArray(live) || allowedModels.some(route => !live.some(item => keyOf(item) === keyOf(route)))) return failed('宿主设置与当前子模型授权不一致，不能宣称模型已获授权。')
          return { status: 'existing', routes: [...routes.keys()], issues, message: '宿主已开启子模型选择，pstack 配置模型已在授权列表中。' }
        }
        try {
          await forms.mutate(NAMESPACE, [
            { op: 'set', path: ['allowedModels'], value: allowedModels },
            { op: 'set', path: ['enabled'], value: true },
          ], descriptor.revision)
        } catch (error) {
          if (error.code === 'SETTINGS_CONFLICT' && attempt < 2) continue
          throw error
        }
        signal?.throwIfAborted()
        const live = ctx.get('subagentModelSelection').allowedRoutes()
        if (!Array.isArray(live) || allowedModels.some(route => !live.some(item => keyOf(item) === keyOf(route)))) return failed('宿主设置已提交，但子模型授权尚未生效；不能宣称模型已获授权。')
        return { status: 'authorized', routes: live.map(keyOf), issues,
          message: `已开启宿主子模型选择，并同步 pstack 配置模型：${desired.map(keyOf).join('、') || '沿用已有授权列表'}。` }
      }
    } catch (error) { return failed(`自动开启子模型选择未完成：${error.message}`) }
  }
  const previous = queues.get(forms) ?? Promise.resolve()
  const job = previous.catch(() => {}).then(run)
  queues.set(forms, job)
  return job
}
