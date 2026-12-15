import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { readTodos, settleTodos, registerTodoLifecycle } from '../lib/todo-lifecycle.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { registerExitCommand } from '../lib/exit-mode.mjs'
import { projectFingerprint } from '../lib/project-checks.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

const plan = () => Array.from({ length: 8 }, (_, i) => ({ content: `Concrete step ${i + 1}`, status: i ? 'pending' : 'in_progress' }))
function fixture() {
  const hooks = new Map(), definitions = new Map(), events = [], disposers = []
  let appending = false
  const emit = (key, ...args) => { for (const fn of hooks.get(key) ?? []) fn(...args) }
  const session = { id: 'todo-root', header: {}, snapshotEvents: () => events, isOwnSeq: () => true,
    deriveMessages: () => events.filter(e => e.type === 'user/message').map(e => e.data),
    append(type, data) {
      assert.equal(appending, false, 'Host session observers cannot append reentrantly')
      const event = { type, data, seq: events.length }; events.push(event)
      appending = true
      try { emit('session/event', session, event) } finally { appending = false }
    } }
  const tools = { register: definition => definitions.set(definition.name, definition) }
  const ctx = { on: (key, fn) => { if (!hooks.has(key)) hooks.set(key, []); hooks.get(key).push(fn) },
    effect: fn => disposers.push(fn()),
    get: key => key === 'sessions' ? { get: id => id === session.id ? session : undefined, flush: async () => {} }
      : key === 'tools' ? tools : undefined }
  const enter = name => session.append('user/message', { id: `entry-${events.length}`, role: 'user', source: { kind: 'skill-invocation', name, form: 'instructions' }, content: [] })
  return { ctx, session, events, emit, enter, definitions, disposers }
}

for (const reason of ['completed', 'cancelled', 'error']) {
  test(`turn ending (${reason}) pauses stale progress without completing or losing pending work`, async () => {
    const f = fixture()
    registerTodoLifecycle(f.ctx, () => true)
    f.session.append('turn/start', { turn: 1 })
    f.session.append('todo/write', { todos: plan() })
    f.session.append('turn/end', { turn: 1, reason: { kind: reason } })
    await Promise.resolve()
    assert.deepEqual(readTodos(f.session), plan().map(item => ({ ...item, status: 'pending' })))
    assert.equal(f.events.filter(e => e.type === 'todo/write').length, 2)
    settleTodos(f.session)
    assert.equal(f.events.filter(e => e.type === 'todo/write').length, 2, 'Idempotent reconciliation')
  })
}

test('a queued settlement never overwrites a newer manual snapshot or a new turn', async () => {
  const f = fixture(); registerTodoLifecycle(f.ctx, () => true)
  for (const next of ['manual', 'turn']) {
    f.session.append('todo/write', { todos: plan() })
    f.session.append('turn/end', {})
    if (next === 'manual') f.session.append('todo/write', { todos: plan().map(item => ({ ...item, status: 'completed' })) })
    else f.session.append('turn/start', { turn: 2 })
    const count = f.events.length
    await Promise.resolve()
    assert.equal(f.events.length, count)
    assert.equal(readTodos(f.session).filter(item => item.status === 'in_progress').length, 0)
  }
})

test('unrelated sessions and disposed plugins are not reconciled', async () => {
  for (const disposed of [false, true]) {
    const f = fixture(); registerTodoLifecycle(f.ctx, () => disposed)
    f.session.append('todo/write', { todos: plan() }); f.session.append('turn/end', {})
    if (disposed) f.disposers.forEach(fn => fn?.())
    await Promise.resolve()
    assert.equal(readTodos(f.session)[0].status, 'in_progress')
  }
})

test('closeout denies an unfinished plan and recovers after truthful manual completion', async t => {
  const f = fixture(), cwd = await mkdtemp(join(tmpdir(), 'pstack-todo-closeout-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  f.session.header.cwd = cwd
  const settings = normalizeConfig({ verificationCli: '', models: { 'feature-refactoring': 'inherit' } })
  const runtime = registerSessionRuntime(f.ctx, settings)
  f.enter('pstack')
  f.session.append('pstack/audit', { kind: 'task', taskId: 'todo-task', fingerprint: await projectFingerprint(cwd, settings.decisionLog) })
  f.session.append('todo/write', { todos: plan() })
  const agent = { session: f.session }, report = await runtime.closeout(agent, 'read-only')
  assert.equal(report.verdict, 'NOT_VERIFIED')
  assert.equal(report.todos.paused, 1)
  assert.equal(report.todos.pending, 8)
  assert.equal(report.todos.inProgress, 0)
  assert.equal(report.issues.filter(issue => issue.kind === 'plan').length, 1)
  f.session.append('todo/write', { todos: plan().map(item => ({ ...item, status: 'completed' })) })
  const completed = await runtime.closeout(agent, 'read-only')
  assert.equal(completed.verdict, 'VERIFIED', JSON.stringify(completed))
  assert.equal(completed.todos.unfinished, 0)
  assert.deepEqual(completed.issues, [])
})

test('/pstack-off persists a truthful plan before flushing, including repeated exits', async () => {
  const f = fixture(); let command, flushes = 0
  const ctx = { ...f.ctx, get: key => key === 'commands' ? { register: def => { command = def } }
    : key === 'sessions' ? { flush: async () => { flushes++; assert.equal(readTodos(f.session)[0].status, 'pending') } } : f.ctx.get(key) }
  registerExitCommand(ctx)
  f.enter('pstack'); f.session.append('todo/write', { todos: plan() })
  for (let i = 0; i < 2; i++) {
    const result = await command.handler({ agent: { session: f.session, whenIdle: async () => {} }, rawInput: '', signal: new AbortController().signal })
    assert.equal(result.kind, 'success', JSON.stringify(result))
    assert.match(result.text, /8 项计划未完成/)
  }
  assert.equal(flushes, 2)
  assert.equal(readTodos(f.session).length, 8)
})

test('the published todo slot shows a plan, truthful idle counts and manual completion', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const seats = [], states = []
  let hookIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hookIndex++
      if (!(index in states)) states[index] = initial
      return [states[index], next => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useEffect(run, deps) {
      const index = hookIndex++
      const previous = states[index]
      if (!previous || !deps.every((value, offset) => Object.is(value, previous[offset]))) {
        states[index] = deps
        run()
      }
    },
  }
  const sandbox = { console, window: { __ModuleLoader__: { load: ({ factory }) => {
    sandbox.client = factory(name => name === 'react' ? react : {})
  } } } }
  vm.runInNewContext(source, sandbox)
  sandbox.client.apply({ slots: { inject: (_name, fn) => fn(), register: (spec, component) => { seats.push({ spec, component }) } } })
  const { component, spec } = seats.find(seat => seat.spec.name === 'conversation.input.dock' && seat.spec.id === 'todo')
  assert.equal(spec.priority, -1, 'Use the public slot shadow instead of mutating native DOM or app.asar')
  const text = node => typeof node === 'string' ? node : Array.isArray(node) ? node.map(text).join(' ') : node?.children?.map(text).join(' ') ?? ''
  const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
    ? node.flatMap(nodes) : [node, ...node.children.flatMap(nodes)]
  const render = (todos, running) => {
    hookIndex = 0
    return component({ useProjection: key => { assert.equal(key, 'todos'); return todos }, useSession: fn => fn({ running }) })
  }
  const collapsed = render(plan(), true)
  assert.match(text(collapsed), /1 进行中 · 7 待处理/)
  const header = nodes(collapsed).find(node => node.props?.['data-pstack-todo-header'] === '')
  assert.equal(header.props['aria-expanded'], false)
  assert.equal(nodes(collapsed).filter(node => node.type === 'li').length, 0)
  header.props.onClick()
  const expanded = render(plan(), true)
  assert.equal(nodes(expanded).filter(node => node.type === 'li').length, 8)
  const idleTree = render(plan(), false)
  const idle = text(idleTree)
  assert.match(idle, /待办计划/)
  assert.match(idle, /本轮已结束 · 8 项计划未完成/)
  assert.doesNotMatch(idle, /进行中/)
  const idleItems = nodes(idleTree).filter(node => node.type === 'li')
  assert.equal(idleItems.length, 8)
  assert.equal(idleItems.filter(node => node.props['data-status'] === 'in_progress').length, 0)
  assert.equal(idleItems.filter(node => node.props['data-status'] === 'paused').length, 1)
  assert.ok(nodes(idleTree).some(node => node.props?.role === 'img' && node.props['aria-label'] === '已暂停'))
  assert.match(text(render(plan().map(item => ({ ...item, status: 'completed' })), false)), /8 已完成/)
  assert.equal(render([], false), null)
})

test('native DSH todo tool, projection and turn/end retain no active plans', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async () => {
  const host = name => import(pathToFileURL(`${process.env.DSH_HOST_MODULE_ROOT}/${name}/lib/index.js`).href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session-store')
  const { SessionDataService, ArraySessionData } = await host('dsh-session-data')
  const { buildSessionHeader } = await host('dsh-session')
  const { SessionProjectionRegistry } = await host('dsh-session-projection')
  const { ToolsService } = await host('dsh-tools')
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  const { apply } = await host('dsh-tool-todo')
  const ctx = new Context(), data = new SessionDataService(ctx), sessions = new SessionStore(ctx)
  await Promise.resolve()
  new SessionProjectionRegistry(ctx)
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0, context: () => () => {} })
  const tools = new ToolsService(ctx); tools.setRoot(new NativeToolRegistry())
  await apply(ctx, { allowParallelInProgress: false, reminder: { enabled: false } })
  registerTodoLifecycle(ctx, () => true)
  const session = sessions.prepare(new ArraySessionData({ header: buildSessionHeader('native-todo'), events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(session); sessions.announce(session)
  session.append('turn/start', { turn: 1 })
  const agent = { id: session.id, sessionId: session.id, session, ctx }
  const write = async todos => {
    const batch = await tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `todo-${session.seq}`, name: 'todo_write', arguments: JSON.stringify({ todos }) }] })
    assert.equal(batch.results[0].result.isError, false, JSON.stringify(batch.results))
    return batch.results[0].result.value
  }
  assert.equal((await write(plan())).counts.inProgress, 1)
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await Promise.resolve()
  assert.equal(readTodos(session).filter(item => item.status === 'in_progress').length, 0)
  assert.equal(readTodos(session).filter(item => item.status === 'pending').length, 8)
  const completed = await write(plan().map(item => ({ ...item, status: 'completed' })))
  assert.equal(completed.counts.inProgress, 0)
  assert.equal(completed.counts.pending, 0)
  assert.equal(completed.counts.completed, 8)
})

test('bundled entry, playbooks and multi-agent skills require truthful todo reconciliation', async () => {
  for (const file of ['SKILL.md', 'playbooks/feature.md', 'playbooks/opening-a-pr.md', 'playbooks/pause-safely.md', 'playbooks/shipping.md', 'skills/swarm/SKILL.md', 'skills/arena/SKILL.md']) {
    const body = await readFile(new URL(`../assets/${file}`, import.meta.url), 'utf8')
    assert.match(body, /Before `pstack_closeout`/, file)
    assert.match(body, /`todo_write`/, file)
    assert.match(body, /`pending`/, file)
  }
})

test('long session reconciliation reads only the last chunk and subsequent changes', async () => {
  const f = fixture(), reads = []
  Object.defineProperty(f.session, 'seq', { get: () => f.events.length })
  f.session.snapshotEvents = (start, end) => {
    reads.push([start, end])
    return f.events.slice(start, end)
  }
  registerTodoLifecycle(f.ctx, () => true)
  for (let i = 0; i < 4096; i++) f.session.append('assistant/message', {})
  f.session.append('todo/write', { todos: plan() })
  f.session.append('turn/end', {})
  await Promise.resolve()
  assert.equal(readTodos(f.session)[0].status, 'pending')
  assert.deepEqual(reads, [[4034, 4098], [4098, 4099]])
  f.session.append('todo/write', { todos: plan() })
  f.session.append('turn/end', {})
  f.session.append('turn/start', { turn: 2 })
  await Promise.resolve()
  assert.deepEqual(readTodos(f.session), [])
})
