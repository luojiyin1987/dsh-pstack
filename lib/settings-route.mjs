import { readFile } from 'node:fs/promises'
import { mergedClis, configuredCliIds } from './detect-models.mjs'
import { DETECTED, POOLS, ROLES, normalizeConfig } from './settings.mjs'
import { collectCatalogue, routesOf, routeEfforts, routesInUse } from './model-catalog.mjs'
import { modeState } from './mode-state.mjs'
import { checkSettingsHealth } from './settings-health.mjs'
import { readConfiguration, saveConfiguration } from './settings-persistence.mjs'
import { isAbsolute } from 'node:path'
import { checkCli, supportsIndependentReview, createCliCheckCache } from './cli-health.mjs'
import { syncHostAuthorization } from './host-authorization.mjs'
import { collectConversationUsage } from './session-usage.mjs'
import { recommendConfiguration } from './recommend-config.mjs'
import { listProjectActions, runProjectAction } from './project-actions.mjs'

const ROUTE = '/dsh-pstack'
let capabilityCache = { at: 0, data: null }
const cliChecks = createCliCheckCache()

async function capabilityRows(ctx, { fresh = false } = {}) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('no llm service in this context')
  if (!fresh && capabilityCache.data !== null && Date.now() - capabilityCache.at < 10 * 60 * 1000) {
    return { rows: capabilityCache.data, cached: true, errors: [] }
  }
  const catalogue = await collectCatalogue(ctx)
  const rows = []
  for (const entry of catalogue.providers) {
    for (const model of entry.models) {
      const route = `${entry.provider}/${model}`
      try {
        const info = await llm.resolveModelInfo(entry.provider, model)
        rows.push({
          route,
          provider: entry.provider,
          model,
          name: typeof info.name === 'string' ? info.name : model,
          contextWindow: info.context?.contextWindow ?? 0,
          maxTokens: info.defaultMaxTokens ?? 0,
          efforts: (info.reasoning?.efforts ?? []).map((effort) => effort.id),
          defaultEffort: info.reasoning?.defaultEffort ?? '',
          modalities: info.inputModalities ?? [],
        })
      } catch (error) {
        rows.push({ route, provider: entry.provider, model, error: String(error?.message ?? error) })
      }
    }
  }
  capabilityCache = { at: Date.now(), data: rows }
  return { rows, cached: false, errors: catalogue.errors }
}

export function registerConfigRoute(ctx, settings, collaboration, runtime, tasks) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') return
  const usageCache = new Map()

  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const send = (status, body) => {
      const payload = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    }

    const sub = url.pathname.startsWith(`/api${ROUTE}`) ? url.pathname.slice(4) : url.pathname
    if (sub === `${ROUTE}/cli-check`) {
      if (req.method !== 'POST') { send(405, { ok: false, reason: 'method not allowed' }); return }
      let body
      try {
        let size = 0
        const chunks = []
        for await (const chunk of req) { size += chunk.length; if (size > 8192) { send(413, { ok: false }); return }; chunks.push(chunk) }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!body || typeof body.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(body.id)
          || typeof body.path !== 'string' || !isAbsolute(body.path.trim()) || body.path.includes('\0')) throw new Error('invalid CLI')
      } catch { send(400, { ok: false, reason: '请输入 CLI 名称及可执行文件绝对路径。' }); return }
      const identity = cliChecks.identity(body.path.trim())
      const cli = await checkCli({ cliPaths: { [body.id]: body.path.trim() }, extraClis: '' }, body.id)
      cliChecks.remember(cli, identity)
      send(200, { ok: true, cli })
      return
    }
    if (sub === `${ROUTE}/health`) {
      if (req.method !== 'POST') { send(405, { ok: false, reason: 'method not allowed' }); return }
      let body
      try {
        let size = 0
        const chunks = []
        for await (const chunk of req) { size += chunk.length; if (size > 65536) { send(413, { ok: false }); return }; chunks.push(chunk) }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid settings')
        for (const key of ['models', 'pools', 'efforts', 'cliPaths']) {
          if (body[key] !== undefined && (!body[key] || typeof body[key] !== 'object' || Array.isArray(body[key]) || Object.values(body[key]).some(value => typeof value !== 'string'))) throw new Error('invalid settings')
        }
        for (const key of ['verificationCli', 'extraClis']) if (body[key] !== undefined && typeof body[key] !== 'string') throw new Error('invalid settings')
      } catch { send(400, { ok: false }); return }
      try {
        const chosen = normalizeConfig({ ...settings, ...body,
          aliases: settings.aliases.join(','), models: { ...settings.additionalModels, ...settings.models, ...body.models } })
        send(200, { ok: true, ...await checkSettingsHealth(ctx, chosen) })
      } catch { send(500, { ok: false }); }
      return
    }
    if (sub === `${ROUTE}/actions`) {
      if (req.method !== 'GET') { send(405, { ok: false, reason: 'method not allowed' }); return }
      try {
        const session = url.searchParams.get('session') ?? ''
        send(200, { ok: true, ...await listProjectActions(ctx, session) })
      } catch (error) {
        send(error?.status ?? 500, { ok: false, code: error?.code, reason: String(error?.message ?? error) })
      }
      return
    }
    if (sub === `${ROUTE}/actions/run`) {
      if (req.method !== 'POST') { send(405, { ok: false, reason: 'method not allowed' }); return }
      let body
      try {
        let size = 0
        const chunks = []
        for await (const chunk of req) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > 4096) { send(413, { ok: false, reason: 'body too large' }); return }
          chunks.push(bytes)
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || typeof body.session !== 'string' || typeof body.id !== 'string'
          || (body.confirmed !== undefined && typeof body.confirmed !== 'boolean')
          || (body.scope !== undefined && body.scope !== 'workspace' && body.scope !== 'global')) throw new Error('invalid project action')
      } catch { send(400, { ok: false, reason: 'session、id、布尔 confirmed 与可选 scope（workspace|global）需合法。' }); return }
      try {
        const result = await runProjectAction(ctx, body.session, body.id, { confirmed: body.confirmed === true, scope: body.scope })
        send(200, { ok: true, result })
      } catch (error) {
        send(error?.status ?? 500, { ok: false, code: error?.code, reason: String(error?.message ?? error) })
      }
      return
    }
    if (sub === `${ROUTE}/collaboration/select`) {
      if (req.method !== 'POST') { send(405, { ok: false, reason: 'method not allowed' }); return }
      try {
        let size = 0
        const chunks = []
        for await (const chunk of req) { size += chunk.length; if (size > 4096) { send(413, { ok: false, reason: 'selection too large' }); return }; chunks.push(chunk) }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const group = collaboration?.select(body.session, body.group, body.agent)
        if (!group) throw new Error('discussion unavailable')
        send(200, { ok: true, group })
      } catch (error) { send(409, { ok: false, reason: String(error.message) }) }
      return
    }
    if (sub === `${ROUTE}/audit`) {
      if (req.method !== 'GET') { send(405, { ok: false, reason: 'method not allowed' }); return }
      send(200, { ok: true, audit: runtime?.query(url.searchParams.get('session')) ?? null })
      return
    }
    if (sub === `${ROUTE}/collaboration`) {
      if (req.method !== 'GET') {
        send(405, { ok: false, reason: 'method not allowed' })
        return
      }
      const session = url.searchParams.get('session'), id = url.searchParams.get('group')
      const group = id?.startsWith('tasks-') ? await tasks?.panel?.(session, id.slice(6)) : collaboration?.query(session, id)
      send(group ? 200 : 404, group ? { ok: true, group } : { ok: false, reason: 'collaboration not found in this session' })
      return
    }
    if (sub === `${ROUTE}/avatar.webp` || sub === `${ROUTE}/avatar.png` || sub === `${ROUTE}/avatar-original.gif`) {
      try {
        const original = sub === `${ROUTE}/avatar-original.gif`
        const bytes = await readFile(new URL(original ? '../assets/avatar/lauren-tan-original.gif' : '../assets/avatar/potato-sister.webp', import.meta.url))
        res.writeHead(200, { 'content-type': original ? 'image/gif' : 'image/webp', 'content-length': bytes.length, 'cache-control': 'max-age=3600' })
        res.end(bytes)
      } catch {
        res.writeHead(404)
        res.end('no avatar')
      }
      return
    }

    if (sub === `${ROUTE}/goals`) {
      if (!tasks?.full) { send(503, { reason: 'Task center unavailable' }); return }
      try {
        if (req.method === 'GET') {
          send(200, await tasks.full.center(url.searchParams.get('session')))
          return
        }
        if (req.method !== 'POST' || req.headers?.['x-pstack-action'] !== 'task-center' ||
            ['cross-site','same-site'].includes(req.headers?.['sec-fetch-site'])) {
          send(403, { reason: 'Task center requests only' })
          return
        }
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          if ((size += bytes.length) > 64000) throw new Error('Request too large')
          chunks.push(bytes)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        send(200, await tasks.full.centerControl(body.session, body))
      } catch (error) { send(409, { reason: error.message }) }
      return
    }
    if (sub === `${ROUTE}/task-mode`) {
      if (req.method !== 'POST') { send(405, { ok: false, reason: 'method not allowed' }); return }
      let body
      try {
        let size = 0
        const chunks = []
        for await (const chunk of req) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > 4096) { send(413, { ok: false, reason: 'body too large' }); return }
          chunks.push(bytes)
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!body || typeof body.session !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(body.session)
          || typeof body.enabled !== 'boolean') throw new Error('invalid task mode')
      } catch { send(400, { ok: false, reason: 'session and boolean enabled are required' }); return }
      if (typeof tasks?.setEnabled !== 'function' || typeof tasks?.isEnabled !== 'function'
        || typeof tasks?.taskSwitchLock !== 'function' || tasks?.enabled !== true) {
        if (tasks?.enabled === false && typeof tasks?.taskSwitchLock === 'function') {
          try {
            const lock = await tasks.taskSwitchLock(body.session)
            if (lock?.code === 'PSTACK_COORDINATOR_UNAVAILABLE') { send(409, { ok: false, reason: lock.reason }); return }
          } catch { /* Other unavailable capabilities retain the existing 503 semantics. */ }
        }
        send(503, { ok: false, reason: tasks?.unavailableReason?.() ?? 'task service unavailable' }); return
      }
      try {
        const value = await tasks.setEnabled(body.session, body.enabled)
        if (value === null) { send(404, { ok: false, reason: 'unknown session' }); return }
        send(200, { ok: true, session: body.session, taskMode: value === true })
      } catch (error) { send(error?.code === 'PSTACK_TASK_MODE_LOCKED' ? 409 : 503, { ok: false, reason: String(error?.message ?? error) }) }
      return
    }

    if (sub === `${ROUTE}/mode`) {
      const id = url.searchParams.get('session') ?? ''
      const validId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)
      const taskWorker = validId && tasks?.isWorker?.(id) === true
      const available = !taskWorker && tasks?.enabled === true && typeof tasks?.setEnabled === 'function'
        && typeof tasks?.isEnabled === 'function' && typeof tasks?.taskSwitchLock === 'function'
      let taskMode = false, modeUnknown = !available || !validId
      try {
        if (available && validId) {
          const value = await tasks.isEnabled(id)
          if (typeof value !== 'boolean') throw new Error('Invalid task mode snapshot')
          taskMode = value
        }
      } catch { modeUnknown = true }
      let taskSwitchLocked = false, taskSwitchLockedReason = ''
      try {
        const lock = available && validId ? await tasks.taskSwitchLock(id) : null
        if (!lock || typeof lock !== 'object' || Array.isArray(lock) || typeof lock.locked !== 'boolean'
          || (lock.locked && (typeof lock.reason !== 'string' || lock.reason.trim() === ''))) throw new Error('Invalid task switch lock snapshot')
        taskSwitchLocked = lock.locked
        taskSwitchLockedReason = taskSwitchLocked ? lock.reason : ''
      } catch {
        taskSwitchLocked = true
        taskSwitchLockedReason = '执行状态暂不可确认，暂不能切换多会话任务模式'
      }
      if (modeUnknown) {
        taskSwitchLocked = true
        taskSwitchLockedReason = '执行状态暂不可确认，暂不能切换多会话任务模式'
      }
      let execution = null
      try {
        if (typeof runtime?.execution !== 'function') throw new Error('Execution service unavailable')
        const snapshot = runtime.execution(id, { forTaskSwitch: true })
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !Array.isArray(snapshot.participants)) throw new Error('Execution snapshot invalid or unavailable')
        execution = snapshot
      } catch {
        taskSwitchLocked = true
        taskSwitchLockedReason = '执行状态暂不可确认，暂不能切换多会话任务模式'
      }
      if ((execution?.participants?.length ?? 0) > 0 && !taskSwitchLocked) {
        taskSwitchLocked = true
        taskSwitchLockedReason = '任务执行中，暂不能切换多会话任务模式'
      }
      const goalStatus = taskMode && tasks?.full?.status?.(id)
      send(200, { ...modeState.query(id), ...(goalStatus ? { goalStatus } : {}), execution, taskMode, taskWorker, taskModeAvailable: available, taskSwitchLocked, taskSwitchLockedReason })
      return
    }

    if (sub === `${ROUTE}/usage`) {
      if (req.method !== 'GET') {
        send(405, { ok: false, reason: 'method not allowed' })
        return
      }
      const sessionId = url.searchParams.get('session') ?? ''
      if (sessionId === '') {
        send(400, { ok: false, reason: 'session is required' })
        return
      }
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery === undefined || typeof sessionQuery.observeSession !== 'function'
        || typeof sessionQuery.traceSession !== 'function') {
        send(503, { ok: false, reason: 'no session query service in this context' })
        return
      }
      try {
        const result = await collectConversationUsage({
          sessionQuery,
          sessionId,
          cache: usageCache,
          signal: AbortSignal.timeout(30000),
        })
        const mode = modeState.query(sessionId)?.mode ?? ''
        const pstack = mode === 'on' || (mode === '' && settings?.collaboration === 'always')
        send(200, { ...result, pstack })
      } catch (error) {
        const message = String(error?.message ?? error)
        const notFound = /SESSION_QUERY_SESSION_NOT_FOUND|session .* was not found/i.test(message)
        send(notFound ? 404 : 500, { ok: false, reason: message })
      }
      return
    }

    if (sub === `${ROUTE}/models`) {
      try {
        const result = await capabilityRows(ctx)
        send(200, result.cached
          ? { ok: true, models: result.rows, cached: true }
          : { ok: true, models: result.rows, errors: result.errors, cached: false })
      } catch (error) {
        send(503, { ok: false, reason: String(error?.message ?? error) })
      }
      return
    }

    if (sub === `${ROUTE}/recommend`) {
      if (req.method !== 'POST') {
        send(405, { ok: false, reason: 'method not allowed' })
        return
      }
      const llm = ctx.get('llm')
      if (llm === undefined || typeof llm.stream !== 'function') {
        send(503, { ok: false, reason: 'no llm service in this context' })
        return
      }
      try {
        const result = await capabilityRows(ctx, { fresh: true })
        const current = readConfiguration(ctx, settings).config
        const clis = mergedClis(current)
        const answer = await recommendConfiguration(ctx, { rows: result.rows, clis, current,
          signal: AbortSignal.timeout(115000) })
        send(200, { ok: true, ...answer })
      } catch (error) {
        send(502, { ok: false, reason: String(error?.message ?? error) })
      }
      return
    }

    if (sub === `${ROUTE}/skills`) {
      const skills = ctx.get('skills')
      if (skills === undefined || typeof skills.list !== 'function') {
        send(503, { ok: false, reason: 'no skills service in this context' })
        return
      }
      try {
        const summaries = await skills.list()
        send(200, {
          ok: true,
          total: summaries.length,
          skills: summaries.map((entry) => ({
            name: entry.name,
            provider: entry.provider,
            source: entry.source,
            path: entry.path ?? '',
            modelInvocable: entry.invocation?.modelInvocable === true,
            userInvocable: entry.invocation?.userInvocable === true,
            description: entry.description,
          })),
        })
      } catch (error) {
        send(500, { ok: false, reason: String(error?.message ?? error) })
      }
      return
    }

    if (sub === `${ROUTE}/efforts`) {
      const route = url.searchParams.get('route') ?? ''
      const cut = route.indexOf('/')
      if (cut === -1) {
        send(400, { ok: false, reason: 'route must be provider/model' })
        return
      }
      const llm = ctx.get('llm')
      if (llm === undefined) {
        send(200, { ok: true, efforts: [] })
        return
      }
      try {
        const info = await llm.resolveModelInfo(route.slice(0, cut), route.slice(cut + 1))
        send(200, { ok: true, efforts: (info.reasoning?.efforts ?? []).map((e) => e.id), default: info.reasoning?.defaultEffort ?? '' })
      } catch (error) {
        send(200, { ok: false, efforts: [], reason: String(error?.message ?? error) })
      }
      return
    }

    if (sub !== `${ROUTE}/config`) {
      res.writeHead(404)
      res.end('not found')
      return
    }

    if (req.method === 'GET') {
      const current = readConfiguration(ctx, settings)
      const catalogue = await collectCatalogue(ctx)
      const annotations = {}
      for (const route of routesInUse(settings)) {
        annotations[route] = await routeEfforts(ctx, route)
      }
      send(200, {
        ok: true,
        routes: routesOf(catalogue),
        catalogue: catalogue.providers,
        discoveryErrors: catalogue.errors,
        annotations: annotations,
        keys: DETECTED.keys,
        acp: mergedClis(current.config).map(cli => ({ ...cli, reviewSupported: supportsIndependentReview(cli.id),
          ...cliChecks.get(cli.id, cli.path) })),

        config: current.config,
        revision: current.revision,
      })
      return
    }

    if (req.method !== 'POST') {
      send(405, { ok: false, reason: 'method not allowed' })
      return
    }

    const editor = ctx.get('configEditor')
    if (editor === undefined || typeof editor.edit !== 'function') {
      send(503, { ok: false, reason: 'this profile cannot save configuration' })
      return
    }

    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      send(400, { ok: false, reason: 'body is not JSON' })
      return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { send(400, { ok: false, reason: 'body must be an object' }); return }
    if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) {
      send(428, { ok: false, reason: '请重新读取设置后保存；缺少设置版本，已阻止覆盖。' }); return
    }

    // Validate against this entry's live configuration plus this exact submission.
    // A registered CLI is not the same thing as a currently healthy executable.
    const current = readConfiguration(ctx, settings).config
    const patch = { models: { ...(body?.models ?? {}) } }
    if (body?.cliPaths !== undefined) {
      const paths = {}
      if (!body.cliPaths || typeof body.cliPaths !== 'object' || Array.isArray(body.cliPaths)) {
        send(400, { ok: false, reason: 'cliPaths must be an object' })
        return
      }
      for (const [id, value] of Object.entries(body.cliPaths)) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || typeof value !== 'string') {
          send(400, { ok: false, reason: `cliPaths.${id} must have a valid CLI id and a string path` })
          return
        }
        paths[id] = value.trim()
      }
      patch.cliPaths = paths
    }

    if (body?.extraClis !== undefined) {
      if (typeof body.extraClis !== 'string') {
        send(400, { ok: false, reason: 'extraClis must be a string of id=/path lines' })
        return
      }
      const lines = body.extraClis.split('\n').map((line) => line.trim()).filter((line) => line !== '')
      for (const line of lines) {
        const [id, ...rest] = line.split('=')
        if (!/^[a-z0-9][a-z0-9-]*$/.test((id ?? '').trim()) || rest.join('=').trim() === '') {
          send(400, { ok: false, reason: `extraClis line must be id=/absolute/path, got: ${line}` })
          return
        }
      }
      patch.extraClis = lines.join('\n')
    }

    const candidate = { ...current, ...patch, cliPaths: { ...current.cliPaths, ...patch.cliPaths } }
    const cliIds = configuredCliIds(candidate).map(id => `cli:${id}`)
    const liveCatalogue = await collectCatalogue(ctx)
    const allowed = new Set(['inherit', ...routesOf(liveCatalogue), ...cliIds])
    const models = {}
    for (const { key, shape } of ROLES) {
      const value = body?.models?.[key]
      if (value === undefined) continue
      if (typeof value !== 'string') {
        send(400, { ok: false, reason: `models.${key} must be a string` })
        return
      }
      const parts = value.split(',').map((part) => part.trim()).filter((part) => part !== '')
      if (shape === 'single' && parts.length > 1) {
        send(400, { ok: false, reason: `models.${key}: a single-route role cannot hold a comma-separated list` })
        return
      }
      for (const part of parts) {
        if (!allowed.has(part)) {
          send(400, { ok: false, reason: `models.${key}: ${part} is not one of ${[...allowed].join(', ')}` })
          return
        }
      }
      models[key] = shape === 'list' ? parts.join(',') : value
    }

    if (body.humanConfirmation !== undefined) {
      if (typeof body.humanConfirmation !== 'boolean') { send(400, { ok: false, reason: 'humanConfirmation must be boolean' }); return }
      patch.humanConfirmation = body.humanConfirmation
    }
    if (body.autoAuthorizeModels !== undefined) {
      if (typeof body.autoAuthorizeModels !== 'boolean') { send(400, { ok: false, reason: 'autoAuthorizeModels must be boolean' }); return }
      patch.autoAuthorizeModels = body.autoAuthorizeModels
    }
    if (body.runLedger !== undefined) {
      if (typeof body.runLedger !== 'boolean') { send(400, { ok: false, reason: 'runLedger must be boolean' }); return }
      patch.runLedger = body.runLedger
    }
    if (body.verificationReuse !== undefined) {
      if (!['reuse', 'off'].includes(body.verificationReuse)) { send(400, { ok: false, reason: 'verificationReuse must be reuse or off' }); return }
      patch.verificationReuse = body.verificationReuse
    }
    for (const [key, minimum, maximum] of [['verificationEvidenceCharacters', 1, 240000], ['verificationMaxCommands', 1, 100]]) {
      if (body[key] === undefined) continue
      if (!Number.isInteger(body[key]) || body[key] < minimum || body[key] > maximum) { send(400, { ok: false, reason: `${key} must be an integer from ${minimum} to ${maximum}` }); return }
      patch[key] = body[key]
    }
    if (body.verificationTimeoutSeconds !== undefined) {
      if (!Number.isInteger(body.verificationTimeoutSeconds) || body.verificationTimeoutSeconds < 30 || body.verificationTimeoutSeconds > 1800) {
        send(400, { ok: false, reason: 'verificationTimeoutSeconds must be an integer from 30 to 1800' }); return
      }
      patch.verificationTimeoutSeconds = body.verificationTimeoutSeconds
    }
    if (body.taskConcurrency !== undefined) {
      if (!Number.isInteger(body.taskConcurrency) || body.taskConcurrency < 0 || body.taskConcurrency > 8) {
        send(400, { ok: false, reason: 'taskConcurrency must be an integer from 0 to 8' })
        return
      }
      patch.taskConcurrency = body.taskConcurrency
    }
    if (body.discussionAgents !== undefined) {
      if (!Number.isInteger(body.discussionAgents) || body.discussionAgents < 1 || body.discussionAgents > 5) { send(400, { ok: false, reason: 'discussionAgents must be an integer from 1 to 5' }); return }
      patch.discussionAgents = body.discussionAgents
    }

    if (body?.pools !== undefined) {
      const pools = {}
      for (const { key } of POOLS) {
        const value = body.pools[key]
        if (value === undefined) continue
        if (typeof value !== 'string') {
          send(400, { ok: false, reason: `pools.${key} must be a comma-separated string` })
          return
        }
        const parts = value.split(',').map((part) => part.trim()).filter((part) => part !== '')
        for (const part of parts) {
          const at = part.indexOf('@')
          const route = at === -1 ? part : part.slice(0, at)
          const effort = at === -1 ? '' : part.slice(at + 1).trim()
          if (!allowed.has(route)) {
            send(400, { ok: false, reason: `pools.${key}: ${route} is not one of ${[...allowed].join(', ')}` })
            return
          }
          if (effort !== '' && route.includes('/')) {
            const info = await routeEfforts(ctx, route)
            if (info.error !== '') {
              send(400, { ok: false, reason: `pools.${key}: cannot verify ${route} - ${info.error}` })
              return
            }
            if (info.efforts.length === 0) {
              send(400, {
                ok: false,
                reason: `pools.${key}: ${route} advertises no reasoning levels, so drop the level or pick another route`,
              })
              return
            }
            if (!info.efforts.includes(effort)) {
              send(400, {
                ok: false,
                reason: `pools.${key}: ${effort} is not offered by ${route} (${info.efforts.join(', ')})`,
              })
              return
            }
          }
        }
        pools[key] = parts.join(',')
      }
      patch.pools = pools
    }

    if (body?.efforts !== undefined) {
      const efforts = {}
      for (const { key, shape } of ROLES) {
        const value = body.efforts[key]
        if (value === undefined) continue
        if (typeof value !== 'string') {
          send(400, { ok: false, reason: `efforts.${key} must be a string` })
          return
        }
        const trimmed = value.trim()
        // An effort is only meaningful against a model that advertises it. The
        // model's own adapter is the authority, so ask it rather than trusting
        // a hand-written list that drifts when a provider changes.
        if (trimmed !== '' && shape === 'single') {
          const route = models[key] ?? current.models[key]
          if (typeof route === 'string' && route.includes('/') && route !== 'inherit') {
            const info = await routeEfforts(ctx, route)
            if (info.error === '' && info.efforts.length > 0 && !info.efforts.includes(trimmed)) {
              send(400, {
                ok: false,
                reason: `efforts.${key}: ${trimmed} is not offered by ${route} (${info.efforts.join(', ')})`,
              })
              return
            }
          }
        }
        efforts[key] = trimmed
      }
      patch.efforts = efforts
    }

    if (body?.verificationCli !== undefined) {
      const value = body.verificationCli
      const known = new Set(configuredCliIds(candidate))
      if (typeof value !== 'string' || (value !== '' && !known.has(value))) {
        send(400, { ok: false, reason: `verificationCli: ${String(value)} is not a configured CLI` })
        return
      }
      patch.verificationCli = value
    }

    try {
      const result = await saveConfiguration(editor, ctx.fiber.entry, body.revision, patch)
      const authorization = await syncHostAuthorization(ctx, { ...current, ...patch,
        models: { ...current.additionalModels, ...current.models, ...patch.models }, pools: { ...current.pools, ...patch.pools } })
      send(200, { ok: true, ...result, authorization })
    } catch (error) {
      send(error.status ?? 500, { ok: false, reason: String(error?.message ?? error) })
      return
    }
  }

  const mounts = []
  for (const path of [ROUTE, `/api${ROUTE}`]) {
    try {
      mounts.push(webServer.register({ kind: 'prefix', path, auth: 'required', handler }))
    } catch (error) {
      console.error('[dsh-pstack] could not mount ' + path, error)
    }
  }
  ctx.effect(() => () => {
    for (const dispose of mounts) void dispose()
  })
}
