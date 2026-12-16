import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { projectFingerprint } from '../lib/project-checks.mjs'
import { registerWorkspaceTasks } from '../lib/workspace-tasks.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

async function fixture(t, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-tasks-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const calls = [], definitions = new Map(), agents = new Map(), states = new Map()
  const session = (id, path = cwd) => ({ id, header: { cwd: path, agentPreset: 'fixture' }, active: id === 'root', events: [],
    append(type, data) { this.active = true; this.events.push({ type, data }) }, snapshotEvents() { return this.events } })
  const root = { session: session('root') }; agents.set('root', root)
  states.set('root', { running: false, queue: [], pendingInput: [] })
  let count = 0
  const controller = {
    async create(request) {
      calls.push(['create', request]); if (options.fail === 'session') throw new Error('session failed')
      const sessionId = `child-${++count}`; agents.set(sessionId, { session: session(sessionId) }); states.set(sessionId, { running: true, queue: [], pendingInput: [] }); return { sessionId }
    },
    async resolveAgent(id) { return agents.has(id) ? { agent: agents.get(id) } : { error: { message: 'session missing' } } },
    async prompt(request) { calls.push(['prompt', request]); if (options.fail === 'prompt') throw new Error('prompt rejected'); return { accepted: true } },
    async state({ sessionId }) { return states.get(sessionId) },
    async wait(request) { calls.push(['wait', request]); const state = states.get(request.sessionId); return { reason: state.pendingInput.length ? 'input-required' : state.running ? 'timeout' : 'idle', state, output: { records: [], truncated: false } } },
    async cancel(request) { calls.push(['cancel', request]); states.set(request.sessionId, { running: false, queue: [], pendingInput: [] }); return { accepted: true } },
  }
  const roots = new WeakMap()
  const services = {
    workingDirectory: { get: session => roots.get(session) ?? session.header.cwd },
    sessionController: controller,
    sessions: { get: id => agents.get(id)?.session, flush: async () => {} },
    tools: { register(definition, options) { definitions.set(definition.name, { definition, options, argumentCount: arguments.length }) } },
  }
  const deferredServices = {}
  for (const name of options.deferServices ?? []) {
    deferredServices[name] = services[name]
    delete services[name]
  }
  const hooks = new Map()
  const ctx = { get: name => services[name], effect() {}, on: (key, fn) => hooks.set(key, fn), hooks }
  const runtime = { enabled: true, isActive: session => session.active, execution: () => ({ participants: [] }) }
  const settings = normalizeConfig({ taskConcurrency: options.concurrency ?? 2 })
  const make = () => registerWorkspaceTasks(ctx, settings, runtime)
  const tasks = make()
  return { tasks, make, root, ctx, runtime, settings, services, deferredServices, calls, definitions, agents, states, cwd }
}
function finishChild(f, task, verdict = 'VERIFIED', report = 'PASS') {
  const session = f.agents.get(task.sessionId).session
  session.append('turn/start', {})
  if (verdict) {
    session.append('tool/call', { callId: 'audit', name: 'pstack_closeout' })
    session.append('tool/result', { message: { source: { callId: 'audit' },
      content: [{ type: 'text', text: JSON.stringify({ verdict }) }] } })
  }
  session.append('assistant/message', { message: { content: [{ type: 'text', text: report }] } })
  session.append('turn/end', { reason: { kind: 'completed' } })
}
const taskArgs = { title: 'Implement thing', prompt: 'Edit source and test.', writeScopes: ['lib'] }

test('tools default off, durable opt-in, safe identities and unknown sessions', async t => {
  const f = await fixture(t)
  assert.equal(f.definitions.size, 5)
  for (const { definition, argumentCount } of f.definitions.values()) {
    assert.equal(typeof definition.output.schema.type, 'string')
    assert.equal(argumentCount, 2)
  }
  assert.equal(await f.tasks.isEnabled('root'), false)
  for (const { definition } of f.definitions.values()) {
    await assert.rejects(definition.execute({}, { agent: f.root }), /Task tools require/)
  }
  assert.equal(await f.tasks.setEnabled('unknown', true), null)
  assert.equal(await f.tasks.setEnabled('../escape', true), null)
  assert.equal(await f.tasks.setEnabled('root', true), true)
  assert.equal(await f.make().isEnabled('root'), true)
  const data = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.equal(data.version, 1); assert.equal(data.nextId, 1)
  assert.equal(f.tasks.visible(f.root), true)
  f.root.session.active = false
  assert.equal(f.tasks.visible(f.root), false)
  await assert.rejects(f.tasks.list(f.root), /Task tools require/)
})

test('late optional services enable already registered task tools dynamically', async t => {
  const f = await fixture(t, { deferServices: ['sessionController', 'sessions'] })
  assert.deepEqual([...f.definitions.keys()], [...['create', 'control', 'output', 'status'].map(name => `pstack_task_${name}`), 'pstack_resource'])
  assert.equal(f.tasks.enabled, false)
  assert.equal(f.tasks.visible(f.root), false)
  for (const { definition } of f.definitions.values()) {
    await assert.rejects(definition.execute({}, { agent: f.root }), /Task tools require/)
  }

  Object.assign(f.services, f.deferredServices)
  let directoryReads = 0
  f.services.workingDirectory = { get(session) { directoryReads++; return session.header.cwd } }
  assert.equal(f.tasks.enabled, true)
  assert.equal(f.tasks.visible(f.root), false)
  assert.equal(await f.tasks.setEnabled('root', true), true)
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal(f.tasks.visible(f.root), true)
  assert.ok(directoryReads > 0)
  const task = await f.definitions.get('pstack_task_create').definition.execute(taskArgs, { agent: f.root })
  assert.equal(task.status, 'running')

  delete f.services.sessionController.wait
  assert.equal(f.tasks.enabled, false)
  assert.equal(f.tasks.visible(f.root), false)
  for (const { definition } of f.definitions.values()) {
    await assert.rejects(definition.execute({}, { agent: f.root }), /Task tools require/)
  }
  f.services.sessionController.wait = async () => {}
  assert.equal(f.tasks.enabled, true)
  assert.equal(f.tasks.visible(f.root), true)
})

test('unavailable reasons identify missing services without exposing diagnostics', async t => {
  const f = await fixture(t)
  assert.equal(f.tasks.unavailableReason(), null)
  delete f.services.sessionController.wait
  const reason = f.tasks.unavailableReason()
  assert.match(reason, /session controller unavailable/)
  await assert.rejects(f.tasks.list(f.root), error => {
    assert.match(error.message, /^Task tools require an active root \/pstack session/)
    assert.ok(error.message.endsWith(reason))
    assert.doesNotMatch(error.message, /missingMethods|sessionId|treeCwd/)
    assert.ok(!error.message.includes(f.cwd))
    return true
  })
  delete f.services.sessionController.wait
  assert.match(f.tasks.unavailableReason(), /session controller unavailable/)
  f.runtime.enabled = false
  assert.match(f.tasks.unavailableReason(), /pstack runtime unavailable/)
})

test('HTTP task mode reports the missing controller prerequisite with 503', async t => {
  const f = await fixture(t, { deferServices: ['sessionController'] }), mounts = []
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, undefined, f.tasks)
  let status, value
  await mounts[0].handler({ url: '/api/dsh-pstack/task-mode', method: 'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled: true })) } },
  { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
  assert.equal(status, 503)
  assert.deepEqual(value, { ok: false, reason: f.tasks.unavailableReason() })
  assert.match(value.reason, /session controller unavailable/)
  assert.equal(await f.tasks.isEnabled('root'), false)
})

test('concurrency, base resolution, marker, brief, completion and queue scheduling', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const [a, b, c] = await Promise.all([1, 2, 3].map(i => f.tasks.create(f.root, { ...taskArgs, writeScopes: ['lib/' + i] })))
  assert.equal(a.status, 'running'); assert.equal(b.status, 'running'); assert.equal(c.status, 'queued')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 2)
  assert.deepEqual(f.calls[0], ['create', { cwd: f.cwd, agentPreset: 'fixture' }])
  const marker = JSON.parse(await readFile(join(f.cwd, '.pstack/task-sessions', a.sessionId + '.json'), 'utf8'))
  assert.equal(marker.coordinatorSessionId, 'root')
  assert.equal(marker.taskId, a.id)
  assert.equal(marker.cwd, f.cwd)
  assert.equal(f.tasks.visible(f.root), true)
  assert.equal(f.tasks.visible(f.agents.get(a.sessionId)), false)
  await assert.rejects(f.make().setEnabled(a.sessionId, true), /coordinator/)
  await assert.rejects(f.tasks.create(f.agents.get(a.sessionId), taskArgs), /Task tools require/)
  const prompt = f.calls.find(call => call[0] === 'prompt')[1]
  assert.equal(prompt.mode, 'queue'); assert.equal(prompt.sessionId, a.sessionId); assert.ok(prompt.requestId)
  assert.match(prompt.content[0].text, /pstack_implement/)
  assert.match(prompt.content[0].text, /pstack_verify.*pstack_closeout/)
  assert.match(prompt.content[0].text, /Never stage, commit/)
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)
  const done = await f.tasks.wait(f.root, { taskId: a.id, timeoutSeconds: 0 })
  assert.equal(done.status, 'completed')
  assert.equal((await f.tasks.get(f.root, c.id)).status, 'running')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 3)
  assert.equal((await f.tasks.list(f.root)).length, 3)
})

test('wait detects input, cancel retains metadata and resumes queued tasks', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.tasks.create(f.root, taskArgs), b = await f.tasks.create(f.root, taskArgs)
  f.states.set(a.sessionId, { running: true, queue: [], pendingInput: ['approval'] })
  assert.equal((await f.tasks.wait(f.root, { taskId: a.id, timeoutSeconds: 1 })).status, 'waiting')
  assert.equal(f.calls.find(call => call[0] === 'wait')[1].timeoutMs, 1000)
  const control = f.definitions.get('pstack_task_control').definition
  await assert.rejects(control.execute({ taskId: a.id }, { agent: f.root }), /Expected retry or cancel/)
  assert.equal((await control.execute({ taskId: a.id, action: 'cancel' }, { agent: f.root })).status, 'cancelled')
  assert.equal((await f.tasks.get(f.root, b.id)).status, 'running')
  assert.deepEqual(f.calls.find(call => call[0] === 'cancel')[1], { sessionId: a.sessionId })
  await assert.rejects(f.tasks.get(f.root, 'missing'), /Unknown task/)
})

for (const failure of ['session', 'prompt']) test(`failed ${failure} startup persists failure`, async t => {
  const f = await fixture(t, { fail: failure })
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  assert.equal(task.status, 'failed'); assert.match(task.error, new RegExp(failure))
  assert.equal((await f.make().get(f.root, task.id)).status, 'failed')
})

test('worker markers, subagents and invalid scope are excluded', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  f.root.session.header.origin = 'subagent'
  assert.equal(f.tasks.visible(f.root), false)
  await assert.rejects(f.tasks.create(f.root, taskArgs), /Task tools require/)
  delete f.root.session.header.origin
  await assert.rejects(f.tasks.create(f.root, { ...taskArgs, writeScopes: ['../escape'] }), /relative paths/)
  await writeFile(join(f.cwd, '.pstack/task-session.json'), '{}')
  assert.equal(f.tasks.visible(f.root), false)
  await assert.rejects(f.tasks.setEnabled('root', true), /coordinator/)
})

test('HTTP task mode contract, authenticated mounts and mode fallback', async t => {
  const f = await fixture(t), mounts = []
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, undefined, f.tasks)
  assert.ok(mounts.every(mount => mount.auth === 'required'))
  const request = async (url, body, method = 'POST') => {
    let status, value
    await mounts[0].handler({ url, method, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
      { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
  assert.equal((await request('/api/dsh-pstack/task-mode', {})).status, 400)
  assert.equal((await request('/api/dsh-pstack/task-mode', { session: 'missing', enabled: true })).status, 404)
  const result = await request('/api/dsh-pstack/task-mode', { session: 'root', enabled: true })
  assert.deepEqual(result, { status: 200, value: { ok: true, session: 'root', taskMode: true } })
  assert.equal((await request('/api/dsh-pstack/mode?session=root', undefined, 'GET')).value.taskMode, true)
  assert.equal((await request('/api/dsh-pstack/mode', undefined, 'GET')).value.taskMode, false)
  assert.equal((await request('/api/dsh-pstack/task-mode', { session: 'root', enabled: false, excess: 'x'.repeat(5000) })).status, 413)
})

test('restart observes child failures and missing services hide tools', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })
  f.agents.get(task.sessionId).session.events.push({ type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'model failed' } } } })
  const restored = await f.make().get(f.root, task.id)
  assert.equal(restored.status, 'failed'); assert.equal(restored.error, 'model failed')
  delete f.services.sessionController.wait
  const unavailable = f.make()
  assert.equal(unavailable.enabled, false)
  assert.equal(unavailable.visible(f.root), false)
})

test('tree cap and queued cancellation preserve session isolation', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  for (let i = 0; i < 32; i++) await f.tasks.create(f.root, taskArgs)
  await assert.rejects(f.tasks.create(f.root, taskArgs), /at most 32/)
  assert.equal((await f.tasks.cancel(f.root, 'task-2')).status, 'cancelled')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1)
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 0)
})

test('wait remains bounded when a state provider ignores cancellation', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  f.services.sessionController.state = () => new Promise(() => {})
  const start = Date.now()
  const result = await f.tasks.wait(f.root, { taskId: task.id, timeoutSeconds: 0 })
  assert.equal(result.id, task.id)
  assert.ok(Date.now() - start < 1800)
})

test('observation failures cancel and confirm quiescence before releasing and replacing', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['module-a'], resourcePools: [{ name: 'board', candidates: ['board-A'] }] })
  const b = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['module-b'] })
  assert.equal(b.status, 'queued')
  const agent = f.agents.get(a.sessionId)
  const lease = await f.definitions.get('pstack_resource').definition.execute({ action: 'acquire', timeoutSeconds: 2 }, { agent })
  assert.equal(lease.status, 'acquired')
  assert.equal((await f.tasks.get(f.root, a.id)).resource.state, 'held')

  // Time out exactly the failure threshold, then report an idle child.
  const state = f.services.sessionController.state
  let reads = 0
  f.services.sessionController.state = ({ sessionId }) => {
    if (sessionId !== a.sessionId) return state({ sessionId })
    return ++reads <= 3 ? new Promise(() => {}) : { running: false, queue: [], pendingInput: [] }
  }

  // Below the threshold the queued replacement must not be dispatched.
  assert.equal((await f.tasks.get(f.root, a.id)).status, 'running')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1)
  assert.equal((await f.tasks.get(f.root, b.id)).status, 'queued')

  // The threshold failure cancels, confirms quiescence, then releases the lease.
  const failed = await f.tasks.get(f.root, a.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /cancelled and confirmed quiescent/)
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 1)
  assert.deepEqual(f.calls.filter(call => call[0] === 'cancel')[0][1], { sessionId: a.sessionId })
  assert.equal((await f.tasks.get(f.root, a.id)).resource.state, 'reclaimed')
  // Replacement only dispatches after quiescence.
  assert.equal((await f.tasks.get(f.root, b.id)).status, 'running')
})

test('a rejected cancellation keeps the task live and its lease held', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['module-0'], resourcePools: [{ name: 'board', candidates: ['board-A'] }] })
  const agent = f.agents.get(task.sessionId)
  const lease = await f.definitions.get('pstack_resource').definition.execute({ action: 'acquire', timeoutSeconds: 2 }, { agent })
  assert.equal(lease.status, 'acquired')
  assert.equal((await f.tasks.get(f.root, task.id)).resource.state, 'held')

  const state = f.services.sessionController.state
  f.services.sessionController.state = ({ sessionId }) => sessionId === task.sessionId ? new Promise(() => {}) : state({ sessionId })
  f.services.sessionController.cancel = async request => { f.calls.push(['cancel', request]); return { accepted: false } }

  let observed
  for (let i = 0; i < 3; i++) observed = await f.tasks.get(f.root, task.id)
  assert.equal(observed.status, 'running')
  assert.match(observed.error, /rejected cancellation/)
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 1)
  assert.equal((await f.tasks.get(f.root, task.id)).resource.state, 'held')
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  await assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
})

test('an accepted cancellation without confirmed quiescence keeps the task live and its lease held', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['module-0'], resourcePools: [{ name: 'board', candidates: ['board-A'] }] })
  const agent = f.agents.get(task.sessionId)
  const lease = await f.definitions.get('pstack_resource').definition.execute({ action: 'acquire', timeoutSeconds: 2 }, { agent })
  assert.equal(lease.status, 'acquired')
  assert.equal((await f.tasks.get(f.root, task.id)).resource.state, 'held')

  // Time out observations, then accept cancel but keep reporting a busy child.
  const state = f.services.sessionController.state
  let reads = 0
  f.services.sessionController.state = ({ sessionId }) => {
    if (sessionId !== task.sessionId) return state({ sessionId })
    return ++reads <= 3 ? new Promise(() => {}) : { running: true, queue: [], pendingInput: [] }
  }

  let observed
  for (let i = 0; i < 3; i++) observed = await f.tasks.get(f.root, task.id)
  assert.equal(observed.status, 'running')
  assert.match(observed.error, /timed out/)
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 1)
  assert.equal((await f.tasks.get(f.root, task.id)).resource.state, 'held')
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  await assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
})

test('taskConcurrency defaults and clamps without a global taskMode', () => {
  assert.equal(normalizeConfig({}).taskConcurrency, 4)
  assert.equal(normalizeConfig({ taskConcurrency: 99 }).taskConcurrency, 8)
  assert.equal(normalizeConfig({ taskConcurrency: -2 }).taskConcurrency, 1)
  assert.equal(normalizeConfig({ taskConcurrency: 2.8 }).taskConcurrency, 2)
  assert.equal('taskMode' in normalizeConfig({ taskMode: true }), false)
})

for (const state of [{ running: true }, { queue: ['prompt'] }, { pendingInput: ['approval'] }]) {
  test(`coordinator state ${Object.keys(state)[0]} locks changes but permits same-value saves`, async t => {
    const f = await fixture(t)
    f.states.set('root', { running: false, queue: [], pendingInput: [], ...state })
    const lock = await f.tasks.taskSwitchLock('root')
    assert.equal(lock.locked, true); assert.match(lock.reason, /任务执行中/)
    assert.equal(await f.tasks.setEnabled('root', false), false)
    await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
    assert.equal(await f.tasks.isEnabled('root'), false)
    f.states.set('root', { running: false, queue: [], pendingInput: [] })
    assert.deepEqual(await f.tasks.taskSwitchLock('root'), { locked: false, reason: '' })
    assert.equal(await f.tasks.setEnabled('root', true), true)
    f.states.set('root', { running: false, queue: [], pendingInput: [], ...state })
    assert.equal(await f.tasks.setEnabled('root', true), true)
    await assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
  })
}

test('participants lock changes, missing snapshots and unknown sessions remain graceful', async t => {
  const f = await fixture(t)
  f.runtime.execution = () => ({ participants: [{ id: 'worker' }] })
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal((await f.tasks.taskSwitchLock('unknown')).locked, true)
  f.runtime.execution = () => ({ participants: [] })
  f.services.sessionController.state = async () => { throw new Error('unavailable') }
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  f.services.sessionController.state = async () => undefined
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  f.services.sessionController.state = async () => ({ running: false, queue: [], pendingInput: [] })
  assert.equal(await f.tasks.setEnabled('root', true), true)
  await assert.rejects(f.tasks.setEnabled('root', 'true'), /enabled must be boolean/)
})

for (const status of ['queued', 'starting', 'running', 'waiting', 'completed', 'failed', 'cancelled']) {
  test(`persisted ${status} tasks ${['completed', 'failed', 'cancelled'].includes(status) ? 'allow' : 'lock'} mode changes`, async t => {
    const f = await fixture(t)
    await f.tasks.setEnabled('root', true)
    const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
    const data = JSON.parse(await readFile(path, 'utf8'))
    data.tasks = [{ id: 'task-1', status, sessionId: 'persisted-child' }]; data.nextId = 2
    f.states.set('persisted-child', { running: true, queue: [], pendingInput: [] })
    await writeFile(path, JSON.stringify(data))
    const restored = f.make(), expected = !['completed', 'failed', 'cancelled'].includes(status)
    assert.equal((await restored.taskSwitchLock('root')).locked, expected)
    assert.equal(await restored.setEnabled('root', true), true)
    if (expected) await assert.rejects(restored.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
    else assert.equal(await restored.setEnabled('root', false), false)
  })
}

test('task creation serializes with toggles while read-only switch snapshots bypass long operations', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  let release, entered
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const create = f.services.sessionController.create
  f.services.sessionController.create = async request => { entered(); await gate; return create(request) }
  const creating = f.tasks.create(f.root, taskArgs)
  await ready
  const toggling = assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
  // Both /mode reads must finish while creation still owns the mutation queue.
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  release(); await creating
  await toggling
})

test('HTTP toggle rejects during a long wait instead of taking effect after completion', async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  let release, entered
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.services.sessionController.wait = async () => {
    entered(); await gate
    return { reason: 'idle', state: f.states.get(task.sessionId) }
  }
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  const waiting = f.tasks.wait(f.root, { taskId: task.id, timeoutSeconds: 120 })
  await ready
  const bounded = async operation => {
    let timer
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Toggle queued behind the long wait')), 250)
      })])
    } finally { clearTimeout(timer) }
  }
  try {
    assert.equal(await bounded(f.tasks.setEnabled('root', true)), true)
    let status, value
    await bounded(mounts[0].handler({ url: '/api/dsh-pstack/task-mode', method: 'POST',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled: false })) } },
    { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } }))
    assert.equal(status, 409)
    assert.equal(value.ok, false)
    assert.match(value.reason, /任务执行中/)
    assert.equal(await f.tasks.isEnabled('root'), true)
  } finally {
    f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })
    finishChild(f, task)
    release(); await waiting
  }
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal(await f.tasks.setEnabled('root', false), false)
})

test('HTTP mode reports switch lock and task-mode returns conflict without changing state', async t => {
  const f = await fixture(t), mounts = []
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  const request = async (url, body, method = 'POST') => {
    let status, value
    await mounts[0].handler({ url, method, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
      { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
  f.states.set('root', { running: true, queue: [], pendingInput: [] })
  const mode = await request('/api/dsh-pstack/mode?session=root', undefined, 'GET')
  assert.equal(mode.status, 200); assert.equal(mode.value.taskSwitchLocked, true)
  assert.match(mode.value.taskSwitchLockedReason, /任务执行中/)
  assert.deepEqual(await request('/api/dsh-pstack/task-mode', { session: 'root', enabled: true }), {
    status: 409, value: { ok: false, reason: mode.value.taskSwitchLockedReason },
  })
  assert.equal(await f.tasks.isEnabled('root'), false)
  f.states.set('root', { running: false, queue: [], pendingInput: [] })
  const idle = await request('/api/dsh-pstack/mode?session=root', undefined, 'GET')
  assert.equal(idle.value.taskSwitchLocked, false); assert.equal(idle.value.taskSwitchLockedReason, '')
})

test('execution snapshot errors fail closed and participants are rechecked after state reads', async t => {
  const f = await fixture(t)
  f.runtime.execution = () => { throw new Error('snapshot failed') }
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  let participants = []
  f.runtime.execution = () => ({ participants })
  f.services.sessionController.state = async () => { participants = [{ id: 'new-worker' }]; return { running: false, queue: [], pendingInput: [] } }
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(await f.tasks.isEnabled('root'), false)
})

test('HTTP mode delivers a locked snapshot even when runtime execution throws', async t => {
  const f = await fixture(t), mounts = []
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  f.runtime.execution = () => { throw new Error('snapshot unavailable') }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  let status, value
  await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' },
    { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
  assert.equal(status, 200)
  assert.equal(value.execution, null)
  assert.equal(value.taskSwitchLocked, true)
  assert.equal(value.taskSwitchLockedReason, '执行状态暂不可确认，暂不能切换多会话任务模式')
  assert.equal(value.taskMode, false)
})

test('hung root state reads are bounded, abort their signal and release the queue', async t => {
  const f = await fixture(t)
  let signal
  f.services.sessionController.state = (_request, value) => { signal = value; return new Promise(() => {}) }
  const start = Date.now()
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.ok(Date.now() - start < 1500); assert.equal(signal.aborted, true)
  f.services.sessionController.state = async () => ({ running: false, queue: [], pendingInput: [] })
  assert.equal(await f.tasks.setEnabled('root', true), true)
})

for (const failure of ['state', 'wait', 'timeout']) test(`observation ${failure} preserves live tasks until polling confirms completion`, async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  const state = f.services.sessionController.state, wait = f.services.sessionController.wait
  if (failure === 'state') f.services.sessionController.state = async () => { throw new Error('read failed') }
  if (failure === 'wait') f.services.sessionController.wait = async () => { throw new Error('wait failed') }
  if (failure === 'timeout') f.services.sessionController.state = () => new Promise(() => {})
  const result = await f.tasks.wait(f.root, { taskId: task.id, timeoutSeconds: failure === 'wait' ? .01 : 0 })
  assert.equal(result.status, 'running')
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  await assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
  f.services.sessionController.state = state; f.services.sessionController.wait = wait
  f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, task)
  assert.deepEqual(await f.tasks.taskSwitchLock('root'), { locked: false, reason: '' })
  assert.equal(await f.tasks.setEnabled('root', false), false)
})

for (const outcome of ['rejected', 'delayed', 'timeout', 'unreadable']) test(`cancellation ${outcome} requires confirmed quiescence`, async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  let reads = 0
  f.services.sessionController.cancel = async () => ({ accepted: outcome !== 'rejected' })
  if (outcome === 'delayed') f.services.sessionController.state = async ({ sessionId }) => {
    if (sessionId !== task.sessionId) return undefined
    return { running: ++reads < 3, queue: [], pendingInput: [] }
  }
  if (outcome === 'unreadable') f.services.sessionController.state = async () => { throw new Error('unreadable') }
  if (outcome === 'delayed') {
    assert.equal((await f.tasks.cancel(f.root, task.id)).status, 'cancelled')
    assert.ok(reads >= 3)
  } else {
    await assert.rejects(f.tasks.cancel(f.root, task.id))
    assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
    await assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
    const persisted = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
    assert.equal(persisted.tasks[0].status, 'running')
  }
})

test('concurrent cold loads share workspace resolution and retain newly created tasks', async t => {
  const f = await fixture(t)
  let release, entered, resolutions = 0
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.services.workingDirectory = { get: session => session.header.cwd,
    async ensure() { resolutions++; entered(); await gate; return f.cwd } }
  const polling = f.tasks.isEnabled('root')
  await ready
  const enabling = f.tasks.setEnabled('root', true)
  const snapshot = f.tasks.taskSwitchLock('root')
  release(); await Promise.all([polling, enabling, snapshot])
  assert.equal(resolutions, 1)
  const created = await f.tasks.create(f.root, taskArgs)
  assert.equal((await f.tasks.get(f.root, created.id)).status, 'running')
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
})

test('failed mode persistence retains cached value and permits a real retry', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const original = await readFile(path, 'utf8')
  await rm(path); await mkdir(path)
  await assert.rejects(f.tasks.setEnabled('root', false))
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.deepEqual(await readdir(path), [])
  assert.equal((await readdir(join(f.cwd, '.pstack/workspace-tasks'))).filter(name => name.endsWith('.tmp')).length, 0)
  await rm(path, { recursive: true }); await writeFile(path, original)
  assert.equal(await f.tasks.setEnabled('root', false), false)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).enabled, false)
})

test('cold load retains busy admission even when execution ends during workspace resolution', async t => {
  const f = await fixture(t)
  let release, entered
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.states.set('root', { running: true, queue: [], pendingInput: [] })
  f.services.workingDirectory = { get: session => session.header.cwd,
    async ensure() { entered(); await gate; return f.cwd } }
  const toggling = assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  await ready
  f.states.set('root', { running: false, queue: [], pendingInput: [] })
  release(); await toggling
  assert.equal(await f.tasks.isEnabled('root'), false)
  assert.equal(await f.tasks.setEnabled('root', true), true)
  f.services.sessionController.state = async () => { throw new Error('unknown session state') }
  assert.equal(await f.tasks.setEnabled('unknown', true), null)
})

for (const source of ['state', 'participants']) test(`execution starting after prepare (${source}) leaves disk and cache unchanged`, async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await f.tasks.setEnabled('root', false)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const directory = join(f.cwd, '.pstack/workspace-tasks')
  let reads = 0, participants = [], prepared, targetAtCheck
  f.runtime.execution = () => ({ participants })
  f.services.sessionController.state = async () => {
    if (++reads === 3) {
      targetAtCheck = JSON.parse(await readFile(path, 'utf8')).enabled
      const temporary = (await readdir(directory)).find(name => name.endsWith('.tmp'))
      prepared = JSON.parse(await readFile(join(directory, temporary), 'utf8')).enabled
      if (source === 'participants') participants = [{ id: 'new-worker' }]
      return { running: source === 'state', queue: [], pendingInput: [] }
    }
    return { running: false, queue: [], pendingInput: [] }
  }
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(reads, 3)
  assert.equal(targetAtCheck, false)
  assert.equal(prepared, true)
  assert.equal(await f.tasks.isEnabled('root'), false)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).enabled, false)
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.tmp')).length, 0)
  participants = []
  assert.equal(await f.tasks.setEnabled('root', true), true)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).enabled, true)
})

test('cached live tasks reject admission before a root state read can hide concurrent completion', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  assert.equal(await f.tasks.setEnabled('root', true), true)
  f.runtime.execution = () => ({ participants: [] })
  let release, entered, blockRoot = true, rootReads = 0
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.services.sessionController.state = async ({ sessionId }) => {
    if (sessionId === 'root') {
      rootReads++
      if (blockRoot) { entered(); await gate }
      return { running: false, queue: [], pendingInput: [] }
    }
    return f.states.get(sessionId)
  }
  const toggling = f.tasks.setEnabled('root', false).then(value => ({ kind: 'accepted', value }),
    error => ({ kind: 'rejected', code: error.code }))
  // A missing cache check would enter the gated root read instead of rejecting.
  const first = await Promise.race([toggling, ready.then(() => ({ kind: 'reading-state' }))])
  const readsAtAdmission = rootReads
  try {
    blockRoot = false
    f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })
    finishChild(f, task)
    assert.deepEqual(await f.tasks.taskSwitchLock('root'), { locked: false, reason: '' })
  } finally { release() }
  assert.deepEqual(await toggling, { kind: 'rejected', code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(first.kind, 'rejected')
  assert.equal(readsAtAdmission, 0)
  assert.equal(await f.tasks.isEnabled('root'), true)
  const persisted = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.equal(persisted.enabled, true)
  assert.equal(persisted.tasks[0].status, 'completed')
})

test('cold admission reserves the queue before state reads so polling cannot erase a live task', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  const cold = f.make()
  let release, entered, rootReads = 0
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.runtime.execution = () => ({ participants: [] })
  f.services.sessionController.state = async ({ sessionId }) => {
    if (sessionId === 'root') {
      if (++rootReads === 1) { entered(); await gate }
      return { running: false, queue: [], pendingInput: [] }
    }
    return f.states.get(sessionId)
  }
  const toggling = cold.setEnabled('root', false).then(value => ({ value }), error => ({ code: error.code }))
  await ready
  let snapshot
  try {
    f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })
    finishChild(f, task)
    snapshot = await cold.taskSwitchLock('root')
  } finally { release() }
  assert.equal(snapshot.locked, true)
  assert.deepEqual(await toggling, { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(await cold.isEnabled('root'), true)
  const persisted = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.equal(persisted.enabled, true)
  assert.equal(persisted.tasks[0].status, 'running')
  assert.deepEqual(await cold.taskSwitchLock('root'), { locked: false, reason: '' })
  assert.equal(await cold.isEnabled('root'), true)
})

test('arrival state rejects promptly behind an older queued operation and never applies later', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await f.tasks.setEnabled('root', false)
  let release, entered, reads = 0, firstDone = false
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.services.sessionController.state = async () => {
    if (++reads === 1) { entered(); await gate; return { running: true, queue: [], pendingInput: [] } }
    return f.states.get('root')
  }
  const first = f.tasks.setEnabled('root', true).then(value => ({ value }), error => ({ code: error.code }))
    .finally(() => { firstDone = true })
  await ready
  let timer
  try {
    f.states.set('root', { running: true, queue: [], pendingInput: [] })
    const second = f.tasks.setEnabled('root', true).then(value => ({ value }), error => ({ code: error.code }))
    const result = await Promise.race([second, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Busy admission waited for the older operation')), 250)
    })])
    assert.deepEqual(result, { code: 'PSTACK_TASK_MODE_LOCKED' })
    assert.equal(firstDone, false)
    assert.equal(await f.tasks.setEnabled('root', false), false)
    f.states.set('root', { running: false, queue: [], pendingInput: [] })
  } finally { clearTimeout(timer); release() }
  assert.deepEqual(await first, { code: 'PSTACK_TASK_MODE_LOCKED' })
  // This queued read drains the rejected operation without changing enabled.
  f.states.set('root', { running: false, queue: [], pendingInput: [] })
  await assert.rejects(f.tasks.list(f.root), /Task tools require/)
  assert.equal(await f.tasks.isEnabled('root'), false)
  assert.equal(JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8')).enabled, false)
})

test('HTTP mode keeps an isEnabled read failure locked even if its lock retry succeeds', async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const isEnabled = f.tasks.isEnabled
  let fail = true
  f.tasks.isEnabled = async id => {
    if (fail) { fail = false; throw new Error('transient mode read failure') }
    return isEnabled(id)
  }
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  const poll = async () => {
    let status, value
    await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' },
      { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    assert.equal(status, 200)
    return value
  }
  const unknown = await poll()
  assert.equal(unknown.taskSwitchLocked, true)
  assert.match(unknown.taskSwitchLockedReason, /状态暂不可确认/)
  const recovered = await poll()
  assert.equal(recovered.taskMode, true)
  assert.equal(recovered.taskSwitchLocked, false)
  assert.equal(recovered.taskSwitchLockedReason, '')
})

test('arrival sampling calls state synchronously before an already queued idle microtask', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await f.tasks.setEnabled('root', false)
  let running = true, reads = 0
  f.services.sessionController.state = () => { reads++; return { running, queue: [], pendingInput: [] } }
  queueMicrotask(() => { running = false })
  const toggling = f.tasks.setEnabled('root', true)
  assert.equal(reads, 1)
  await assert.rejects(toggling, { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(await f.tasks.isEnabled('root'), false)
  assert.equal(JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8')).enabled, false)
})

test('cold toggle immediately rejects behind an older refresh that completes a live task', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs), cold = f.make()
  let release, entered, firstDone = false
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.services.workingDirectory = { get: session => session.header.cwd,
    async ensure() { entered(); await gate; return f.cwd } }
  const listing = cold.list(f.root).finally(() => { firstDone = true })
  await ready
  try {
    await assert.rejects(cold.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
    assert.equal(firstDone, false)
    f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })
    finishChild(f, task)
  } finally { release() }
  assert.equal((await listing)[0].status, 'completed')
  assert.equal(await cold.isEnabled('root'), true)
  assert.equal(JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8')).enabled, true)
  assert.equal(await cold.setEnabled('root', false), false)
})

test('a participant arriving in the final-check microtask prevents atomic publication', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await f.tasks.setEnabled('root', false)
  let reads = 0, queued = false
  const participants = []
  f.services.sessionController.state = () => { reads++; return { running: false, queue: [], pendingInput: [] } }
  f.runtime.execution = () => {
    const snapshot = { participants: [...participants] }
    if (reads === 3 && !queued) {
      queued = true
      queueMicrotask(() => participants.push({ id: 'just-started' }))
    }
    return snapshot
  }
  await assert.rejects(f.tasks.setEnabled('root', true), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(queued, true)
  assert.equal(await f.tasks.isEnabled('root'), false)
  const directory = join(f.cwd, '.pstack/workspace-tasks')
  assert.equal(JSON.parse(await readFile(join(directory, 'root.json'), 'utf8')).enabled, false)
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.tmp')).length, 0)
})

test('HTTP mode locks a malformed persisted enabled value and recovers after repair', async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const original = await readFile(path, 'utf8')
  await writeFile(path, JSON.stringify({ ...JSON.parse(original), enabled: 'invalid' }))
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.make())
  const request = async (url, body, method = 'GET') => {
    let status, value
    await mounts[0].handler({ url, method,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
    { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
  const unknown = await request('/api/dsh-pstack/mode?session=root')
  assert.equal(unknown.status, 200)
  assert.equal(unknown.value.taskSwitchLocked, true)
  assert.match(unknown.value.taskSwitchLockedReason, /状态暂不可确认/)
  assert.equal((await request('/api/dsh-pstack/task-mode', { session: 'root', enabled: false }, 'POST')).status, 503)
  await writeFile(path, original)
  const recovered = await request('/api/dsh-pstack/mode?session=root')
  assert.equal(recovered.value.taskMode, true)
  assert.equal(recovered.value.taskSwitchLocked, false)
})

for (const absence of ['missing', 'undefined', 'null']) test(`HTTP mode locks ${absence} coordinator state and task-mode refuses changes`, async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const original = await readFile(path, 'utf8')
  const state = f.services.sessionController.state
  if (absence === 'missing') delete f.services.sessionController.state
  else f.services.sessionController.state = () => absence === 'null' ? null : undefined
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  const request = async (url, body, method = 'GET') => {
    let status, value
    await mounts[0].handler({ url, method,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
    { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
  const mode = await request('/api/dsh-pstack/mode?session=root')
  assert.equal(mode.status, 200)
  assert.equal(mode.value.taskMode, absence !== 'missing')
  assert.equal(mode.value.taskSwitchLocked, true)
  assert.match(mode.value.taskSwitchLockedReason, /状态暂不可确认/)
  const toggle = await request('/api/dsh-pstack/task-mode', { session: 'root', enabled: false }, 'POST')
  assert.equal(toggle.status, absence === 'missing' ? 503 : 409)
  assert.equal(toggle.value.ok, false)
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal(await readFile(path, 'utf8'), original)
  f.services.sessionController.state = state
  assert.equal((await request('/api/dsh-pstack/mode?session=root')).value.taskSwitchLocked, false)
})

for (const [label, snapshot] of Object.entries({
  empty: {}, missingRunning: { queue: [], pendingInput: [] }, missingQueue: { running: false, pendingInput: [] },
  missingPending: { running: false, queue: [] }, invalidRunning: { running: 'false', queue: [], pendingInput: [] },
  invalidQueue: { running: false, queue: {}, pendingInput: [] }, invalidPending: { running: false, queue: [], pendingInput: '' },
})) test(`malformed coordinator snapshot ${label} locks HTTP mode and leaves the store unchanged`, async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
  f.services.sessionController.state = () => snapshot
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  let status, value
  const response = { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } }
  await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' }, response)
  assert.equal(status, 200); assert.equal(value.taskSwitchLocked, true)
  assert.match(value.taskSwitchLockedReason, /状态暂不可确认/)
  await mounts[0].handler({ url: '/api/dsh-pstack/task-mode', method: 'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled: false })) } }, response)
  assert.equal(status, 409)
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal(await readFile(path, 'utf8'), original)
})

for (const unavailable of ['missing', 'setEnabled', 'isEnabled', 'taskSwitchLock', 'disabled', 'resolution']) {
  test(`unavailable task capability ${unavailable} locks mode and rejects mutations`, async t => {
    const f = await fixture(t), mounts = []
    await f.tasks.setEnabled('root', true)
    const path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
    let tasks = f.tasks
    if (unavailable === 'missing') tasks = undefined
    else if (unavailable === 'disabled') tasks = { ...f.tasks, enabled: false }
    else if (unavailable === 'resolution') {
      tasks = f.make()
      delete f.services.sessionController; delete f.services.sessions
      assert.equal((await tasks.taskSwitchLock('root')).locked, true)
    } else tasks = { ...f.tasks, [unavailable]: undefined }
    f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
    registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, tasks)
    let status, value
    const response = { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } }
    await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' }, response)
    assert.equal(status, 200); assert.equal(value.taskSwitchLocked, true)
    assert.equal(value.taskModeAvailable, false)
    assert.match(value.taskSwitchLockedReason, /状态暂不可确认/)
    await mounts[0].handler({ url: '/api/dsh-pstack/task-mode', method: 'POST',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled: false })) } }, response)
    assert.equal(status, 503)
    assert.equal(await f.tasks.isEnabled('root'), true)
    assert.equal(await readFile(path, 'utf8'), original)
  })
}

test('HTTP mode locks participants appearing in its final execution snapshot', async t => {
  const f = await fixture(t), mounts = []
  let reads = 0
  f.runtime.execution = () => ({ participants: ++reads < 3 ? [] : [{ id: 'new-worker' }] })
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
  let status, value
  await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' },
    { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
  assert.equal(status, 200)
  assert.equal(reads, 3)
  assert.equal(value.execution.participants.length, 1)
  assert.equal(value.taskSwitchLocked, true)
  assert.match(value.taskSwitchLockedReason, /任务执行中/)
})

for (const [label, snapshot] of Object.entries({ missing: undefined, null: null, empty: {}, object: { participants: {} }, string: { participants: 'worker' } })) {
  test(`unavailable execution snapshot ${label} locks HTTP mode and preserves enabled state`, async t => {
    const f = await fixture(t), mounts = []
    await f.tasks.setEnabled('root', true)
    const path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
    if (label === 'missing') delete f.runtime.execution
    else f.runtime.execution = () => snapshot
    f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
    registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
    let status, value
    const response = { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } }
    await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' }, response)
    assert.equal(status, 200); assert.equal(value.execution, null); assert.equal(value.taskSwitchLocked, true)
    assert.match(value.taskSwitchLockedReason, /状态暂不可确认/)
    await mounts[0].handler({ url: '/api/dsh-pstack/task-mode', method: 'POST',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled: false })) } }, response)
    assert.equal(status, 409)
    assert.equal(await f.tasks.isEnabled('root'), true)
    assert.equal(await readFile(path, 'utf8'), original)
  })
}

for (const disappearance of ['services', 'not-found', 'exception', 'resolver']) {
  test(`cached coordinator ${disappearance} is revalidated before mode changes or same-value saves`, async t => {
    const f = await fixture(t), mounts = []
    await f.tasks.setEnabled('root', true)
    const path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
    const controller = f.services.sessionController, sessions = f.services.sessions, resolve = controller.resolveAgent
    delete f.services.sessions
    if (disappearance === 'services') delete f.services.sessionController
    else if (disappearance === 'not-found') controller.resolveAgent = async () => ({ error: { message: 'gone' } })
    else if (disappearance === 'exception') controller.resolveAgent = async () => { throw new Error('resolution failed') }
    else delete controller.resolveAgent
    f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
    registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, f.tasks)
    let status, value
    const response = { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } }
    await mounts[0].handler({ url: '/api/dsh-pstack/mode?session=root', method: 'GET' }, response)
    assert.equal(status, 200); assert.equal(value.taskSwitchLocked, true)
    assert.match(value.taskSwitchLockedReason, /状态暂不可确认/)
    for (const enabled of [false, true]) {
      await mounts[0].handler({ url: '/api/dsh-pstack/task-mode', method: 'POST',
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled })) } }, response)
      assert.equal(status, 409)
      await assert.rejects(f.tasks.setEnabled('root', enabled), { code: 'PSTACK_TASK_MODE_LOCKED' })
    }
    assert.equal(await f.tasks.isEnabled('root'), true)
    assert.equal(await readFile(path, 'utf8'), original)
    f.services.sessionController = controller; f.services.sessions = sessions; controller.resolveAgent = resolve
    assert.equal(await f.tasks.setEnabled('root', true), true)
    assert.equal((await f.tasks.taskSwitchLock('root')).locked, false)
    assert.equal(await f.tasks.setEnabled('root', false), false)
  })
}

test('an execution snapshot becoming malformed in the final microtask prevents publication', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  let reads = 0, invalid = false
  f.services.sessionController.state = () => { reads++; return { running: false, queue: [], pendingInput: [] } }
  f.runtime.execution = () => {
    if (invalid) return {}
    if (reads === 3) queueMicrotask(() => { invalid = true })
    return { participants: [] }
  }
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
  await assert.rejects(f.tasks.setEnabled('root', false), { code: 'PSTACK_TASK_MODE_LOCKED' })
  assert.equal(invalid, true)
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal(await readFile(path, 'utf8'), original)
  assert.equal((await readdir(join(f.cwd, '.pstack/workspace-tasks'))).some(name => name.endsWith('.tmp')), false)
})

function taskRoute(f, tasks = f.tasks) {
  const mounts = []
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, f.runtime, tasks)
  return async (url = '/api/dsh-pstack/mode?session=root', body) => {
    let status, value
    await mounts[0].handler({ url, method: body ? 'POST' : 'GET',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
    { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
}

for (const cached of [false, true]) for (const identity of ['different', 'empty', 'header']) {
  test(`${cached ? 'cached' : 'cold'} coordinator rejects ${identity} resolved identity`, async t => {
    const f = await fixture(t)
    await f.tasks.setEnabled('root', true)
    const tasks = cached ? f.tasks : f.make(), path = join(f.cwd, '.pstack/workspace-tasks/root.json')
    const original = await readFile(path, 'utf8'), resolve = f.services.sessionController.resolveAgent
    delete f.services.sessions
    f.services.sessionController.resolveAgent = async () => ({ agent: { session:
      identity === 'different' ? { ...f.root.session, id: 'other' } : identity === 'empty' ? {} : { id: 'root' } } })
    const request = taskRoute(f, tasks), mode = await request()
    assert.equal(mode.status, 200); assert.equal(mode.value.taskSwitchLocked, true)
    assert.match(mode.value.taskSwitchLockedReason, /状态暂不可确认/)
    for (const enabled of [false, true]) {
      const result = await request('/api/dsh-pstack/task-mode', { session: 'root', enabled })
      assert.ok([409, 503].includes(result.status))
    }
    assert.equal(await readFile(path, 'utf8'), original)
    assert.equal(await f.tasks.isEnabled('root'), true)
    f.services.sessionController.resolveAgent = resolve
    assert.equal(await tasks.setEnabled('root', false), false)
  })
}

test('cached changes and same-value saves use the freshly resolved session role', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
  delete f.services.sessions
  f.services.sessionController.resolveAgent = async () => ({ agent: { session: {
    ...f.root.session, header: { ...f.root.session.header, origin: 'subagent' },
  } } })
  for (const enabled of [false, true]) await assert.rejects(f.tasks.setEnabled('root', enabled), /only in coordinator/)
  assert.equal(await readFile(path, 'utf8'), original)
  assert.equal(await f.tasks.isEnabled('root'), true)
})

for (const [label, value] of Object.entries({ undefined: undefined, null: null, number: 0, string: 'true', object: {} })) {
  test(`HTTP mode locks non-boolean isEnabled result ${label}`, async t => {
    const f = await fixture(t), request = taskRoute(f, { ...f.tasks, isEnabled: async () => value })
    const mode = await request()
    assert.equal(mode.status, 200); assert.equal(mode.value.taskSwitchLocked, true)
    assert.equal(mode.value.taskModeAvailable, true)
    assert.match(mode.value.taskSwitchLockedReason, /状态暂不可确认/)
  })
}

for (const [label, value] of Object.entries({ undefined: undefined, null: null, empty: {}, wrongType: { locked: 'false' },
  missingReason: { locked: true }, emptyReason: { locked: true, reason: '' }, whitespace: { locked: true, reason: ' ' }, numberReason: { locked: true, reason: 1 },
})) test(`HTTP mode locks malformed taskSwitchLock result ${label}`, async t => {
  const f = await fixture(t), request = taskRoute(f, { ...f.tasks, taskSwitchLock: async () => value })
  const mode = await request()
  assert.equal(mode.status, 200); assert.equal(mode.value.taskSwitchLocked, true)
  assert.match(mode.value.taskSwitchLockedReason, /状态暂不可确认/)
})

for (const id of ['', '../escape', 'a b']) test(`HTTP mode locks invalid session id ${JSON.stringify(id)}`, async t => {
  const f = await fixture(t)
  let calls = 0
  const request = taskRoute(f, { ...f.tasks, isEnabled() { calls++; return false }, taskSwitchLock() { calls++; return { locked: false, reason: '' } } })
  const mode = await request(`/api/dsh-pstack/mode?session=${encodeURIComponent(id)}`)
  assert.equal(mode.status, 200); assert.equal(mode.value.taskSwitchLocked, true)
  assert.match(mode.value.taskSwitchLockedReason, /状态暂不可确认/)
  assert.equal(calls, 0)
})

for (const phase of ['resolve', 'ensure-resolve', 'ensure']) test(`hung cold ${phase} is bounded and releases the mutation queue for recovery`, { timeout: 6000 }, async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const tasks = f.make(), path = join(f.cwd, '.pstack/workspace-tasks/root.json'), original = await readFile(path, 'utf8')
  const resolve = f.services.sessionController.resolveAgent
  let ensureSignal
  if (phase === 'resolve') delete f.services.sessions
  if (phase !== 'ensure') f.services.sessionController.resolveAgent = () => new Promise(() => {})
  if (phase !== 'resolve') f.services.workingDirectory = {
    get: session => session.header.cwd,
    ensure: phase === 'ensure' ? (_agent, signal) => { ensureSignal = signal; return new Promise(() => {}) } : async () => f.cwd,
  }
  const request = taskRoute(f, tasks)
  const within = async action => {
    let timer
    try { return await Promise.race([action(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Cold lookup exceeded bound')), 1800) })]) }
    finally { clearTimeout(timer) }
  }
  const mode = await within(() => request())
  assert.equal(mode.status, 200); assert.equal(mode.value.taskSwitchLocked, true)
  assert.equal(mode.value.taskModeAvailable, true)
  assert.match(mode.value.taskSwitchLockedReason, /状态暂不可确认/)
  const toggle = await within(() => request('/api/dsh-pstack/task-mode', { session: 'root', enabled: false }))
  assert.ok([409, 503].includes(toggle.status))
  assert.equal(await readFile(path, 'utf8'), original)
  assert.equal(await f.tasks.isEnabled('root'), true)
  if (phase === 'ensure') assert.equal(ensureSignal.aborted, true)
  f.services.sessionController.resolveAgent = resolve
  delete f.services.workingDirectory
  assert.equal(await within(() => tasks.isEnabled('root')), true)
  assert.equal(await within(() => tasks.setEnabled('root', false)), false)
})

test('a rejected create cannot leave a dispatchable task or consume an id', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const dir = join(f.cwd, '.pstack/workspace-tasks'), file = join(dir, 'root.json')
  await rm(file)
  await mkdir(file)
  await assert.rejects(f.tasks.create(f.root, taskArgs))
  assert.deepEqual(await readdir(dir), ['root.json'])
  await rm(file, { recursive: true })
  assert.deepEqual(await f.tasks.list(f.root), [])
  assert.deepEqual(f.calls, [])
  assert.equal((await f.tasks.create(f.root, taskArgs)).id, 'task-1')
})

for (const [verdict, report, expected] of [
  ['VERIFIED', 'BLOCKED', 'failed'], ['VERIFIED', 'ISSUES', 'failed'],
  ['NOT_VERIFIED', 'PASS', 'failed'], [null, 'PASS', 'failed'],
  ['VERIFIED', '', 'failed'], ['VERIFIED', 'PASS? BLOCKED', 'failed'], ['VERIFIED_WITH_DEGRADATION', 'PASS\nWith evidence', 'completed'],
]) test(`restored worker needs a current receipt and PASS report (${verdict}, ${report.split('\n')[0]})`, async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  finishChild(f, task)
  finishChild(f, task, verdict, report)
  f.states.get(task.sessionId).running = false
  const restored = await f.make().get(f.root, task.id)
  assert.equal(restored.status, expected)
  if (expected === 'failed') assert.match(restored.error, /delivery not confirmed/)
  else assert.equal(restored.verdict, verdict)
})

test('restored worker rejects a VERIFIED receipt followed by another tool call and PASS report', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  finishChild(f, task)
  const session = f.agents.get(task.sessionId).session
  session.events.splice(-2, 0, { type: 'tool/call', data: { callId: 'later', name: 'read' } },
    { type: 'tool/result', data: { message: { source: { callId: 'later' }, content: [{ type: 'text', text: 'Changed evidence' }] } } })
  f.states.get(task.sessionId).running = false
  const restored = await f.make().get(f.root, task.id)
  assert.equal(restored.status, 'failed')
  assert.match(restored.error, /delivery not confirmed.*pstack_closeout must be the last tool call/)
})

test('fresh active sessions can opt in, outstanding work blocks closeout without dispatch and successful delivery releases it', async t => {
  const f = await fixture(t, { concurrency: 1 })
  const holds = new Set()
  const settings = normalizeConfig({ taskConcurrency: 1, verificationCli: '', models: { 'feature-refactoring': 'inherit' } })
  const hooks = new Map()
  const runtime = registerSessionRuntime({ ...f.ctx, on: (key, fn) => hooks.set(key, fn) }, settings, {
    isActive: session => session.active, retain: (_, key) => holds.add(key), release: (_, key) => holds.delete(key),
  })
  const tasks = registerWorkspaceTasks(f.ctx, settings, runtime)
  assert.equal(runtime.query('root'), null)
  assert.deepEqual(runtime.execution('root'), { coordinator: '', participants: [] })
  assert.equal(runtime.execution('missing'), null)
  f.states.get('root').running = true
  assert.equal((await tasks.taskSwitchLock('root')).locked, true)
  f.states.get('root').running = false
  await tasks.setEnabled('root', true)
  assert.equal(runtime.query('root'), null)
  hooks.get('session/event')(f.root.session, { type: 'pstack/audit', data: { kind: 'task', taskId: 'parent-task',
    fingerprint: await projectFingerprint(f.cwd, settings.decisionLog) } })
  const a = await tasks.create(f.root, taskArgs), b = await tasks.create(f.root, taskArgs)
  assert.equal(holds.size, 1)
  assert.deepEqual(runtime.execution('root').participants.map(p => p.label), ['task-1 执行中', 'task-2 排队中'])
  assert.equal(f.agents.get(a.sessionId).session.header.cwd, f.cwd)
  assert.equal(tasks.visible(f.agents.get(a.sessionId)), false)
  f.states.get(a.sessionId).pendingInput = ['confirm']
  const report = await runtime.closeout(f.root, 'read-only')
  assert.equal(report.verdict, 'NOT_VERIFIED')
  assert.equal(report.issues.filter(i => i.kind === 'workspace').length, 2)
  assert.match(runtime.execution('root').participants[0].label, /等待输入/)
  f.states.set(a.sessionId, { running: false, pendingInput: [], queue: [] })
  finishChild(f, a)
  const queued = await runtime.closeout(f.root, 'read-only')
  assert.equal(queued.verdict, 'NOT_VERIFIED')
  assert.equal(f.calls.filter(([name]) => name === 'create').length, 1)
  const started = await tasks.get(f.root, b.id)
  f.states.get(started.sessionId).running = false
  finishChild(f, started)
  const done = await runtime.closeout(f.root, 'read-only')
  assert.deepEqual(done.issues, [])
  assert.equal(done.verdict, 'VERIFIED', JSON.stringify(done))
  assert.equal(holds.size, 0)
  assert.deepEqual(runtime.execution('root').participants, [])
  const failed = await tasks.create(f.root, taskArgs)
  f.states.get(failed.sessionId).running = false
  finishChild(f, failed, 'NOT_VERIFIED', 'BLOCKED')
  const blocked = await runtime.closeout(f.root, 'read-only')
  assert.equal(blocked.verdict, 'NOT_VERIFIED')
  assert.match(blocked.message, /BLOCKED/)
  hooks.get('session/event')(f.root.session, { type: 'pstack/audit', data: { kind: 'task', taskId: 'fresh-task',
    fingerprint: await projectFingerprint(f.cwd, settings.decisionLog) } })
  assert.equal((await runtime.closeout(f.root, 'read-only')).verdict, 'VERIFIED')
})

test('failed attempts are explicitly linked and only successful replacement clears the blocker', async t => {
  const f = await fixture(t)
  f.runtime.taskId = () => 'scope'
  await f.tasks.setEnabled('root', true)
  const a = await f.tasks.create(f.root, taskArgs)
  const stop = (task, verdict) => {
    f.states.get(task.sessionId).running = false
    finishChild(f, task, verdict)
  }
  stop(a, 'NOT_VERIFIED')
  await f.tasks.list(f.root)
  const issues = () => f.tasks.closeoutIssues(f.root.session, 'scope')
  assert.equal((await issues()).length, 1)
  const control = f.definitions.get('pstack_task_control').definition
  const b = await control.execute({ taskId: a.id, action: 'retry' }, { agent: f.root, callId: 'retry-a' })
  assert.equal(b.retryOf, a.id)
  assert.notEqual(b.sessionId, a.sessionId)
  await assert.rejects(f.tasks.retry(f.root, a.id), /successor/)
  stop(b, 'NOT_VERIFIED')
  assert.equal((await issues()).length, 2)
  const c = await f.tasks.retry(f.root, b.id)
  stop(c, 'VERIFIED')
  assert.deepEqual(await issues(), [])
  assert.deepEqual((await f.make().list(f.root)).map(row => row.status), ['failed', 'failed', 'completed'])
  assert.deepEqual(await f.make().closeoutIssues(f.root.session, 'scope'), [])
})

test('module bounds, output pagination and a shared parent panel are independent of agent counts', async t => {
  const f = await fixture(t, { concurrency: 3 })
  await f.tasks.setEnabled('root', true)
  const start = (path, callId) => f.tasks.create(f.root, { ...taskArgs, writeScopes: [path] }, null, callId)
  const a = await start('lib/a/', 'first'), b = await start('lib/a/index.js', 'second'), c = await start('lib/ab', 'third')
  assert.deepEqual([a.status, b.status, c.status], ['running', 'queued', 'running'])
  const child = f.agents.get(a.sessionId).session
  assert.equal(f.tasks.writeDenial(child, f.cwd, { path: 'lib/a/index.js' }), undefined)
  assert.ok(f.tasks.writeDenial(child, f.cwd, { path: 'lib/ab/index.js' }))
  assert.ok(f.tasks.writeDenial(child, f.cwd, { path: '../other.js' }))
  assert.equal(f.make().isWorker(child.id), true)
  child.append('assistant/message', { message: { content: [{ type: 'text', text: 'abcdef'.repeat(50000) }] } })
  f.services.sessionController.wait = async () => ({ state: f.states.get(child.id), output: { records: ['x'.repeat(300000)] } })
  const waited = await f.tasks.wait(f.root, { timeoutSeconds: 1 })
  assert.ok(JSON.stringify(waited).length < 1500)
  assert.ok(JSON.stringify(await f.tasks.get(f.root, a.id)).length < 2500)
  assert.deepEqual(await f.tasks.output(f.root, { taskId: a.id, offset: 1, limit: 3 }),
    { taskId: a.id, text: 'bcd', nextOffset: 4 })
  assert.equal((await f.tasks.panel('root', 'first')).agents.length, 3)
  assert.equal(await f.tasks.panel('root', 'second'), null)
  assert.equal((await f.tasks.create(f.root, { title: 'unscoped', prompt: 'shared' })).status, 'queued')
})

test('two slots dispatch the third session after turn end without polling by the parent', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const [a, b, c] = await Promise.all(['a','b','c'].map(path => f.tasks.create(f.root, { ...taskArgs, writeScopes: [path] })))
  assert.deepEqual([a.status, b.status, c.status], ['running', 'running', 'queued'])
  f.states.get(a.sessionId).running = false
  finishChild(f, a)
  f.ctx.hooks.get('session/event')(f.agents.get(a.sessionId).session, { type: 'turn/end' })
  const file = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (data.tasks[2].status === 'running') {
      assert.deepEqual(data.tasks.map(task => task.status), ['completed', 'running', 'running'])
      return
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.fail('third session did not start')
})

test('module fingerprints ignore adjacent work but bind changes inside the module', async t => {
  const f = await fixture(t)
  await mkdir(join(f.cwd, 'lib'))
  const hash = () => projectFingerprint(f.cwd, '.pstack/task-sessions/worker.tsv', ['lib'])
  const before = await hash()
  await writeFile(join(f.cwd, 'outside.js'), 'other worker')
  assert.equal(await hash(), before)
  await writeFile(join(f.cwd, 'lib/inside.js'), 'this worker')
  assert.notEqual(await hash(), before)
})

async function lab(t, count, ids = ['board-A']) {
  const f = await fixture(t, { concurrency: count })
  await f.tasks.setEnabled('root', true)
  const resourcePools = [{ name: 'board', candidates: ids }]
  const workers = []
  for (let i = 0; i < count; i++) {
    const task = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['module-' + i], resourcePools }, null, 'lab-' + i)
    assert.equal(task.status, 'running')
    assert.equal(task.resource.state, 'unrequested')
    const agent = f.agents.get(task.sessionId)
    const run = (args, signal) => f.definitions.get('pstack_resource').definition.execute(args, { agent, signal })
    workers.push({ task, agent, acquire: (timeoutSeconds = 2, signal) => run({ action: 'acquire', timeoutSeconds }, signal),
      release: lease => run({ action: 'release', leaseId: lease.leaseId }) })
  }
  return { ...f, workers }
}

test('two boards serve three ready sessions, independent preparation and review do not occupy boards', async t => {
  const f = await lab(t, 3, ['board-A', 'board-B'])
  const [a, b, c] = f.workers
  const { options } = f.definitions.get('pstack_resource')
  assert.equal(options.when({ agent: f.root }), false)
  assert.equal(options.when({ agent: a.agent }), true)
  assert.equal(options.when({ agent: { session: { ...a.agent.session, header: { origin: 'subagent' } } } }), false)
  assert.match(f.calls.find(call => call[0] === 'prompt')[1].content[0].text, /pstack_resource/)
  const [one, two] = await Promise.all([a.acquire(), b.acquire()])
  assert.deepEqual([one.resources[0].id, two.resources[0].id], ['board-A', 'board-B'])
  await assert.rejects(a.release(two), /foreign/)
  const third = c.acquire()
  assert.deepEqual((await f.tasks.list(f.root)).map(item => item.resource.state), ['held', 'held', 'waiting'])
  const panel = await f.tasks.panel('root', 'lab-0')
  assert.match(panel.agents[2].label, /等待资源/)
  assert.match(panel.agents[1].label, /占用 board-B/)
  assert.equal((await f.tasks.closeoutIssues(b.agent.session)).length, 1)
  await b.release(two)
  const handoff = await third
  assert.equal(handoff.resources[0].id, 'board-B')
  assert.notEqual(handoff.leaseId, two.leaseId)
  assert.deepEqual(await f.tasks.closeoutIssues(b.agent.session), [])
  assert.equal(f.states.get(b.task.sessionId).running, true)
  await c.release(handoff)
  await a.release(one)
})

test('FIFO handoff continues while the coordinator is blocked in sessionController.wait', async t => {
  const f = await lab(t, 3)
  const [a, b, c] = f.workers
  const one = await a.acquire()
  let unblock, entered
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  f.services.sessionController.wait = async () => { entered(); await gate }
  const parent = f.tasks.wait(f.root, { taskId: b.task.id, timeoutSeconds: 1 })
  await ready
  try {
    const second = b.acquire(), third = c.acquire()
    await a.release(one)
    const next = await second
    assert.equal(next.status, 'acquired')
    assert.equal((await f.tasks.get(f.root, c.task.id)).resource.state, 'waiting')
    await b.release(next)
    await c.release(await third)
  } finally { unblock(); await parent }
})

test('interrupted or timed-out waiters hold nothing, unconfirmed cancellation retains the lease', async t => {
  const f = await lab(t, 3)
  const [a, b, c] = f.workers
  const lease = await a.acquire()
  const abort = new AbortController()
  const waiting = b.acquire(2, abort.signal)
  await f.tasks.list(f.root)
  abort.abort(new Error('stop waiting'))
  await assert.rejects(waiting, /stop waiting/)
  assert.equal((await c.acquire(0.01)).status, 'busy')
  const cancel = f.services.sessionController.cancel
  f.services.sessionController.cancel = async () => ({ accepted: false })
  await assert.rejects(f.tasks.cancel(f.root, a.task.id), /rejected/)
  assert.equal((await c.acquire(0)).status, 'busy')
  f.services.sessionController.cancel = cancel
  const third = c.acquire()
  await f.tasks.cancel(f.root, a.task.id)
  const successor = await third
  assert.equal(successor.status, 'acquired')
  await c.release(successor)
  const audit = await f.tasks.audit(f.root, {})
  assert.deepEqual(audit.requests.map(r => r.state), ['reclaimed', 'cancelled', 'timeout', 'timeout', 'released'])
  assert.equal(audit.metrics[0].reclaimed, 1)
  assert.equal(audit.metrics[0].held, 0)
  await assert.rejects(a.release(lease), /active assignment/)
})

test('reload preserves a live lease and idle without release fails delivery and reclaims the board', async t => {
  const f = await lab(t, 2)
  const [a, b] = f.workers
  const first = await a.acquire()
  const restored = f.make()
  assert.equal((await b.acquire(0)).status, 'busy')
  assert.equal((await a.acquire()).leaseId, first.leaseId)
  assert.equal((await restored.closeoutIssues(b.agent.session)).length, 1)
  finishChild(f, a.task)
  f.states.get(a.task.sessionId).running = false
  const grant = b.acquire()
  const failed = await restored.get(f.root, a.task.id)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /尚未释放/)
  await b.release(await grant)
  const retry = await restored.retry(f.root, a.task.id)
  assert.deepEqual(retry.resourcePools, a.task.resourcePools)
  assert.equal(retry.resource.state, 'unrequested')
})

test('a worker can rotate through different resources, blocked bundles hold no partial allocations', async t => {
  const f = await fixture(t, { concurrency: 3 })
  await f.tasks.setEnabled('root', true)
  const pools = [
    { name: 'license', candidates: ['license:1'] },
    { name: 'deploy', candidates: ['env:staging'], guardTools: ['deploy_staging'] },
  ]
  const create = async (path, resourcePools) => {
    const task = await f.tasks.create(f.root, { ...taskArgs, writeScopes: [path], resourcePools })
    const agent = f.agents.get(task.sessionId)
    const run = args => f.definitions.get('pstack_resource').definition.execute(args, { agent })
    return { agent, acquire: pools => run({ action: 'acquire', pools, timeoutSeconds: 2 }),
      release: lease => run({ action: 'release', leaseId: lease.leaseId }) }
  }
  const a = await create('code', pools)
  const b = await create('review', pools)
  const c = await create('docs', [{ name: 'environment', candidates: ['env:staging'] }])
  const guarded = () => f.tasks.resourceDenial(a.agent.session, { name: 'deploy_staging', agent: a.agent })
  await assert.rejects(a.acquire(['undeclared']), /Unknown/)
  const seat = await a.acquire(['license'])
  assert.match(guarded(), /deploy/)
  await assert.rejects(a.acquire(['deploy']), /Release/)
  const both = b.acquire(['license', 'deploy'])
  const environment = await c.acquire(['environment'])
  assert.equal(environment.resources[0].id, 'env:staging')
  await a.release(seat)
  assert.match((await f.tasks.closeoutIssues(a.agent.session))[0].message, /deploy/)
  await c.release(environment)
  const bundle = await both
  assert.deepEqual(bundle.resources.map(item => item.id), ['license:1', 'env:staging'])
  await b.release(bundle)
  const deployment = await a.acquire(['deploy'])
  assert.equal(guarded(), undefined)
  await assert.rejects(a.release(seat), /stale/)
  await a.release(deployment)
  assert.match(guarded(), /deploy/)
  assert.deepEqual(await f.tasks.closeoutIssues(a.agent.session), [])
})

for (const capacity of [1, 2]) test(`four ready sessions contend for ${capacity} units and leave a durable schedule`, async t => {
  const ids = Array.from({ length: capacity }, (_, i) => 'slot-' + i)
  const f = await lab(t, 4, ids)
  // All four requests enter the coordinator lock before this snapshot. No
  // holder releases until we observe the other workers blocked.
  const requests = f.workers.map(worker => worker.acquire(30))
  const snapshot = await f.tasks.list(f.root)
  assert.deepEqual(snapshot.map(t => t.resource.state), f.workers.map((_, i) => i < capacity ? 'held' : 'waiting'))
  const panel = await f.tasks.panel('root', 'lab-0')
  assert.equal(panel.resourceMetrics[0].waiting, 4 - capacity)
  assert.equal(panel.resourceMetrics[0].held, capacity)
  for (const [i, worker] of f.workers.entries()) {
    const lease = await requests[i]
    assert.equal(lease.resources[0].id, ids[i % capacity])
    const release = await worker.release(lease)
    assert.equal(release.requestId, lease.requestId)
    assert.equal(release.heldMs, release.releasedAt - lease.since)
  }
  const audit = await f.make().audit(f.root, {})
  assert.equal(audit.requests.length, 4)
  assert.equal(new Set(audit.requests.map(row => row.leaseId)).size, 4)
  const [metrics] = audit.metrics
  assert.equal(metrics.peak, capacity)
  assert.equal(metrics.conflicts, 4 - capacity)
  assert.equal(metrics.waiting + metrics.held, 0)
  assert.ok(metrics.utilization >= 0 && metrics.utilization <= 100)
  for (const [i, row] of audit.requests.entries()) {
    assert.equal(row.state, 'released')
    assert.equal(row.waitMs, i < capacity ? 0 : row.since - row.requestedAt)
    if (i >= capacity) assert.ok(row.since >= audit.requests[i - capacity].releasedAt)
  }
})

test('failed reviews reach a bounded retry limit without hiding the blocker', async t => {
  const f = await fixture(t)
  f.runtime.taskId = () => 'attempts'
  f.runtime.query = () => ({ verification: { verdict: 'ISSUES', summary: 'missing validation', findings: ['getter'] } })
  await f.tasks.setEnabled('root', true)
  let task = await f.tasks.create(f.root, taskArgs)
  for (let i = 0; i <= 2; i++) {
    finishChild(f, task, 'NOT_VERIFIED', 'ISSUES')
    f.states.get(task.sessionId).running = false
    const failed = await f.tasks.get(f.root, task.id)
    assert.equal(failed.recovery.remaining, 2 - i)
    assert.equal(failed.diagnostics.review, 'ISSUES')
    if (i === 2) break
    task = await f.tasks.retry(f.root, task.id)
    assert.match(f.calls.findLast(call => call[0] === 'prompt')[1].content[0].text, /missing validation/)
  }
  await assert.rejects(f.make().retry(f.root, task.id), /Retry limit/)
  const issues = await f.tasks.closeoutIssues(f.root.session, 'attempts')
  assert.deepEqual(issues.filter(i => i.recovery).map(i => i.recovery.action), ['report-blocked'])
})

test('module review distinguishes pre-existing work, peer writes and missing attribution', async t => {
  const { assignmentEvidence } = await import('../lib/review-evidence.mjs')
  const f = await fixture(t)
  await mkdir(join(f.cwd, 'lib'))
  for (const name of ['edit', 'remove', 'keep']) await writeFile(join(f.cwd, 'lib', name), 'existing')
  await f.tasks.setEnabled('root', true)
  const task = await f.tasks.create(f.root, taskArgs)
  await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['peer'] })
  await writeFile(join(f.cwd, 'lib/edit'), 'changed')
  await writeFile(join(f.cwd, 'lib/new'), 'added')
  await rm(join(f.cwd, 'lib/remove'))
  await writeFile(join(f.cwd, 'peer'), 'other task')
  const job = await f.make().reviewContext(f.agents.get(task.sessionId).session, [])
  assert.equal(job.peers[0].writeScopes[0], 'peer')
  const files = []
  const fingerprint = await projectFingerprint(f.cwd, task.auditLog, task.writeScopes, files)
  const write = { path: 'lib/edit', beforeHash: new Map(job.baseline.files).get('lib/edit'),
    afterHash: new Map(files).get('lib/edit'), actor: 'writer', route: 'model' }
  job.writingEvidence.push(write)
  const changes = assignmentEvidence(job, files, fingerprint).changes
  assert.deepEqual(changes.map(c => [c.path, c.change, c.attributed]), [
    ['lib/edit', 'modified', true], ['lib/remove', 'deleted', false], ['lib/new', 'added', false],
  ])
  write.afterHash = 'different'
  assert.equal(assignmentEvidence(job, files, fingerprint).changes[0].attributed, false)
})

test('restart marks disconnected waiters without assigning their units or counting offline time', async t => {
  const f = await lab(t, 2)
  const [a, b] = f.workers
  const lease = await a.acquire()
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.tasks[1].resourceHistory = [{ requestId: 'old', state: 'queued', requestedAt: 100, queuedAt: 100, pools: ['board'] }]
  await writeFile(path, JSON.stringify(data))
  const restored = f.make()
  const audit = await restored.audit(f.root, {})
  assert.deepEqual(audit.requests.map(r => r.state), ['held', 'interrupted'])
  assert.equal(audit.metrics[0].waitMs, 0)
  assert.equal(audit.metrics[0].waiting, 0)
  assert.equal((await b.acquire(0)).status, 'busy')
  await a.release(lease)
  const final = await f.make().audit(f.root, {})
  assert.deepEqual(final.requests.map(r => r.state), ['released', 'interrupted', 'timeout'])
})
