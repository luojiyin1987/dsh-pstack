/**
 * Render the browser half outside a browser.
 *
 * This exists because three separate regressions shipped with a green syntax
 * check: a truncated function body, a dangling constant, and a variable removed
 * from one place while a later line still read it. `node --check` cannot see any
 * of them, and the sandbox that only exercised registration could not either -
 * they all live in the render path. So: load the real file, apply it against a
 * fake slot registry, and render both the loading pass and a pass against a
 * realistic payload of every value the host serves.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name

/** A payload shaped like the host's GET /config response. */
const PAYLOAD = {
  ok: true,
  routes: ['openai/gpt-6.1-sol', 'deepseek-official/deepseek-flash'],
  catalogue: [
    { provider: 'deepseek-official', models: ['deepseek-flash', 'deepseek-v4-pro'] },
    { provider: 'openai', models: ['gpt-5.4', 'gpt-6.1-sol'] },
  ],
  discoveryErrors: [{ provider: 'xiaomi', message: 'unreachable in this fixture' }],
  annotations: { 'openai/gpt-6.1-sol': { efforts: ['off', 'low', 'high'], defaultEffort: 'high', error: '' } },
  keys: ['DEEPSEEK_API_KEY'],
  acp: [{ id: 'codex', available: true, path: '/fixture/codex', source: 'acp' }],
  config: {
    aliases: [],
    autoInvoke: false,
    decisionLog: 'decisions.tsv',
    verificationBar: 'standard',
    cliPaths: { codex: '/fixture/codex', cursor: '' },
    extraClis: '',
    collaboration: 'gated',
    verificationCli: 'codex',
    efforts: { 'feature-refactoring': 'high' },
    models: {
      'feature-refactoring': 'openai/gpt-6.1-sol',
      'bug-fix': 'inherit',
      'perf-issue': 'inherit',
      hillclimb: 'inherit',
      'judgment-and-prose': 'deepseek-official/deepseek-flash',
    },
    pools: { strong: '', medium: '', weak: '' },
  },
}

const USAGE_PAYLOAD = {
  ok: true,
  sessionId: 'usage-session',
  generatedAt: 1700000000000,
  totals: {
    uncachedInputTokens: 1000, outputTokens: 23067, cacheReadTokens: 1000000, cacheWriteTokens: 500,
    billedInputTokens: 1001500, totalTokens: 1234567, cacheHitPercent: 99.9,
  },
  routes: [
    { route: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash',
      uncachedInputTokens: 1000, outputTokens: 20000, cacheReadTokens: 979000, cacheWriteTokens: 0,
      billedInputTokens: 980000, totalTokens: 1000000, cacheHitPercent: 99.9 },
    { route: 'openai/gpt-6.1-sol', provider: 'openai', model: 'gpt-6.1-sol',
      uncachedInputTokens: 0, outputTokens: 3067, cacheReadTokens: 21000, cacheWriteTokens: 500,
      billedInputTokens: 21500, totalTokens: 24567, cacheHitPercent: 97.7 },
  ],
  sessions: [
    { id: 'usage-session', parentSession: null, origin: null, delegationDepth: 0, isRoot: true, label: '主会话标题',
      uncachedInputTokens: 800, outputTokens: 18000, cacheReadTokens: 881200, cacheWriteTokens: 0,
      billedInputTokens: 882000, totalTokens: 900000, cacheHitPercent: 99.9,
      routes: [{ route: 'deepseek-official/deepseek-flash' }, { route: 'openai/gpt-6.1-sol' }] },
    { id: 'worker-a', parentSession: 'usage-session', origin: 'subagent', delegationDepth: 1, isRoot: false, label: 'Worker A',
      uncachedInputTokens: 200, outputTokens: 5067, cacheReadTokens: 118800, cacheWriteTokens: 500,
      billedInputTokens: 119500, totalTokens: 124567, cacheHitPercent: 99.4,
      routes: [{ route: 'openai/gpt-6.1-sol' }] },
  ],
  turns: [
    {
      turn: 1,
      uncachedInputTokens: 1000, outputTokens: 23067, cacheReadTokens: 1000000, cacheWriteTokens: 500,
      billedInputTokens: 1001500, totalTokens: 1234567, cacheHitPercent: 99.9,
      routes: [
        { route: 'deepseek-official/deepseek-flash', uncachedInputTokens: 1000, outputTokens: 20000, cacheReadTokens: 979000,
          cacheWriteTokens: 0, billedInputTokens: 980000, totalTokens: 1000000, cacheHitPercent: 99.9 },
        { route: 'openai/gpt-6.1-sol', uncachedInputTokens: 0, outputTokens: 3067, cacheReadTokens: 21000,
          cacheWriteTokens: 500, billedInputTokens: 21500, totalTokens: 24567, cacheHitPercent: 97.7 },
      ],
      sessionIds: ['worker-a'],
    },
  ],
  pstack: true,
  sessionCount: 2,
  subagentCount: 1,
  complete: true,
  issues: [],
}

/** Load the client half against stub React and a fake slot registry. */
function loadClient({ gate = 'gated', host = {}, notes = new Map(), withEffect = false, minimalDocument = false } = {}) {
  const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
  const store = []
  let hookIndex = 0
  const timers = new Map()
  const deadlines = new Map()
  let clockTime = 0
  let timerId = 0
  const observers = []
  const pluginCleanups = []
  const listeners = new Map()
  const events = {
    addEventListener: (name, callback) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(callback) },
    removeEventListener: (name, callback) => listeners.get(name)?.delete(callback),
  }
  const head = {
    children: [],
    appendChild(node) { this.children.push(node); node.parentNode = this },
    removeChild(node) { this.children.splice(this.children.indexOf(node), 1); node.parentNode = null },
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => {
      const slot = hookIndex++
      if (store[slot] === undefined) store[slot] = { value: initial }
      const box = store[slot]
      return [box.value, (next) => { box.value = typeof next === 'function' ? next(box.value) : next }]
    },
    useEffect: (run, deps) => {
      const slot = hookIndex++
      const previous = store[slot]
      if (previous && deps && deps.every((value, index) => Object.is(value, previous.deps?.[index]))) return
      previous?.cleanup?.()
      store[slot] = { deps, cleanup: run() }
    },
  }
  const reactDom = { createPortal: node => node }
  const sandbox = {
    window: {
      getComputedStyle: node => node.computedStyle ?? { display: 'block' },
      ...events, innerWidth: 1024, innerHeight: 768,
      __ModuleLoader__: { load: ({ id, factory }) => {
        if (id !== PACKAGE_NAME) throw new Error(`Client module ${id} does not match installed package ${PACKAGE_NAME}`)
        sandbox.loaded = factory((name) => (name === 'react' ? react : name === 'react-dom' ? reactDom : {}))
      } },
      localStorage: { getItem: key => key === 'dsh-pstack:collaboration' ? gate : notes.get(key) ?? null,
        setItem: (key, value) => notes.set(key, value), removeItem: key => notes.delete(key) },
      confirm: () => host.confirmDiscard !== false,
    },
    console: { info: () => {}, error: (...args) => { host.consoleErrors = [...(host.consoleErrors ?? []), args] }, warn: () => {} },
    fetch: async (url, options) => {
      if (String(url).includes('/mode?') && host.modeResponse) return host.modeResponse()
      if (String(url).includes('/goals?')) {
        if (host.rejectGoals) return { ok: false, status: 503, json: async () => ({ reason: 'transient goals failure' }) }
        return { ok: true, json: async () => ({ goals: host.goals ?? [] }) }
      }
      if (String(url).endsWith('/goals')) {
        host.lastDecision = { ...JSON.parse(options.body), via: options.headers['x-pstack-action'] }
        if (host.rejectGoalAction) return { ok: false, status: 409, json: async () => ({ reason: 'goal action failed' }) }
        return { ok: true }
      }
      if (String(url).endsWith('/task-mode')) {
        const request = JSON.parse(options.body)
        host.taskModePosts = [...(host.taskModePosts ?? []), { ...request, credentials: options.credentials, method: options.method }]
        await host.taskModeWait?.()
        if (host.rejectTaskMode) return { ok: false, status: host.rejectTaskModeStatus ?? 503, json: async () => ({ ok: false, reason: 'Task mode save failed' }) }
        host.taskMode = request.enabled
        return { ok: true, json: async () => ({ ok: true, session: request.session, taskMode: host.taskMode }) }
      }
      if (String(url).includes('/usage')) {
        if (host.rejectUsage) return { ok: false, status: 503, json: async () => ({ ok: false, reason: 'no session query service' }) }
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(host.usage ?? USAGE_PAYLOAD)) }
      }
      if (String(url).endsWith('/cli-check')) {
        const request = JSON.parse(options.body)
        host.cliChecks = [...(host.cliChecks ?? []), request]
        const cli = await (host.cliCheck?.(request) ?? { ...request, available: true, reviewSupported: request.id === 'codex' || request.id === 'cursor' })
        return { ok: true, json: async () => ({ ok: true, cli }) }
      }
      if (String(url).endsWith('/recommend')) {
        host.recommendCalls = [...(host.recommendCalls ?? []), { method: options?.method, credentials: options?.credentials }]
        if (host.rejectRecommend) return { ok: false, status: 502, json: async () => ({ ok: false, reason: 'model unavailable' }) }
        return { ok: true, status: 200, json: async () => ({ ok: true, recommendation: JSON.parse(JSON.stringify(host.recommendation ?? {})) }) }
      }
      if (String(url).includes('/actions?')) {
        host.actionListCalls = [...(host.actionListCalls ?? []), { url: String(url), credentials: options?.credentials }]
        if (host.rejectActions) return { ok: false, status: 503, json: async () => ({ ok: false, reason: 'project actions unavailable' }) }
        return { ok: true, status: 200, json: async () => ({ ok: true, file: 'pstack.actions.json', actions: host.actions ?? [], issues: host.actionIssues ?? [] }) }
      }
      if (String(url).endsWith('/actions/run')) {
        const request = JSON.parse(options.body)
        host.actionRuns = [...(host.actionRuns ?? []), request]
        if (host.rejectActionRun) return { ok: false, status: 503, json: async () => ({ ok: false, reason: 'action unavailable' }) }
        const action = (host.actions ?? []).find(item => item.id === request.id) ?? { id: request.id, label: request.id, command: '' }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            action,
            result: { action, ...(host.actionResult ?? { exitCode: 0, stdout: 'build ok', stderr: '', durationMs: 20 }) },
          }),
        }
      }
      if (String(url).endsWith('/config') && options?.method === 'POST') host.savedConfig = JSON.parse(options.body)
      if (String(url).endsWith('/health')) {
        host.healthInput = JSON.parse(options.body)
        return { ok: true, json: async () => ({ ok: true, ...(host.health ?? { available: true, unavailable: [], message: '都可用' }) }) }
      }
      if (String(url).includes('/collaboration/select')) {
        const selected = JSON.parse(options.body)
        host.selection = selected
        if (host.rejectSelection) return { ok: false, json: async () => ({ ok: false, reason: 'Selection rejected' }) }
        host.collaboration = { ...host.collaboration, status: 'completed', humanChoice: selected.agent, selected: [selected.agent] }
      }
      return ({
      ok: !String(url).includes('/collaboration') || host.collaboration !== undefined,
      status: String(url).includes('/collaboration') && host.collaboration === undefined ? 404 : 200,
      json: async () => (String(url).includes('/collaboration')
        ? { ok: true, group: JSON.parse(JSON.stringify(host.collaboration ?? null)) }
        : String(url).includes('/audit') ? { ok: true, audit: JSON.parse(JSON.stringify(host.audit ?? null)) }
        : String(url).includes('/mode')
        ? { ok: true, mode: host.mode ?? '', known: host.mode !== undefined, execution: host.execution ?? null, taskMode: host.taskMode === true,
          taskModeAvailable: host.taskModeAvailable !== false,
          taskSwitchLocked: host.taskSwitchLocked === true, taskSwitchLockedReason: host.taskSwitchLockedReason ?? '', asked: 'fixture', onRecord: [] }
        : String(url).includes('/models')
        ? {
          ok: true,
          models: [
            { route: 'deepseek-official/deepseek-v4-pro', provider: 'deepseek-official', model: 'deepseek-v4-pro', contextWindow: 1048576, maxTokens: 256000, efforts: ['off', 'low', 'high', 'max'] },
            { route: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 1048576, maxTokens: 256000, efforts: ['off', 'low', 'high', 'max'] },
            { route: 'openai/gpt-6.1-sol', provider: 'openai', model: 'gpt-6.1-sol', contextWindow: 400000, maxTokens: 32000, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] },
            { route: 'xiaomi/mimo-v2.6-flash', provider: 'xiaomi', model: 'mimo-v2.6-flash', contextWindow: 256000, maxTokens: 8000, efforts: ['off', 'high'] },
          ],
        }
        : { ...(host.payload ?? PAYLOAD), revision: '0'.repeat(64), ...(host.saveError && options?.method === 'POST' ? { ok: false, reason: host.saveError } : {}) }),
    }) },
    AbortSignal,
    AbortController,
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this) }
      observe() {}
      disconnect() { this.disconnected = true }
    },
    document: minimalDocument ? { body: {}, ...events } : {
      ...events, body: {}, head, createElement: tagName => ({ tagName, textContent: '', id: '' }),
    },
    setTimeout: (callback, delay = 0) => { timers.set(++timerId, callback); deadlines.set(timerId, clockTime + delay); return timerId },
    clearTimeout: id => { deadlines.delete(id); timers.delete(id) },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)

  const seats = {}
  const registrations = []
  sandbox.loaded.apply({
    ...(withEffect ? { effect: run => { pluginCleanups.push(run()) } } : {}),
    slots: {
      inject: (_name, callback) => callback(),
      register: (spec, component) => {
        registrations.push({ spec, component })
        seats[spec.key ?? spec.id ?? spec.name] = component
        return () => {}
      },
    },
  })
  return {
    seats,
    registrations,
    notes,
    observers,
    styles: head.children,
    dispatch: (name, event) => [...(listeners.get(name) ?? [])].forEach(callback => callback(event)),
    listenerCount: () => [...listeners.values()].reduce((sum, entries) => sum + entries.size, 0),
    dispose: () => { pluginCleanups.forEach(cleanup => cleanup?.()) },
    poll: () => { const callbacks = [...timers.values()]; timers.clear(); deadlines.clear(); callbacks.forEach(run => run()) },
    advanceTime: ms => {
      const target = clockTime + ms
      while (true) {
        const due = [...deadlines].filter(([, at]) => at <= target).sort((a, b) => a[1] - b[1])[0]
        if (!due) break
        const [id, at] = due, callback = timers.get(id)
        deadlines.delete(id); timers.delete(id); clockTime = at; callback?.()
      }
      clockTime = target
    },
    unmount: () => { store.forEach(slot => slot?.cleanup?.()); store.length = 0 },
    timerCount: () => timers.size,
    hookCount: () => hookIndex,
    snapshot: (select, value) => { react.useState(value); return select(value) },
    render: (component, props) => {
      hookIndex = 0
      let node = component(props)
      while (typeof node?.type === 'function') node = node.type(node.props)
      return node
    },
    settle: () => new Promise((resolve) => setTimeout(resolve, 25)),
  }
}

const failures = []
for (const withEffect of [false, true]) {
  const instance = loadClient({ withEffect })
  if (instance.styles.length !== 1 || instance.styles[0].id !== 'dsh-pstack-usage-merge') {
    failures.push(`usage merge style was not installed (effect=${withEffect})`)
  }
  instance.dispose()
  if (withEffect && instance.styles.length !== 0) failures.push('usage merge style survived plugin disposal')
}
loadClient({ minimalDocument: true, withEffect: true })
let executionPreview
const { seats, registrations, render, settle } = loadClient()
if (seats['dsh-pstack-audit']) failures.push('the removed composer verification card is still registered')

const expected = [`${PACKAGE_NAME}#skill-pstack`, PACKAGE_NAME, 'dsh-pstack#skill-pstack', 'dsh-pstack', 'dsh-pstack-mode-mark', 'usage', 'pstack-usage', 'pstack_collaboration', 'pstack_preflight', 'pstack_verify', 'pstack_closeout', 'project-actions']
for (const key of expected) {
  if (typeof seats[key] !== 'function') failures.push(`no component registered for ${key}`)
}
const usageRegistration = registrations.find(entry =>
  entry.spec.name === 'conversation.chat.assistant-actions' && entry.spec.id === 'pstack-usage')
if (!usageRegistration) failures.push('no registration for the assistant-action usage cell')
const composerUsageRegistration = registrations.find(entry =>
  entry.spec.name === 'conversation.composer.dock' && entry.spec.id === 'usage')
if (!composerUsageRegistration) failures.push('no registration for the composer usage cell')
else if (composerUsageRegistration.spec.priority !== -1) failures.push('composer usage cell must shadow the built-in usage pill')

// The replacement todo dock follows native layout while retaining idle semantics.
{
  const instance = loadClient()
  const component = instance.seats.todo
  const registration = instance.registrations.find(entry => entry.spec.name === 'conversation.input.dock' && entry.spec.id === 'todo')
  const check = (condition, message) => { if (!condition) failures.push(`todo dock: ${message}`) }
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  const text = node => typeof node === 'string' ? node : Array.isArray(node)
    ? node.map(text).join('') : node?.children?.map(text).join('') ?? ''
  let todos = []
  let phase = 'running'
  const props = { useProjection: key => { check(key === 'todos', 'wrong projection'); return todos }, useSession: select => select({ status: phase }) }
  const draw = () => instance.render(component, props)
  const find = (tree, predicate) => nodes(tree).find(predicate)
  const header = tree => find(tree, node => node.props?.['data-pstack-todo-header'] === '')
  const progress = tree => text(find(tree, node => node.props?.role === 'status'))
  const chevron = tree => find(tree, node => node.props?.['data-pstack-todo-chevron'] === '')?.children[0]?.props.d
  check(typeof component === 'function' && registration?.spec.priority === -1, 'missing native todo override')
  try {
    check(draw() === null, 'empty projection must render null')
    const emptyHooks = instance.hookCount()
    todos = [
      { content: 'Completed item', status: 'completed' },
      { content: 'Active item', status: 'in_progress' },
      { content: 'Pending item with a deliberately long title', status: 'pending' },
    ]
    let tree = draw()
    check(instance.hookCount() === emptyHooks, 'empty/nonempty render changed hook count')
    check(tree.type === 'section' && tree.props['data-testid'] === 'todo-panel' && tree.props['data-pstack-todo-plan'] === '' && tree.props['aria-label'] === '待办计划', 'root identity changed')
    check(header(tree)?.type === 'button' && header(tree)?.props.type === 'button' && header(tree)?.props['aria-expanded'] === false, 'header must start collapsed')
    check(!find(tree, node => node.type === 'ul') && chevron(tree) === 'M4 10L8 6L12 10', 'collapsed list or chevron incorrect')
    check(progress(tree) === '1 已完成 · 1 进行中 · 1 待处理', 'busy counts changed')
    const rootStyle = tree.props.style
    check(rootStyle.background === 'var(--dsw-specific-menu)' && rootStyle.boxShadow === 'var(--dsw-elevation-panel)' && rootStyle.borderRadius === 'var(--dsw-radius-lg)' && rootStyle.margin === '0 auto', 'native card tokens missing')
    check(rootStyle.width.includes('var(--dsh-composer-side-clearance)') && rootStyle.maxWidth.includes('var(--dsh-composer-card-max-width)'), 'native composer sizing missing')
    check(rootStyle['--dsh-scrollbar-thumb'] === 'var(--dsw-alias-scrollbar-bg-l2)' && rootStyle['--dsh-scrollbar-thumb-hover'] === 'var(--dsw-alias-scrollbar-hover-l2)', 'native scrollbar tokens missing')
    header(tree).props.onClick()
    tree = draw()
    check(header(tree).props['aria-expanded'] === true && chevron(tree) === 'M4 6L8 10L12 6', 'expand button failed')
    const list = find(tree, node => node.type === 'ul')
    check(list?.props.style.maxHeight === 180 && list?.props.style.overflowY === 'auto' && list?.props.style.listStyle === 'none', 'list scroll layout changed')
    const items = nodes(tree).filter(node => node.type === 'li')
    check(items.map(node => node.props['data-status']).join() === 'completed,in_progress,pending', 'busy item statuses changed')
    for (const [index, item] of items.entries()) {
      const [glyph, content] = item.children
      check(glyph.props.role === 'img' && glyph.props['aria-label'] === ['已完成', '进行中', '待处理'][index], 'status accessibility missing')
      check(text(item) === todos[index].content, 'visible status prefix remains')
      check(content.props.title === todos[index].content, 'ellipsized content must expose its full title')
      check(content.props.style.minWidth === 0 && content.props.style.overflow === 'hidden' && content.props.style.textOverflow === 'ellipsis' && content.props.style.whiteSpace === 'nowrap', 'single-line content layout missing')
    }
    const completedGlyph = items[0].children[0].children[0]
    check(completedGlyph.props.style.width === 14 && completedGlyph.props.style.height === 14
      && completedGlyph.props.style.border === '1.5px solid var(--dsw-alias-state-success-primary)'
      && completedGlyph.props.style.background === 'var(--dsw-alias-state-success-primary)', 'completed glyph must be a large green circle')
    const completedCheck = completedGlyph.children[0]
    check(completedGlyph.props.style.display === 'grid' && completedGlyph.props.style.placeItems === 'center'
      && completedCheck?.type === 'svg' && completedCheck.props.width === 9 && completedCheck.props.height === 9
      && completedCheck.props.stroke === '#fff' && completedCheck.children[0]?.props.d === 'M3 8L6.5 11.5L13 5', 'completed glyph must contain a centered white check distinct from the pending dot')
    check(items[1].children[0].children[0].props.style.width === 14 && items[1].children[0].children[0].props.style.background === 'transparent', 'active glyph must be a hollow ring')
    check(items[2].children[0].children[0].props.style.background.includes('--dsw-alias-state-idle-primary'), 'pending glyph must use idle token')
    phase = 'idle'
    tree = draw()
    check(progress(tree) === '本轮已结束 · 2 项计划未完成', 'idle progress changed')
    check(nodes(tree).filter(node => node.type === 'li').map(node => node.props['data-status']).join() === 'completed,paused,pending', 'stale active item must pause')
    check(nodes(tree).some(node => node.props?.role === 'img' && node.props['aria-label'] === '已暂停'), 'paused glyph label missing')
    const pausedGlyph = find(tree, node => node.props?.role === 'img' && node.props['aria-label'] === '已暂停').children[0]
    check(pausedGlyph.props.style.display === 'flex' && pausedGlyph.props.style.gap === 2 && pausedGlyph.children.length === 2
      && pausedGlyph.children.every(bar => bar.props.style.width === 2 && bar.props.style.height === 6 && bar.props.style.background === 'var(--dsw-alias-label-tertiary)'), 'paused glyph must show two distinct pause bars')
    const pendingGlyph = find(tree, node => node.props?.role === 'img' && node.props['aria-label'] === '待处理').children[0]
    check(pendingGlyph.children.length === 0 && pendingGlyph.props.style.width === 6 && pendingGlyph.props.style.height === 6
      && pendingGlyph.props.style.borderRadius === '50%', 'pending glyph must remain a round idle dot')
    check(!nodes(tree).some(node => ['p', 'details', 'summary'].includes(node.type)), 'legacy panel structure remains')
    todos = todos.map(item => ({ ...item, status: 'completed' }))
    tree = draw()
    check(progress(tree) === '3 已完成', 'completed idle progress changed')
    header(tree).props.onClick()
    tree = draw()
    check(header(tree).props['aria-expanded'] === false && !find(tree, node => node.type === 'ul'), 'collapse button failed')
    header(tree).props.onClick()
    tree = draw()
    check(header(tree).props['aria-expanded'] === true, 'plan must be expanded before clearing')
    todos = []
    check(draw() === null && instance.hookCount() === emptyHooks, 'clearing todos changed hook discipline')
    todos = [{ content: 'New plan', status: 'pending' }]
    tree = draw()
    check(header(tree).props['aria-expanded'] === false && !find(tree, node => node.type === 'ul'), 'new plan inherited the previous expanded state')
  } catch (error) { failures.push(`todo dock: ${error.stack}`) }
}

// Project action pills read their configuration from the session workspace,
// execute one action through the host route, and show the returned output.
{
  const host = {
    actionIssues: ['ignored config issue'],
    actions: [
      { id: 'build', label: '打包', description: 'build it', command: 'npm run build', confirm: false, timeoutMs: 600000 },
      { id: 'push', label: '推送', command: 'git push', confirm: true, timeoutMs: 120000 },
    ],
  }
  const instance = loadClient({ host })
  const component = instance.seats['project-actions']
  const registration = instance.registrations.find(entry => entry.spec.name === 'conversation.input.dock' && entry.spec.id === 'project-actions')
  const check = (condition, message) => { if (!condition) failures.push(`project actions: ${message}`) }
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(nodes) : [node, ...(node.children ?? []).flatMap(nodes)]
  const text = node => typeof node === 'string' ? node : Array.isArray(node)
    ? node.map(text).join('') : node?.children?.map(text).join('') ?? ''
  const find = (tree, predicate) => nodes(tree).find(predicate)
  const props = { sessionId: 'fixture' }
  try {
    check(registration?.spec.order === 1, 'missing input.dock registration')
    check(instance.render(component, props) === null, 'loading state should render nothing')
    await instance.settle()
    let tree = instance.render(component, props)
    const buttons = nodes(tree).filter(node => node.props?.['data-pstack-project-action'])
    check(buttons.length === 2, 'expected two action buttons')
    check(buttons.map(text).join(',').includes('打包,推送'), 'button labels missing')
    check(buttons[0].props.title.includes('build it') && buttons[0].props.title.includes('npm run build'),
      'button tooltip must show description and command together')
    check(!text(tree).includes('配置') && !text(tree).includes('不可用'), 'configuration issues must not render a pill')
    check(host.actionListCalls?.[0]?.url.includes('session=fixture') && host.actionListCalls[0].credentials === 'same-origin', 'action list request missing session')
    buttons[0].props.onClick()
    await instance.settle()
    tree = instance.render(component, props)
    const panel = find(tree, node => node.props?.['data-testid'] === 'pstack-project-action-result')
    check(panel !== undefined, 'result panel missing after action')
    check(text(panel).includes('打包') && text(panel).includes('完成') && text(panel).includes('build ok'), 'result panel content missing')
    check(host.actionRuns?.length === 1 && host.actionRuns[0].id === 'build' && host.actionRuns[0].confirmed === false
      && host.actionRuns[0].scope === 'workspace', 'action run request missing scope/confirmed/id')
  } catch (error) { failures.push(`project actions: ${error.stack}`) }
}

// With no configured actions the composer row stays absent, even when the
// project file has an issue.
{
  const instance = loadClient({ host: { actions: [], actionIssues: ['bad config'] } })
  const component = instance.seats['project-actions']
  if (instance.render(component, { sessionId: 'fixture' }) !== null) failures.push('project actions: loading row should be absent')
  await instance.settle()
  if (instance.render(component, { sessionId: 'fixture' }) !== null) failures.push('project actions: empty action list must hide the row')
}

// A prompt action writes its prompt through the public composer actions and
// submits it; the host shell route is not involved.
{
  const instance = loadClient({ host: { actions: [{ id: 'package', label: '打包', kind: 'prompt', prompt: '按项目 skill 打包', confirm: false }] } })
  const component = instance.seats['project-actions']
  const calls = []
  const props = { sessionId: 'fixture', inputActions: { setDraft: text => calls.push(['draft', text]), submit: () => calls.push(['submit']) } }
  try {
    instance.render(component, props)
    await instance.settle()
    const tree = instance.render(component, props)
    const button = tree.children.find(node => node?.props?.['data-pstack-project-action'] === 'package')
    if (button === undefined) failures.push('project actions: prompt button missing')
    else button.props.onClick()
    if (calls.length !== 2 || calls[0][0] !== 'draft' || calls[0][1] !== '按项目 skill 打包' || calls[1][0] !== 'submit') {
      failures.push('project actions: prompt action did not set and submit the composer draft')
    }
  } catch (error) { failures.push(`project actions prompt: ${error.stack}`) }
}

// A skill action writes `/<skill>` through the public composer actions and
// submits it; the host /actions/run route is not involved.
{
  const host = { actions: [{ id: 'skill-h133-package', label: 'H133 打包', description: '打包并部署', kind: 'skill', skill: 'h133-package', confirm: false }] }
  const instance = loadClient({ host })
  const component = instance.seats['project-actions']
  const calls = []
  const props = { sessionId: 'fixture', inputActions: { setDraft: text => calls.push(['draft', text]), submit: () => calls.push(['submit']) } }
  try {
    instance.render(component, props)
    await instance.settle()
    const tree = instance.render(component, props)
    const button = tree.children.find(node => node?.props?.['data-pstack-project-action'] === 'skill-h133-package')
    if (button === undefined) failures.push('project actions: skill button missing')
    else button.props.onClick()
    if (calls.length !== 2 || calls[0][0] !== 'draft' || calls[0][1] !== '/h133-package' || calls[1][0] !== 'submit') {
      failures.push('project actions: skill action did not set /<skill> and submit')
    }
    if ((host.actionRuns ?? []).length !== 0) failures.push('project actions: skill action must not call /actions/run')
  } catch (error) { failures.push(`project actions skill: ${error.stack}`) }
}

// A host-written action must appear in the composer without a page reload:
// an empty list is loaded once, then a periodic poll (or a focus refresh)
// picks up the new pill inside the still-mounted component. A transient
// fetch failure keeps the last ready pills, and a successful empty list
// clears them.
{
  const host = { actions: [], actionIssues: [] }
  const instance = loadClient({ host })
  const component = instance.seats['project-actions']
  const props = { sessionId: 'fixture' }
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(nodes) : [node, ...(node.children ?? []).flatMap(nodes)]
  const buttons = tree => nodes(tree).filter(node => node.props?.['data-pstack-project-action'])
  const check = (condition, message) => { if (!condition) failures.push(`project actions poll: ${message}`) }
  try {
    instance.render(component, props)
    await instance.settle()
    check(instance.render(component, props) === null, 'empty list must hide the row before a refresh')
    const hookCount = instance.hookCount()
    host.actions = [{ id: 'deploy', label: '部署', command: 'npm run deploy', confirm: false }]
    instance.advanceTime(2000)
    await instance.settle()
    const tree = instance.render(component, props)
    check(instance.hookCount() === hookCount, 'a poll changed Hook order (remounted)')
    check(buttons(tree).length === 1 && buttons(tree)[0].props['data-pstack-project-action'] === 'deploy', 'poll did not render the newly written pill')
    host.rejectActions = true
    instance.advanceTime(2000)
    await instance.settle()
    const preserved = instance.render(component, props)
    check(buttons(preserved).length === 1 && buttons(preserved)[0].props['data-pstack-project-action'] === 'deploy', 'a transient error blanked the existing pill')
    host.rejectActions = false
    host.actions = []
    instance.dispatch('focus', {})
    await instance.settle()
    check(instance.render(component, props) === null, 'a focus refresh missed the host clearing the action list')
    instance.unmount()
    check(instance.timerCount() === 0, 'unmount left a project actions poll scheduled')
    check(instance.listenerCount() === 0, 'unmount left project actions listeners')
  } catch (error) { failures.push(`project actions poll: ${error.stack}`) }
}

for (const key of [`${PACKAGE_NAME}#skill-pstack`, PACKAGE_NAME, 'dsh-pstack#skill-pstack', 'dsh-pstack']) {
  const component = seats[key]
  if (component === undefined) continue
  for (const view of ['summary', 'page']) {
    try {
      render(component, { view })
      await settle()
      render(component, { view })
    } catch (error) {
      failures.push(`${key} ${view}: ${error.message}`)
    }
  }
}

const mark = seats['dsh-pstack-mode-mark']
const card = seats[`${PACKAGE_NAME}#skill-pstack`]
if (mark !== undefined) {
  // The host's recorded mode decides; the composer and the remembered note are the
  // only other sources. The transcript is not read.
  const cases = [
    ['host says entered', { mode: 'on' }, '', 'shown'],
    ['host says exited', { mode: 'off' }, '', 'hidden'],
    ['nothing recorded, command in the box', {}, 'pstack', 'shown'],
    ['nothing recorded, exit in the box', {}, 'pstack-off', 'hidden'],
    ['nothing recorded, nothing typed', {}, '', 'hidden'],
    ['typed entry outranks an old host exit', { mode: 'off' }, 'pstack', 'shown'],
    ['a typed exit outranks an old host note', { mode: 'on' }, 'pstack-off', 'hidden'],
  ]
  for (const [label, host, draft, expected] of cases) {
    const instance = loadClient({ host })
    try {
      const props = {
        sessionId: 'fixture',
        useInput: (select) => select({ draft: draft === '' ? '' : `\uFFFC${draft} ` }),
        useSessions: (select) => select({ id: 'fixture', status: 'idle' }),
      }
      instance.render(instance.seats['dsh-pstack-mode-mark'], props)
      await instance.settle()
      const tree = instance.render(instance.seats['dsh-pstack-mode-mark'], props)
      const shown = tree !== null && tree !== undefined ? 'shown' : 'hidden'
      if (shown !== expected) failures.push(`mark ${label}: expected ${expected}, got ${shown}`)
    } catch (error) {
      failures.push(`mark ${label}: ${error.message}`)
    }
  }
}

for (const gate of ['per-task', 'always']) {
  for (const [label, host, expected] of [
    ['nothing recorded', {}, gate === 'always' ? 'shown' : 'hidden'],
    ['host says entered', { mode: 'on' }, 'shown'],
    ['host says exited', { mode: 'off' }, 'hidden'],
  ]) {
    const instance = loadClient({ gate, host })
    try {
      const props = {
        sessionId: 'fixture',
        useInput: (select) => select({ draft: '' }),
        useSessions: (select) => select({ id: 'fixture', status: 'idle' }),
      }
      instance.render(instance.seats['dsh-pstack-mode-mark'], props)
      await instance.settle()
      const tree = instance.render(instance.seats['dsh-pstack-mode-mark'], props)
      const shown = tree !== null && tree !== undefined ? 'shown' : 'hidden'
      if (shown !== expected) failures.push(`${gate} ${label}: expected ${expected}, got ${shown}`)
    } catch (error) {
      failures.push(`${gate} ${label}: ${error.message}`)
    }
  }
}

// Host selector props are Hooks. Hidden/visible and idle/busy transitions must
// subscribe in the same order; pure selector stubs did not catch this regression.
{
  const instance = loadClient()
  const mark = instance.seats['dsh-pstack-mode-mark']
  let draft = '', running = false
  const props = {
    sessionId: 'hook-session',
    useInput: select => instance.snapshot(select, { draft }),
    useSession: select => instance.snapshot(select, { running: false }),
    useSessions: select => instance.snapshot(select, { byId: {} }),
    useSessionStatus: select => instance.snapshot(select, new Map([['hook-session', { running }]])),
  }
  const initial = instance.render(mark, props)
  const hookCount = instance.hookCount()
  if (initial !== null) failures.push('an unentered hook-backed mark is visible')
  await instance.settle()
  for (const [input, active, busy] of [['/pstack', true, false], ['/pstack', true, true], ['/pstack', true, false], ['/pstack-off', false, false]]) {
    draft = input; running = busy
    const tree = instance.render(mark, props)
    if (instance.hookCount() !== hookCount) failures.push(`mark changed Hook order for ${input} (running=${busy})`)
    if ((tree !== null) !== active) failures.push(`hook-backed mark has wrong visibility for ${input}`)
    if (active && !JSON.stringify(tree).includes(busy ? '执行中' : '空闲中')) failures.push('mark ignored the native session-status Map')
  }
  instance.unmount()
}

// The overall conversation total replaces the built-in composer usage pill.
{
  const instance = loadClient()
  const usage = instance.seats['usage']
  if (typeof usage !== 'function') {
    failures.push('no component registered for the composer usage cell')
  } else {
    try {
      const props = { sessionId: 'usage-session', useProjection: () => undefined }
      instance.render(usage, props)
      await instance.settle()
      let tree = instance.render(usage, props)
      let json = JSON.stringify(tree)
      for (const text of ['1.2M tok', '缓存命中 99.9%']) {
        if (!json.includes(text)) failures.push(`composer usage pill did not render ${text}`)
      }
      if (json.includes('pstack总用量')) failures.push('composer usage pill still says pstack总用量')
      const find = (node, predicate, out = []) => {
        if (!node || typeof node !== 'object') return out
        if (predicate(node)) out.push(node)
        for (const child of node.children ?? []) find(child, predicate, out)
        return out
      }
      const button = find(tree, node => node?.type === 'button' && node?.props?.['aria-haspopup'] === 'dialog')[0]
      if (!button) failures.push('composer usage pill has no dialog button')
      else {
        button.props.onClick()
        tree = instance.render(usage, props)
        json = JSON.stringify(tree)
        for (const text of ['Token 用量', '1,234,567 tokens', '按模型', '按会话', 'Worker A',
          'deepseek-official/deepseek-flash', 'openai/gpt-6.1-sol', '缓存写入', '本次对话 · 2 个会话 · 1 个子代理']) {
          if (!json.includes(text)) failures.push(`composer usage dialog did not render ${text}`)
        }
        if (find(tree, node => node?.props?.role === 'dialog').length !== 1) failures.push('composer usage dialog is not rendered once')
      }
      instance.unmount()
      if (instance.timerCount() !== 0) failures.push('unmount left a composer usage poll scheduled')
    } catch (error) {
      failures.push(`composer usage pill: ${error.message}`)
    }
  }
}

// The assistant action row shows only this turn's consumption for pstack sessions.
{
  const instance = loadClient()
  const usage = instance.seats['pstack-usage']
  if (typeof usage !== 'function') {
    failures.push('no component registered for the assistant-action usage cell')
  } else {
    try {
      const snapshot = {
        order: ['assistant-1'],
        nodes: { get: key => key === 'assistant-1'
          ? { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'message-1' } } } }
          : undefined },
      }
      const props = {
        sessionId: 'usage-session',
        messageId: 'message-1',
        useChat: select => select(snapshot),
        useProjection: () => undefined,
      }
      instance.render(usage, props)
      await instance.settle()
      let tree = instance.render(usage, props)
      let json = JSON.stringify(tree)
      for (const text of ['本轮 1.2M tok', '缓存命中 99.9%']) {
        if (!json.includes(text)) failures.push(`turn usage pill did not render ${text}`)
      }
      const find = (node, predicate, out = []) => {
        if (!node || typeof node !== 'object') return out
        if (predicate(node)) out.push(node)
        for (const child of node.children ?? []) find(child, predicate, out)
        return out
      }
      const button = find(tree, node => node?.type === 'button' && node?.props?.['aria-haspopup'] === 'dialog')[0]
      if (!button) failures.push('turn usage pill has no dialog button')
      else {
        if (button.props['data-pstack-usage-trigger'] !== 'turn') failures.push('turn usage trigger has no merge marker')
        button.props.onClick()
        tree = instance.render(usage, props)
        json = JSON.stringify(tree)
        for (const text of ['本轮 Token 用量', '1,234,567 tokens', '第 1 轮 · 1 个子代理', 'Worker A',
          'deepseek-official/deepseek-flash', 'openai/gpt-6.1-sol', '缓存写入']) {
          if (!json.includes(text)) failures.push(`turn usage dialog did not render ${text}`)
        }
        if (find(tree, node => node?.props?.role === 'dialog').length !== 1) failures.push('turn usage dialog is not rendered once')
      }
      if (tree?.type !== 'span' || tree.props?.['data-pstack-usage-wrap'] !== 'turn') failures.push('turn usage wrapper has no merge marker')
      const mergeStyle = instance.styles.find(style => style.id === 'dsh-pstack-usage-merge')?.textContent ?? ''
      if (mergeStyle !== '[data-turn-tail]:has([data-pstack-usage-wrap="turn"]) [data-clock="end"] > span:last-child > span:has(> button[aria-haspopup="dialog"]:not([data-pstack-usage-trigger])) { display: none !important; }') {
        failures.push('usage merge style does not target only the built-in turn usage panel alongside our wrapper')
      }
      tree = instance.render(usage, { ...props, messageId: 'message-old' })
      if (tree !== null) failures.push('turn usage pill stayed visible outside the timeline')
      instance.unmount()
      if (instance.timerCount() !== 0) failures.push('unmount left a turn usage poll scheduled')
    } catch (error) {
      failures.push(`turn usage pill: ${error.message}`)
    }
  }
}

// Without a marked wrapper, the merge selector leaves the built-in pill alone.
for (const [label, usagePayload] of [
  ['non-pstack', { ...USAGE_PAYLOAD, pstack: false }],
  ['missing turn', { ...USAGE_PAYLOAD, turns: [] }],
  ['empty turn', { ...USAGE_PAYLOAD, turns: [{ ...USAGE_PAYLOAD.turns[0], totalTokens: 0 }] }],
]) {
  const instance = loadClient({ host: { usage: usagePayload } })
  const usage = instance.seats['pstack-usage']
  if (typeof usage === 'function') {
    try {
      const snapshot = {
        order: ['assistant-1'],
        nodes: { get: key => key === 'assistant-1'
          ? { kind: 'turn-tail', data: { turn: 1, closing: { finalNode: { messageId: 'message-1' } } } }
          : undefined },
      }
      const props = {
        sessionId: 'usage-session', messageId: 'message-1',
        useChat: select => select(snapshot), useProjection: () => undefined,
      }
      instance.render(usage, props)
      await instance.settle()
      if (instance.render(usage, props) !== null) failures.push(`${label}: turn usage pill rendered a wrapper without pstack turn data`)
      instance.unmount()
      if (instance.timerCount() !== 0) failures.push('unmount left a non-pstack usage poll scheduled')
    } catch (error) {
      failures.push(`${label} turn usage: ${error.message}`)
    }
  }
}

// The pool columns: three of them, each with an add button that opens an inline picker.
if (card !== undefined) {
  try {
    const byTag = (node, tag, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (node.type === tag) out.push(node)
      for (const child of node.children ?? []) byTag(child, tag, out)
      return out
    }
    const addButtons = byTag(render(card, { view: 'page' }), 'button')
      .filter((node) => (node.children ?? []).includes('添加模型'))
    if (addButtons.length !== 3) failures.push(`pools: expected three add buttons, found ${addButtons.length}`)
    else {
      addButtons[0].props.onClick()
      const opened = JSON.stringify(render(card, { view: 'page' }))
      if (!opened.includes('添加模型')) failures.push('pools: the inline picker did not open')
      // the inline picker must offer all three choices, not just provider and model
      if (!opened.includes('推理强度')) failures.push('pools: the inline picker has no reasoning level select')
    }
  } catch (error) {
    failures.push(`pools: ${error.message}`)
  }
}

// The animated icon, not its surrounding label or popup, owns a fresh 5s dwell.
{
  const instance = loadClient({ host: { mode: 'on' } }), mark = instance.seats['dsh-pstack-mode-mark']
  let running = true
  const props = { sessionId: 'avatar-hover', input: { draft: '/pstack' }, useSession: select => select({ running }) }
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  const render = () => instance.render(mark, props)
  const icon = () => nodes(render()).find(node => typeof node.props?.onMouseEnter === 'function')
  const preview = () => nodes(render()).find(node => node.props?.['aria-label'] === 'pstack 动画预览')
  const target = { isConnected: true, getBoundingClientRect: () => ({ left: 10, top: 500, bottom: 518, width: 18 }) }
  render(); await instance.settle()
  if (render().props.onMouseEnter || !icon() || icon().props.style.width !== 18) failures.push('avatar dwell is not limited to the small icon')
  icon().props.onMouseEnter({ currentTarget: target })
  instance.advanceTime(4999)
  if (preview()) failures.push('avatar preview appeared before 5 seconds')
  icon().props.onMouseLeave()
  instance.advanceTime(1)
  if (preview()) failures.push('leaving early did not cancel avatar preview')
  icon().props.onMouseEnter({ currentTarget: target })
  instance.advanceTime(4999)
  if (preview()) failures.push('re-entry reused the previous dwell time')
  instance.advanceTime(1)
  let popup = preview()
  if (!popup || popup.props.style.width !== 200 || popup.props.style.position !== 'fixed' || popup.props.style.pointerEvents !== 'none') failures.push('5-second avatar preview is missing or can capture the pointer')
  if (popup?.props.style.left !== 8 || popup.props.style.top >= 500) failures.push('avatar preview leaves the viewport')
  const originalSource = popup?.children[0].props.src ?? ''
  if (!originalSource.startsWith('data:image/gif;base64,') || !Buffer.from(originalSource.split(',')[1] ?? '', 'base64').equals(readFileSync(join(ROOT, 'assets/avatar/lauren-tan-original.gif')))
    || originalSource === icon().children[0].props.src
    || popup.children[0].props.style.objectFit !== 'contain' || popup.children[0].props.style.borderRadius !== 0) failures.push('avatar preview does not use the uncropped original GIF')
  icon().props.onMouseLeave()
  if (preview()) failures.push('avatar preview did not disappear immediately on icon leave')
  icon().props.onMouseEnter({ currentTarget: target })
  if (preview()) failures.push('avatar preview reopened without another 5-second dwell')
  instance.advanceTime(5000)
  if (!preview()) failures.push('avatar preview did not open on a subsequent full dwell')
  running = false; render()
  if (preview()) failures.push('avatar preview survived the end of animation')
  icon().props.onMouseEnter({ currentTarget: target }); instance.advanceTime(5000)
  if (preview()) failures.push('idle avatar can open the animated preview')
  running = true; render()
  icon().props.onMouseEnter({ currentTarget: target }); instance.advanceTime(2500)
  props.sessionId = 'different-hover-session'; render(); instance.advanceTime(5000)
  if (preview()) failures.push('a previous session hover opened in the new session')
  target.getBoundingClientRect = () => ({ left: 1000, top: 20, bottom: 38, width: 18 })
  icon().props.onMouseEnter({ currentTarget: target }); instance.advanceTime(5000)
  popup = preview()
  if (popup?.props.style.left !== 816 || popup.props.style.top !== 48) failures.push('avatar preview does not stay within the top/right viewport edges')
  props.input.draft = '/pstack-off'; render(); instance.advanceTime(5000)
  if (render() !== null) failures.push('avatar preview survived pstack-off')
  props.input.draft = '/pstack'; render()
  icon().props.onMouseEnter({ currentTarget: target })
  instance.unmount(); instance.advanceTime(5000)
  if (instance.timerCount() !== 0) failures.push('unmount left an avatar hover timer')
}

// Task mode belongs to the current conversation, and leaves the pstack gate alone.
{
  const host = { mode: 'on', taskMode: false }
  const instance = loadClient({ host }), mark = instance.seats['dsh-pstack-mode-mark']
  const props = { sessionId: 'task-session', input: { draft: '' } }
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  const render = () => instance.render(mark, props)
  const find = predicate => nodes(render()).find(predicate)
  const trigger = () => find(node => node.props?.['data-pstack-mode-trigger'] === '')
  const chevron = () => nodes(trigger()).find(node => node.props?.['data-pstack-mode-chevron'] === '')
  const control = () => find(node => node.props?.role === 'switch')
  const switchTrack = () => nodes(control()).find(node => node.props?.['aria-hidden'] === true)
  let triggerRect = { left: 1000, top: 740, bottom: 760 }
  const target = { getBoundingClientRect: () => triggerRect, contains: value => value === target }
  const open = () => { trigger().props.ref(target); trigger().props.onClick({ currentTarget: target }); render() }
  render(); await instance.settle()
  if (trigger()?.type !== 'button' || trigger().props['aria-haspopup'] !== 'dialog' || trigger().props['aria-expanded'] !== false) failures.push('task menu trigger lacks button semantics')
  if (trigger()?.props.className !== 'pstack-mode-trigger' || 'background' in trigger().props.style || 'color' in trigger().props.style) failures.push('task menu trigger overrides its interaction styles')
  const closedChevron = chevron()
  if (closedChevron?.type !== 'svg' || closedChevron.props.className !== 'pstack-mode-chevron'
    || closedChevron.props.width !== 14 || closedChevron.props.height !== 14 || closedChevron.props.viewBox !== '1 1 14 14'
    || closedChevron.props.fill !== 'none' || closedChevron.props.stroke !== 'currentColor' || closedChevron.props.strokeWidth !== 1.2
    || closedChevron.props.strokeLinecap !== 'round' || closedChevron.props.strokeLinejoin !== 'round'
    || closedChevron.props['aria-hidden'] !== 'true' || closedChevron.props.style?.flexShrink !== 0
    || closedChevron.children[0]?.props.d !== 'M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6') failures.push('task menu trigger lacks its closed decorative chevron')
  const modeStyles = nodes(render()).filter(node => node.type === 'style').flatMap(node => node.children).join('\n')
  if (!/\.pstack-mode-chevron\s*\{\s*flex: 0 0 auto;\s*color: var\(--dsw-alias-label-caption, currentColor\);\s*transition: transform 120ms ease;\s*\}/.test(modeStyles)
    || !/\.pstack-mode-chevron-open\s*\{\s*transform: rotate\(180deg\);\s*\}/.test(modeStyles)
    || !/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.pstack-mode-chevron\s*\{\s*transition: none;\s*\}\s*\}/.test(modeStyles)) failures.push('task menu chevron lacks rotation, transition or reduced-motion styles')
  if (!modeStyles.includes('.pstack-mode-trigger { background: transparent; color: inherit; }')
    || !/@media \(hover: hover\)\s*\{\s*\.pstack-mode-trigger:hover\s*\{\s*background: var\(--dsw-alias-interactive-bg-hover, rgba\(127,127,127,0\.18\)\);\s*color: var\(--dsw-alias-label-secondary, inherit\);\s*\}\s*\}\s*\.pstack-mode-trigger:focus-visible,/.test(modeStyles)
    || !/\.pstack-mode-trigger:focus-visible,\s*\.pstack-mode-trigger\[aria-expanded="true"\]\s*\{\s*background: var\(--dsw-alias-interactive-bg-hover, rgba\(127,127,127,0\.18\)\);\s*color: var\(--dsw-alias-label-secondary, inherit\);/.test(modeStyles)
    || !/\.pstack-mode-trigger:focus-visible\s*\{\s*outline: 2px solid var\(--dsw-alias-brand-primary, #7daaff\);\s*outline-offset: -2px;/.test(modeStyles)) failures.push('task menu trigger lacks guarded hover, focus-visible or expanded styles')
  open()
  if (chevron()?.props.className !== 'pstack-mode-chevron pstack-mode-chevron-open') failures.push('task menu chevron did not rotate when opened')
  let popup = find(node => node.props?.['data-pstack-mode-menu'] === '')
  if (!popup || !JSON.stringify(popup).includes('多会话任务模式') || control()?.props['aria-checked'] !== false) failures.push('task menu lacks its initially off switch')
  if (switchTrack()?.props.style?.background !== 'var(--dsw-alias-label-quaternary, #5a5a5a)') failures.push('off task switch lost its neutral track background')
  if (popup?.props.style.left + popup?.props.style.width !== 1016 || popup?.props.style.width !== 260) failures.push('task menu leaves horizontal viewport bounds')
  if (popup?.props.style.position !== 'fixed' || popup?.props.style.bottom !== 768 - triggerRect.top + 6
    || popup?.props.style.top !== undefined || popup?.props.style.maxHeight !== triggerRect.top - 14) failures.push('task menu is not anchored just above its trigger')
  const inside = {}, popupTarget = { contains: value => value === inside || value === popupTarget }
  popup?.props.ref(popupTarget)
  instance.dispatch('pointerdown', { target: inside }); render()
  if (!control()) failures.push('inside pointerdown closed task menu')
  for (const target of [inside, popupTarget]) {
    instance.dispatch('scroll', { target }); render()
    if (!control()) failures.push('inside popup scroll closed task menu')
  }
  let finish
  host.taskModeWait = () => new Promise(resolve => { finish = resolve })
  const saving = control().props.onClick()
  if (!control().props.disabled || !control().props['aria-busy']) failures.push('task mode save is not disabled while pending')
  await control().props.onClick()
  if (host.taskModePosts?.length !== 1) failures.push('task mode submitted a duplicate pending request')
  finish(); await saving; delete host.taskModeWait
  if (JSON.stringify(host.taskModePosts[0]) !== JSON.stringify({ session: 'task-session', enabled: true, credentials: 'same-origin', method: 'POST' })) failures.push('task mode sent wrong POST contract')
  if (control()?.props['aria-checked'] !== true || host.mode !== 'on' || !trigger().props['aria-expanded']) failures.push('task save failed to update the open menu or changed pstack')
  if (control()?.props['aria-checked'] !== true || !switchTrack()?.props.style?.background?.includes('--dsw-alias-state-success-primary')) failures.push('on task switch lacks its success track background')
  instance.advanceTime(220)
  if (control()?.props['aria-checked'] !== true) failures.push('successful task mode change bounced back')
  host.goals = [{ id: 'G-1', title: 'Intake', revision: 2, status: 'approval', criteria: ['works'], tasks: [
    { id: 'task-1', title: 'Implement', mode: 'lite', status: 'parked', writeScopes: [] }],
    approvals: [{ id: 'question', kind: 'upgrade', taskIds: ['task-1'], status: 'pending', question: 'Need review' }] }]
  const center = () => {
    const component = find(node => node.type?.name === 'TaskCenter')
    return nodes(component?.type(component.props))
  }
  center()
  await instance.settle()
  if (center().some(node => node.children.includes('允许开启 /pstack') || node.children.includes('保持 Lite'))) {
    failures.push('task center duplicates native approval controls')
  }
  const card = instance.registrations.find(row => row.spec.name === 'conversation.composer')
  let answer
  const item = { id: 'pstack-approval-demo', question: 'Approval', detail: 'Details',
    intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }
  const pending = { key: 'question', kind: 'question', questions: [item],
    snapshot: () => ({ channel: 'live', closed: false }), answer: async value => { answer = value.answers[0] } }
  const matched = card.spec.select({ pendingInteraction: pending })
  if (!matched || card.spec.select({ pendingInteraction: { ...pending, questions: [{ ...item, id: 'another-plugin' }] } }) ||
    card.spec.select({ pendingInteraction: { ...pending, questions: [{ ...item, intent: undefined }] } })) failures.push('incorrect approval routing')
  const native = card.component({ matched, renderFactorySlot: (slot, input) => ({ slot, ...input }) })
  if (native.slot !== 'conversation.approval.card' || !native.canAnswer()) failures.push('missing DSH approval card')
  await native.onAllow()
  if (answer.id !== item.id || answer.selected[0] !== item.intent.approve) failures.push('incorrect approval answer')
  await native.onReject()
  if (answer.id !== item.id || answer.selected[0] !== item.intent.reject) failures.push('incorrect rejection answer')
  // A transient poll failure surfaces, then clears on the next successful poll
  // instead of leaving a sticky error.
  host.rejectGoals = true
  instance.advanceTime(3000); await instance.settle()
  if (!center().some(node => node.props?.role === 'alert')) failures.push('task center did not surface a transient polling error')
  host.rejectGoals = false
  instance.advanceTime(3000); await instance.settle()
  if (center().some(node => node.props?.role === 'alert')) failures.push('task center retained a stale polling error after a successful refresh')
  // An action error is tracked separately from poll errors: a later transient
  // poll failure must not overwrite it, and a successful poll must not clear it
  // before the next action replaces it.
  host.rejectGoalAction = true
  center().find(node => node.type === 'button' && node.children.includes('取消')).props.onClick()
  await instance.settle()
  if (!center().some(node => node.props?.role === 'alert')) failures.push('task center did not surface an action error')
  host.rejectGoals = true
  instance.advanceTime(3000); await instance.settle()
  if (!center().some(node => node.props?.role === 'alert')) failures.push('a transient poll failure erased the action error')
  host.rejectGoals = false
  instance.advanceTime(3000); await instance.settle()
  if (!center().some(node => node.props?.role === 'alert')) failures.push('a successful poll cleared the action error early')
  host.rejectGoalAction = false
  center().find(node => node.type === 'button' && node.children.includes('取消')).props.onClick()
  await instance.settle()
  if (center().some(node => node.props?.role === 'alert')) failures.push('a new action did not clear the action error')
  for (const cause of ['busy', 'participants', 'host']) {
    props.useSessionStatus = () => cause === 'busy' ? 'running' : 'idle'
    host.execution = { participants: cause === 'participants' ? [{ id: 'worker' }] : [] }
    host.taskSwitchLocked = cause === 'host'
    host.taskSwitchLockedReason = host.taskSwitchLocked ? '任务执行中，暂不能切换' : ''
    instance.poll(); await instance.settle()
    const before = host.taskModePosts.length
    if (!control()?.props.disabled || control()?.props.style.cursor !== 'not-allowed' || control()?.props['aria-busy']) failures.push(`${cause} did not lock the task switch with idle save semantics`)
    await control().props.onClick()
    if (host.taskModePosts.length !== before) failures.push(`${cause} task switch click sent a POST`)
  }
  props.useSessionStatus = () => 'idle'
  host.execution = null; host.taskSwitchLocked = false; host.taskSwitchLockedReason = ''
  instance.poll(); await instance.settle()
  if (control()?.props.disabled || control()?.props.style.cursor !== 'pointer') failures.push('task switch stayed locked after execution cleared')
  let finishOldPoll
  host.modeResponse = () => new Promise(resolve => { finishOldPoll = resolve })
  instance.poll(); await instance.settle()
  host.rejectTaskMode = true
  host.rejectTaskModeStatus = 409
  await control().props.onClick()
  if (control()?.props['aria-checked'] !== false || !control()?.props['aria-busy']) failures.push('task mode failure skipped its optimistic animation')
  instance.advanceTime(220)
  if (control()?.props['aria-checked'] !== true || find(node => node.props?.role === 'alert') || JSON.stringify(render()).includes('Task mode save failed')) failures.push('task mode failure failed to bounce back silently')
  finishOldPoll({ ok: true, json: async () => ({ mode: 'on', taskMode: false, taskModeAvailable: true, taskSwitchLocked: false, execution: null }) })
  delete host.modeResponse
  await instance.settle(); render()
  if (find(node => node.props?.role === 'alert') || !control()?.props.disabled || control()?.props['aria-checked'] !== true) failures.push('a poll issued before 409 unlocked the switch or overwrote task mode')
  const postsAfterConflict = host.taskModePosts.length
  await control().props.onClick()
  if (host.taskModePosts.length !== postsAfterConflict) failures.push('409 allowed another toggle before a fresh successful poll')
  instance.poll(); await instance.settle(); render()
  if (find(node => node.props?.role === 'alert') || control()?.props.disabled) failures.push('an idle poll retained a stale 409 error after a short task')
  await control().props.onClick()
  instance.advanceTime(220)
  if (find(node => node.props?.role === 'alert') || !control()?.props.disabled) failures.push('a new 409 failed to retain its silent execution lock')
  host.taskSwitchLocked = true
  host.taskSwitchLockedReason = '任务执行中，暂不能切换'
  instance.poll(); await instance.settle(); render()
  if (find(node => node.props?.role === 'alert') || !control()?.props.disabled
    || JSON.stringify(render()).includes('任务执行中，暂不能切换')) failures.push('a locked poll rendered an error hint or failed to keep the switch disabled')
  host.taskSwitchLocked = false
  host.taskSwitchLockedReason = ''
  instance.poll(); await instance.settle(); render()
  if (find(node => node.props?.role === 'alert')) failures.push('resolved host lock retained a stale 409 error')
  instance.dispatch('keydown', { key: 'Escape' }); render()
  if (control() || trigger().props['aria-expanded']) failures.push('Escape did not close task menu')
  if (chevron()?.props.className !== 'pstack-mode-chevron') failures.push('task menu chevron did not reset when closed')
  triggerRect = { left: 1000, top: 20, bottom: 40 }
  open()
  popup = find(node => node.props?.['data-pstack-mode-menu'] === '')
  if (popup?.props.style.position !== 'fixed' || popup?.props.style.top !== triggerRect.bottom + 6
    || popup?.props.style.bottom !== undefined || popup?.props.style.maxHeight !== 768 - triggerRect.bottom - 14
    || popup?.props.style.left + popup?.props.style.width !== 1016) failures.push('top-edge task menu is not anchored below its trigger within the viewport')
  instance.dispatch('keydown', { key: 'Escape' }); render()
  open(); instance.dispatch('pointerdown', { target: {} }); render()
  if (control()) failures.push('outside pointerdown did not close task menu')
  open(); instance.dispatch('scroll', { target: {} }); render()
  if (control() || trigger().props['aria-expanded']) failures.push('outside scroll did not close task menu')
  host.rejectTaskMode = false; host.taskMode = false
  instance.poll(); await instance.settle(); open()
  if (control()?.props['aria-checked'] !== false) failures.push('mode polling missed task mode changes')
  host.taskModeAvailable = false; host.taskSwitchLocked = true; host.taskSwitchLockedReason = 'DSH worktree service is not loaded'
  instance.poll(); await instance.settle(); render()
  const postsBeforeUnavailable = host.taskModePosts.length
  if (control()?.props.disabled || control()?.props.style.cursor !== 'pointer') failures.push('unavailable task service disabled the switch')
  await control().props.onClick()
  if (control()?.props['aria-checked'] !== true || !control()?.props['aria-busy'] || !control()?.props.disabled) failures.push('unavailable task service skipped its opening animation or pending guard')
  await control().props.onClick()
  instance.advanceTime(100)
  if (control()?.props['aria-checked'] !== true) failures.push('unavailable task switch bounced back before its opening animation completed')
  instance.advanceTime(120)
  if (control()?.props['aria-checked'] !== false || control()?.props['aria-busy'] || control()?.props.disabled) failures.push('unavailable task switch did not return to its real off state')
  if (host.taskModePosts.length !== postsBeforeUnavailable || find(node => node.props?.role === 'alert')
    || JSON.stringify(render()).includes('DSH worktree service') || host.consoleErrors?.length) failures.push('unavailable task switch displayed/logged an error or sent a redundant request')
  props.useSessionStatus = () => 'running'; render()
  if (!control()?.props.disabled) failures.push('unavailable task service bypassed a running session lock')
  props.useSessionStatus = () => 'idle'; host.taskModeAvailable = true
  host.taskSwitchLocked = true; host.taskSwitchLockedReason = 'old session lock'
  instance.poll(); await instance.settle()
  if (!control()?.props.disabled) failures.push('host lock did not update on a later poll')
  props.sessionId = 'other-task-session'; render()
  if (control()) failures.push('task menu leaked across session change')
  host.taskSwitchLocked = false; host.taskSwitchLockedReason = ''
  await instance.settle(); open()
  if (control()?.props['aria-checked'] !== false) failures.push('new conversation inherited task mode')
  if (control()?.props.disabled || JSON.stringify(render()).includes('old session lock')) failures.push('new conversation inherited the old switch lock')
  host.taskModeAvailable = false; host.taskSwitchLocked = true
  instance.poll(); await instance.settle(); await control().props.onClick()
  props.sessionId = 'rebound-cleanup-session'; render()
  instance.advanceTime(220); await instance.settle(); open()
  if (control()?.props['aria-checked'] !== false || control()?.props['aria-busy']) failures.push('pending rebound leaked into the new conversation')
  await control().props.onClick()
  instance.unmount()
  if (instance.listenerCount() || instance.timerCount()) failures.push('task menu left listeners or timers after unmount')
}

// Budget only the plugin's own width; the surrounding controls remain untouched.
{
  const instance = loadClient({ host: { mode: 'on', execution: { coordinator: 'deepseek/flash', participants: [] } } }), mark = instance.seats['dsh-pstack-mode-mark']
  const props = { sessionId: 'mode-width', input: { draft: '/pstack' }, useSessionStatus: () => 'running' }
  let right = 800, peerWidth = 100, visible = true
  const group = { computedStyle: Object.freeze({ display: 'flex' }), parentElement: null, contains: () => true }
  const peer = { computedStyle: Object.freeze({ get display() { return visible ? 'flex' : 'none' }, marginLeft: '999px' }),
    style: Object.freeze({ marginLeft: 'auto' }), contains: () => false, getBoundingClientRect: () => ({ width: peerWidth }) }
  const row = { computedStyle: Object.freeze({ display: 'flex', paddingRight: '8px', columnGap: '12px' }),
    children: [group, peer], parentElement: null, getBoundingClientRect: () => ({ right }) }
  group.parentElement = row
  const node = { isConnected: true, parentElement: group, getBoundingClientRect: () => ({ left: 200 }) }
  let tree = instance.render(mark, props)
  await instance.settle()
  tree.props.ref(node); instance.render(mark, props); tree = instance.render(mark, props)
  if (tree.props.style.width !== 480 || tree.props.style.flexWrap !== 'nowrap' || tree.props.style.overflow !== 'hidden') failures.push('mode width does not consume just the remaining single-line allocation')
  const modeTrigger = tree.children.find(child => child?.props?.['data-pstack-mode-trigger'] === '')
  const marquee = modeTrigger?.children.find(child => child?.type?.name === 'ModelName')
  if (!marquee?.props.content || marquee.props.content.props['data-pstack-execution-line'] !== '') failures.push('execution details are not in the measured marquee')
  if (marquee?.props.content.children.some(child => child?.props?.onMouseEnter)) failures.push('avatar moved into the scrolling area')
  if (tree.children.some(child => child?.type?.name === 'ModelName') || modeTrigger?.type !== 'button'
    || !modeTrigger.children.some(child => child?.props?.onMouseEnter && child.children.some(icon => icon?.type === 'img'))
    || !modeTrigger.children.includes('执行中') || !modeTrigger.children.some(child => child?.props?.['data-pstack-mode-chevron'] === '')
    || modeTrigger.children.indexOf(marquee) <= modeTrigger.children.findIndex(child => child?.props?.['data-pstack-mode-chevron'] === '')) failures.push('full-width trigger does not contain avatar, status, chevron and model information in order')
  if (modeTrigger?.props.style.display !== 'flex' || modeTrigger.props.style.flex !== '1 1 auto' || modeTrigger.props.style.minWidth !== 0
    || modeTrigger.props.style.width !== '100%' || modeTrigger.props.style.boxSizing !== 'border-box' || modeTrigger.props.style.overflow !== 'hidden'
    || modeTrigger.props.style.whiteSpace !== 'nowrap' || modeTrigger.props.style.padding !== '2px 4px'
    || tree.props.style.gap) failures.push('task trigger does not cover the entire allocated plugin width with compact padding')
  const triggerTarget = { getBoundingClientRect: () => ({ left: 200, top: 500, bottom: 525 }) }
  modeTrigger.props.ref(triggerTarget)
  modeTrigger.props.onClick({ currentTarget: triggerTarget, target: marquee })
  tree = instance.render(mark, props)
  if (!tree.children.find(child => child?.props?.['data-pstack-mode-trigger'] === '')?.props['aria-expanded']
    || !JSON.stringify(tree).includes('data-pstack-mode-menu')) failures.push('clicking model information did not open the shared task menu')
  instance.dispatch('keydown', { key: 'Escape' }); tree = instance.render(mark, props)
  if (tree.children.filter(child => child?.type === 'style').some(child => child.children.join('').includes('[data-composer-card]'))) failures.push('mode line adds constraints to host layout')
  right = 500; instance.observers.at(-1).callback(); tree = instance.render(mark, props)
  if (tree.props.style.width !== 180) failures.push('mode width did not shrink after a resize')
  peerWidth = 140; instance.observers.at(-1).callback(); tree = instance.render(mark, props)
  if (tree.props.style.width !== 140 || peer.style.marginLeft !== 'auto') failures.push('mode width failed to reserve changed controls without styling them')
  visible = false; instance.observers.at(-1).callback(); tree = instance.render(mark, props)
  if (tree.props.style.width !== 292) failures.push('a hidden control still consumes mode width')
  props.useSessionStatus = () => 'idle'
  tree = instance.render(mark, props)
  const idleTrigger = tree.children.find(child => child?.props?.['data-pstack-mode-trigger'] === '')
  if (tree.props.style.width !== 'auto' || idleTrigger?.props.style.width !== 'auto' || idleTrigger?.props.style.flex !== '0 1 auto'
    || idleTrigger.children.some(child => child?.type?.name === 'ModelName') || JSON.stringify(tree).includes('协调 ·')) failures.push('idle coordinator retained the model line or measured width')
  instance.unmount()
  if (!instance.observers.every(observer => observer.disconnected)) failures.push('mode line leaked its width observer')
  if (marquee) {
    const modelTree = instance.render(marquee.type, marquee.props)
    if (modelTree.props.style.flex !== 1 || modelTree.props.style.minWidth !== 0
      || modelTree.props.style.overflow !== 'hidden' || modelTree.props.style.whiteSpace !== 'nowrap') failures.push('model information cannot shrink within the full-width trigger')
    instance.unmount()
  }
}

// Idle sessions, including busy sessions awaiting model data, stay content-sized.
{
  const instance = loadClient({ host: { mode: 'on' } }), mark = instance.seats['dsh-pstack-mode-mark']
  const props = { sessionId: 'idle-no-models', input: { draft: '/pstack' }, useSessionStatus: () => 'idle' }
  instance.render(mark, props); await instance.settle()
  for (const status of ['idle', 'running']) {
    props.useSessionStatus = () => status
    const tree = instance.render(mark, props)
    const trigger = tree.children.find(child => child?.props?.['data-pstack-mode-trigger'] === '')
    if (tree.props.style.width !== 'auto' || trigger?.props.style.width !== 'auto' || trigger?.props.style.flex !== '0 1 auto') failures.push(`${status} without models retained a full-width trigger`)
    if (trigger.children.some(child => child?.type?.name === 'ModelName') || JSON.stringify(tree).includes('协调 ·')) failures.push(`${status} without models rendered a model line`)
    if (!trigger.children.includes(status === 'idle' ? '空闲中' : '执行中')) failures.push(`${status} without models lost its status`)
  }
  instance.unmount()
}

// Execution marks follow actual workers, not configured/prepared routes.
{
  const host = { mode: 'on', execution: { coordinator: 'deepseek/flash', participants: [
    { id: 'coder', route: 'openai/gpt-6.1-sol', label: '执行代理' },
    { id: 'reviewer', route: '', label: '研究评审' },
  ] } }
  const instance = loadClient({ host }), mark = instance.seats['dsh-pstack-mode-mark']
  const props = { sessionId: 'actual-workers', input: { draft: '' } }
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes), ...nodes(node.props?.content)]
  instance.render(mark, props); await instance.settle()
  let tree = instance.render(mark, props), json = JSON.stringify(tree)
  executionPreview = tree
  for (const text of ['协调 · flash', '执行代理 · gpt-6.1-sol', '研究评审 · 等待模型信息']) if (!json.includes(text)) failures.push(`missing live execution label: ${text}`)
  const logos = nodes(tree).filter(node => node.type?.name === 'ModelLogo').map(node => node.type(node.props))
  if (!logos.some(node => node.props['aria-label'] === 'openai/gpt-6.1-sol 模型标识' && node.children.includes('GPT'))) failures.push('actual GPT worker has no model mark')
  if (!logos.some(node => node.props['aria-label'] === '等待实际模型信息' && node.children.includes('…'))) failures.push('pending worker fabricated a model identity')
  host.execution = { coordinator: 'deepseek/flash', participants: [] }
  instance.poll(); await instance.settle()
  tree = instance.render(mark, props)
  if (JSON.stringify(tree).includes('gpt-6.1-sol')) failures.push('completed worker remained in the active execution mark')
  const idleTrigger = tree.children.find(child => child?.props?.['data-pstack-mode-trigger'] === '')
  if (nodes(tree).some(node => node.type?.name === 'ModelName') || JSON.stringify(tree).includes('协调 ·')
    || tree.props.style.width !== 'auto' || idleTrigger?.props.style.width !== 'auto' || idleTrigger?.props.style.flex !== '0 1 auto') failures.push('cleared participants left coordinator information or an expanded trigger')
  host.mode = 'off'
  instance.poll(); await instance.settle()
  if (instance.render(mark, props) !== null) failures.push('execution mark survived pstack-off')
  instance.unmount()
}

// The installed shell passes InputZone snapshots, including the claimed token.
{
  const host = {}
  const notes = new Map([['dsh-pstack:declared:session-live', 'on']])
  const instance = loadClient({ host, notes })
  const component = instance.seats['dsh-pstack-mode-mark']
  const props = { sessionId: 'session-live', input: { draft: '' } }
  const shown = () => instance.render(component, props) != null
  const expect = (value, label) => {
    if (shown() !== value) failures.push(`live mark ${label}: expected ${value}`)
  }
  expect(false, 'old draft note is not a confirmed entry')
  await instance.settle()
  props.input = { draft: '', claim: { token: '\uFFFCpstack' }, phase: 'submitting' }
  expect(true, 'claimed command with empty draft')
  await instance.settle()
  props.input = { draft: '' }
  expect(false, 'unconfirmed draft does not persist after dispatch')
  host.mode = 'on'
  instance.poll()
  await instance.settle()
  expect(true, 'completed entry')
  // No draft changes at all: polling must observe a completed exit.
  host.mode = 'off'
  instance.poll()
  await instance.settle()
  expect(false, 'completed exit with unreadable draft')
  if (notes.get('dsh-pstack:confirmed:session-live') !== 'off') failures.push('host exit was not remembered')
  instance.unmount()
  if (instance.timerCount() !== 0) failures.push('unmount left a mode poll scheduled')
  // Fresh module and React state, same browser storage, no host answer.
  delete host.mode
  const reload = loadClient({ host, notes })
  const reloadMark = reload.seats['dsh-pstack-mode-mark']
  if (reload.render(reloadMark, props) != null) failures.push('reload forgot the exit note')
  props.input = { draft: '/pstack' }
  reload.render(reloadMark, props)
  await reload.settle()
  reload.unmount()
  props.input = { draft: '' }
  const enteredReload = loadClient({ notes })
  if (enteredReload.render(enteredReload.seats['dsh-pstack-mode-mark'], props) != null) failures.push('unsubmitted draft overwrote the confirmed exit')
  await enteredReload.settle()
  if (enteredReload.render(enteredReload.seats['dsh-pstack-mode-mark'], props) != null) failures.push('unknown host overrode the confirmed exit')
  enteredReload.unmount()
}

{
  const host = { collaboration: { id: 'tasks-one', title: '模块协作', workspace: true, status: 'running', selected: [],
    resourceMetrics: [{ name: 'license', capacity: 2, held: 2, waiting: 1, peak: 2, utilization: 75 }],
    agents: [{ id: 'one', name: 'api', status: 'running', label: '等待资源 license · 4.2s', activity: [] }] } }
  const instance = loadClient({ host })
  const panel = instance.seats.pstack_collaboration
  const props = { sessionId: 'scheduler', callId: 'tasks-one', phase: 'result', block: { call: { argsRaw: '{}' } } }
  instance.render(panel, props)
  await instance.settle()
  const text = JSON.stringify(instance.render(panel, props))
  for (const label of ['资源调度', '占用 2/2', '等待 1', '峰值 2', '利用率 75%', '等待资源 license · 4.2s']) {
    if (!text.includes(label)) failures.push(`workspace resource panel omitted ${label}`)
  }
  instance.unmount()
}

// Use the actual ToolCallOwnerProps shape, including settled call.argsRaw.
{
  const host = { collaboration: { id: 'round-1', title: '接口方案评审', status: 'running', selected: [], summary: '', selectionReason: '',
    agents: ['a', 'b', 'c'].map((id, index) => ({ id, name: `agent-${id}`, label: `任务 ${id}`, model: `provider/model-${id}`, status: 'running',
      progress: `公开进展 ${id}`, conclusion: '', activity: index ? [] : [{ id: 'read-1', name: 'read', status: 'completed' }] })) } }
  const instance = loadClient({ host })
  const panel = instance.seats.pstack_collaboration
  const props = { sessionId: 'session-panel', callId: 'round-1', phase: 'result',
    block: { call: { name: 'pstack_collaboration', argsRaw: JSON.stringify({ action: 'start', title: host.collaboration.title }) } } }
  instance.render(panel, props)
  await instance.settle()
  let tree = instance.render(panel, props)
  const json = JSON.stringify(tree)
  for (const label of ['agent-a', 'agent-b', 'agent-c', '公开进展 a', '公开进展 b', '公开进展 c', '工具活动', '主 Agent 汇总']) {
    if (!json.includes(label)) failures.push(`panel did not render ${label}`)
  }
  const discussion = tree.children.find(node => node?.type === 'details')
  if (!discussion || !discussion.props.open || discussion.children[0]?.type !== 'summary') failures.push('the discussion has no independent collapsible title')
  const participants = discussion?.children.find(node => node?.props?.['aria-label'] === '并行参与者')
  if (participants?.props?.style?.gridAutoFlow !== 'column') failures.push('participants do not share a horizontal container')
  for (const [index, participant] of (participants?.children ?? []).entries()) {
    const agent = host.collaboration.agents[index]
    const heading = participant.children[0]?.children[0]
    if (heading?.children.filter(child => typeof child === 'string').join('') !== agent.name) failures.push('participant title is not its actual role name')
    if (agent.model && !heading?.children.some(child => child?.type?.name === 'ModelLogo' && child.props.route === agent.model)) failures.push('participant model mark does not match the actual model')
    if (participant.children[1]?.children.join('') !== agent.model) failures.push('participant model line includes content other than its model')
    if (participant.props['aria-label'] !== agent.name) failures.push('participant accessible label does not identify its role')
  }
  if (tree.children.at(-1)?.children?.[0]?.children?.[0] !== '主 Agent 汇总') failures.push('the main summary is not below the participant row')
  host.collaboration.agents[0].progress = '新进度：已验证接口'
  instance.poll()
  await instance.settle()
  if (!JSON.stringify(instance.render(panel, props)).includes('新进度：已验证接口')) failures.push('panel missed a live progress update')
  host.collaboration.status = 'completed'
  host.collaboration.summary = '采用 B 的方案，并合入 A 的验证。'
  host.collaboration.selectionReason = 'B 的边界清晰，验证已通过。'
  host.collaboration.selected = ['b']
  host.collaboration.agents.forEach(agent => { agent.status = agent.id === 'c' ? 'error' : 'completed'; agent.conclusion = `结论 ${agent.id}` })
  instance.poll()
  await instance.settle()
  tree = instance.render(panel, props)
  for (const label of ['采用 B 的方案', '选择依据', '主 Agent 已选用', '未完成', '结论 b']) {
    if (!JSON.stringify(tree).includes(label)) failures.push(`finished panel did not render ${label}`)
  }
  if (instance.timerCount() !== 0) failures.push('completed panel kept polling')
  const previewPath = process.argv[2] === '--preview' ? process.argv[3] : undefined
  if (previewPath) {
    const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
    const unitless = new Set(['fontWeight', 'lineHeight', 'flex', 'flexShrink', 'order', 'gridColumn'])
    const html = node => {
      if (node === null || node === undefined || typeof node === 'boolean') return ''
      if (Array.isArray(node)) return node.map(html).join('')
      if (typeof node !== 'object') return escape(node)
      if (typeof node.type === 'function') return html(node.type(node.props))
      const attrs = Object.entries(node.props ?? {}).filter(([key, value]) => !['key', 'children'].includes(key) && value !== undefined)
        .map(([key, value]) => key === 'style'
          ? `style="${escape(Object.entries(value).filter(([, entry]) => entry !== undefined).map(([property, entry]) =>
            `${property.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())}:${typeof entry === 'number' && entry !== 0 && !unitless.has(property) ? entry + 'px' : entry}`).join(';'))}"`
          : `${key === 'tabIndex' ? 'tabindex' : key}="${escape(value)}"`).join(' ')
      return `<${node.type} ${attrs}>${node.children.map(html).join('')}</${node.type}>`
    }
    writeFileSync(previewPath, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>pstack 协作面板展示验证</title>
      <style>:root{color-scheme:dark;--dsw-alias-label-primary:#eee;--dsw-alias-label-secondary:#a5a5a5;--dsw-alias-border-l1:#383838;--dsw-alias-brand-primary:#a8caff}*{box-sizing:border-box}body{margin:0;background:#171717;color:#eee;font:14px system-ui,sans-serif}main{max-width:1000px;padding:28px 20px;margin:auto}p{line-height:1.7}small{color:#a5a5a5}</style>
      <main><small>演示数据 · 使用实际组件的渲染快照验证布局</small><p>当前执行：</p>${html(executionPreview)}<p>任务开始：并行检查接口方案，三位参与者分别检查实现边界、数据结构和兼容性。</p>${html(tree)}<p>结果交付：整合选定方案，完成验证后结束本轮协作。</p></main></html>`)
  }
  // A session switch must not show the previous conversation's columns while loading.
  const switched = instance.render(panel, { ...props, sessionId: 'other-session' })
  if (JSON.stringify(switched).includes('结论 b')) failures.push('panel leaked results during a session switch')
  instance.unmount()
  if (instance.timerCount() !== 0) failures.push('unmount left a collaboration poll scheduled')
  for (const action of ['finish', 'cancel']) {
    const terminal = loadClient()
    if (terminal.render(terminal.seats.pstack_collaboration, { ...props,
      block: { call: { argsRaw: JSON.stringify({ action, groupId: 'round-1' }) } } }) !== null) failures.push(`${action} call duplicated the original panel`)
    if (terminal.timerCount() !== 0) failures.push(`${action} call polled a duplicate panel`)
  }
  const missing = loadClient()
  missing.render(missing.seats.pstack_collaboration, props)
  await missing.settle()
  if (!JSON.stringify(missing.render(missing.seats.pstack_collaboration, props)).includes('尚未读取到参与者')) failures.push('missing panel failed silently')
  missing.unmount()
}

{
  const host = { collaboration: { id: 'cancelled-round', title: '启动失败', status: 'running', agents: [], selected: [], summary: '' } }
  const instance = loadClient({ host }), component = instance.seats.pstack_collaboration
  const props = { sessionId: 'cancel-session', callId: 'cancelled-round', phase: 'result', block: { call: { argsRaw: '{"action":"start"}' } } }
  instance.render(component, props); await instance.settle()
  host.collaboration.status = 'cancelled'; host.collaboration.summary = '无参与者，未执行验收'
  host.collaboration.audit = { closeout: { verdict: 'VERIFIED_WITH_DEGRADATION', reviewer: 'prior-stage' } }
  instance.poll(); await instance.settle()
  const rendered = JSON.stringify(instance.render(component, props))
  if (!rendered.includes('已取消') || !rendered.includes('无参与者，未执行验收')) failures.push('cancelled empty stage lost its status or explanation')
  if (rendered.includes('等待 Agent 启动') || rendered.includes('收尾结论') || rendered.includes('已完成 · 编排降级')) failures.push('cancelled stage presented previous audit or pending work as its outcome')
  if (instance.timerCount() !== 0) failures.push('cancelled empty stage kept polling')
  instance.unmount()
}

{
  const host = { collaboration: { id: 'choose-round', title: '选择方案', status: 'awaiting-user', humanConfirmation: true, choiceAvailable: true,
    selected: [], summary: '等待用户确认后继续', agents: ['a', 'b', 'c'].map(id => ({ id, name: id, model: 'provider/model', status: 'completed', progress: '', conclusion: `方案 ${id}`, activity: [] })) } }
  const instance = loadClient({ host }), component = instance.seats.pstack_collaboration
  const props = { sessionId: 'choose-session', callId: 'choose-round', phase: 'result', block: { call: { argsRaw: '{"action":"start"}' } } }
  instance.render(component, props)
  await instance.settle()
  const collect = (node, predicate) => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(child => collect(child, predicate)) : [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => collect(child, predicate))]
  let tree = instance.render(component, props)
  const buttons = collect(tree, node => node.type === 'button' && node.children.includes('我更倾向这个方案'))
  if (buttons.length !== 3) failures.push('human confirmation did not render a preference button for each proposal')
  else {
    host.rejectSelection = true
    await buttons[0].props.onClick()
    if (!JSON.stringify(instance.render(component, props)).includes('Selection rejected')) failures.push('proposal submission error is not visible')
    host.rejectSelection = false
    await buttons[1].props.onClick()
    tree = instance.render(component, props)
    if (host.selection?.agent !== 'b' || host.selection?.session !== 'choose-session') failures.push('proposal button submitted the wrong agent or session')
    if (!JSON.stringify(tree).includes('用户已选择此方案')) failures.push('confirmed proposal is not marked')
    if (collect(tree, node => node.type === 'button').length) failures.push('confirmed discussion still permits another choice')
  }
  instance.unmount()
}

{
  const tool = loadClient()
  for (const name of ['pstack_preflight', 'pstack_verify', 'pstack_closeout']) {
    const tree = tool.render(tool.seats[name], { toolName: name, phase: 'result', block: { content: [{ type: 'text', text: JSON.stringify({
      verdict: 'NOT_VERIFIED', reviewer: 'cli:codex', message: '独立评审没有通过',
      findings: [{ title: '运行证据', evidence: '接口复现失败' }], actualRoutes: { 'deepseek/flash': 12 }, log: { ok: true, mode: 'format-only' },
    }) }] } })
    if (!JSON.stringify(tree).includes('NOT_VERIFIED') || !JSON.stringify(tree).includes('cli:codex')) failures.push(`${name} hid the real verdict or reviewer`)
  }
}

{
  const payload = JSON.parse(JSON.stringify(PAYLOAD))
  payload.catalogue = [{ provider: 'first', models: ['shared', 'unique'] }, { provider: 'second', models: ['shared'] }]
  payload.routes = ['first/shared', 'first/unique', 'second/shared']
  payload.config.pools = { strong: 'first/shared@high,first/unique,cli:codex', medium: 'second/shared', weak: 'first/unique@low' }
  const instance = loadClient({ host: { payload } })
  const card = instance.seats['dsh-pstack']
  instance.render(card, { view: 'page' }); await instance.settle()
  const fields = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (typeof node.type === 'function' && node.props?.route) fields.push(node)
    node.children?.forEach(visit)
  }
  visit(instance.render(card, { view: 'page' }))
  const labels = fields.map(field => field.props.label).join(',')
  if (labels !== 'first/shared,unique,cli:codex,second/shared,unique') failures.push(`pool labels lost provider disambiguation: ${labels}`)
  instance.unmount()
  if (fields.length) {
    const probe = instance, field = fields[0]
    const node = { clientWidth: 160, firstElementChild: { scrollWidth: 100 } }
    let tree = probe.render(field.type, field.props)
    tree.props.ref(node)
    probe.render(field.type, field.props)
    tree = probe.render(field.type, field.props)
    if (tree.children[0].props.className) failures.push('a fitting name started scrolling')
    node.clientWidth = 60
    probe.observers.at(-1).callback()
    tree = probe.render(field.type, field.props)
    if (tree.children[0].props.className !== 'pstack-model-name-scroll' || tree.children[0].props.style['--pstack-name-offset'] !== '-40px') failures.push('an overflowing name did not scroll its hidden width')
    node.clientWidth = 200
    probe.observers.at(-1).callback()
    if (probe.render(field.type, field.props).children[0].props.className) failures.push('scrolling continued after the name fit')
    probe.unmount()
    if (!probe.observers.every(observer => observer.disconnected)) failures.push('model name leaked its resize observer')
  }
}

{
  const host = {}, instance = loadClient({ host })
  const card = instance.seats['dsh-pstack']
  const nodes = (node, predicate) => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(child => nodes(child, predicate)) : [...(predicate(node) ? [node] : []), ...node.children.flatMap(child => nodes(child, predicate))]
  const renderCard = () => instance.render(card, { view: 'page' })
  const button = () => nodes(renderCard(), node => node.type === 'button' && node.children.includes('健康度检查'))[0]
  renderCard(); await instance.settle()
  await button().props.onClick()
  let status = nodes(renderCard(), node => node.props?.role === 'status')[0]
  if (!status?.children.includes('都可用') || status.props.style.color !== 'var(--dsw-alias-state-success-primary)') failures.push('healthy selections did not show the green result')
  const verification = nodes(renderCard(), node => node.type === 'select' && node.props.value === 'codex')[0]
  verification.props.onChange({ target: { value: '' } })
  if (nodes(renderCard(), node => node.props?.role === 'status').length) failures.push('changed selections retained stale health status')
  host.health = { available: false, unavailable: ['vendor/broken'], message: 'vendor/broken 不可用' }
  await button().props.onClick()
  status = nodes(renderCard(), node => node.props?.role === 'status')[0]
  if (!status?.children.includes('vendor/broken 不可用') || status.props.style.color !== 'var(--dsw-alias-state-error-primary)') failures.push('unavailable selections did not show the red result')
  if (host.healthInput?.verificationCli !== '') failures.push('health check ignored the unsaved selection')
  const disclosure = nodes(renderCard(), node => node.type === 'details')[0]
  if (!disclosure || disclosure.props?.open) failures.push('CLI paths should remain available in a closed disclosure')
  const count = nodes(renderCard(), node => node.props?.['aria-label'] === '每阶段人数上限')[0]
  count.props.onChange({ target: { value: '5' } })
  const automatic = nodes(renderCard(), node => node.props?.['aria-label'] === '自动授权子模型')[0]
  if (!automatic?.props.checked) failures.push('automatic host model authorization is not on by default')
  automatic.props.onChange({ target: { checked: false } })
  const ledger = nodes(renderCard(), node => node.props?.['aria-label'] === '运行账本')[0]
  if (!ledger?.props.checked) failures.push('run ledger is not on by default')
  ledger.props.onChange({ target: { checked: false } })
  const confirmation = nodes(renderCard(), node => node.props?.['aria-label'] === '选定方案后继续')[0]
  confirmation.props.onChange({ target: { checked: true } })
  nodes(renderCard(), node => node.type === 'button' && node.children.includes('保存设置'))[0].props.onClick()
  await instance.settle()
  if (host.savedConfig?.discussionAgents !== 5 || host.savedConfig?.humanConfirmation !== true || host.savedConfig?.verificationCli !== '') failures.push('reorganized settings lost edited values on save')
  if (host.savedConfig?.cliPaths?.codex !== '/fixture/codex') failures.push('closed CLI disclosure lost its path on save')
  if (host.savedConfig?.autoAuthorizeModels !== false) failures.push('automatic authorization opt-out was not saved')
  if (host.savedConfig?.runLedger !== false) failures.push('run ledger opt-out was not saved')
  const timeout = nodes(renderCard(), node => node.props?.['aria-label'] === '评审超时秒数')[0]
  if (timeout?.props.value !== 600 || timeout.props.min !== 30 || timeout.props.max !== 1800) failures.push('review timeout control does not expose the default and bounds')
  timeout.props.onChange({ target: { value: '900' } })
  nodes(renderCard(), node => node.type === 'button' && node.children.includes('保存设置'))[0].props.onClick()
  await instance.settle()
  if (host.savedConfig?.verificationTimeoutSeconds !== 900) failures.push('review timeout edit was not saved')

  instance.unmount()
}

{
  const recommendation = {
    models: {
      'feature-refactoring': 'openai/gpt-5.4',
      'bug-fix': 'openai/gpt-5.4',
      'perf-issue': 'openai/gpt-5.4',
      hillclimb: 'deepseek-official/deepseek-flash',
      'judgment-and-prose': 'deepseek-official/deepseek-v4-pro',
    },
    efforts: {
      'feature-refactoring': 'high', 'bug-fix': 'medium', 'perf-issue': 'high', hillclimb: '',
      'judgment-and-prose': 'high',
    },
    pools: {
      strong: 'openai/gpt-5.4@high,deepseek-official/deepseek-v4-pro@high',
      medium: 'deepseek-official/deepseek-flash@high',
      weak: 'deepseek-official/deepseek-flash@low',
    },
    verificationCli: 'codex',
  }
  const host = { recommendation }
  const instance = loadClient({ host })
  const card = instance.seats['dsh-pstack']
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  const renderCard = () => instance.render(card, { view: 'page' })
  renderCard(); await instance.settle()
  const button = nodes(renderCard()).find(node => node.type === 'button' && node.children.includes('推荐'))
  if (!button || button.props.title !== '由当前默认模型综合全部已配置模型与 CLI，填写模型分工、推理等级、模型池和验证 CLI，不保存') failures.push('recommendation button did not advertise model-backed evaluation')
  await button.props.onClick()
  if (host.recommendCalls?.length !== 1 || host.recommendCalls[0].method !== 'POST' || host.recommendCalls[0].credentials !== 'same-origin') failures.push('recommendation did not ask the host to run model evaluation')
  nodes(renderCard()).find(node => node.type === 'button' && node.children.includes('保存设置')).props.onClick()
  await instance.settle()
  if (host.savedConfig?.models?.['bug-fix'] !== 'openai/gpt-5.4' ||
    host.savedConfig?.efforts?.['bug-fix'] !== 'medium' ||
    host.savedConfig?.pools?.weak !== 'deepseek-official/deepseek-flash@low' ||
    host.savedConfig?.verificationCli !== 'codex') failures.push('recommendation did not fill the complete model configuration draft')
  instance.unmount()
}

{
  let complete
  const host = { payload: { ...PAYLOAD, acp: [], config: { ...PAYLOAD.config, cliPaths: {}, verificationCli: '' } },
    cliCheck: () => new Promise(resolve => { complete = resolve }) }
  const instance = loadClient({ host }), card = instance.seats['dsh-pstack']
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  const render = () => instance.render(card, { view: 'page' })
  const field = label => nodes(render()).find(node => node.props?.['aria-label'] === label)
  const button = label => nodes(render()).find(node => node.type === 'button' && node.children.includes(label))
  const option = () => nodes(field('评审 CLI')).find(node => node.type === 'option' && node.props.value === 'codex')
  const add = async path => {
    field('CLI 名称').props.onChange({ target: { value: 'codex' } })
    field('CLI 路径').props.onChange({ target: { value: path } })
    button('添加').props.onClick()
    await instance.settle()
  }
  render(); await instance.settle()
  await add('/fixture/new-codex')
  if (host.cliChecks?.[0]?.path !== '/fixture/new-codex' || !option()?.props.disabled) failures.push('new CLI was enabled before its startup probe')
  let tree = nodes(render())
  if (tree.indexOf(field('CLI 名称')) < tree.indexOf(field('移除 codex'))) failures.push('the add row is above an existing custom CLI')
  field('每阶段人数上限').props.onChange({ target: { value: '5' } })
  complete({ id: 'codex', path: '/fixture/new-codex', available: true, reviewSupported: true })
  await instance.settle()
  if (!option() || option().props.disabled || !option().children.join('').includes('只读独立评审')) failures.push('usable newly added Codex did not become a reviewer immediately')
  if (field('每阶段人数上限').props.value !== 5) failures.push('late CLI check overwrote another draft setting')
  // Replacing a path invalidates the first probe; its late response must not win.
  await add('/fixture/old-path')
  const old = complete
  await add('/fixture/broken-codex')
  const current = complete
  old({ id: 'codex', path: '/fixture/old-path', available: true, reviewSupported: true })
  await instance.settle()
  if (!option()?.props.disabled) failures.push('an old path probe enabled a replacement executable')
  current({ id: 'codex', path: '/fixture/broken-codex', available: false, reviewSupported: true })
  await instance.settle()
  if (!option()?.props.disabled || !option().children.join('').includes('不可用')) failures.push('broken custom CLI remained selectable')
  if (nodes(render()).filter(node => node.props?.['aria-label'] === '移除 codex').length !== 1) failures.push('replacing a CLI created duplicate custom rows')
  host.cliCheck = request => ({ ...request, available: true, reviewSupported: true })
  await field('检查 codex').props.onClick()
  if (option()?.props.disabled) failures.push('retrying a repaired CLI did not re-enable review')
  field('评审 CLI').props.onChange({ target: { value: 'codex' } })
  button('保存设置').props.onClick(); await instance.settle()
  if (host.savedConfig?.verificationCli !== 'codex' || host.savedConfig.cliPaths.codex !== '/fixture/broken-codex') failures.push('added reviewer path or selection did not save')
  field('移除 codex').props.onClick()
  if (option() || field('评审 CLI').props.value !== '') failures.push('removed custom CLI remained selected')
  instance.unmount()
}

// A new settings mount must use the host's last startup result without probing.
for (const available of [true, false]) {
  const host = { payload: { ...PAYLOAD, acp: [{ id: 'codex', path: '/fixture/codex', source: 'override',
    available, checked: true, reviewSupported: true }] } }
  const instance = loadClient({ host })
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  for (let mount = 0; mount < 2; mount++) {
    instance.render(instance.seats['dsh-pstack'], { view: 'page' }); await instance.settle()
    const tree = nodes(instance.render(instance.seats['dsh-pstack'], { view: 'page' }))
    const option = tree.find(node => node.type === 'option' && node.props.value === 'codex')
    if (!option || option.props.disabled !== !available || !option.children.join('').includes(available ? '只读独立评审' : '不可用')) failures.push('settings remount discarded the cached CLI startup result')
    if (host.cliChecks?.length) failures.push('settings remount automatically reran CLI startup')
    instance.unmount()
  }
}

if (failures.length === 0) {
  console.log('client half renders: settings, mode marks, and live collaboration columns with a summary below')
} else {
  for (const failure of failures) console.error(failure)
  process.exitCode = 1
}
