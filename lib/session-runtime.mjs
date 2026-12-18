import { createRunLedger } from './run-ledger.mjs'
import { registerHistory } from './history.mjs'
import { preflightNotice, reviewNotice, closeoutNotice, retainedNotice, retainedEntry } from './model-context.mjs'
import { registerPublicTool, withDelegate } from './tool-surface.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { modeIsActive } from './mode-command.mjs'
import { routeHealth, sessionAuthorization, currentSelection } from './model-catalog.mjs'
import { resolveCli } from './detect-models.mjs'
import { projectChecks, projectFingerprint, projectFingerprintSync, checkDecisionLog } from './project-checks.mjs'
import { verifyProject, awaitShared } from './verification.mjs'
import { configRevision } from './settings-persistence.mjs'
import { readonlyDenial } from './research-policy.mjs'
import { isDelegationInputError, delegationErrorMessage } from './delegation-errors.mjs'
import { createFileAttribution } from './file-attribution.mjs'
import { registerTodoLifecycle, settleTodos } from './todo-lifecycle.mjs'

const EVENT = 'pstack/audit'
const notice = text => ({ id: randomUUID(), role: 'user', source: { kind: 'pstack-audit', form: 'notice', summary: 'pstack 会话编排与验证检查' }, content: [{ type: 'text', text }] })
const plain = value => JSON.parse(JSON.stringify(value))
const workspaceOf = (ctx, session) => ctx.get('workingDirectory')?.get?.(session) ?? session.header?.cwd ?? process.cwd()
const explicitSelection = args => ['provider', 'model', 'reasoning_effort'].some(key => args[key] !== undefined)
const selectionUsageError = args => explicitSelection(args) && (
  !['provider', 'model'].every(key => typeof args[key] === 'string' && args[key].trim()) ||
  (args.reasoning_effort !== undefined && (typeof args.reasoning_effort !== 'string' || !args.reasoning_effort.trim()))
) ? 'pstack: 原生 subagent 要求同时提供非空 provider 和 model；reasoning_effort 也不能单独提供或为空。请用 pstack_implement 或 pstack_subagent 自动解析绑定。' : ''
const fileWriter = name => /^(write|edit|apply_patch|write_file|edit_file)$/.test(name)
const shellWriter = name => /^(bash|shell)$/.test(name)
const codingRoles = new Set(['feature-refactoring', 'bug-fix', 'perf-issue', 'hillclimb'])

export async function preflightSession(ctx, settings, agent, selection, signal = new AbortController().signal, observedSpawns = {}) {
  const health = await routeHealth(ctx, settings, agent, selection)
  const authorization = sessionAuthorization(agent, selection, ctx)
  const tools = ctx.get('tools'), llm = ctx.get('llm')
  const native = withDelegate(agent, () => tools?.get?.('pstack_delegate', agent)) ?? tools?.get?.('subagent', agent)
  const parent = currentSelection(agent, selection)
  const parentRoute = `${parent?.provider}/${parent?.model}`
  const resolveRoute = async (value, effort = '') => {
    if (value === '' || value === 'inherit') return { route: 'inherit', status: 'inherit', invocation: {}, reason: 'deliberately follows the parent model' }
    if (value.startsWith('cli:')) {
      const cli = resolveCli(settings, value.slice(4))
      return { route: value, status: cli.available ? 'available' : 'blocked', mechanism: 'cli', path: cli.path,
        reason: cli.available ? 'executable CLI, not a native subagent LLM route' : 'CLI is not executable' }
    }
    const [route, inlineEffort] = value.split('@')
    const row = health.find(item => item.route === route)
    const selectedEffort = inlineEffort || effort
    const status = row?.status ?? 'unknown'
    const result = { route, effort: selectedEffort, status: status === 'available' && selectedEffort && !row.efforts.includes(selectedEffort) ? 'blocked' : status,
      reason: status === 'available' && selectedEffort && !row.efforts.includes(selectedEffort) ? 'reasoning effort is not advertised by this route' : row?.reason ?? 'route is not in the current catalogue',
      spawnVerified: !!observedSpawns[route],
      spawnObservation: observedSpawns[route] ?? null,
      spawnMessage: observedSpawns[route] ? '本会话已观测到该路由的子代理输出；不代表当前任务已完成。' : '本会话尚未观测到该路由的派工输出。' }
    if (result.status !== 'available') return result
    if (typeof tools?.get !== 'function' || typeof llm?.resolveCallConfig !== 'function') return { ...result, status: 'unknown', reason: 'native tool or call-configuration preflight unavailable' }
    if (!native) return { ...result, status: 'blocked', reason: 'subagent tool is not available in this agent scope' }
    const explicit = !!native.parameters?.properties?.provider && !!native.parameters?.properties?.model
    if ((!explicit && route !== parentRoute) || (selectedEffort && !native.parameters?.properties?.reasoning_effort)) {
      return { ...result, status: 'blocked', reason: 'subagent backend does not expose the requested model/effort selection' }
    }
    const split = route.indexOf('/')
    const provider = route.slice(0, split), model = route.slice(split + 1)
    try {
      await llm.resolveCallConfig({ provider, model, ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}) }, signal)
      return { ...result, mechanism: explicit ? 'native-explicit' : 'native-inherit-only', invocation: explicit
        ? { provider, model, ...(selectedEffort ? { reasoning_effort: selectedEffort } : {}) } : {} }
    } catch (error) { return { ...result, status: 'blocked', reason: `native route preflight rejected: ${error.message}` } }
  }
  const roles = Object.fromEntries(await Promise.all(Object.entries(settings.models).map(async ([key, route]) => [key, await resolveRoute(route, settings.efforts[key])])))
  const extraBindings = Object.fromEntries(await Promise.all(Object.entries(settings.additionalModels ?? {}).map(async ([key, route]) => [key, await resolveRoute(route)])))
  const pools = Object.fromEntries(await Promise.all(Object.entries(settings.pools).map(async ([key, value]) => {
    const candidates = await Promise.all(value.split(',').map(part => part.trim()).filter(Boolean).map(part => resolveRoute(part)))
    const selected = candidates.find(row => row.status === 'available' || row.status === 'inherit')
    return [key, { status: candidates.length === 0 ? 'empty' : selected ? 'available' : 'blocked', candidates,
      eligible: candidates.filter(row => row.status === 'available' || row.status === 'inherit'), selected: selected ?? null }]
  })))
  const blocked = Object.entries(roles).filter(([, row]) => !['available', 'inherit'].includes(row.status)).map(([key, row]) => `${key} → ${row.route}: ${row.status}`)
  const project = await projectChecks(workspaceOf(ctx, agent.session), settings.decisionLog)
  return { status: blocked.length ? 'degraded' : 'ready', authorization, roles, extraBindings, pools, health, project,
    message: blocked.length ? `本会话模型编排受限：${blocked.join('；')}。这些配置模型尚未参与，不能静默改由父模型冒充。请检查自动授权结果、宿主授权、模型目录与原生工具支持，或明确记录替代方案；实际权限仍以宿主当前设置为准。` : '会话路由预检通过；实际参与模型仍以运行事件为准。' }
}

/** Preflight waits for entry consent, then reads the host's effective policy. */
export function registerSessionRuntime(ctx, settings, entryAuthorization) {
  const sessions = ctx.get('sessions'), tools = ctx.get('tools')
  const enabled = typeof ctx.on === 'function' && typeof tools?.register === 'function' && typeof sessions?.get === 'function'
  const cwdOf = agent => workspaceOf(ctx, agent.session)
  let workspaceTasks
  const policy = session => {
    const job = workspaceTasks?.assignment(session)
    return job ? { ...settings, decisionLog: job.auditLog, modulePaths: job.writeScopes } : settings
  }
  const fingerprintOf = (session, sync = false) => {
    const config = policy(session)
    return (sync ? projectFingerprintSync : projectFingerprint)(workspaceOf(ctx, session), config.decisionLog, config.modulePaths)
  }
  const ledger = createRunLedger({ runLedger: settings.runLedger !== false })
  const states = new Map()
  const observedSpawns = new Map()
  const preflights = new WeakMap()
  const mutators = new Map(), childWindows = new Map(), fileTrackers = new WeakMap()
  const shutdown = new AbortController(), reviews = new Set()
  const active = agent => workspaceTasks?.assignment(agent.session)?.mode === 'lite' ? false : entryAuthorization?.isActive ? entryAuthorization.isActive(agent.session) : modeIsActive(agent.session, settings)
  const canList = session => workspaceTasks?.assignment(session)?.mode === 'lite' ? false : entryAuthorization?.canList?.(session) ?? active({ session })
  // Full coordinators cannot use Standard tools. Keep canList independent:
  // workspaceTasks.visible uses it to resolve the pending /pstack entry.
  const standard = agent => canList(agent.session) && !workspaceTasks?.visible?.(agent, true)
  if (enabled) registerTodoLifecycle(ctx, session => active({ session }))
  const stateOf = session => {
    // The header remains fixed when DSH enters another worktree. Evidence,
    // attribution trackers and cached preflight must all follow the same root.
    const cwd = workspaceOf(ctx, session)
    if (states.get(session.id)?.cwd !== cwd) states.set(session.id, { cwd, taskId: randomUUID(), issues: [], actualRoutes: {}, verification: null, preflight: null,
      prepared: null, codingBinding: null, fallbackReason: '', closeout: null, startFingerprint: null, codeChanged: false, childRuns: {}, messageRoutes: {}, requestRoutes: {}, writingRoutes: {}, writingEvidence: [], attributionGaps: [] })
    return states.get(session.id)
  }
  const fold = (session, event) => {
    if (event.type !== EVENT) return
    if (event.data.kind === 'task') {
      states.delete(session.id)
      Object.assign(stateOf(session), { taskId: event.data.taskId, startFingerprint: event.data.fingerprint })
      return
    }
    const state = stateOf(session), data = event.data
    if (data.taskId !== state.taskId) return
    if (data.kind === 'preflight') state.preflight = data.value
    if (data.kind === 'issue') {
      if (!state.issues.some(item => item.id === data.value.id)) state.issues.push(data.value)
      state.issues = state.issues.slice(-64)
    }
    if (data.kind === 'usage') state.actualRoutes[data.route] = (state.actualRoutes[data.route] ?? 0) + 1
    if (data.kind === 'child') state.childRuns[data.id] = data.runId
    if (data.kind === 'verification') state.verification = data.value
    if (data.kind === 'closeout') state.closeout = data.value
    if (data.kind === 'fallback') state.fallbackReason = data.reason
    if (data.kind === 'prepared') state.prepared = data.value
  }
  // Memory only, for the same reason as the panel: an unmarked custom event type
  // makes the session log unreadable to this harness.
  const record = (session, kind, data) => {
    fold(session, { type: EVENT, data: { kind, taskId: stateOf(session).taskId, ...data } })
    if (kind === 'verification' || kind === 'closeout') ledger.outcome(session, kind, data.value)
  }
  const issue = (session, kind, message, route = '', details = {}) => {
    const state = stateOf(session)
    const prior = state.issues.find(item => item.kind === kind && item.route === route && item.message === message && item.actor === details.actor && item.code === details.code && item.tool === details.tool)
    if (!prior) record(session, 'issue', { value: { id: randomUUID(), kind, message, route, ...details } })
  }
  const windowsOf = owner => [...childWindows.values()].filter(window => window.owner.id === owner.id)
  const filesOf = (owner, state) => {
    if (!fileTrackers.has(state)) fileTrackers.set(state, createFileAttribution(cwdOf({ session: owner }), settings.decisionLog,
      actor => state.messageRoutes[actor], proof => {
        if (states.get(owner.id) !== state) return
        state.codeChanged = true
        state.writingRoutes[proof.route] = (state.writingRoutes[proof.route] ?? 0) + 1
        state.writingEvidence.push(proof); state.writingEvidence = state.writingEvidence.slice(-256)
        const window = childWindows.get(proof.actor)
        if (window?.state === state) window.credited = true
      }))
    return fileTrackers.get(state)
  }
  // A lifecycle window is a fallback for hosts that scope child tool hooks
  // elsewhere. Its own tools are not peers, but any other mutator or child is.
  // Always fingerprint the owner's project, even if the child changes cwd.
  const finishChild = (id, completed = false) => {
    const window = childWindows.get(id)
    if (!window) return
    childWindows.delete(id)
    const { owner, state } = window
    if (states.get(owner.id) !== state) return // Never credit a previous task.
    let after
    try { after = fingerprintOf(owner, true) } catch { /* unobservable */ }
    if (!window.before || !after || window.before === after) return
    state.codeChanged = true
    const route = state.messageRoutes[id]
    if (completed && route && !window.overlaps && !window.failed && !window.credited && !window.targeted) {
      state.writingRoutes[route] = (state.writingRoutes[route] ?? 0) + 1
    } else if (!window.credited) state.attributionGaps.push({ childId: id, route: route ?? '' })
  }
  const inspectFresh = async (agent, selection, signal) => {
    const initial = stateOf(agent.session)
    const entry = await entryAuthorization?.ready(agent.session)
    const result = await preflightSession(ctx, policy(agent.session), agent, selection, signal, observedSpawns.get(agent.session.id))
    if (stateOf(agent.session) !== initial) throw new Error('The workspace or task changed during preflight. Run preflight again.')
    if (entry) {
      result.entryAuthorization = entry
      for (const message of entry.issues) issue(agent.session, 'authorization', message)
    }
    record(agent.session, 'preflight', { value: result })
    for (const [binding, row] of Object.entries(result.roles)) {
      if (!['available', 'inherit'].includes(row.status)) issue(agent.session, 'configuration', `配置角色 ${binding} 的路由 ${row.route} 在当前会话不可用。`, row.route)
    }
    return result
  }
  const inspect = async (agent, selection, signal = new AbortController().signal) => {
    signal.throwIfAborted()
    const state = stateOf(agent.session)
    const revision = configRevision({ settings, observedSpawns: observedSpawns.get(agent.session.id), selection: currentSelection(agent, selection), authorization: sessionAuthorization(agent, selection, ctx) })
    let cached = preflights.get(state)
    const memoized = !!cached && cached.revision === revision
    if (!memoized) {
      // The memo is shared across callers, so it owns its signal: a caller that cancels only stops waiting.
      cached = { revision, pending: inspectFresh(agent, selection, new AbortController().signal) }
      preflights.set(state, cached)
    }
    try {
      const value = plain(await awaitShared(cached.pending, signal))
      return memoized ? { ...value, memoized: true } : value
    }
    catch (error) {
      if (!signal.aborted && preflights.get(state) === cached) preflights.delete(state)
      throw error
    }
  }
  const prepare = async (args, exec) => {
    exec.signal.throwIfAborted()
    if (args.route && !args.binding) throw new Error('An explicit route requires its role or pool binding')
    if (args.fallbackReason) preflights.delete(stateOf(exec.agent.session))
    const result = await inspect(exec.agent, undefined, exec.signal)
    if (args.binding) {
      const row = args.binding.startsWith('pool:') ? result.pools[args.binding.slice(5)] : result.roles[args.binding] ?? result.extraBindings[args.binding]
      if (!row) throw new Error('Unknown configured binding')
      const defaultChoice = row.candidates ? row.status === 'empty' ? { route: 'inherit', status: 'inherit', invocation: {} } : row.selected : row
      const choices = row.candidates?.length ? row.candidates : [defaultChoice].filter(Boolean)
      const chosen = args.route ? choices.find(candidate => candidate.route === args.route) : defaultChoice
      if (args.route && !chosen) throw new Error('Requested route is not a candidate of this binding')
      if (!chosen || !['available', 'inherit'].includes(chosen.status)) issue(exec.agent.session, 'routing', `绑定 ${args.binding} 不可用；非空池失败不等于空池。`, args.binding)
      else {
        record(exec.agent.session, 'prepared', { value: { binding: args.binding, ...chosen } })
        if (codingRoles.has(args.binding)) stateOf(exec.agent.session).codingBinding = args.binding
      }
      result.resolved = chosen ?? { status: 'blocked' }
    }
    if (args.fallbackReason?.trim()) {
      record(exec.agent.session, 'fallback', { reason: args.fallbackReason.trim() })
      result.fallback = { route: result.resolved?.status === 'available' ? result.resolved.route : 'inherit', reason: args.fallbackReason.trim(), degraded: true }
    }
    return result
  }
  const closeout = async (agent, kind = 'code') => {
    const todos = settleTodos(agent.session)
    const state = stateOf(agent.session), cwd = cwdOf(agent)
    const config = policy(agent.session)
    let workspaceIssues = []
    try {
      if (workspaceTasks) workspaceIssues = await workspaceTasks.closeoutIssues(agent.session, state.taskId)
    } catch (error) {
      workspaceIssues = [{ id: 'workspace-unavailable', kind: 'workspace', message: `无法确认多会话任务状态，收尾未通过。 ${error.message}` }]
    }
    const fingerprint = await fingerprintOf(agent.session)
    // Only credit current module receipts backed by a native write whose bytes
    // still match. A session's configuration or prose is never write evidence.
    const writingRoutes = { ...state.writingRoutes }, writingEvidence = [...state.writingEvidence]
    for (const proof of workspaceTasks?.proofs(agent.session.id, state.taskId) ?? []) {
      try {
        const path = resolve(cwd, proof.path)
        if (!path.startsWith(resolve(cwd) + '/')) continue
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) continue
        const hash = createHash('sha256').update(String(stat.mode) + '\0').update(readFileSync(path)).digest('hex')
        if (hash !== proof.afterHash) continue
        writingEvidence.push(proof)
        writingRoutes[proof.route] = (writingRoutes[proof.route] ?? 0) + 1
      } catch { /* Removed or unobservable file */ }
    }
    const codeWork = kind !== 'read-only' || state.codeChanged || !state.startFingerprint || fingerprint !== state.startFingerprint
    const needsReview = !!settings.verificationCli && (codeWork || workspaceTasks?.assignment?.(agent.session)?.role === 'acceptance')
    const role = state.codingBinding ?? 'feature-refactoring'
    const expected = settings.models[role]?.split('@')[0]
    // Recompute this gate: an early closeout must not poison a later real delegation.
    state.issues = state.issues.filter(item => !['participation', 'attribution'].includes(item.kind))
    if (workspaceTasks?.assignment?.(agent.session)?.role !== 'acceptance' && codeWork && expected && expected !== 'inherit' && !writingRoutes[expected]) {
      const gaps = [...state.attributionGaps]
      for (const window of windowsOf(agent.session)) {
        if (window.state === state && window.before && window.before !== fingerprint) gaps.push({ childId: window.id, route: state.messageRoutes[window.id] ?? '' })
      }
      const gap = gaps.find(item => !item.route || item.route === expected)
      if (gap) issue(agent.session, 'attribution', `编码写入归因未观测：子代理 ${gap.childId} 运行期间项目内容发生变化，但因执行重叠、失败或路由及完成状态证据不足，无法将变化归因于 ${role} → ${expected}；不能据此判断该路由未参与。请补充独占实施证据，或用 fallbackReason 公开说明。`, expected)
      else issue(agent.session, 'participation', `编码路由未参与：${role} → ${expected} 没有当前任务的成功写入证据；只读评审不计作编码。请派工实施，或用 fallbackReason 公开说明替代方案。`, expected)
    }
    const review = state.verification
    let evidenceOK = false
    if (review?.evidence) {
      try {
        const receipt = JSON.parse(await readFile(resolve(cwd, review.evidence), 'utf8'))
        const scopeOK = !review.assignmentEvidence || (
          review.assignmentEvidence === `.pstack/verification/${review.id}.scope.json` &&
          receipt.assignmentEvidence === review.assignmentEvidence && receipt.assignmentHash === review.assignmentHash &&
          createHash('sha256').update(await readFile(resolve(cwd, review.assignmentEvidence))).digest('hex') === review.assignmentHash)
        evidenceOK = scopeOK && receipt.id === review.id && receipt.verdict === 'PASS' && receipt.reviewer === review.reviewer && receipt.fingerprint === fingerprint
      } catch { /* missing or replaced evidence cannot pass */ }
    }
    const reviewOK = !needsReview || (review?.verdict === 'PASS' && review.fingerprint === fingerprint && review.taskId === state.taskId && evidenceOK)
    const unresolved = state.issues.filter(item => ['routing', 'participation', 'attribution'].includes(item.kind))
    const routingOK = unresolved.length === 0 || !!state.fallbackReason
    const log = !codeWork && !existsSync(resolve(cwd, config.decisionLog))
      ? { ok: true, mode: 'not-required', output: 'No decision log was created for unchanged read-only work.' }
      : await checkDecisionLog(cwd, config, needsReview && reviewOK ? review.id : undefined)
    const degradation = reviewOK && review?.reused
      ? `Reused review: reusedFrom=${review.reusedFrom?.evidence} origin=${review.reusedFrom?.timestamp} cacheKey=${review.cacheKey}` : ''
    const planIssue = todos.unfinished ? { id: 'unfinished-plan', kind: 'plan',
      message: `仍有 ${todos.unfinished} 项计划未完成；残留进行中事项已转回待处理，不代表有子代理在执行。请用 todo_write 核实完成项，并明确说明未完成或取消项。` } : null
    if (stateOf(agent.session) !== state) throw new Error('The workspace or task changed during closeout. Run closeout again.')
    const nextActions = []
    for (const issue of workspaceIssues) {
      if (!issue.recovery) continue
      nextActions.push(issue.recovery.remaining
        ? `用 pstack_task_status 和 pstack_task_output 核查 ${issue.id}。解决阻塞后用 pstack_task_control retry 重试，剩余 ${issue.recovery.remaining} 次。`
        : `${issue.id} 已达到重试上限，报告阻塞原因及证据。`)
    }
    if (!reviewOK) {
      if (review?.verdict === 'ISSUES') nextActions.push('核实评审发现，用 pstack_implement 修复并复测，再运行 pstack_verify。')
      else if (review?.verdict === 'BLOCKED') nextActions.push('先解决独立评审阻塞，再运行 pstack_verify。')
      else nextActions.push('交付物稳定后运行 pstack_verify。')
    }
    if (planIssue) nextActions.push('用 todo_write 核实实际完成项，明确保留未完成项。')
    const result = { verdict: reviewOK && routingOK && log.ok && !planIssue && !workspaceIssues.length ? (state.fallbackReason || degradation ? 'VERIFIED_WITH_DEGRADATION' : 'VERIFIED') : 'NOT_VERIFIED',
      kind: codeWork ? 'code' : 'read-only',
      reviewer: needsReview ? review?.reviewer ?? `cli:${settings.verificationCli} (not run)` : 'not required for unchanged read-only work',
      verificationId: review?.id ?? '', verificationCurrent: reviewOK, log, actualRoutes: state.actualRoutes, writingRoutes,
      issues: [...state.issues, ...workspaceIssues, ...(planIssue ? [planIssue] : [])], todos, fallbackReason: state.fallbackReason, degradation,
      writingEvidence, ...(nextActions.length ? { nextActions } : {}),
      message: [degradation, planIssue?.message, ...workspaceIssues.map(item => item.message), !routingOK && unresolved.map(item => item.message).join('；'),
        !reviewOK && '独立验证缺失、未通过或已过期，不能报告全部完成。', !log.ok && '决策日志检查未通过。'].filter(Boolean).join('；') || '收尾检查已完成。' }
    record(agent.session, 'closeout', { value: result })
    return result
  }
  const ownerOf = session => {
    const visited = new Set()
    while (session.header?.parentSession && !visited.has(session.id)) {
      visited.add(session.id)
      const parent = sessions.get(session.header.parentSession)
      if (!parent) return null
      session = parent
    }
    return session
  }
  const codingDenial = exec => {
    if (!exec.agent || !fileWriter(exec.name)) return
    const root = ownerOf(exec.agent.session)
    const boundary = root && workspaceTasks?.writeDenial(root, cwdOf(exec.agent), exec.arguments)
    if (boundary) return { reason: boundary }
    if (exec.agent.session.header?.origin === 'subagent' || !active(exec.agent)) return
    const state = stateOf(exec.agent.session), role = state.codingBinding ?? 'feature-refactoring'
    const expected = settings.models[role]?.split('@')[0]
    const selected = currentSelection(exec.agent), actual = selected?.provider && selected?.model ? `${selected.provider}/${selected.model}` : ''
    if (!expected || expected === 'inherit' || expected === actual || state.fallbackReason) return
    const path = exec.arguments?.file_path ?? exec.arguments?.path
    if (typeof path === 'string' && resolve(cwdOf(exec.agent), path) === resolve(cwdOf(exec.agent), policy(exec.agent.session).decisionLog)) return
    return { reason: `[PSTACK_CODING_ROUTE_REQUIRED] 编码角色 ${role} 配置为 ${expected}，当前协调 Agent 为 ${actual || '模型待确认'}，不能直接写文件。请使用 pstack_implement，binding=${role}，交给配置模型实施。路由失败时应先说明原因，再为替代委派提供 fallbackReason；不能静默改用会话模型。`,
      info: { code: 'PSTACK_CODING_ROUTE_REQUIRED' } }
  }
  // The host cancels only the main agent on Stop; native pstack subagents are
  // DSH subagents and otherwise survive a root abort. Interrupt every child
  // descendant with user authority without throwing on a missing service or a
  // per-child failure. Idempotent, so repeat interrupts are safe.
  const interruptDescendants = session => {
    const id = session?.id
    if (!id) return
    const subagents = ctx.get('subagents')
    if (!subagents || typeof subagents.listDescendants !== 'function' || typeof subagents.interrupt !== 'function') return
    void (async () => {
      try {
        const entries = await subagents.listDescendants(id, shutdown.signal)
        if (!Array.isArray(entries)) return
        const children = new Set(entries.filter(entry => entry?.kind === 'child' && entry.id).map(entry => entry.id))
        // An unresponsive descendant must not delay the other interrupts.
        for (const child of children) {
          void Promise.resolve().then(() => subagents.interrupt(child, { kind: 'user' }))
            .catch(error => ctx.logger?.warn?.(`failed to interrupt subagent ${child}: ${String(error?.message ?? error)}`))
        }
      } catch (error) {
        ctx.logger?.warn?.(`failed to list subagent descendants for ${id}: ${String(error?.message ?? error)}`)
      }
    })()
  }
  if (enabled) {
    const archive = registerHistory(ctx, agent => standard(agent) && !workspaceTasks?.assignment(agent.session))
    const removeCodingGuard = tools.guard?.(codingDenial)
    ctx.effect?.(() => async () => {
      if (typeof removeCodingGuard === 'function') await removeCodingGuard()
      shutdown.abort(); await Promise.allSettled(reviews)
      await ledger.shutdown()
    })
    ctx.on('session/event', (session, event) => {
      ledger.event(session, event)
      if (event.type === 'tool/result' && event.surfaceOp?.op === 'replace') return
      fold(session, event)
      const owner = ownerOf(session)
      const pstackOwned = !!owner && active({ session: owner }) && states.has(owner.id)
      // Only pstack-owned sessions (root or worker) cascade a Stop into their
      // native subagent descendants. A non-pstack or inactive session must not
      // list or interrupt anything.
      if (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted' && pstackOwned) interruptDescendants(session)
      if (!pstackOwned || (owner !== session && !stateOf(owner).childRuns[session.id])) return
      if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) return
      const state = stateOf(owner), tracker = filesOf(owner, state)
      const request = event.type === 'request/header' ? event.data.header?.config : event.type === 'request/context' ? event.data : null
      if (request?.provider && request?.model) state.requestRoutes[session.id] = `${request.provider}/${request.model}`
      if (event.type === 'tool/call' && (fileWriter(event.data.name) || shellWriter(event.data.name))) {
        let args = event.data.arguments ?? {}
        if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
        const record = tracker.begin({ actor: session.id, callId: event.data.callId, name: event.data.name, args,
          actorCwd: workspaceOf(ctx, session), runId: state.childRuns[session.id] })
        if (record?.known && childWindows.has(session.id)) childWindows.get(session.id).targeted = true
      }
      if (event.type === 'tool/result') tracker.result(session.id, event.data.message?.source?.callId,
        !event.data.message?.isError && !event.data.message?.content?.some(part => part.type === 'tool-result' && part.isError))
      if (event.type === 'tool/result' && event.data.message?.content?.some(part => part.type === 'tool-result' && part.isError)) {
        const window = childWindows.get(session.id)
        if (window) window.failed = true
      }
      if (event.type === 'turn/end' && owner !== session) finishChild(session.id, event.data.reason?.kind === 'completed')
      if (event.type === 'turn/end' && owner !== session && event.data.reason?.kind === 'error') {
        const message = event.data.reason.error?.message ?? ''
        if (/cyber_policy|content.{0,20}(policy|flagged)/i.test(message)) {
          issue(owner, 'routing', `子代理 ${session.id} 被上游内容策略拒绝；该分支未完成。请公开说明原生错误，停止此分支，不自动改写重试。`)
        }
      }
      if (event.type !== 'assistant/message') return
      const source = event.data.message.source
      if (source?.provider && source?.model) {
        const route = `${source.provider}/${source.model}`
        record(owner, 'usage', { route })
        stateOf(owner).messageRoutes[session.id] = route
        stateOf(owner).requestRoutes[session.id] = route
        tracker.flush(session.id)
        if (owner !== session) {
          if (!observedSpawns.has(owner.id)) observedSpawns.set(owner.id, {})
          observedSpawns.get(owner.id)[route] ??= { firstObservedAt: new Date().toISOString(), childSessionId: session.id, runId: stateOf(owner).childRuns[session.id] }
        }
      }
    })
    ctx.on('subagent/start', info => {
      ledger.child(info, sessions)
      const parent = sessions.get(info.parentSessionId)
      const owner = parent && ownerOf(parent)
      if (owner && active({ session: owner }) && states.has(owner.id)) {
        record(owner, 'child', { id: info.id, runId: info.runId })
        const peers = windowsOf(owner), tools = mutators.get(owner.id)
        const window = { id: info.id, owner, state: stateOf(owner), cwd: cwdOf({ session: owner }), overlaps: peers.length > 0 || !!tools?.size }
        for (const peer of peers) peer.overlaps = true
        for (const marker of tools ?? []) marker.overlaps = true
        try { window.before = fingerprintOf(owner, true) } catch { /* no credit without baseline */ }
        childWindows.set(info.id, window)
        const child = sessions.get(info.id)
        for (const event of child?.snapshotEvents?.() ?? []) {
          if (child.isOwnSeq && !child.isOwnSeq(event.seq)) continue
          const request = event.type === 'request/header' ? event.data.header?.config : event.type === 'request/context' ? event.data : null
          if (request?.provider && request?.model) window.state.requestRoutes[info.id] = `${request.provider}/${request.model}`
        }
      }
    })
    ctx.on('subagent/end', info => {
      ledger.end(info)
      const window = childWindows.get(info.id)
      if (window?.state.childRuns[info.id] === info.runId) finishChild(info.id)
    })
    const restore = session => { for (const event of session.snapshotEvents?.() ?? []) if (!session.isOwnSeq || session.isOwnSeq(event.seq)) fold(session, event) }
    ctx.on('session/created', restore)
    ctx.on('session/disposed', session => {
      ledger.dispose(session)
      finishChild(session.id)
      for (const window of windowsOf(session)) childWindows.delete(window.id)
      states.delete(session.id); observedSpawns.delete(session.id)
    })
    for (const session of sessions.list?.() ?? []) restore(session)
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || payload.signal.aborted || payload.agent.session.header?.origin === 'subagent') return decision
      const sources = decision.messages.map(message => message.source)
      const entering = sources.some(source => source?.kind === 'skill-invocation' && ['pstack', ...settings.aliases].includes(source.name))
      const exiting = sources.some(source => source?.kind === 'skill-invocation' && source.name === 'pstack-off')
      if (exiting || (!entering && !active(payload.agent))) return decision
      const session = payload.agent.session
      if (!entering && !sources.some(source => source?.kind === 'user')) return decision
      await archive(payload)
      const intake = workspaceTasks?.full?.notice(payload.agent, decision.messages)
      let fingerprint = null
      try { if (!intake || workspaceTasks.assignment(session)) fingerprint = await fingerprintOf(session) } catch { /* closeout reports missing coverage */ }
      record(session, 'task', { taskId: randomUUID(), fingerprint })
      const state = stateOf(session)
      ledger.start(session, state.cwd, state.taskId, sources)
      const messages = entering ? retainedEntry(session, decision.messages, settings.aliases) : decision.messages
      if (intake && !workspaceTasks.assignment(session)) {
        return { ...decision, messages: [...messages, notice(intake)] }
      }
      const result = await inspect(payload.agent, payload.modelSelection, payload.signal)
      const text = [preflightNotice(result, entering), intake].filter(Boolean).join('\n')
      return { ...decision, messages: [...messages, notice(retainedNotice(session, text, entering))] }
    })
    const fullDenial = exec => {
      if (!exec.agent || !workspaceTasks?.full) return
      const reason = workspaceTasks.full.denial(exec, ownerOf(exec.agent.session))
      if (reason) return { reason, info: { code: 'PSTACK_WORKSPACE_POLICY' } }
    }
    const removeFullGuard = tools.guard?.(fullDenial)
    ctx.effect?.(() => () => { if (typeof removeFullGuard === 'function') removeFullGuard() })
    ctx.on('tools/pre-execute', async (exec, next) => {
      const policyError = fullDenial(exec)
      if (policyError) return { kind: 'deny', ...policyError }
      const root = exec.agent && ownerOf(exec.agent.session)
      const conflict = root && workspaceTasks?.resourceDenial?.(root, exec)
      if (conflict) return { kind: 'deny', reason: '[PSTACK_RESOURCE_REQUIRED] ' + conflict, info: { code: 'PSTACK_RESOURCE_REQUIRED' } }
      const denied = codingDenial(exec)
      if (denied) return { kind: 'deny', ...denied }
      if (!exec.agent || exec.agent.session.header?.origin === 'subagent' || !active(exec.agent) || !/^(?:subagent(?:_fork)?|pstack_delegate)$/.test(exec.name)) return next()
      const args = exec.arguments ?? {}, state = stateOf(exec.agent.session)
      const usageError = selectionUsageError(args)
      if (usageError) {
        issue(exec.agent.session, 'usage', usageError)
        return { kind: 'deny', reason: usageError }
      }
      if (explicitSelection(args)) {
        const authorization = sessionAuthorization(exec.agent, undefined, ctx)
        const route = `${args.provider ?? ''}/${args.model ?? ''}`
        if (!authorization.known || !authorization.routes.includes(route)) {
          const reason = `pstack: ${route} 被当前会话授权阻止。配置存在不等于可调用；禁止静默继承父模型。`
          issue(exec.agent.session, 'routing', reason, route)
          return { kind: 'deny', reason }
        }
      } else if (!state.fallbackReason) {
        const parent = currentSelection(exec.agent)
        const matchesParent = state.prepared && ['inherit', `${parent?.provider}/${parent?.model}`].includes(state.prepared.route)
        const configured = Object.values(settings.models).some(route => route !== 'inherit')
        if ((!matchesParent && configured) || state.issues.some(item => item.kind === 'routing')) {
          const reason = 'pstack: 请用 pstack_implement 或 pstack_subagent 明确角色或模型池；不能省略配置路由来隐藏降级。'
          issue(exec.agent.session, 'routing', reason)
          return { kind: 'deny', reason }
        }
      }
      return next()
    })
    // A tool exit code is not write evidence. Compare actual source bytes around
    // dispatch, and withhold attribution if another observed mutator overlaps.
    ctx.on('tools/execute', async (exec, next) => {
      const policyError = fullDenial(exec)
      if (policyError) return { isError: true, error: { message: policyError.reason, info: policyError.info }, content: [{ type: 'text', text: policyError.reason }] }
      if (!exec.agent || !(fileWriter(exec.name) || shellWriter(exec.name))) return next()
      const owner = ownerOf(exec.agent.session), state = owner && states.get(owner.id)
      const dispatch = owner && fileWriter(exec.name) && workspaceTasks?.withWriteLease
        ? () => workspaceTasks.withWriteLease(owner, cwdOf(exec.agent), exec.arguments, next)
        : next
      if (!state || !active({ session: owner }) || (owner !== exec.agent.session && !state.childRuns[exec.agent.session.id])) return dispatch()
      const key = owner.id, peers = mutators.get(key) ?? new Set(), marker = { overlaps: peers.size > 0 }
      for (const window of windowsOf(owner)) {
        if (window.id !== exec.agent.session.id) { window.overlaps = true; marker.overlaps = true }
      }
      const window = childWindows.get(exec.agent.session.id)
      for (const peer of peers) peer.overlaps = true
      if (window && marker.overlaps) window.overlaps = true
      peers.add(marker); mutators.set(key, peers)
      const route = state.messageRoutes[exec.agent.session.id]
      const tracker = filesOf(owner, state)
      const fileRecord = tracker.begin({ actor: exec.agent.session.id, callId: exec.callId, name: exec.name, args: exec.arguments,
        actorCwd: cwdOf(exec.agent), runId: state.childRuns[exec.agent.session.id] })
      if (window && fileRecord?.known) window.targeted = true
      let before
      try {
        try { before = await fingerprintOf(owner) } catch { /* unobservable */ }
        const result = await dispatch()
        tracker.finish(fileRecord, !result.isError)
        if (window && result.isError) window.failed = true
        if (before && !result.isError && states.get(key) === state) {
          try {
            const after = await fingerprintOf(owner)
            if (before !== after) {
              state.codeChanged = true
              if (route && !marker.overlaps && !fileRecord?.known) {
                state.writingRoutes[route] = (state.writingRoutes[route] ?? 0) + 1
                if (window) window.credited = true
              }
            }
          } catch { /* no attribution without a source comparison */ }
        }
        return result
      } catch (error) {
        tracker.finish(fileRecord, false)
        if (window) window.failed = true
        throw error
      } finally { peers.delete(marker); if (!peers.size) mutators.delete(key) }
    })
    ctx.on('tools/result', (exec, result) => {
      if (!exec.agent) return
      const owner = ownerOf(exec.agent.session)
      if (!owner || !active({ session: owner }) || !states.has(owner.id)) return
      if (owner !== exec.agent.session && !stateOf(owner).childRuns[exec.agent.session.id]) return
      if (result.isError && (fileWriter(exec.name) || shellWriter(exec.name))) {
        const window = childWindows.get(exec.agent.session.id)
        if (window) window.failed = true
      }
      // Keep enforced capability boundaries visible without turning them into
      // model-route failures. Only our structured denial for this actual preset
      // qualifies; real routing/provider failures remain sticky until fallback.
      const policy = result.isError && readonlyDenial(exec)
      if (policy && result.error?.info?.code === policy.info.code) {
        issue(owner, 'policy', policy.reason, '', { code: policy.info.code, tool: exec.name, actor: exec.agent.session.id })
        return
      }
      if (/^(?:subagent(?:_fork)?|pstack_delegate)$/.test(exec.name) && result.isError) {
        // Refusing an extra discussion seat says nothing about route permission.
        if (result.error?.info?.code === 'PSTACK_PARTICIPANT_LIMIT') return
        if (isDelegationInputError(result.error)) {
          issue(owner, 'usage', delegationErrorMessage(result.error), '', {
            code: result.error.info.code, tool: exec.name, actor: exec.agent.session.id,
          })
          return
        }
        const args = exec.arguments ?? {}, usageError = selectionUsageError(args)
        if (usageError) issue(owner, 'usage', usageError)
        else {
          const route = args.provider ? `${args.provider}/${args.model}` : 'inherit'
          const details = typeof result.error?.message === 'string' ? result.error.message.slice(0, 500) : ''
          issue(owner, 'routing', `委派调用失败：${route}。该调用未证明模型参与；请检查原生工具错误并报告失败与实际路由。${/cyber_policy|content.{0,20}(policy|flagged)/i.test(details) ? ' 上游内容策略拒绝了该任务；停止该分支并说明原因，不自动改写重试。' : ''}`, route)
        }
      }
      if (!result.isError && fileWriter(exec.name)) {
        stateOf(owner).codeChanged = true
      }
    })
    ctx.on('agent/turn-stopping', async ({ agent }) => {
      if (agent.session.header?.origin === 'subagent' || !active(agent) || !states.has(agent.session.id)) return
      // Dispatch is an intake receipt. Only the separate acceptance session closes a Full goal.
      if (workspaceTasks?.visible?.(agent) && workspaceTasks.full?.status(agent.session.id)) return
      try {
        const state = stateOf(agent.session)
        await closeout(agent, state.closeout?.kind ?? (state.codeChanged ? 'code' : 'read-only'))
      }
      catch (error) {
        record(agent.session, 'closeout', { value: { verdict: 'NOT_VERIFIED', reviewer: settings.verificationCli ? `cli:${settings.verificationCli}` : 'unavailable',
          message: `自动收尾检查无法完成：${error.message}`, actualRoutes: stateOf(agent.session).actualRoutes } })
      }
    })
    const register = (name, description, properties, required, execute) => registerPublicTool(tools, { name, description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: { schema: { type: 'object', additionalProperties: true }, render(args, value) {
        const view = name === 'pstack_verify' ? reviewNotice(args, value) : closeoutNotice(value)
        return [{ type: 'text', text: JSON.stringify(view) }]
      } },
      execute(args, exec) {
        if (!exec.agent || !active(exec.agent) || exec.agent.session.header?.origin === 'subagent') throw new Error('Load /pstack in this session first.')
        return execute(args, exec)
      },
    }, standard)
    if (settings.verificationCli) register('pstack_verify', 'Independent read-only CLI review with fingerprint and evidence. Require explicit PASS.', {
      scope: { type: 'string', maxLength: 12000, description: 'Concrete intent, changed surfaces and checks the reviewer should challenge' },
    }, ['scope'], async (args, exec) => {
      const state = stateOf(exec.agent.session)
      let result
      state.verifying = true
      try {
        const context = await workspaceTasks?.reviewContext?.(exec.agent.session, state.writingEvidence, state.taskId)
        const pending = verifyProject({ ...policy(exec.agent.session), reviewContext: context }, cwdOf(exec.agent), args.scope, AbortSignal.any([exec.signal, shutdown.signal]))
        reviews.add(pending)
        try { result = await pending } finally { reviews.delete(pending) }
      }
      catch (error) { result = { id: randomUUID(), reviewer: `cli:${settings.verificationCli}`, verdict: 'BLOCKED', summary: error.message, findings: [] } }
      finally { state.verifying = false }
      if (stateOf(exec.agent.session) !== state) throw new Error('The workspace or task changed during verification. Run verification again.')
      const value = { ...result, taskId: state.taskId }
      record(exec.agent.session, 'verification', { value })
      return value
    })
    register('pstack_closeout', 'Reconcile todo_write first. Verify review, decision log, routes and plan. Unfinished work stays pending and yields NOT_VERIFIED.', {
      kind: { type: 'string', enum: ['code', 'read-only'] },
    }, [], async (args, exec) => {
      exec.signal.throwIfAborted()
      const receipt = await closeout(exec.agent, args.kind)
      // DSH snapshots tool values before rendering, so ownership must
      // survive JSON serialization. Unknown owners keep the full proof.
      return workspaceTasks?.assignment(exec.agent.session) ? receipt : { ...receipt, coordinator: true }
    })
  }
  return { enabled, inspect, prepare, closeout, canList, standard, isActive: session => active({ session }),
    retain: (session, id) => entryAuthorization?.retain?.(session, id),
    release: (session, id) => entryAuthorization?.release?.(session, id),
    assignment: session => workspaceTasks?.assignment(session),
    recordWorkers: ledger.workers, usage: ledger.usage,
    flushRuns: ledger.flush,
    attachWorkspaceTasks(service) { workspaceTasks = service },
    taskId: session => stateOf(session).taskId,
    execution(id, { forTaskSwitch = false } = {}) {
      const session = sessions?.get?.(id)
      if (!session) return null
      // The task preference survives /pstack-off. Keep checking live work even
      // when the normal model display is hidden, without reactivating pstack.
      const showModels = active({ session })
      if (!showModels && !forTaskSwitch) return null
      const state = states.get(id)
      const participants = windowsOf(session).filter(window => window.state === state).map(window => ({
        id: window.id, route: state.requestRoutes[window.id] ?? state.messageRoutes[window.id] ?? '',
        label: sessions.get(window.id)?.header?.agentPreset === 'pstack-readonly' ? '研究评审' : '执行代理',
      }))
      for (const task of workspaceTasks?.participants(id) ?? []) {
        const child = states.get(task.id)
        participants.push({ ...task, route: child?.requestRoutes[task.id] ?? child?.messageRoutes[task.id] ?? '' })
      }
      if (state?.verifying) participants.push({ id: 'independent-review', route: `cli:${settings.verificationCli}`, label: '独立验证' })
      if (!showModels) return { coordinator: '', participants: participants.map(({ id, label }) => ({ id, label, route: '' })) }
      return { coordinator: state?.requestRoutes[id] ?? state?.messageRoutes[id] ?? '', participants }
    },
    query(id) { const state = states.get(id); return state ? plain({ ...state, observedSpawns: observedSpawns.get(id) ?? {}, verificationRequired: !!settings.verificationCli }) : null },
  }
}
