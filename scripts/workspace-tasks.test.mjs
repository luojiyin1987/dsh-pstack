import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { projectFingerprint } from '../lib/project-checks.mjs'
import { registerWorkspaceTasks } from '../lib/workspace-tasks.mjs'
import { runCheck } from '../lib/workspace-checks.mjs'
import { scopedConflict } from '../lib/workspace-scheduler.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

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
  // Most scenarios need the worker after startup. Only poll starting tasks,
  // never turn queued snapshots into an implicit wait for a previous worker.
  async function started(result, service = tasks) {
    let task = await result
    const deadline = Date.now() + 3000
    while (task.status === 'starting') {
      assert.ok(Date.now() < deadline, `startup timed out for ${task.id}`)
      await new Promise(resolve => setTimeout(resolve, 5))
      task = await service.get(root, task.id)
    }
    return task
  }
  const start = (...args) => started(tasks.create(root, ...args))
  return { tasks, make, root, started, start, ctx, runtime, settings, services, deferredServices, calls, definitions, agents, states, cwd }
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
  assert.equal(f.definitions.size, 8)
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
  assert.deepEqual([...f.definitions.keys()], ['pstack_work', 'pstack_check', ...['create', 'control', 'output', 'status', 'batch'].map(name => `pstack_task_${name}`), 'pstack_resource'])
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
  assert.equal(task.status, 'starting')
  assert.equal((await f.started(task)).status, 'running')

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
  const [a, b, c] = await Promise.all([1, 2, 3].map(i => f.start({ ...taskArgs, writeScopes: ['lib/' + i] })))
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
  const prompt = f.calls.find(call => call[0] === 'prompt' && call[1].sessionId === a.sessionId)[1]
  assert.equal(prompt.mode, 'queue'); assert.equal(prompt.sessionId, a.sessionId); assert.ok(prompt.requestId)
  assert.match(prompt.content[0].text, /pstack_implement/)
  assert.match(prompt.content[0].text, /pstack_verify.*pstack_closeout/)
  assert.match(prompt.content[0].text, /Never stage, commit/)
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)
  const done = await f.tasks.wait(f.root, { taskId: a.id, timeoutSeconds: 0 })
  assert.equal(done.status, 'completed')
  assert.equal((await f.started(f.tasks.get(f.root, c.id))).status, 'running')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 3)
  assert.equal((await f.tasks.list(f.root)).length, 3)
})

test('wait detects input, cancel retains metadata and resumes queued tasks', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs), b = await f.start(taskArgs)
  f.states.set(a.sessionId, { running: true, queue: [], pendingInput: ['approval'] })
  assert.equal((await f.tasks.wait(f.root, { taskId: a.id, timeoutSeconds: 1 })).status, 'waiting')
  assert.equal(f.calls.find(call => call[0] === 'wait')[1].timeoutMs, 1000)
  const control = f.definitions.get('pstack_task_control').definition
  await assert.rejects(control.execute({ taskId: a.id }, { agent: f.root }), /Expected retry or cancel/)
  assert.equal((await control.execute({ taskId: a.id, action: 'cancel' }, { agent: f.root })).status, 'cancelled')
  assert.equal((await f.started(f.tasks.get(f.root, b.id))).status, 'running')
  assert.deepEqual(f.calls.find(call => call[0] === 'cancel')[1], { sessionId: a.sessionId })
  await assert.rejects(f.tasks.get(f.root, 'missing'), /Unknown task/)
})

for (const failure of ['session', 'prompt']) test(`failed ${failure} startup persists failure`, async t => {
  const f = await fixture(t, { fail: failure })
  await f.tasks.setEnabled('root', true)
  const task = await f.start(taskArgs)
  assert.equal(task.status, 'failed'); assert.match(task.error, new RegExp(failure))
  assert.equal((await f.make().get(f.root, task.id)).status, 'failed')
})

test('worker markers, subagents and invalid scope are excluded', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  f.root.session.header.origin = 'subagent'
  assert.equal(f.tasks.visible(f.root), false)
  await assert.rejects(f.start(taskArgs), /Task tools require/)
  delete f.root.session.header.origin
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['../escape'] }), /relative paths/)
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
  const task = await f.start(taskArgs)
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
  for (let i = 0; i < 32; i++) await f.start(taskArgs)
  await assert.rejects(f.start(taskArgs), /at most 32/)
  assert.equal((await f.tasks.cancel(f.root, 'task-2')).status, 'cancelled')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1)
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 0)
})

test('wait remains bounded when a state provider ignores cancellation', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.start(taskArgs)
  f.services.sessionController.state = () => new Promise(() => {})
  const start = Date.now()
  const result = await f.tasks.wait(f.root, { taskId: task.id, timeoutSeconds: 0 })
  assert.equal(result.id, task.id)
  assert.ok(Date.now() - start < 1800)
})

test('observation failures cancel and confirm quiescence before releasing and replacing', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start({ ...taskArgs, writeScopes: ['module-a'], resourcePools: [{ name: 'board', candidates: ['board-A'] }] })
  const b = await f.start({ ...taskArgs, writeScopes: ['module-b'] })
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
  assert.equal((await f.started(f.tasks.get(f.root, b.id))).status, 'running')
})

test('a rejected cancellation keeps the task live and its lease held', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const task = await f.start({ ...taskArgs, writeScopes: ['module-0'], resourcePools: [{ name: 'board', candidates: ['board-A'] }] })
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
  const task = await f.start({ ...taskArgs, writeScopes: ['module-0'], resourcePools: [{ name: 'board', candidates: ['board-A'] }] })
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

test('a root turn/end aborted cancels every unfinished task without scheduling replacements', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start({ ...taskArgs, writeScopes: ['module-a'] })
  const b = await f.start({ ...taskArgs, writeScopes: ['module-b'] })
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'queued')
  const creates = f.calls.filter(call => call[0] === 'create').length
  assert.equal(creates, 1)

  // A normal completed turn must not cancel tasks.
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await f.tasks.get(f.root, a.id)).status, 'running')
  assert.equal((await f.tasks.get(f.root, b.id)).status, 'queued')
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 0)

  // The root stop button aborts the turn; the cascade runs asynchronously.
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  const file = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const deadline = Date.now() + 2000
  let statuses = []
  while (Date.now() < deadline) {
    const data = JSON.parse(await readFile(file, 'utf8'))
    statuses = data.tasks.map(task => task.status)
    if (statuses.every(status => status === 'cancelled')) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual(statuses, ['cancelled', 'cancelled'])
  // Active child cancellation is requested; the queued task is never scheduled.
  assert.ok(f.calls.some(call => call[0] === 'cancel' && call[1].sessionId === a.sessionId))
  assert.equal(f.calls.filter(call => call[0] === 'create').length, creates)
  assert.equal(f.calls.filter(call => call[0] === 'prompt').length, 1)
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, false)
})

test('an in-flight refresh observing a finishing worker cannot dispatch queued work after Stop', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start({ ...taskArgs, writeScopes: ['module-a'] })
  const b = await f.start({ ...taskArgs, writeScopes: ['module-b'] })
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'queued')
  const creates = f.calls.filter(call => call[0] === 'create').length
  const prompts = f.calls.filter(call => call[0] === 'prompt').length
  assert.equal(creates, 1)

  // The worker is idle and carries a valid delivery receipt, so a refresh that
  // observes it would complete it and then schedule the queued replacement.
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)

  // Hold the coordinator lock inside the refresh's observation of the worker.
  const realState = f.services.sessionController.state
  let releaseObserve
  const observeGate = new Promise(resolve => { releaseObserve = resolve })
  f.services.sessionController.state = ({ sessionId }) =>
    sessionId === a.sessionId ? observeGate.then(() => realState({ sessionId })) : realState({ sessionId })

  const inFlight = f.tasks.list(f.root)
  await new Promise(resolve => setTimeout(resolve, 20))

  // Stop arrives while the refresh still owns the coordinator lock.
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  releaseObserve()
  await inFlight

  // Let the queued abort cascade settle and mark the queued task cancelled.
  const file = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (data.tasks.some(task => task.status === 'cancelled') && !data.tasks.some(task => task.status === 'queued')) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  // The queued replacement was never created or prompted.
  assert.equal(f.calls.filter(call => call[0] === 'create').length, creates)
  assert.equal(f.calls.filter(call => call[0] === 'prompt').length, prompts)

  // The abort marker clears once the cascade settles, so a later normal turn
  // can still schedule new work.
  const c = await f.start({ ...taskArgs, writeScopes: ['module-c'] })
  assert.equal(c.status, 'running')
})

test('Stop cancels concurrent launches and leaves queued replacements unstarted', { timeout: 4000 }, async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const start = scope => f.start({ ...taskArgs, writeScopes: [scope] })
  const a = await start('a'), b = await start('b')
  for (const scope of ['c', 'd', 'e']) assert.equal((await start(scope)).status, 'queued')
  for (const task of [a, b]) {
    f.states.get(task.sessionId).running = false
    finishChild(f, task)
  }
  const controller = f.services.sessionController, create = controller.create
  const gate = deferred()
  let launches = 0
  controller.create = async request => {
    launches++
    await gate.promise
    return create(request)
  }
  const listed = await f.tasks.list(f.root)
  assert.deepEqual(listed.map(t => t.status), ['completed', 'completed', 'starting', 'starting', 'queued'])
  assert.equal(launches, 2)
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  gate.resolve()
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && f.calls.filter(([name]) => name === 'cancel').length < 2) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.deepEqual((await f.tasks.list(f.root)).map(t => t.status),
    ['completed', 'completed', 'cancelled', 'cancelled', 'cancelled'])
  assert.equal(launches, 2)
  assert.equal(f.calls.filter(([name]) => name === 'prompt').length, 2)
  assert.deepEqual(f.calls.filter(([name]) => name === 'cancel').map(([, req]) => req.sessionId).sort(), ['child-3', 'child-4'])
})

test('a refresh before Stop cannot finalize an unprompted child the cascade must cancel', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)

  // Hold start() after the child identity is persisted but before prompting, so
  // the task is LIVE ('starting') with a child that has never been prompted.
  let releaseFlush, entered
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { releaseFlush = resolve })
  f.services.sessions.flush = async () => { entered(); await gate }

  const creating = f.tasks.create(f.root, taskArgs)
  await ready

  // The child exists but has not been prompted; report it idle/unprompted.
  const file = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const task = JSON.parse(await readFile(file, 'utf8')).tasks[0]
  assert.equal(task.status, 'starting')
  assert.ok(task.sessionId)
  f.states.set(task.sessionId, { running: false, queue: [], pendingInput: [] })

  // The host is still flushing. Status is available but cannot retire
  // this child from an idle snapshot until startup completes.
  const observed = await f.tasks.list(f.root)
  assert.equal(observed[0].status, 'starting')
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  releaseFlush()
  await creating

  // Let the abort cascade settle and cancel the created child.
  const deadline = Date.now() + 2000
  let statuses = []
  while (Date.now() < deadline) {
    const data = JSON.parse(await readFile(file, 'utf8'))
    statuses = data.tasks.map(item => item.status)
    if (statuses.every(status => status === 'cancelled')) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual(statuses, ['cancelled'])
  // Cancellation of the created child is requested exactly once, and the child
  // was never prompted after Stop.
  assert.equal(f.calls.filter(call => call[0] === 'cancel' && call[1].sessionId === task.sessionId).length, 1)
  assert.equal(f.calls.filter(call => call[0] === 'prompt').length, 0)
})

test('abort cascade drops a live starting task that never created a child', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  // Simulate a crash that persisted 'starting' before a child was created.
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.tasks.push({ id: 'task-1', status: 'starting', title: 'orphan', prompt: 'x',
    shared: true, writeScopes: ['module-a'], createdAt: Date.now(), updatedAt: Date.now() })
  await writeFile(path, JSON.stringify(data))

  f.make()
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })

  const deadline = Date.now() + 2000
  let status
  while (Date.now() < deadline) {
    const persisted = JSON.parse(await readFile(path, 'utf8'))
    status = persisted.tasks[0]?.status
    if (status === 'cancelled') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(status, 'cancelled')
  // No child exists, so neither a cancellation nor a replacement is requested.
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 0)
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 0)
})

// A later normal turn schedules once the abort cascade has cleared its marker.
// Retry (and retire any task queued while the marker was still set) so the
// assertion is deterministic instead of racing the async cascade.
async function startFresh(f, scope) {
  const deadline = Date.now() + 3000
  let task
  while (Date.now() < deadline) {
    task = await f.start({ ...taskArgs, writeScopes: [scope] })
    if (task.status === 'running') return task
    if (task.status !== 'queued') break
    await f.tasks.cancel(f.root, task.id)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return task
}

for (const phase of ['create', 'resolve', 'flush', 'prompt']) {
  test(`Stop during a stalled ${phase} releases the lock, cancels the child and lets a new turn schedule`, { timeout: 6000 }, async t => {
    const f = await fixture(t, { concurrency: 1 })
    await f.tasks.setEnabled('root', true)
    let release, entered
    const ready = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })

    // Hold the target startup wait in flight so it cannot resolve on its own.
    if (phase === 'create') {
      const real = f.services.sessionController.create
      f.services.sessionController.create = async request => { entered(); await gate; return real(request) }
    } else if (phase === 'resolve') {
      const real = f.services.sessionController.resolveAgent
      f.services.sessionController.resolveAgent = async id => { entered(); await gate; return real(id) }
    } else if (phase === 'flush') {
      f.services.sessions.flush = async () => { entered(); await gate }
    } else {
      // Record the prompt launch immediately so "no further prompt" is verifiable.
      f.services.sessionController.prompt = request => {
        f.calls.push(['prompt', request])
        entered()
        return gate.then(() => ({ accepted: true }))
      }
    }

    const creating = f.tasks.create(f.root, taskArgs)
    await ready

    // Stop while the startup wait is still in flight.
    f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })

    // Cancellation must settle before the host responds.
    const created = await creating
    assert.equal(created.status, 'starting')
    assert.equal((await f.tasks.get(f.root, created.id)).status, 'cancelled')

    // No further prompt is launched after Stop.
    const prompts = f.calls.filter(call => call[0] === 'prompt').length
    assert.equal(prompts, phase === 'prompt' ? 1 : 0)

    // Release the gate: a late create resolves, or the cascade finishes the rest.
    release()

    // The child must be cancelled (late create, or the cascade for advertised
    // children) and never orphaned; the prompt count must not grow.
    const settle = Date.now() + 2000
    let childCancel = null
    while (Date.now() < settle) {
      childCancel = f.calls.find(call => call[0] === 'cancel' && /^child-/.test(call[1]?.sessionId ?? ''))
      if (childCancel) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(childCancel, `${phase}: the child must be cancelled, not orphaned`)
    assert.equal(f.calls.filter(call => call[0] === 'prompt').length, prompts)

    // A new turn can schedule normally once the cascade clears the marker.
    const fresh = await startFresh(f, 'fresh-' + phase)
    assert.equal(fresh.status, 'running')
  })
}

test('a create resolving in the same turn as Stop cancels its child and leaves no orphan', { timeout: 6000 }, async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  // Stop before the startup continuation can attach the child identity.
  const realCreate = f.services.sessionController.create
  f.services.sessionController.create = async request => {
    const created = await realCreate(request)
    queueMicrotask(() => f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }))
    return created
  }
  const task = await f.start(taskArgs)
  assert.equal(task.status, 'cancelled')
  const settle = Date.now() + 2000
  let cancel
  while (Date.now() < settle) {
    cancel = f.calls.find(call => call[0] === 'cancel' && /^child-/.test(call[1]?.sessionId ?? ''))
    if (cancel) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(cancel, 'the child resolved in the same turn must be cancelled, not orphaned')
  const state = f.states.get(cancel[1].sessionId)
  assert.equal(state.running, false)
  assert.equal(state.queue.length, 0)
  assert.equal(state.pendingInput.length, 0)
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1)
})

for (const stop of ['root', 'explicit']) test(`${stop} cancellation frees a stalled prompt slot, fences writes and handles late admission`, { timeout: 6000 }, async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const gate = deferred(), entered = deferred()
  const controller = f.services.sessionController
  const prompt = controller.prompt
  controller.prompt = async request => {
    entered.resolve(request.sessionId)
    await gate.promise // deliberately ignore AbortSignal
    f.states.get(request.sessionId).running = true
    return { accepted: true }
  }
  const task = await f.tasks.create(f.root, { ...taskArgs, preemptiveFiles: ['lib'] })
  const child = await entered.promise
  const agent = f.agents.get(child)
  if (stop === 'root') f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  else await f.tasks.cancel(f.root, task.id)
  assert.equal((await f.tasks.get(f.root, task.id)).status, 'cancelled')
  assert.equal(f.states.get(child).running, false)
  assert.equal(f.calls.filter(([name]) => name === 'cancel').length, 1)
  assert.ok(f.tasks.writeDenial(agent.session, f.cwd, { path: 'lib' }))
  await assert.rejects(f.definitions.get('pstack_resource').definition.execute({ action: 'acquire' }, { agent }), /No active assignment/)
  controller.prompt = prompt
  const fresh = await f.start(taskArgs)
  assert.equal(fresh.status, 'running')

  const cancelled = deferred()
  const cancel = controller.cancel
  controller.cancel = async request => {
    cancelled.resolve(request.sessionId)
    if (stop === 'explicit') throw new Error('cancellation rejected')
    return cancel(request)
  }
  gate.resolve()
  assert.equal(await cancelled.promise, child)
  const late = await f.tasks.get(f.root, task.id)
  if (stop === 'explicit') {
    assert.equal(late.status, 'cancelling')
    assert.match(late.error, /cancellation rejected/)
    assert.equal(late.sessionId, child)
    assert.equal(f.states.get(child).running, true)
    controller.cancel = cancel
    assert.equal((await f.tasks.cancel(f.root, task.id)).status, 'cancelled')
  } else assert.equal(late.status, 'cancelled')
  assert.equal(f.states.get(child).running, false)
  assert.equal((await f.tasks.get(f.root, fresh.id)).status, 'running')
})

test('a stalled launch does not block durable intake or an independent launch', { timeout: 4000 }, async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const gate = deferred(), entered = deferred()
  const controller = f.services.sessionController, create = controller.create
  controller.create = async args => {
    controller.create = create
    entered.resolve()
    await gate.promise
    return create(args)
  }
  const enqueue = args => f.definitions.get('pstack_task_create').definition.execute(args, { agent: f.root })
  const first = await enqueue(taskArgs)
  await entered.promise
  assert.equal(first.status, 'starting')
  const second = await enqueue({ ...taskArgs, writeScopes: ['docs'] })
  assert.equal((await f.started(second)).status, 'running')
  const third = await enqueue(taskArgs)
  assert.equal(third.status, 'queued')
  const data = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.deepEqual(data.tasks.map(t => t.status), ['starting', 'running', 'queued'])
  gate.resolve()
  assert.equal((await f.started(first)).status, 'running')
})

test('a malformed worker record settles the abort cascade without an unhandled rejection', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await mkdir(join(f.cwd, '.pstack', 'task-sessions'), { recursive: true })
  await writeFile(join(f.cwd, '.pstack', 'task-sessions', 'bad.json'),
    JSON.stringify({ sessionId: 'mismatch', writeScopes: 'not-an-array' }))
  const bad = { id: 'bad', header: { cwd: f.cwd } }

  const warnings = []
  f.ctx.logger = { warn: text => warnings.push(text) }
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  f.ctx.hooks.get('session/event')(bad, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  await new Promise(resolve => setTimeout(resolve, 50))

  assert.equal(unhandled.length, 0)
  assert.ok(warnings.some(text => /Invalid worker session record/.test(text)))
})

test('taskConcurrency defaults and clamps without a global taskMode', () => {
  assert.equal(normalizeConfig({}).taskConcurrency, 0)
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

for (const status of ['queued', 'starting', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled']) {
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
  // Both /mode reads must finish while the host is still creating the worker.
  assert.equal(await f.tasks.isEnabled('root'), true)
  assert.equal((await f.tasks.taskSwitchLock('root')).locked, true)
  release(); await f.started(creating)
  await toggling
})

test('HTTP toggle rejects during a long wait instead of taking effect after completion', async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const task = await f.start(taskArgs)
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

test('pstack-off with cancelled history permits both switch directions through HTTP while idle', async t => {
  const f = await fixture(t), mounts = []
  await f.tasks.setEnabled('root', true)
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const data = JSON.parse(await readFile(path, 'utf8'))
  data.tasks = [{ id: 'task-1', goalId: 'G-1', status: 'cancelled', mode: 'lite' }]
  data.nextId = 2
  await writeFile(path, JSON.stringify(data))
  f.root.session.active = false
  const runtime = registerSessionRuntime(f.ctx, f.settings, { isActive: session => session.active })
  const tasks = registerWorkspaceTasks(f.ctx, f.settings, runtime)
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, runtime, tasks)
  const request = async enabled => {
    let status, value
    const get = enabled === undefined
    await mounts[0].handler({
      method: get ? 'GET' : 'POST', url: '/api/dsh-pstack/' + (get ? 'mode?session=root' : 'task-mode'),
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ session: 'root', enabled })) },
    }, { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
  assert.equal(runtime.execution('root'), null)
  for (const enabled of [false, true]) {
    const { value } = await request()
    assert.equal(value.taskMode, !enabled)
    assert.equal(value.taskSwitchLocked, false, value.taskSwitchLockedReason)
    assert.deepEqual(await request(enabled), { status: 200, value: { ok: true, session: 'root', taskMode: enabled } })
  }
  assert.equal(JSON.parse(await readFile(path, 'utf8')).tasks[0].status, 'cancelled')
  assert.equal(f.root.session.active, false)
  f.states.get('root').running = true
  assert.equal((await request()).value.taskSwitchLocked, true)
  assert.equal((await request(false)).status, 409)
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
  const task = await f.start(taskArgs)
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
  const task = await f.start(taskArgs)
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
    assert.equal(persisted.tasks[0].status, 'cancelling')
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
  const created = await f.start(taskArgs)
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
  const task = await f.start(taskArgs)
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
  const task = await f.start(taskArgs)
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
  const task = await f.start(taskArgs), cold = f.make()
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
  await assert.rejects(f.start(taskArgs))
  assert.deepEqual(await readdir(dir), ['root.json'])
  await rm(file, { recursive: true })
  assert.deepEqual(await f.tasks.list(f.root), [])
  assert.deepEqual(f.calls, [])
  assert.equal((await f.start(taskArgs)).id, 'task-1')
})

for (const [verdict, report, expected] of [
  ['VERIFIED', 'BLOCKED', 'failed'], ['VERIFIED', 'ISSUES', 'failed'],
  ['NOT_VERIFIED', 'PASS', 'failed'], [null, 'PASS', 'failed'],
  ['VERIFIED', '', 'failed'], ['VERIFIED', 'PASS? BLOCKED', 'failed'], ['VERIFIED_WITH_DEGRADATION', 'PASS\nWith evidence', 'completed'],
]) test(`restored worker needs a current receipt and PASS report (${verdict}, ${report.split('\n')[0]})`, async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const task = await f.start(taskArgs)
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
  const task = await f.start(taskArgs)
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
  const a = await f.started(tasks.create(f.root, taskArgs), tasks), b = await tasks.create(f.root, taskArgs)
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
  const started = await f.started(tasks.get(f.root, b.id), tasks)
  f.states.get(started.sessionId).running = false
  finishChild(f, started)
  const done = await runtime.closeout(f.root, 'read-only')
  assert.deepEqual(done.issues, [])
  assert.equal(done.verdict, 'VERIFIED', JSON.stringify(done))
  assert.equal(holds.size, 0)
  assert.deepEqual(runtime.execution('root').participants, [])
  const failed = await f.started(tasks.create(f.root, taskArgs), tasks)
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
  const a = await f.start(taskArgs)
  const stop = (task, verdict) => {
    f.states.get(task.sessionId).running = false
    finishChild(f, task, verdict)
  }
  stop(a, 'NOT_VERIFIED')
  await f.tasks.list(f.root)
  const issues = () => f.tasks.closeoutIssues(f.root.session, 'scope')
  assert.equal((await issues()).length, 1)
  const control = f.definitions.get('pstack_task_control').definition
  const b = await f.started(control.execute({ taskId: a.id, action: 'retry' }, { agent: f.root, callId: 'retry-a' }))
  assert.equal(b.retryOf, a.id)
  assert.notEqual(b.sessionId, a.sessionId)
  await assert.rejects(f.tasks.retry(f.root, a.id), /successor/)
  stop(b, 'NOT_VERIFIED')
  assert.equal((await issues()).length, 2)
  const c = await f.started(f.tasks.retry(f.root, b.id))
  stop(c, 'VERIFIED')
  assert.deepEqual(await issues(), [])
  assert.deepEqual((await f.make().list(f.root)).map(row => row.status), ['failed', 'failed', 'completed'])
  assert.deepEqual(await f.make().closeoutIssues(f.root.session, 'scope'), [])
})

test('batch aggregate counts only unrecovered failures: a verified retry clears the count and an unrecovered failure stays blocked', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const stop = (task, verdict) => {
    f.states.get(task.sessionId).running = false
    finishChild(f, task, verdict)
  }

  // failed attempt -> retry -> verified completed retry
  const a = await f.start(taskArgs)
  stop(a, 'NOT_VERIFIED')
  await f.tasks.batch(f.root, { action: 'status' }) // finalize a to failed
  const b = await f.started(f.tasks.retry(f.root, a.id))
  stop(b, 'NOT_VERIFIED')
  await f.tasks.batch(f.root, { action: 'status' }) // finalize b to failed
  const c = await f.started(f.tasks.retry(f.root, b.id))
  stop(c, 'VERIFIED')

  const status = await f.tasks.batch(f.root, { action: 'status' })
  assert.equal(status.counts.total, 3)
  assert.equal(status.counts.completed, 1)
  assert.equal(status.counts.failed, 0, 'recovered failures must not count')
  assert.equal(status.counts.cancelled, 0)
  assert.equal(status.counts.unfinished, 0)
  assert.equal(status.status, 'ready')
  // Failed attempt rows remain visible for review even though recovered.
  assert.deepEqual(status.tasks.map(task => task.status), ['failed', 'failed', 'completed'])

  const closed = await f.tasks.batch(f.root, { action: 'close' })
  assert.equal(closed.status, 'ready')
  assert.equal(closed.counts.failed, 0)

  // A fresh batch with an unrecovered failure remains blocked.
  const d = await f.start({ ...taskArgs, writeScopes: ['other'] })
  stop(d, 'NOT_VERIFIED')
  const blocked = await f.tasks.batch(f.root, { action: 'status' })
  assert.equal(blocked.counts.failed, 1)
  assert.equal(blocked.status, 'blocked')
})

test('module bounds, output pagination and a shared parent panel are independent of agent counts', async t => {
  const f = await fixture(t, { concurrency: 3 })
  await f.tasks.setEnabled('root', true)
  const start = (path, callId) => f.start({ ...taskArgs, writeScopes: [path] }, null, callId)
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
  assert.equal((await f.start({ title: 'unscoped', prompt: 'shared' })).status, 'queued')
})

test('two slots dispatch the third session after turn end without polling by the parent', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const [a, b, c] = await Promise.all(['a','b','c'].map(path => f.start({ ...taskArgs, writeScopes: [path] })))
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
    const task = await f.start({ ...taskArgs, writeScopes: ['module-' + i], resourcePools }, null, 'lab-' + i)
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
    const task = await f.start({ ...taskArgs, writeScopes: [path], resourcePools })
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
  let task = await f.start(taskArgs)
  for (let i = 0; i <= 2; i++) {
    finishChild(f, task, 'NOT_VERIFIED', 'ISSUES')
    f.states.get(task.sessionId).running = false
    const failed = await f.tasks.get(f.root, task.id)
    assert.equal(failed.recovery.remaining, 2 - i)
    assert.equal(failed.diagnostics.review, 'ISSUES')
    if (i === 2) break
    task = await f.started(f.tasks.retry(f.root, task.id))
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
  const task = await f.start(taskArgs)
  await f.start({ ...taskArgs, writeScopes: ['peer'] })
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

test('same-file tasks run concurrently when both mark the exact file preemptive', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const args = { title: 'Edit shared', prompt: 'Touch the shared file.', writeScopes: ['lib/shared.js'], preemptiveFiles: ['lib/shared.js'] }
  const a = await f.start(args)
  const b = await f.start(args)
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'running')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 2)
  assert.deepEqual(a.resourcePools, [{ name: 'file:lib/shared.js', candidates: ['file:lib/shared.js'] }])
  assert.deepEqual(a.preemptiveFiles, ['lib/shared.js'])
  assert.deepEqual(b.resourcePools, [{ name: 'file:lib/shared.js', candidates: ['file:lib/shared.js'] }])
})

test('shared exact files serialize when not both preemptive', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  // Same exact file, neither marked preemptive: serialized.
  const a = await f.start({ title: 'A', prompt: 'x', writeScopes: ['lib/shared.js'] })
  const b = await f.start({ title: 'B', prompt: 'x', writeScopes: ['lib/shared.js'] })
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'queued')

  // One side marks the exact file preemptive, the other does not: serialized.
  const c = await f.start({ title: 'C', prompt: 'x', writeScopes: ['lib/shared.js'], preemptiveFiles: ['lib/shared.js'] })
  assert.equal(c.status, 'queued')
})

test('directory scope overlaps an exact preemptive file and stays serialized', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  // Directory scope against a preemptive exact file: directory/prefix overlap stays serialized.
  const d = await f.start({ title: 'D', prompt: 'x', writeScopes: ['lib'] })
  const e = await f.start({ title: 'E', prompt: 'x', writeScopes: ['lib/a.js'], preemptiveFiles: ['lib/a.js'] })
  assert.equal(d.status, 'running')
  assert.equal(e.status, 'queued')
})

test('preemptive files become implicit file pools and reach the worker prompt and record', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const task = await f.start({ title: 'Edit shared', prompt: 'Touch lib/a.js.', writeScopes: ['lib/a.js'],
    preemptiveFiles: ['lib/a.js'], resourcePools: [{ name: 'deploy', candidates: ['env:staging'] }] })
  assert.equal(task.status, 'running')
  assert.deepEqual(task.resourcePools, [
    { name: 'file:lib/a.js', candidates: ['file:lib/a.js'] },
    { name: 'deploy', candidates: ['env:staging'] },
  ])
  assert.deepEqual(task.preemptiveFiles, ['lib/a.js'])
  const prompt = f.calls.find(call => call[0] === 'prompt' && call[1].sessionId === task.sessionId)[1]
  assert.match(prompt.content[0].text, /Preemptive files: \["lib\/a\.js"\]/)
  assert.match(prompt.content[0].text, /file:lib\/a\.js/)
  // The worker prompt must carry the same release-before-acquire and full-set
  // guidance the write denial enforces: release any held lease first, then
  // acquire every matching file:<path> pool together in one acquire.
  assert.match(prompt.content[0].text, /release it first, then acquire the required set together/)
  assert.match(prompt.content[0].text, /pools naming ALL matching file:<path> pools together/)
  const marker = JSON.parse(await readFile(join(f.cwd, '.pstack/task-sessions', task.sessionId + '.json'), 'utf8'))
  assert.deepEqual(marker.preemptiveFiles, ['lib/a.js'])
  assert.equal(marker.resourcePools[0].name, 'file:lib/a.js')
})

test('preemptive file writes require the file lease, then succeed with it', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const task = await f.start({ title: 'Edit', prompt: 'x', writeScopes: ['lib/a.js'], preemptiveFiles: ['lib/a.js'] })
  const child = f.agents.get(task.sessionId).session
  const denied = f.tasks.writeDenial(child, f.cwd, { file_path: 'lib/a.js' })
  assert.match(denied, /file:lib\/a\.js/)
  assert.match(f.tasks.writeDenial(child, f.cwd, { file_path: 'other.js' }), /模块范围/)
  const agent = f.agents.get(task.sessionId)
  const lease = await f.definitions.get('pstack_resource').definition.execute({ action: 'acquire', pools: ['file:lib/a.js'], timeoutSeconds: 2 }, { agent })
  assert.equal(lease.status, 'acquired')
  assert.deepEqual(lease.resources.map(item => item.name), ['file:lib/a.js'])
  assert.equal(f.tasks.writeDenial(child, f.cwd, { file_path: 'lib/a.js' }), undefined)
})

test('missing preemptive paths gate descendant writes until the file lease is held', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  // A nonexistent `missing` path is allowed as a preemptive file, but if it
  // becomes a directory any write beneath it must still require the lease.
  const args = { title: 'Edit missing subtree', prompt: 'x', writeScopes: ['missing'], preemptiveFiles: ['missing'] }
  const a = await f.start(args)
  const b = await f.start(args)
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'running')
  const childA = f.agents.get(a.sessionId).session
  const childB = f.agents.get(b.sessionId).session
  assert.match(f.tasks.writeDenial(childA, f.cwd, { file_path: 'missing/sub.txt' }), /file:missing/)
  assert.match(f.tasks.writeDenial(childB, f.cwd, { file_path: 'missing/other.txt' }), /file:missing/)
  // Holding the file:missing lease unblocks that task's own descendant writes.
  const lease = await f.definitions.get('pstack_resource').definition.execute(
    { action: 'acquire', pools: ['file:missing'], timeoutSeconds: 2 }, { agent: f.agents.get(a.sessionId) })
  assert.equal(lease.status, 'acquired')
  assert.equal(f.tasks.writeDenial(childA, f.cwd, { file_path: 'missing/sub.txt' }), undefined)
  assert.ok(f.tasks.writeDenial(childB, f.cwd, { file_path: 'missing/other.txt' }))
})

test('nested preemptive files each require their own lease before a descendant write', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  // Both `missing` and `missing/sub.txt` are preemptive files, so a write to the
  // descendant matches both and must hold every applicable lease, not just one.
  const task = await f.start({ title: 'Edit nested subtree', prompt: 'x',
    writeScopes: ['missing', 'missing/sub.txt'], preemptiveFiles: ['missing', 'missing/sub.txt'] })
  assert.equal(task.status, 'running')
  const child = f.agents.get(task.sessionId).session
  const agent = f.agents.get(task.sessionId)
  const run = value => f.definitions.get('pstack_resource').definition.execute(value, { agent })
  // No lease: denied, naming both missing pools.
  assert.match(f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' }), /file:missing\/sub\.txt/)
  assert.match(f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' }), /file:missing/)
  // Holding only the parent lease still denies the nested file.
  const parent = await run({ action: 'acquire', pools: ['file:missing'], timeoutSeconds: 2 })
  assert.equal(parent.status, 'acquired')
  assert.match(f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' }), /file:missing\/sub\.txt/)
  await run({ action: 'release', leaseId: parent.leaseId })
  // Holding only the nested lease still denies for the parent guard.
  const nested = await run({ action: 'acquire', pools: ['file:missing/sub.txt'], timeoutSeconds: 2 })
  assert.equal(nested.status, 'acquired')
  assert.match(f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' }), /file:missing/)
  await run({ action: 'release', leaseId: nested.leaseId })
  // Acquiring both at once permits the descendant write.
  const both = await run({ action: 'acquire', pools: ['file:missing', 'file:missing/sub.txt'], timeoutSeconds: 2 })
  assert.equal(both.status, 'acquired')
  assert.equal(f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' }), undefined)
})

test('partial preemptive lease denial explains release-then-acquire-all and the full set still succeeds', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const task = await f.start({ title: 'Edit nested subtree', prompt: 'x',
    writeScopes: ['missing', 'missing/sub.txt'], preemptiveFiles: ['missing', 'missing/sub.txt'] })
  assert.equal(task.status, 'running')
  const child = f.agents.get(task.sessionId).session
  const agent = f.agents.get(task.sessionId)
  const run = value => f.definitions.get('pstack_resource').definition.execute(value, { agent })
  // Holding only the parent lease leaves the nested pool missing. The denial must
  // not recommend acquiring just the missing pool while a lease is held; it must
  // name the full required set and require releasing the current lease first.
  const parent = await run({ action: 'acquire', pools: ['file:missing'], timeoutSeconds: 2 })
  assert.equal(parent.status, 'acquired')
  const denied = f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' })
  // The unconditional trailing "写入后立即 release" must not satisfy the
  // regression: pin the release-first guidance phrase and prove it precedes the
  // acquire instruction, so removing releaseFirst guidance fails these asserts.
  const releaseFirst = denied.indexOf('请先调用 pstack_resource release 释放当前租约，再')
  const acquire = denied.indexOf('action=acquire')
  assert.ok(releaseFirst !== -1, 'denial must carry the release-first guidance')
  assert.ok(acquire !== -1, 'denial must carry the acquire guidance')
  assert.ok(releaseFirst < acquire, 'denial must order RELEASE before ACQUIRE')
  // The acquire instruction must name the complete required set together, both
  // in prose and in the exact pools argument, not just the missing pool.
  assert.match(denied, /全部所需池 file:missing、file:missing\/sub\.txt/)
  assert.match(denied, /pools=\["file:missing","file:missing\/sub\.txt"\]/)
  // Documented success path: release the current lease, then acquire the full set together.
  await run({ action: 'release', leaseId: parent.leaseId })
  const both = await run({ action: 'acquire', pools: ['file:missing', 'file:missing/sub.txt'], timeoutSeconds: 2 })
  assert.equal(both.status, 'acquired')
  assert.equal(f.tasks.writeDenial(child, f.cwd, { file_path: 'missing/sub.txt' }), undefined)
})

test('two tasks on one preemptive file queue for the lease and hand off', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const args = { title: 'Edit shared', prompt: 'x', writeScopes: ['lib/a.js'], preemptiveFiles: ['lib/a.js'] }
  const a = await f.start(args)
  const b = await f.start(args)
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'running')
  const run = (agent, value) => f.definitions.get('pstack_resource').definition.execute(value, { agent })
  const one = await run(f.agents.get(a.sessionId), { action: 'acquire', pools: ['file:lib/a.js'], timeoutSeconds: 2 })
  assert.equal(one.status, 'acquired')
  // A single file unit is held, so the second task cannot acquire yet.
  assert.equal((await run(f.agents.get(b.sessionId), { action: 'acquire', pools: ['file:lib/a.js'], timeoutSeconds: 0 })).status, 'busy')
  // Queue the second request, then release the first; the lease hands off.
  const waiting = run(f.agents.get(b.sessionId), { action: 'acquire', pools: ['file:lib/a.js'], timeoutSeconds: 2 })
  await run(f.agents.get(a.sessionId), { action: 'release', leaseId: one.leaseId })
  const two = await waiting
  assert.equal(two.status, 'acquired')
  assert.equal(two.resources[0].id, 'file:lib/a.js')
  assert.notEqual(two.leaseId, one.leaseId)
  await run(f.agents.get(b.sessionId), { action: 'release', leaseId: two.leaseId })
})

test('rapid intake groups tasks into one batch across coordinator turns', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  assert.equal(a.status, 'running')
  assert.equal(a.batchId, 'batch-1')
  const turn2 = f.make()
  const b = await f.started(turn2.create(f.root, { ...taskArgs, writeScopes: ['other'] }), turn2)
  assert.equal(b.status, 'running')
  assert.equal(b.batchId, 'batch-1')
  const status = await turn2.batch(f.root, { action: 'status' })
  assert.equal(status.batchId, 'batch-1')
  assert.equal(status.status, 'open')
  assert.equal(status.counts.total, 2)
  assert.equal(status.counts.unfinished, 2)
  assert.deepEqual(status.tasks.map(task => task.id).sort(), ['task-1', 'task-2'])
})

test('batch aggregate reports per-preemptive-file task ids and completion state', async t => {
  const f = await fixture(t, { concurrency: 2 })
  await f.tasks.setEnabled('root', true)
  const args = { title: 'Edit shared', prompt: 'x', writeScopes: ['lib/a.js'], preemptiveFiles: ['lib/a.js'] }
  const a = await f.start(args)
  const b = await f.start(args)
  const status = await f.tasks.batch(f.root, { action: 'status' })
  assert.equal(status.batchId, 'batch-1')
  assert.equal(status.counts.total, 2)
  assert.deepEqual(status.files, [{ path: 'lib/a.js', tasks: [{ id: a.id, status: 'running' }, { id: b.id, status: 'running' }] }])
  assert.match(status.reviewScope, /batch-1/)
  assert.match(status.reviewScope, /lib\/a\.js/)
})

test('batch close refuses while a task is unfinished and lists pending ids', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  assert.equal(a.status, 'running')
  await assert.rejects(f.tasks.batch(f.root, { action: 'close' }), /still running.*task-1/)
  const data = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.equal(data.activeBatchId, 'batch-1')
})

test('batch close clears the active batch and the next create opens a new one', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)
  const closed = await f.tasks.batch(f.root, { action: 'close' })
  assert.equal(closed.batchId, 'batch-1')
  assert.equal(closed.status, 'ready')
  assert.equal(closed.counts.total, 1)
  assert.equal(closed.counts.completed, 1)
  const data = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.equal(data.activeBatchId, null)
  const b = await f.start({ ...taskArgs, writeScopes: ['other'] })
  assert.equal(b.batchId, 'batch-2')
  assert.equal(b.status, 'running')
})

test('batch close surfaces failed tasks as blocked without hiding them', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a, 'NOT_VERIFIED', 'BLOCKED')
  const closed = await f.tasks.batch(f.root, { action: 'close' })
  assert.equal(closed.status, 'blocked')
  assert.equal(closed.counts.failed, 1)
  assert.equal(closed.tasks[0].status, 'failed')
  assert.match(closed.reviewScope, /task-1/)
})

test('batch tool is coordinator-only and rejects worker agents', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  const definition = f.definitions.get('pstack_task_batch').definition
  await assert.rejects(definition.execute({ action: 'status' }, { agent: f.agents.get(a.sessionId) }), /Task tools require/)
  const status = await definition.execute({ action: 'status' }, { agent: f.root })
  assert.equal(status.batchId, 'batch-1')
})

test('preemptiveFiles validation rejects non-exact, escaping and secret paths', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['lib'], preemptiveFiles: ['lib/a.js'] }), /exact writeScopes entries/)
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['lib/a.js'], preemptiveFiles: ['../lib/a.js'] }), /relative paths/)
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['lib/a.js'], preemptiveFiles: ['.git/config'] }), /module path/)
})

test('an existing directory cannot be a preemptiveFile and contained files keep directory-scope semantics', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  await mkdir(join(f.cwd, 'lib'))
  // A directory scope is not an exact file: reject it as preemptive.
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['lib'], preemptiveFiles: ['lib'] }),
    /exact files, not directories/)
  // An explicit trailing slash is always a non-file spelling, even for a file.
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['lib/a.js'], preemptiveFiles: ['lib/a.js/'] }),
    /trailing slash/)
  // The directory scope alone remains a normal scope: a contained file edit is
  // allowed without any file lease, and no directory lease can be smuggled in.
  const scoped = await f.start({ ...taskArgs, writeScopes: ['lib'] })
  assert.deepEqual(scoped.preemptiveFiles, [])
  const child = f.agents.get(scoped.sessionId).session
  assert.equal(f.tasks.writeDenial(child, f.cwd, { path: 'lib/a.js' }), undefined)
})

test('decomposed filenames normalize to NFC so an NFC file lease satisfies writeDenial', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const decomposed = 'cafe\u0301.js'
  const nfc = decomposed.normalize('NFC')
  const task = await f.start({ title: 'Unicode file', prompt: 'x',
    writeScopes: [decomposed], preemptiveFiles: [decomposed] })
  assert.equal(task.status, 'running')
  assert.deepEqual(task.preemptiveFiles, [nfc])
  assert.deepEqual(task.resourcePools[0], { name: `file:${nfc}`, candidates: [`file:${nfc}`] })
  const child = f.agents.get(task.sessionId).session
  // The decomposed spelling still requires the lease and matches once acquired.
  assert.match(f.tasks.writeDenial(child, f.cwd, { file_path: decomposed }), /file:/)
  const agent = f.agents.get(task.sessionId)
  const lease = await f.definitions.get('pstack_resource').definition.execute(
    { action: 'acquire', pools: [`file:${nfc}`], timeoutSeconds: 2 }, { agent })
  assert.equal(lease.status, 'acquired')
  assert.equal(f.tasks.writeDenial(child, f.cwd, { file_path: decomposed }), undefined)
})

test('a failed batch close retains the active batch in cache and on a repaired reload', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)
  await f.tasks.list(f.root)  // finalize and persist the completed child
  const path = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const original = await readFile(path, 'utf8')
  await rm(path)
  await mkdir(path)
  await assert.rejects(f.tasks.batch(f.root, { action: 'close' }))
  // The cached activeBatchId survives the failed close (not cleared in memory).
  assert.equal((await f.tasks.batch(f.root, { action: 'status' })).batchId, 'batch-1')
  // After repairing the store, a fresh load still sees the same active batch.
  await rm(path, { recursive: true })
  await writeFile(path, original)
  assert.equal((await f.make().batch(f.root, { action: 'status' })).batchId, 'batch-1')
})

test('preemptiveFiles rejects leading/trailing whitespace but a normal file still works', async t => {
  const f = await fixture(t, { concurrency: 3 })
  await f.tasks.setEnabled('root', true)
  // resourcePools() trims identifiers, so a trailing-space file:<path> lease no
  // longer equals the untrimmed name writeDenial() compares. Reject it up front.
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['report.txt '], preemptiveFiles: ['report.txt '] }),
    /leading or trailing whitespace/)
  await assert.rejects(f.start({ ...taskArgs, writeScopes: [' report.txt'], preemptiveFiles: [' report.txt'] }),
    /leading or trailing whitespace/)
  // Whitespace can also appear only after normalization: `report.txt /.` passes
  // a raw trim but collapses to a trailing-space file name.
  await assert.rejects(f.start({ ...taskArgs, writeScopes: ['report.txt /.'], preemptiveFiles: ['report.txt /.'] }),
    /leading or trailing whitespace/)
  // Internal spaces remain valid and the implicit file pool stays exact.
  const spaced = await f.start({ title: 'Edit spaced file', prompt: 'x',
    writeScopes: ['my report.txt'], preemptiveFiles: ['my report.txt'] })
  assert.equal(spaced.status, 'running')
  assert.deepEqual(spaced.preemptiveFiles, ['my report.txt'])
  assert.deepEqual(spaced.resourcePools, [{ name: 'file:my report.txt', candidates: ['file:my report.txt'] }])
  // A plain file still works end to end.
  const plain = await f.start({ title: 'Edit plain file', prompt: 'x',
    writeScopes: ['report.txt'], preemptiveFiles: ['report.txt'] })
  assert.equal(plain.status, 'running')
  assert.deepEqual(plain.preemptiveFiles, ['report.txt'])
  assert.deepEqual(plain.resourcePools, [{ name: 'file:report.txt', candidates: ['file:report.txt'] }])
})

test('cold batch status observes without dispatching queued work and a later operation resumes', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const a = await f.start({ ...taskArgs, writeScopes: ['module-a'] })
  const b = await f.start({ ...taskArgs, writeScopes: ['module-b'] })
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'queued')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1)

  // Persist a tree whose only unfinished task is a queued shared task with no
  // live peer. A free scheduler slot means any unintended dispatch is visible.
  const file = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const data = JSON.parse(await readFile(file, 'utf8'))
  data.tasks.find(task => task.id === a.id).status = 'completed'
  await writeFile(file, JSON.stringify(data, null, 2) + '\n')

  // A second service instance cold-loads the tree to report batch status.
  const cold = f.make()
  const status = await cold.batch(f.root, { action: 'status' })
  assert.equal(status.batchId, 'batch-1')
  assert.equal(status.counts.total, 2)
  assert.equal(status.counts.completed, 1)
  assert.equal(status.counts.unfinished, 1)

  // The cold load must not schedule the queued worker, directly or via wake.
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal(JSON.parse(await readFile(file, 'utf8')).tasks.find(task => task.id === b.id).status, 'queued')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1)

  // A subsequent normal operation still progresses the queued task.
  const listed = await cold.list(f.root)
  assert.equal((await f.started(listed.find(task => task.id === b.id), cold)).status, 'running')
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 2)
})


for (const outcome of ['release', 'cancel', 'throw', 'cancel-waits-for-write']) test(`native edit keeps its file lease through ${outcome}`, { timeout: 4000 }, async t => {
  const f = await fixture(t)
  const hooks = new Map()
  const runtime = registerSessionRuntime({ ...f.ctx, on: (key, fn) => hooks.set(key, fn) }, f.settings,
    { isActive: session => session.active })
  runtime.attachWorkspaceTasks(f.tasks)
  await f.tasks.setEnabled('root', true)
  const args = { ...taskArgs, writeScopes: ['shared.js'], preemptiveFiles: ['shared.js'] }
  const a = await f.start(args), b = await f.start(args)
  const agent = f.agents.get(a.sessionId)
  const resource = (task, request) => f.definitions.get('pstack_resource').definition.execute(request, { agent: f.agents.get(task.sessionId) })
  const acquire = { action: 'acquire', timeoutSeconds: 0 }
  const lease = await resource(a, acquire)
  const release = { action: 'release', leaseId: lease.leaseId }
  const exec = { agent, name: 'edit', arguments: { file_path: 'shared.js' } }
  const run = next => hooks.get('tools/execute')(exec, next)
  const entered = deferred(), gate = deferred()
  const writing = run(async () => {
    entered.resolve()
    await gate.promise
    if (outcome === 'throw') throw new Error('native edit failed')
    return { isError: false }
  })
  await entered.promise
  await assert.rejects(resource(a, release), /active file write/)
  if (outcome === 'cancel') assert.equal((await f.tasks.cancel(f.root, a.id)).status, 'cancelling')
  assert.equal((await resource(b, acquire)).status, 'busy')
  assert.equal((await f.tasks.get(f.root, a.id)).resource.state, 'held')
  if (outcome === 'cancel-waits-for-write') {
    const cancel = f.services.sessionController.cancel
    f.services.sessionController.cancel = async request => {
      gate.resolve()
      await writing
      return cancel(request)
    }
    assert.equal((await f.tasks.cancel(f.root, a.id)).status, 'cancelled')
  }
  gate.resolve()
  if (outcome === 'throw') await assert.rejects(writing, /native edit failed/)
  else await writing
  if (outcome.startsWith('cancel')) assert.equal((await f.tasks.get(f.root, a.id)).status, 'cancelled')
  else await resource(a, release)
  assert.equal((await resource(b, acquire)).status, 'acquired')
  await assert.rejects(run(() => assert.fail('stale write dispatched')), /禁止写入|file:shared.js/)
})

test('a full closed batch frees all 32 slots and keeps task lookup and history across reload', async t => {
  const f = await fixture(t, { fail: 'session' })
  await f.tasks.setEnabled('root', true)
  for (let n = 0; n < 32; n++) assert.equal((await f.start(taskArgs)).status, 'failed')
  await assert.rejects(f.start(taskArgs), /at most 32/)
  const closed = await f.tasks.batch(f.root, { action: 'close' })
  assert.equal(closed.counts.failed, 32)
  const data = JSON.parse(await readFile(join(f.cwd, '.pstack/workspace-tasks/root.json'), 'utf8'))
  assert.deepEqual(data.tasks, [])
  assert.deepEqual(data.archivedBatches, ['batch-1'])
  const restored = f.make()
  assert.deepEqual(await restored.list(f.root), [])
  assert.equal((await restored.get(f.root, 'task-1')).error, 'session failed')
  assert.deepEqual(await restored.batch(f.root, { action: 'status', batchId: 'batch-1' }), closed)
  const next = await f.started(restored.create(f.root, taskArgs), restored)
  assert.equal(next.id, 'task-33')
  assert.equal(next.batchId, 'batch-2')
  await assert.rejects(restored.batch(f.root, { action: 'close', batchId: 'batch-1' }), /active batch/)
  await restored.batch(f.root, { action: 'close' })
  const tool = f.definitions.get('pstack_task_batch').definition
  assert.deepEqual(await tool.execute({ action: 'history' }, { agent: f.root }), { batchIds: ['batch-2', 'batch-1'], nextOffset: null })
})

test('retry of an archived failure restores the retry chain and closeout evidence after reload', async t => {
  const f = await fixture(t)
  f.runtime.taskId = () => 'review-turn'
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs)
  f.states.get(a.sessionId).running = false
  finishChild(f, a, 'NOT_VERIFIED', 'BLOCKED')
  await f.tasks.batch(f.root, { action: 'close' })
  assert.equal((await f.tasks.closeoutIssues(f.root.session, 'review-turn')).length, 1)
  const b = await f.started(f.tasks.retry(f.root, a.id))
  f.states.get(b.sessionId).running = false
  finishChild(f, b)
  const receipt = f.agents.get(b.sessionId).session.events.find(event => event.type === 'tool/result')
  receipt.data.message.content[0].text = JSON.stringify({ verdict: 'VERIFIED', writingEvidence: [{ path: 'lib/main.js', route: 'fixture' }] })
  await f.tasks.batch(f.root, { action: 'close' })
  const restored = f.make()
  assert.deepEqual(await restored.closeoutIssues(f.root.session, 'review-turn'), [])
  assert.equal((await restored.get(f.root, a.id)).retriedBy, b.id)
  assert.equal((await restored.get(f.root, b.id)).retryOf, a.id)
  assert.equal(restored.proofs('root', 'review-turn')[0].path, 'lib/main.js')
  await assert.rejects(restored.retry(f.root, a.id), /successor/)
})

test('pre-archive stores migrate inline closed batches and preserve the next batch number', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const file = join(f.cwd, '.pstack/workspace-tasks/root.json')
  const data = JSON.parse(await readFile(file, 'utf8'))
  delete data.archivedBatches
  data.tasks = [{ id: 'task-1', batchId: 'batch-1', status: 'completed', result: 'legacy result' }]
  data.nextId = 2
  await writeFile(file, JSON.stringify(data))
  const old = f.make()
  assert.deepEqual((await old.batch(f.root, { action: 'history' })).batchIds, ['batch-1'])
  const restored = f.make()
  assert.equal((await restored.get(f.root, 'task-1')).result, 'legacy result')
  const next = await f.started(restored.create(f.root, taskArgs), restored)
  assert.equal(next.batchId, 'batch-2')
})

test('long normalized paths share compact exclusive pools across workers and restart', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const path = 'src/' + 'nested/'.repeat(20) + 'café.js'
  const args = file => ({ ...taskArgs, writeScopes: [file], preemptiveFiles: [file] })
  const a = await f.start(args(path)), b = await f.start(args(path.normalize('NFD')))
  const pool = a.resourcePools[0].name
  assert.match(pool, /^file-sha256:[a-f0-9]{64}$/)
  assert.equal(b.resourcePools[0].name, pool)
  assert.ok(f.calls.find(([name]) => name === 'prompt')[1].content[0].text.includes(JSON.stringify({ [path]: pool })))
  const run = (task, request) => f.definitions.get('pstack_resource').definition.execute(request, { agent: f.agents.get(task.sessionId) })
  const request = { action: 'acquire', pools: [pool], timeoutSeconds: 0 }
  const held = await run(a, { ...request, pools: ['file:' + path] })
  assert.equal(held.resources[0].name, pool)
  const restored = f.make()
  await restored.isEnabled('root')
  const deny = task => restored.writeDenial(f.agents.get(task.sessionId).session, f.cwd, { path })
  assert.equal(deny(a), undefined)
  assert.ok(deny(b).includes(pool))
  assert.equal((await run(b, request)).status, 'busy')
  await run(a, { action: 'release', leaseId: held.leaseId })
  assert.equal((await run(b, request)).status, 'acquired')
  assert.equal(deny(b), undefined)
  await assert.rejects(restored.create(f.root, { ...taskArgs, resourcePools: [{ name: 'x'.repeat(129), candidates: ['board'] }] }), /Invalid resource/)
})

test('workspace Stop sends sibling cancellations without waiting for a stalled child', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const a = await f.start(taskArgs), b = await f.start({ ...taskArgs, writeScopes: ['docs'] })
  const controller = f.services.sessionController, cancel = controller.cancel
  const started = deferred(), gate = deferred()
  controller.cancel = async request => {
    if (request.sessionId === a.sessionId) await gate.promise
    else started.resolve()
    return cancel(request)
  }
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  await started.promise
  assert.equal(f.states.get(a.sessionId).running, true)
  assert.equal(f.states.get(b.sessionId).running, false)
  gate.resolve()
  assert.deepEqual((await f.tasks.list(f.root)).map(task => task.status), ['cancelled', 'cancelled'])
})

async function fullFixture(t, options = {}) {
  const f = await fixture(t, { concurrency: 0, ...options })
  await f.tasks.setEnabled('root', true)
  const controller = f.services.sessionController
  const prompt = controller.prompt
  controller.prompt = request => {
    f.states.get(request.sessionId).running = true
    return prompt(request)
  }
  const run = (name, agent, args, extra) => f.definitions.get(name).definition.execute(args, {
    agent, signal: new AbortController().signal, ...extra })
  const dispatch = async (title, extra = {}) => {
    let concluded = false
    const receipt = await run('pstack_task_create', f.root, { title, prompt: title, ...extra },
      { callId: title, concludeTurn() { concluded = true } })
    assert.equal(concluded, true)
    return receipt
  }
  const work = (task, args) => run('pstack_work', f.agents.get(task.sessionId), args)
  const check = task => run('pstack_check', f.agents.get(task.sessionId), { suite: 'node' })
  f.services.tools.execute = async request => {
    const cmd = JSON.parse(request.calls[0].arguments).command
    assert.match(cmd, /sandbox-exec|bwrap/)
    assert.match(cmd, /node --test$/)
    return { results: [{ result: { isError: false, value: { exitCode: 0, stdout: { text: 'tests 1 passed' } } } }] }
  }
  const stop = task => {
    const session = f.agents.get(task.sessionId).session
    session.append('turn/end', { reason: { kind: 'completed' } })
    f.states.get(task.sessionId).running = false
  }
  const view = () => f.tasks.full.center('root')
  const sync = () => f.tasks.list(f.root)
  const plan = (task, path, extra = {}) => work(task, { action: 'register', plan: 'edit', writeScopes: [path], ...extra })
  const finish = async task => {
    await check(task)
    await work(task, { action: 'report', verdict: 'PASS', evidence: 'suite passed' })
    stop(task)
    await sync()
  }
  const start = async (title, extra) => f.started(dispatch(title, extra))
  const control = (goalId, args, actor) => f.tasks.full.control('root', { goalId, ...args }, actor)
  return { ...f, dispatch, start, work, check, plan, stop, view, sync, finish, control }
}

test('Full intake commits ten independent Lite jobs without waiting, deduplicates and guards design', async t => {
  const f = await fullFixture(t)
  const requests = Array.from({ length: 10 }, (_, i) => 'goal' + i)
  const receipts = await Promise.all(requests.map(title => f.dispatch(title)))
  assert.equal((await f.dispatch(requests[0])).goalId, receipts[0].goalId)
  const tasks = await Promise.all(receipts.map(r => f.started(r)))
  assert.equal(tasks.filter(t => t.mode === 'lite' && t.status === 'running').length, 10)
  assert.equal(f.calls.filter(([kind]) => kind === 'wait').length, 0)
  assert.equal((await f.view()).goals.length, 10)
  const agent = f.agents.get(tasks[0].sessionId)
  assert.equal(f.tasks.visible(agent), false)
  for (const name of ['bash','write','workflow','subagent','pstack_implement','pstack_task_create']) {
    assert.ok(f.tasks.full.denial({ agent, name }, agent.session), name)
  }
  assert.ok(f.tasks.full.denial({ agent: f.root, name: 'wait_agent' }, f.root.session))
  assert.ok(f.tasks.writeDenial(agent.session, f.cwd, { path: 'a' }))
  await f.plan(tasks[0], 'a')
  assert.equal(f.tasks.writeDenial(agent.session, f.cwd, { path: 'a' }), undefined)
  assert.ok(f.tasks.writeDenial(agent.session, f.cwd, { path: 'b' }))
  await f.plan(tasks[0], 'b')
  assert.equal(f.tasks.writeDenial(agent.session, f.cwd, { path: 'b' }), undefined)
  await assert.rejects(f.work(tasks[0], { action: 'report', verdict: 'PASS', evidence: 'self report' }), /evidence/)
  const restored = f.make()
  assert.equal((await restored.full.center('root')).goals.length, 10)
  assert.equal(restored.assignment(agent.session).mode, 'lite')
})

test('Full plans serialize cross-goal conflicts and resume on release, with independent acceptance and repair', async t => {
  const f = await fullFixture(t)
  const a = await f.start('A'), b = await f.start('B')
  await f.plan(a, 'src')
  assert.equal((await f.plan(b, 'src/a')).parked, 'resources')
  f.stop(b)
  await f.sync()
  assert.equal((await f.view()).goals[1].tasks[0].status, 'parked')
  await f.finish(a)
  const group = (await f.view()).goals[0]
  assert.equal(group.status, 'acceptance')
  const acceptance = await f.started(group.tasks.at(-1))
  const waiting = (await f.view()).goals[1].tasks[0]
  assert.equal(waiting.status, 'parked')
  assert.deepEqual(waiting.blockers, [acceptance.id])
  assert.equal(acceptance.mode, 'standard')
  assert.ok(f.tasks.writeDenial(f.agents.get(acceptance.sessionId).session, f.cwd, { path: 'src' }))
  await f.work(acceptance, { action: 'report', verdict: 'ISSUES', taskId: a.id, evidence: 'broken contract' })
  f.stop(acceptance)
  await f.sync()
  assert.equal((await f.started((await f.view()).goals[1].tasks[0])).status, 'running')
  await f.control(b.goalId, { action: 'cancel-goal' })
  const repair = await f.started((await f.view()).goals[0].tasks.at(-1))
  assert.equal(repair.role, 'repair')
  await f.plan(repair, 'other')
  await f.finish(repair)
  const review = await f.started((await f.view()).goals[0].tasks.at(-1))
  await f.check(review)
  await f.work(review, { action: 'report', verdict: 'PASS', evidence: 'integration passed', coverage: ['integration passed'] })
  finishChild(f, review)
  f.stop(review)
  await f.sync()
  assert.equal((await f.view()).goals[0].status, 'verified')
})

test('Full upgrade can only be approved by the user, does not occupy a slot and cannot enable recursive workers', async t => {
  const f = await fullFixture(t, { concurrency: 1 })
  const a = await f.start('upgrade')
  await f.work(a, { action: 'upgrade', question: 'Need review' })
  f.stop(a)
  await f.sync()
  const b = await f.start('next')
  const request = { action: 'decide', approvalId: (await f.view()).goals[0].approvals[0].id, answer: 'approve' }
  await assert.rejects(f.control(a.goalId, request), /User approval/)
  await f.control(a.goalId, request, 'user')
  await assert.rejects(f.control(a.goalId, request, 'user'), /Stale/)
  await f.control(b.goalId, { action: 'cancel', taskId: b.id })
  const resumed = await f.started((await f.view()).goals[0].tasks[0])
  assert.equal(resumed.mode, 'standard')
  assert.equal(resumed.sessionId, a.sessionId)
  const owner = f.agents.get(a.sessionId)
  assert.ok(f.tasks.full.denial({ agent: owner, name: 'pstack_task_create' }, owner.session))
  await f.plan(a, 'src')
  assert.equal(f.tasks.full.denial({ agent: owner, name: 'pstack_implement' }, owner.session), undefined)
  assert.ok(f.tasks.full.denial({ agent: { session: { id: 'nested' } }, name: 'subagent' }, owner.session))
})

test('Full question delegation, denial, amendments and cyclic dependencies', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('two', { tasks: [taskArgs, taskArgs] })
  const [a,b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.work(a, { action: 'upgrade', question: 'May I?' })
  f.stop(a)
  await f.sync()
  const decision = (await f.view()).goals[0].approvals[0]
  await f.control(a.goalId, { action: 'decide', approvalId: decision.id, answer: 'reject' }, 'user')
  await f.started((await f.view()).goals[0].tasks[0])
  await assert.rejects(f.work(a, { action: 'upgrade', question: 'Again?' }), /declined/)
  await f.work(a, { action: 'question', question: 'Choose contract', choices: ['JSON','YAML'] })
  f.stop(a)
  await f.sync()
  const approvalId = (await f.view()).goals[0].approvals.at(-1).id
  await f.control(a.goalId, { action: 'delegate', approvalId }, 'user')
  await f.control(a.goalId, { action: 'decide', approvalId, answer: 'JSON' })
  await f.started((await f.view()).goals[0].tasks[0])
  await f.plan(a, 'src', { dependencies: [b.id] })
  await assert.rejects(f.plan(b, 'docs', { dependencies: [a.id] }), /Cyclic/)
  await f.control(a.goalId, { action: 'revise', taskIds: [a.id], prompt: 'Change scope' })
  const revised = (await f.view()).goals[0]
  assert.equal(revised.revision, 2)
  assert.equal(revised.tasks.filter(row => row.revision === 2).length, 2)
  await f.started(revised.tasks.at(-1))
})

test('Full acceptance requires fresh proof per criterion and declared project suites', async t => {
  const f = await fullFixture(t)
  const a = await f.start('stale')
  await f.plan(a, 'src')
  await f.finish(a)
  const review = await f.started((await f.view()).goals[0].tasks.at(-1))
  await f.check(review)
  const report = { action: 'report', verdict: 'PASS', evidence: 'checked' }
  await assert.rejects(f.work(review, report), /coverage/)
  await writeFile(join(f.cwd, 'changed.js'), 'change')
  await assert.rejects(f.work(review, { ...report, coverage: ['proof'] }), /evidence|changed/)
  await f.check(review)
  await assert.rejects(f.work(review, { ...report, coverage: ['proof'] }), /changed/)
  await writeFile(join(f.cwd, 'package.json'), JSON.stringify({ scripts: { 'test:integration': 'node --test' } }))
  const b = await f.start('manifest')
  await f.plan(b, 'docs')
  await f.finish(b)
  const other = await f.started((await f.view()).goals[1].tasks.at(-1))
  await f.check(other)
  await assert.rejects(f.work(other, { ...report, coverage: ['proof'] }), /mandatory/)
})

test('Full acceptance bounds repair cycles and stops after two unsuccessful repairs', async t => {
  const f = await fullFixture(t)
  const a = await f.start('defect')
  await f.plan(a, 'src')
  await f.finish(a)
  for (let n = 0; n < 3; n++) {
    const review = await f.started((await f.view()).goals[0].tasks.at(-1))
    assert.equal(review.role, 'acceptance')
    await f.work(review, { action: 'report', verdict: 'ISSUES', taskId: a.id, evidence: 'broken' })
    f.stop(review)
    await f.sync()
    if (n === 2) break
    const repair = await f.started((await f.view()).goals[0].tasks.at(-1))
    await f.plan(repair, 'src')
    await f.finish(repair)
  }
  const goal = (await f.view()).goals[0]
  assert.equal(goal.repairs, 2)
  assert.equal(goal.status, 'blocked')
})

test('Full revisions expire pending approvals, pause and cancellation are scoped, stop-all is user-only', async t => {
  const f = await fullFixture(t)
  const a = await f.start('approval')
  await f.work(a, { action: 'upgrade', question: 'Need review' })
  f.stop(a)
  await f.sync()
  const approvalId = (await f.view()).goals[0].approvals[0].id
  await f.control(a.goalId, { action: 'revise', taskIds: [a.id], prompt: 'new scope' })
  await assert.rejects(f.control(a.goalId, { action: 'decide', approvalId, answer: 'approve' }, 'user'), /Stale/)
  await f.started((await f.view()).goals[0].tasks.at(-1))
  const b = await f.start('independent')
  await f.control(b.goalId, { action: 'pause', taskId: b.id })
  assert.equal((await f.view()).goals[1].tasks[0].paused, true)
  await f.control(b.goalId, { action: 'resume', taskId: b.id })
  await f.started((await f.view()).goals[1].tasks[0])
  await f.control(a.goalId, { action: 'cancel-goal' })
  assert.equal(f.states.get(b.sessionId).running, true)
  const c = await f.start('also active')
  await assert.rejects(f.control(null, { action: 'stop-all' }), /User approval/)
  const result = await f.control(null, { action: 'stop-all' }, 'user')
  assert.deepEqual(result.paused, [b.goalId, c.goalId])
  const { goals } = await f.view()
  assert.equal(goals[0].status, 'cancelled')
  assert.ok(goals.slice(1).every(g => g.tasks.every(t => t.paused && t.status === 'parked')))
  await f.control(b.goalId, { action: 'resume', taskId: b.id })
  assert.equal((await f.started((await f.view()).goals[1].tasks[0])).status, 'running')
  assert.equal(f.states.get(c.sessionId).running, false)
})

test('Full routes incompatible declared interfaces to the coordinator and requires a new plan', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('contract', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.plan(a, 'api', { interfaces: ['load(id)'] })
  const result = await f.plan(b, 'ui', { interfaces: ['load(name)'] })
  assert.equal(result.parked, 'approval')
  f.stop(b)
  await f.sync()
  const decision = (await f.view()).goals[0].approvals[0]
  assert.equal(decision.authority, 'parent')
  assert.equal(decision.kind, 'conflict')
  await f.control(goal.goalId, { action: 'decide', approvalId: decision.id, answer: 'Use load(id)' })
  const resumed = await f.started((await f.view()).goals[0].tasks[1])
  const session = f.agents.get(resumed.sessionId).session
  assert.ok(f.tasks.writeDenial(session, f.cwd, { path: 'ui/a' }))
  await f.plan(resumed, 'ui', { interfaces: ['load(id)'] })
  assert.equal(f.tasks.writeDenial(session, f.cwd, { path: 'ui/a' }), undefined)
})

test('Full isolates the user message, combines matching questions and keeps the parent free on abort', async t => {
  const f = await fullFixture(t)
  f.tasks.full.notice(f.root, [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'original private wording' }] }])
  const goal = await f.dispatch('interpreted task', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  for (const [, request] of f.calls.filter(([kind]) => kind === 'prompt')) {
    assert.doesNotMatch(request.content[0].text, /original private wording/)
  }
  f.ctx.hooks.get('session/event')(f.root.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  for (const task of [a, b]) {
    await f.work(task, { action: 'question', question: 'Which format?', choices: ['JSON', 'YAML'] })
    f.stop(task)
  }
  await f.sync()
  const group = (await f.view()).goals[0]
  assert.equal(group.original, 'original private wording')
  assert.equal(group.approvals.length, 1)
  assert.equal(group.approvals[0].authority, 'user')
  assert.deepEqual(group.approvals[0].taskIds, [a.id, b.id])
  await f.control(goal.goalId, { action: 'decide', approvalId: group.approvals[0].id, answer: 'JSON' }, 'user')
  const resumed = await Promise.all((await f.view()).goals[0].tasks.map(task => f.started(task)))
  assert.ok(resumed.every(task => task.status === 'running'))
})

test('Full approvals use native DSH answers and reject task center decision injection', async t => {
  const f = await fullFixture(t), mounts = []
  f.services.webServer = { register(spec) { mounts.push(spec); return () => {} } }
  registerConfigRoute(f.ctx, f.settings, undefined, undefined, f.tasks)
  const asked = deferred(), reply = deferred()
  f.services.userQuestions = { ask(request) { asked.resolve(request); return reply.promise } }
  const a = await f.start('approval UI')
  await f.work(a, { action: 'upgrade', question: 'Request /pstack' })
  f.stop(a)
  await f.sync()
  const request = async (body, headers = {}) => {
    let status, value
    await mounts[0].handler({ url: '/api/dsh-pstack/goals?session=root', method: body ? 'POST' : 'GET',
      headers, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
      { writeHead(code) { status = code }, end(data) { value = JSON.parse(data) } })
    return { status, value }
  }
  const group = (await request()).value.goals[0]
  const body = { session: 'root', goalId: group.id, revision: group.revision, action: 'decide',
    approvalId: group.approvals[0].id, answer: 'approve' }
  const headers = { 'x-pstack-action': 'task-center' }
  assert.equal((await request(body)).status, 403)
  assert.equal((await request(body, { ...headers, 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await request(body, headers)).status, 409)
  assert.equal((await request({ ...body, action: 'delegate' }, headers)).status, 409)
  assert.equal((await request({ ...body, action: 'reopen', revision: 0 }, headers)).status, 409)
  const { agent, questions: [item] } = await asked.promise
  assert.equal(agent, f.root)
  assert.equal(item.intent.kind, 'approval')
  assert.match(item.detail, /Request \/pstack/)
  assert.match(item.detail, /Standard/)
  assert.equal(group.tasks[0].mode, 'lite')
  const next = await f.start('new work during pending approval')
  assert.equal(next.status, 'running')
  reply.resolve({ answers: [{ id: item.id, selected: [item.intent.approve] }] })
  const worker = await waitForFull(f, group => group.tasks[0].status === 'running' && group.tasks[0])
  assert.equal(worker.mode, 'standard')
  assert.equal((await f.view()).goals[0].approvals[0].actor, 'user')
})

async function waitForFull(f, select) {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    const result = select((await f.view()).goals[0])
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('Background transition timed out')
}

test('Full native approval dismissal, redisplay and stale answers never grant access', async t => {
  const f = await fullFixture(t)
  const prompts = [], reply = deferred()
  f.services.userQuestions = { ask(request) {
    prompts.push(request)
    const [item] = request.questions
    if (prompts.length === 1) return { answers: [{ id: item.id, selected: [], custom: 'approve' }] }
    return reply.promise
  } }
  const task = await f.start('approval dismissal')
  await f.work(task, { action: 'upgrade', question: 'Need review' })
  f.stop(task)
  await f.sync()
  const a = await waitForFull(f, g => g.approvals[0].dismissed && g.approvals[0])
  await f.sync()
  assert.equal(prompts.length, 1)
  assert.equal(a.status, 'pending')
  await f.tasks.full.centerControl('root', { action: 'reopen', goalId: task.goalId, approvalId: a.id })
  await waitForFull(f, () => prompts.length === 2)
  await f.control(task.goalId, { action: 'cancel-goal' })
  assert.ok(prompts[1].signal.aborted)
  const [item] = prompts[1].questions
  reply.resolve({ answers: [{ id: item.id, selected: [item.intent.approve] }] })
  await f.sync()
  const group = (await f.view()).goals[0]
  assert.equal(group.tasks[0].mode, 'lite')
  assert.equal(group.approvals[0].status, 'cancelled')
})

test('Full native questions accept custom text, explicit delegation and user-only upgrades', async t => {
  const f = await fullFixture(t)
  let index = 0
  f.services.userQuestions = { ask({ questions: [item] }) {
    const choices = [{ selected: [], custom: 'XML' }, { selected: [item.options.at(-1).label] },
      { selected: [item.intent?.reject] }]
    return { answers: [{ id: item.id, ...choices[index++] }] }
  } }
  const task = await f.start('ordinary questions')
  const ask = async (question, action = 'question') => {
    await f.work(task, { action, question })
    f.stop(task)
    await f.sync()
  }
  await ask('Format?')
  await waitForFull(f, g => g.tasks[0].status === 'running' && g.approvals[0].answer === 'XML')
  await ask('Who decides?')
  const approval = await waitForFull(f, g => g.delegate && g.approvals[1])
  assert.equal(approval.authority, 'parent')
  await f.control(task.goalId, { action: 'decide', approvalId: approval.id, answer: 'parent' })
  await waitForFull(f, g => g.tasks[0].status === 'running')
  await ask('Review?', 'upgrade')
  const worker = await waitForFull(f, g => g.approvals[2]?.status === 'rejected' && g.tasks[0].status === 'running' && g.tasks[0])
  assert.equal(worker.mode, 'lite')
})

test('Full stop-all uses native confirmation and excludes later arrivals', async t => {
  const f = await fullFixture(t)
  const asked = deferred(), reply = deferred()
  f.services.userQuestions = { ask(request) { asked.resolve(request); return reply.promise } }
  const original = await f.start('before')
  const stopping = f.tasks.full.centerControl('root', { action: 'stop-all' })
  const { questions: [item] } = await asked.promise
  assert.match(item.id, /^pstack-approval-pause-all-/)
  assert.equal(item.intent.approve, '确认全部暂停')
  assert.equal(f.states.get(original.sessionId).running, true)
  const next = await f.start('after')
  reply.resolve({ answers: [{ id: item.id, selected: [item.intent.approve] }] })
  assert.deepEqual((await stopping).paused, [original.goalId])
  assert.equal((await f.view()).goals[0].tasks[0].paused, true)
  assert.equal(f.states.get(next.sessionId).running, true)
})

test('Full stop-all fences late prompt admission and keeps queued workers paused', { timeout: 6000 }, async t => {
  const f = await fullFixture(t, { concurrency: 1 })
  const controller = f.services.sessionController
  const prompt = controller.prompt
  const entered = deferred(), gate = deferred()
  controller.prompt = async request => {
    entered.resolve(request.sessionId)
    await gate.promise
    return prompt(request)
  }
  await f.dispatch('late prompt', { tasks: [taskArgs, taskArgs] })
  const sessionId = await entered.promise
  await f.control(null, { action: 'stop-all' }, 'user')
  const [starting, queued] = (await f.view()).goals[0].tasks
  assert.equal(starting.status, 'cancelling')
  assert.equal(queued.paused, true)
  gate.resolve()
  await waitForFull(f, g => g.tasks.every(t => t.status === 'parked' && t.paused))
  assert.equal(f.states.get(sessionId).running, false)
  assert.equal(f.calls.filter(([name]) => name === 'create').length, 1)
})

test('Full stop-all retains the write lease until the edit drains and restores the saved plan', async t => {
  const f = await fullFixture(t)
  const a = await f.start('writer')
  await f.plan(a, 'src')
  const held = deferred(), gate = deferred()
  const write = f.tasks.withWriteLease(f.agents.get(a.sessionId).session, f.cwd, { file_path: 'src/x.js' }, async () => {
    held.resolve()
    await gate.promise
  })
  await held.promise
  await f.control(null, { action: 'stop-all' }, 'user')
  assert.equal((await f.view()).goals[0].tasks[0].status, 'cancelling')
  gate.resolve()
  await write
  await waitForFull(f, g => g.tasks[0].paused)
  await f.control(a.goalId, { action: 'resume', taskId: a.id })
  const resumed = await waitForFull(f, g => g.tasks[0].status === 'running' && g.tasks[0])
  assert.equal(resumed.plan, 'edit')
  assert.deepEqual(resumed.writeScopes, ['src'])
})

test('Full background workers reach acceptance without parent polling or a new user turn', { timeout: 10000 }, async t => {
  const f = await fullFixture(t)
  // Only observe the passive UI projection. No list, get, wait or sync operation.
  const observe = select => waitForFull(f, select)
  await f.dispatch('integrated', { tasks: [taskArgs, taskArgs] })
  const workers = await observe(g => g.tasks.every(row => row.status === 'running') && g.tasks)
  const end = task => {
    f.stop(task)
    f.ctx.hooks.get('session/event')(f.agents.get(task.sessionId).session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  for (const task of workers) {
    await f.plan(task, task.id)
    await f.check(task)
    await f.work(task, { action: 'report', verdict: 'PASS', evidence: 'local tests' })
    end(task)
  }
  const reviewer = await observe(g => g.tasks.find(t => t.role === 'acceptance' && t.status === 'running'))
  await f.check(reviewer)
  await f.work(reviewer, { action: 'report', verdict: 'PASS', coverage: ['both modules'], evidence: 'integration' })
  finishChild(f, reviewer)
  end(reviewer)
  const verified = await observe(g => g.status === 'verified' && g)
  assert.equal(verified.tasks.length, 3)
  assert.equal(f.calls.filter(([key]) => key === 'wait').length, 0)
  assert.equal(f.calls.filter(([key, req]) => key === 'prompt' && req.sessionId === 'root').length, 0)
})

test('Full interrupted test cannot reuse earlier passing evidence', async t => {
  const f = await fullFixture(t)
  const task = await f.start('repeat')
  await f.plan(task, 'src')
  await f.check(task)
  f.services.tools.execute = async () => ({ results: [] })
  await assert.rejects(f.check(task), /No terminal test result/)
  await assert.rejects(f.work(task, { action: 'report', verdict: 'PASS', evidence: 'old' }), /evidence/)
  const checks = (await f.view()).goals[0].tasks[0].checks
  assert.deepEqual(checks.map(item => item.passed), [true, false])
})

test('Full dependencies follow retries for cycle checks and amendments', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('retry graph', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(task => f.started(task)))
  await f.plan(b, 'ui', { dependencies: [a.id] })
  f.stop(b)
  await f.work(a, { action: 'report', verdict: 'BLOCKED', evidence: 'host unavailable' })
  f.stop(a)
  await f.sync()
  await f.control(goal.goalId, { action: 'retry', taskId: a.id })
  const next = await f.started((await f.view()).goals[0].tasks.at(-1))
  await assert.rejects(f.plan(next, 'api', { dependencies: [b.id] }), /Cyclic/)
  await f.control(goal.goalId, { action: 'revise', taskIds: [next.id], prompt: 'new endpoint' })
  const revised = (await f.view()).goals[0]
  assert.equal(revised.tasks.find(task => task.id === b.id).status, 'cancelled')
  assert.equal(revised.tasks.filter(task => task.revision === 2).length, 2)
  await Promise.all(revised.tasks.filter(task => task.revision === 2).map(task => f.started(task)))
})

// --- CR regression tests (19bccea..HEAD Full-mode findings) ---

test('Full cancelling one task progresses the goal and acceptance covers the remaining deliverable', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('partial cancel', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.control(goal.goalId, { action: 'cancel', taskId: a.id })
  // A cancelled sibling must not block the goal.
  assert.notEqual((await f.view()).goals[0].status, 'blocked')
  assert.equal((await f.view()).goals[0].tasks.find(row => row.id === a.id).status, 'cancelled')
  await f.plan(b, 'src')
  await f.finish(b)
  const review = await f.started((await f.view()).goals[0].tasks.at(-1))
  assert.equal(review.role, 'acceptance')
  await f.check(review)
  await f.work(review, { action: 'report', verdict: 'PASS', evidence: 'integration passed', coverage: ['integration passed'] })
  finishChild(f, review)
  f.stop(review)
  await f.sync()
  assert.equal((await f.view()).goals[0].status, 'verified')
})

test('Full cancelling every worker blocks the goal without opening an empty acceptance', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('all cancelled', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.control(goal.goalId, { action: 'cancel', taskId: a.id })
  await f.control(goal.goalId, { action: 'cancel', taskId: b.id })
  const group = (await f.view()).goals[0]
  assert.equal(group.status, 'blocked')
  assert.equal(group.tasks.filter(t => t.role === 'acceptance').length, 0)
})

test('Full failed deliverable still blocks the goal while siblings complete', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('failed blocks', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.work(a, { action: 'report', verdict: 'BLOCKED', evidence: 'host unavailable' })
  f.stop(a)
  await f.plan(b, 'src')
  await f.finish(b)
  assert.equal((await f.view()).goals[0].status, 'blocked')
})

test('Full cancel-goal failure keeps the goal retryable and a later stop succeeds', async t => {
  const f = await fullFixture(t)
  const a = await f.start('stubborn')
  const cancel = f.services.sessionController.cancel
  let failures = 0
  f.services.sessionController.cancel = async request => {
    if (failures++ < 1) return { accepted: false }
    return cancel(request)
  }
  await assert.rejects(f.control(a.goalId, { action: 'cancel-goal' }), /rejected cancellation/)
  const mid = (await f.view()).goals[0]
  assert.notEqual(mid.status, 'cancelled')
  assert.equal(mid.tasks[0].status, 'cancelling')
  await f.control(a.goalId, { action: 'cancel-goal' })
  const done = (await f.view()).goals[0]
  assert.equal(done.status, 'cancelled')
  assert.equal(done.tasks[0].status, 'cancelled')
})

test('Full failed task cancellation is retryable and releases its scheduler slot', async t => {
  const f = await fullFixture(t, { concurrency: 1 })
  const a = await f.start('slot holder')
  const b = await f.start('waiting')
  assert.equal(b.status, 'queued')
  const cancel = f.services.sessionController.cancel
  let failures = 0
  f.services.sessionController.cancel = async request => {
    if (failures++ < 1) return { accepted: false }
    return cancel(request)
  }
  await assert.rejects(f.control(a.goalId, { action: 'cancel', taskId: a.id }), /rejected cancellation/)
  assert.equal((await f.view()).goals.find(g => g.id === a.goalId).tasks[0].status, 'cancelling')
  await f.control(a.goalId, { action: 'cancel', taskId: a.id })
  const resumed = await f.started(f.tasks.get(f.root, b.id))
  assert.equal(resumed.status, 'running')
})

test('Full coordinators sharing a cwd serialize overlapping grants and resume after release', async t => {
  const f = await fullFixture(t)
  const bSession = { id: 'coord-B', header: { cwd: f.cwd, agentPreset: 'fixture' }, active: true, events: [],
    append(type, data) { this.events.push({ type, data }) }, snapshotEvents() { return this.events } }
  f.agents.set('coord-B', { session: bSession })
  f.states.set('coord-B', { running: false, queue: [], pendingInput: [] })
  await f.tasks.setEnabled('coord-B', true)
  const run = (name, agent, args, extra) => f.definitions.get(name).definition.execute(args, { agent, signal: new AbortController().signal, ...extra })
  const dispatch = async (agent, title) => {
    let concluded = false
    const receipt = await run('pstack_task_create', agent, { title, prompt: title }, { callId: title, concludeTurn() { concluded = true } })
    assert.equal(concluded, true)
    return receipt
  }
  const poll = async (agent, id) => {
    let task = await f.tasks.get(agent, id)
    const deadline = Date.now() + 3000
    while (task.status === 'starting') {
      assert.ok(Date.now() < deadline, `startup timed out for ${id}`)
      await new Promise(r => setTimeout(r, 5))
      task = await f.tasks.get(agent, id)
    }
    return task
  }
  const coordB = f.agents.get('coord-B')
  const a = await poll(f.root, (await dispatch(f.root, 'A')).tasks[0].id)
  const b = await poll(coordB, (await dispatch(coordB, 'B')).tasks[0].id)
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'running')
  await f.plan(a, 'src')
  const blocked = await f.plan(b, 'src/a')
  assert.equal(blocked.parked, 'resources')
  assert.deepEqual(blocked.blockers, [a.id])
  // B parks automatically once its worker idles. Observe the persisted tree
  // only: no manual list/get may drive the release below.
  const file = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  const observe = async (id, want) => {
    const deadline = Date.now() + 3000
    let status
    while (Date.now() < deadline) {
      const data = JSON.parse(await readFile(file, 'utf8'))
      status = data.tasks.find(t => t.id === id)?.status
      if (status === want) return status
      await new Promise(r => setTimeout(r, 10))
    }
    return status
  }
  f.stop(b)
  assert.equal(await observe(b.id, 'parked'), 'parked')
  // Release A so the second coordinator can grant the overlapping scope.
  await f.control(a.goalId, { action: 'cancel', taskId: a.id })
  assert.equal(await observe(b.id, 'running'), 'running')
})

test('Full granted workers block overlapping legacy retries while disjoint work runs', async t => {
  const f = await fullFixture(t)
  const a = await f.start('granted full')
  await f.plan(a, 'src')
  // Legacy retry overlapping the granted Full worker must wait.
  const overlapping = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['src'] })
  assert.equal(overlapping.status, 'queued')
  // Disjoint legacy work may run concurrently.
  const disjoint = await f.started(f.tasks.create(f.root, { ...taskArgs, writeScopes: ['docs'] }))
  assert.equal(disjoint.status, 'running')
  // Release the Full worker and the overlapping legacy task proceeds.
  await f.control(a.goalId, { action: 'cancel', taskId: a.id })
  const deadline = Date.now() + 3000
  let resumed = await f.tasks.get(f.root, overlapping.id)
  while (resumed.status !== 'running') {
    assert.ok(Date.now() < deadline, 'overlapping legacy retry never started')
    await new Promise(r => setTimeout(r, 5))
    resumed = await f.tasks.get(f.root, overlapping.id)
  }
  assert.equal(resumed.status, 'running')
})

test('Full revision preserves an unaffected pending approval and expires affected ones', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('approval isolation', { tasks: [taskArgs, taskArgs] })
  const [a, b] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.work(a, { action: 'upgrade', question: 'May I?' })
  f.stop(a)
  await f.work(b, { action: 'question', question: 'Choose format', choices: ['JSON', 'YAML'] })
  f.stop(b)
  await f.sync()
  const before = (await f.view()).goals[0]
  const upgrade = before.approvals.find(x => x.kind === 'upgrade')
  const question = before.approvals.find(x => x.kind === 'question')
  assert.equal(upgrade.taskIds[0], a.id)
  assert.equal(question.taskIds[0], b.id)
  await f.control(goal.goalId, { action: 'revise', taskIds: [a.id], prompt: 'amend A' })
  const revised = (await f.view()).goals[0]
  assert.equal(revised.revision, 2)
  // B's question approval is preserved (same id, still pending), not re-asked.
  const kept = revised.approvals.find(x => x.id === question.id)
  assert.ok(kept, 'unaffected approval was dropped')
  assert.equal(kept.status, 'pending')
  assert.equal(kept.revision, 2)
  // A's affected upgrade approval is expired and cannot bypass consent.
  const expired = revised.approvals.find(x => x.id === upgrade.id)
  assert.equal(expired.status, 'expired')
  await assert.rejects(f.control(goal.goalId, { action: 'decide', approvalId: upgrade.id, answer: 'approve' }, 'user'), /Stale/)
  // One answer resumes B without a second approval.
  await f.control(goal.goalId, { action: 'decide', approvalId: question.id, answer: 'JSON' }, 'user')
  const resumed = await f.started(f.tasks.get(f.root, b.id))
  assert.equal(resumed.status, 'running')
  await f.control(goal.goalId, { action: 'cancel-goal' })
})

test('Full revision preserves task-specific acceptance criteria', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('criteria', { tasks: [
    { title: 'A', prompt: 'Edit A', criteria: ['a-only'] },
    { title: 'B', prompt: 'Edit B', criteria: ['b-only'] },
  ] })
  const [a] = await Promise.all(goal.tasks.map(row => f.started(row)))
  await f.control(goal.goalId, { action: 'revise', taskIds: [a.id], prompt: 'amend' })
  await f.started((await f.view()).goals[0].tasks.at(-1))
  const data = JSON.parse(await readFile(join(f.cwd, '.pstack', 'workspace-tasks', 'root.json'), 'utf8'))
  const replacement = data.tasks.find(t => t.title === 'A' && t.revision === 2)
  assert.ok(replacement, 'replacement task missing')
  assert.notEqual(replacement.id, a.id)
  assert.deepEqual(replacement.criteria, ['a-only'])
  await f.control(goal.goalId, { action: 'cancel-goal' })
})

test('Full acceptance rejects ISSUES with an unknown taskId without blocking the goal', async t => {
  const f = await fullFixture(t)
  const a = await f.start('owner')
  await f.plan(a, 'src')
  await f.finish(a)
  const review = await f.started((await f.view()).goals[0].tasks.at(-1))
  await assert.rejects(f.work(review, { action: 'report', verdict: 'ISSUES', taskId: 'task-missing', evidence: 'broken' }), /deliverable/)
  const group = (await f.view()).goals[0]
  assert.equal(group.status, 'acceptance')
  assert.equal(group.tasks.at(-1).status, 'running')
  // A valid completed owner still opens a repair.
  await f.work(review, { action: 'report', verdict: 'ISSUES', taskId: a.id, evidence: 'broken' })
  f.stop(review)
  await f.sync()
  await f.started((await f.view()).goals[0].tasks.at(-1))
  assert.equal((await f.view()).goals[0].repairs, 1)
  await f.control(a.goalId, { action: 'cancel-goal' })
})

test('cargo zero-test targets do not fail a run with passing unit tests', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-cargo-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const task = { auditLog: '.pstack/task-sessions/cargo.tsv', writeScopes: [] }
  const exec = { agent: {}, signal: new AbortController().signal, callId: 'cargo-check' }
  const tool = stdout => ({ execute: async () => ({ results: [{ result: { isError: false, value: { exitCode: 0, stdout: { text: stdout } } } }] }) })
  const withTests = await runCheck(tool('running 3 tests\ntest tests::add ... ok\ntest tests::sub ... ok\ntest result: ok. 3 passed; 0 failed; 0 ignored\n\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'), exec, cwd, task, 'cargo')
  assert.equal(withTests.passed, true)
  const noTests = await runCheck(tool('running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'), exec, cwd, task, 'cargo')
  assert.equal(noTests.passed, false)
  // Other suites keep their zero-test rejection.
  const nodeEmpty = await runCheck(tool('tests 0\npass 0\nfail 0\n'), exec, cwd, task, 'node')
  assert.equal(nodeEmpty.passed, false)
})

test('cargo empty/passing detection reads the full output before truncating storage', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-cargo-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const task = { auditLog: '.pstack/task-sessions/cargo.tsv', writeScopes: [] }
  const exec = { agent: {}, signal: new AbortController().signal, callId: 'cargo-check' }
  const tool = (stdout, stderr = '') => ({ execute: async () => ({ results: [{ result: { isError: false,
    value: { exitCode: 0, stdout: { text: stdout }, stderr: { text: stderr } } } }] }) })
  // The passing `test ... ok` lines sit beyond the 2400-char storage tail, but a
  // trailing empty doc-test target ("running 0 tests") must not fail the run.
  const longPassing = 'test tests::unit ... ok\n' + 'warning: noise\n'.repeat(200) +
    'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'
  assert.equal((await runCheck(tool(longPassing), exec, cwd, task, 'cargo')).passed, true)
  // The empty marker is followed by >2400 chars of stderr, so truncation would
  // hide it; the run must still reject.
  const empty = 'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'
  const stderr = 'warning: tail\n'.repeat(300)
  assert.equal((await runCheck(tool(empty, stderr), exec, cwd, task, 'cargo')).passed, false)
})

test('unscoped legacy writers conflict symmetrically with granted Full writers and readers', () => {
  const legacy = { writeScopes: [] } // no goalId: owns the whole directory
  const fullWriter = { goalId: 'G', granted: true, writeScopes: ['src'] }
  const fullReader = { goalId: 'G', granted: true, writeScopes: [], readFiles: ['docs'] }
  for (const [a, b] of [[legacy, fullWriter], [fullWriter, legacy], [legacy, fullReader], [fullReader, legacy]]) {
    assert.equal(scopedConflict(a, b), true)
  }
  const scopedLegacy = { writeScopes: ['docs'] }
  assert.equal(scopedConflict(scopedLegacy, fullWriter), false)
  assert.equal(scopedConflict(fullWriter, scopedLegacy), false)
})

test('Full stop-all keeps tasks paused across restart until explicitly resumed', async t => {
  const f = await fullFixture(t)
  const a = await f.start('before')
  const b = await f.start('second')
  const result = await f.control(null, { action: 'stop-all' }, 'user')
  assert.deepEqual(result.paused, [a.goalId, b.goalId])
  const restored = f.make()
  const goals = (await restored.full.center('root')).goals
  assert.equal(goals.length, 2)
  assert.ok(goals.every(g => g.status !== 'cancelled'))
  assert.ok(goals.every(g => g.tasks.every(t => t.status === 'parked' && t.paused)))
  await restored.full.centerControl('root', { action: 'resume', goalId: a.goalId, taskId: a.id })
  assert.equal((await f.started((await restored.full.center('root')).goals[0].tasks[0], restored)).status, 'running')
  assert.equal(f.states.get(b.sessionId).running, false)
})

test('legacy writers serialize against a granted Full worker in another coordinator sharing cwd', async t => {
  const f = await fullFixture(t)
  const bSession = { id: 'coord-B', header: { cwd: f.cwd, agentPreset: 'fixture' }, active: true, events: [],
    append(type, data) { this.events.push({ type, data }) }, snapshotEvents() { return this.events } }
  f.agents.set('coord-B', { session: bSession })
  f.states.set('coord-B', { running: false, queue: [], pendingInput: [] })
  await f.tasks.setEnabled('coord-B', true)
  const coordB = f.agents.get('coord-B')
  const a = await f.start('granted full')
  await f.plan(a, 'src')
  const pollStart = async (agent, id) => {
    let task = await f.tasks.get(agent, id)
    const deadline = Date.now() + 3000
    while (task.status === 'starting') {
      assert.ok(Date.now() < deadline, `startup timed out for ${id}`)
      await new Promise(r => setTimeout(r, 5))
      task = await f.tasks.get(agent, id)
    }
    return task
  }
  // Overlapping legacy work must wait on the granted Full worker in the peer tree.
  const overlapping = await f.tasks.create(coordB, { ...taskArgs, writeScopes: ['src'] })
  assert.equal(overlapping.status, 'queued')
  // Disjoint legacy work runs immediately.
  const disjoint = await pollStart(coordB, (await f.tasks.create(coordB, { ...taskArgs, writeScopes: ['docs'] })).id)
  assert.equal(disjoint.status, 'running')
  // Release the Full worker; the overlapping legacy task resumes automatically.
  await f.control(a.goalId, { action: 'cancel', taskId: a.id })
  const file = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  const deadline = Date.now() + 3000
  let status
  while (Date.now() < deadline) {
    const data = JSON.parse(await readFile(file, 'utf8'))
    status = data.tasks.find(t => t.id === overlapping.id)?.status
    if (status === 'running') break
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(status, 'running')
})

// A second Full coordinator in the same workspace directory. Its tree shares the
// root cwd, so a task there can be parked on a scope held by the root tree.
function addCoordinator(f, id) {
  const session = { id, header: { cwd: f.cwd, agentPreset: 'fixture' }, active: true, events: [],
    append(type, data) { this.events.push({ type, data }) }, snapshotEvents() { return this.events } }
  f.agents.set(id, { session })
  f.states.set(id, { running: false, queue: [], pendingInput: [] })
  return f.agents.get(id)
}
// Dispatch a Full goal on a peer coordinator, mirroring fullFixture.dispatch but
// against an arbitrary agent.
async function dispatchPeer(f, agent, title) {
  let concluded = false
  const receipt = await f.definitions.get('pstack_task_create').definition.execute(
    { title, prompt: title }, { agent, signal: new AbortController().signal, callId: title, concludeTurn() { concluded = true } })
  assert.equal(concluded, true)
  return receipt
}
async function pollPeer(f, agent, id) {
  let task = await f.tasks.get(agent, id)
  const deadline = Date.now() + 3000
  while (task.status === 'starting') {
    assert.ok(Date.now() < deadline, `startup timed out for ${id}`)
    await new Promise(resolve => setTimeout(resolve, 5))
    task = await f.tasks.get(agent, id)
  }
  return task
}
// Read the peer's persisted tree only: no list/get/wait may drive the release.
async function persistedStatus(file, id) {
  const data = JSON.parse(await readFile(file, 'utf8'))
  return data.tasks.find(task => task.id === id)?.status
}
async function awaitStatus(file, id, want, timeout = 3000) {
  const deadline = Date.now() + timeout
  let status
  while (Date.now() < deadline) {
    status = await persistedStatus(file, id)
    if (status === want) return status
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return status
}

test('closeout observation of a completion wakes a parked same-cwd coordinator', async t => {
  const f = await fixture(t)
  await f.tasks.setEnabled('root', true)
  const coordB = addCoordinator(f, 'coord-B')
  await f.tasks.setEnabled('coord-B', true)
  // A owns `src`; B queues on the same scope and stays parked until it releases.
  const a = await f.started(f.tasks.create(f.root, { ...taskArgs, writeScopes: ['src'] }))
  assert.equal(a.status, 'running')
  const b = await f.tasks.create(coordB, { ...taskArgs, writeScopes: ['src'] })
  assert.equal(b.status, 'queued')
  const bFile = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  // Let B's own intake wake fire while A still runs, so only the closeout
  // observation can resume it afterwards.
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal(await persistedStatus(bFile, b.id), 'queued')
  // Complete A only through the closeout observation path: no list/get/wait.
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)
  await f.tasks.closeoutIssues(f.root.session, a.id)
  // B must resume automatically once A's completion is persisted.
  assert.equal(await awaitStatus(bFile, b.id, 'running'), 'running')
})

test('failed launch wakes a parked same-cwd coordinator', async t => {
  const f = await fullFixture(t)
  const coordB = addCoordinator(f, 'coord-B')
  await f.tasks.setEnabled('coord-B', true)
  // Hold the legacy launch open so B can park while A is still starting.
  const entered = deferred(), gate = deferred()
  let firstChild
  const basePrompt = f.services.sessionController.prompt
  f.services.sessionController.prompt = request => {
    if (!firstChild) {
      firstChild = request.sessionId
      entered.resolve()
      return gate.promise.then(() => { throw new Error('prompt rejected') })
    }
    return basePrompt(request)
  }
  const a = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['src'] })
  await entered.promise
  assert.equal(a.status, 'starting')
  // B parks on the scope still held by the starting legacy writer.
  const b = await pollPeer(f, coordB, (await dispatchPeer(f, coordB, 'blocked')).tasks[0].id)
  await f.plan(b, 'src/a')
  f.stop(b)
  const bFile = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  assert.equal(await awaitStatus(bFile, b.id, 'parked'), 'parked')
  // Fail A's launch; its persisted failure must wake B to re-grant on its own.
  gate.resolve()
  assert.equal(await awaitStatus(bFile, b.id, 'running'), 'running')
})

test('deferred cancellation finalized after a write drains wakes a parked peer', async t => {
  const f = await fullFixture(t)
  const coordB = addCoordinator(f, 'coord-B')
  await f.tasks.setEnabled('coord-B', true)
  const a = await f.start('owner')
  await f.plan(a, 'src')
  const b = await pollPeer(f, coordB, (await dispatchPeer(f, coordB, 'blocked')).tasks[0].id)
  await f.plan(b, 'src/a')
  f.stop(b)
  const bFile = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  assert.equal(await awaitStatus(bFile, b.id, 'parked'), 'parked')
  // Hold an active write on A, then cancel while the write is still held.
  const workerSession = f.agents.get(a.sessionId).session
  const writeHeld = deferred(), writeGate = deferred()
  const lease = f.tasks.withWriteLease(workerSession, f.cwd, { file_path: 'src/x.js' }, async () => {
    writeHeld.resolve()
    await writeGate.promise
  })
  await writeHeld.promise
  await f.control(a.goalId, { action: 'cancel', taskId: a.id })
  // A is cancelling (still LIVE) with its write held. Let the early peer wake
  // fire and prove B stays parked, then drain the write to finalize the cancel.
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal(await persistedStatus(bFile, b.id), 'parked')
  writeGate.resolve()
  await lease
  // The finalized cancellation must wake B without any manual list/get/wait.
  assert.equal(await awaitStatus(bFile, b.id, 'running'), 'running')
})

test('two coordinators saving terminal transitions in one tick both wake and resume queued peers', async t => {
  const f = await fixture(t, { concurrency: 1 })
  await f.tasks.setEnabled('root', true)
  const coordB = addCoordinator(f, 'coord-B')
  await f.tasks.setEnabled('coord-B', true)

  // Holders first, so the cross-tree conflicts park the waiters deterministically:
  // root owns 'src', coord-B owns 'docs', and each has a queued task blocked on
  // the other coordinator's scope.
  const a = await f.started(f.tasks.create(f.root, { ...taskArgs, writeScopes: ['src'] }))
  const bHolder = await pollPeer(f, coordB, (await f.tasks.create(coordB, { ...taskArgs, writeScopes: ['docs'] })).id)
  const aWait = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['docs'] })
  const b = await f.tasks.create(coordB, { ...taskArgs, writeScopes: ['src'] })
  assert.equal(a.status, 'running')
  assert.equal(bHolder.status, 'running')
  assert.equal(aWait.status, 'queued')
  assert.equal(b.status, 'queued')

  // Both children finish in the same tick. Mock setTimeout so the coalesced
  // peer wake cannot fire between the two saves: both terminal transitions are
  // persisted before any peer is woken, which is exactly the dropped-notification
  // case the coalesced save timer must handle.
  f.states.set(a.sessionId, { running: false, queue: [], pendingInput: [] })
  f.states.set(bHolder.sessionId, { running: false, queue: [], pendingInput: [] })
  finishChild(f, a)
  finishChild(f, bHolder)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await Promise.all([
      f.tasks.closeoutIssues(f.root.session, a.id),
      f.tasks.closeoutIssues(coordB.session, bHolder.id),
    ])
    // Fire the coalesced peer wake, then the refresh timers it schedules.
    t.mock.timers.tick(0)
    t.mock.timers.tick(750)
  } finally {
    t.mock.timers.reset()
  }

  // Both replacements must start automatically: neither coordinator may be
  // skipped as the excluded saver, so no manual list/get/wait drives the release.
  const rootFile = join(f.cwd, '.pstack', 'workspace-tasks', 'root.json')
  const bFile = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  assert.equal(await awaitStatus(rootFile, aWait.id, 'running'), 'running')
  assert.equal(await awaitStatus(bFile, b.id, 'running'), 'running')
})

test('Full cancelling a prerequisite fails its dependent and blocks the goal instead of parking forever', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('dependency cancel', { tasks: [taskArgs, taskArgs, taskArgs] })
  const [a, b, c] = await Promise.all(goal.tasks.map(row => f.started(row)))
  // B depends on A; A is still unfinished, so B parks until A completes.
  await f.plan(b, 'ui', { dependencies: [a.id] })
  f.stop(b)
  await f.sync()
  assert.equal((await f.view()).goals[0].tasks.find(t => t.id === b.id).status, 'parked')

  // Cancel A: B can never proceed, so it must be failed and the goal blocked.
  await f.control(goal.goalId, { action: 'cancel', taskId: a.id })
  const group = (await f.view()).goals[0]
  assert.equal(group.status, 'blocked')
  const dependent = group.tasks.find(t => t.id === b.id)
  assert.equal(dependent.status, 'failed')
  assert.match(dependent.error, /Dependency cancelled/)
  // An independent sibling with no cancelled dependency still progresses.
  assert.equal(group.tasks.find(t => t.id === c.id).status, 'running')
})

test('Full writer barrier prevents multi-scope starvation while keeping disjoint scopes parallel', async t => {
  const f = await fullFixture(t)
  const a1 = await f.start('A1')
  const wide = await f.start('Wide')
  const b1 = await f.start('B1')
  const c1 = await f.start('C1')

  // A1 holds src/a. Wide needs both src/a and src/b, so it parks on resources.
  assert.equal((await f.plan(a1, 'src/a')).parked, undefined)
  const widePlan = await f.work(wide, { action: 'register', plan: 'refactor a+b', writeScopes: ['src/a', 'src/b'] })
  assert.equal(widePlan.parked, 'resources')
  assert.deepEqual(widePlan.blockers, [a1.id])
  f.stop(wide)
  await f.sync()
  const wideView = (await f.view()).goals[1].tasks[0]
  assert.equal(wideView.status, 'parked')
  assert.equal(wideView.barrier, true)

  // Disjoint scope src/c is unaffected by Wide's barrier and runs immediately.
  assert.equal((await f.plan(c1, 'src/c')).parked, undefined)

  // B1 wants src/b. Without a writer barrier B1 would jump ahead of Wide and
  // keep Wide starved forever as alternating src/a and src/b tasks arrive.
  const b1Plan = await f.plan(b1, 'src/b')
  assert.equal(b1Plan.parked, 'resources')
  assert.deepEqual(b1Plan.blockers, [wide.id])
  f.stop(b1)
  await f.sync()

  // Complete A1 and its acceptance: Wide must now acquire both scopes before B1.
  await f.finish(a1)
  const a1Acceptance = await f.started((await f.view()).goals[0].tasks.at(-1))
  await f.check(a1Acceptance)
  await f.work(a1Acceptance, { action: 'report', verdict: 'PASS', evidence: 'ok', coverage: ['ok'] })
  finishChild(f, a1Acceptance)
  f.stop(a1Acceptance)
  await f.sync()

  assert.equal((await f.started((await f.view()).goals[1].tasks[0])).status, 'running')
  const b1Waiting = (await f.view()).goals[2].tasks[0]
  assert.equal(b1Waiting.status, 'parked')
  assert.deepEqual(b1Waiting.blockers, [wide.id])

  // Once Wide and its acceptance complete, B1 acquires src/b and runs.
  await f.finish(wide)
  const wideAcceptance = await f.started((await f.view()).goals[1].tasks.at(-1))
  await f.check(wideAcceptance)
  await f.work(wideAcceptance, { action: 'report', verdict: 'PASS', evidence: 'ok', coverage: ['ok'] })
  finishChild(f, wideAcceptance)
  f.stop(wideAcceptance)
  await f.sync()

  assert.equal((await f.started((await f.view()).goals[2].tasks[0])).status, 'running')
})

test('Full writer barrier never deadlocks unsatisfied dependencies and activates once prerequisites complete', async t => {
  const f = await fullFixture(t)
  const goal = await f.dispatch('dep barrier', { tasks: [
    { title: 'dep', prompt: 'build base' },
    { title: 'dependent', prompt: 'extend base' },
  ] })
  const [dep, dependent] = await Promise.all(goal.tasks.map(row => f.started(row)))
  const other = await f.start('Other')
  const late = await f.start('Late')

  // Dependent registers first on [src/a, src/b] while waiting for dep.
  // Because its dependency is unmet, it must NOT raise a writer barrier.
  const depntPlan = await f.work(dependent, { action: 'register', plan: 'use base', writeScopes: ['src/a', 'src/b'], dependencies: [dep.id] })
  assert.equal(depntPlan.parked, 'resources')
  assert.deepEqual(depntPlan.blockers, [dep.id])
  f.stop(dependent)
  await f.sync()
  assert.equal((await f.view()).goals[0].tasks.find(item => item.id === dependent.id).barrier, false)

  // Both dep (on src/a) and unrelated other (on src/b) must run without deadlock.
  assert.equal((await f.plan(dep, 'src/a')).parked, undefined)
  assert.equal((await f.plan(other, 'src/b')).parked, undefined)

  // Once dep finishes, dependent's prerequisites are satisfied, but other still
  // holds src/b. Dependent now activates its writer barrier and blocks late.
  await f.finish(dep)
  const depntWaiting = (await f.view()).goals[0].tasks.find(item => item.id === dependent.id)
  assert.equal(depntWaiting.status, 'parked')
  assert.equal(depntWaiting.barrier, true)
  assert.deepEqual(depntWaiting.blockers, [other.id])

  const latePlan = await f.plan(late, 'src/a')
  assert.equal(latePlan.parked, 'resources')
  assert.deepEqual(latePlan.blockers, [dependent.id])
})

test('Full writer barrier clears on pause and unblocks waiting tasks immediately', async t => {
  const f = await fullFixture(t)
  const a1 = await f.start('A1')
  const wide = await f.start('Wide')
  const b1 = await f.start('B1')

  await f.plan(a1, 'src/a')
  await f.work(wide, { action: 'register', plan: 'refactor a+b', writeScopes: ['src/a', 'src/b'] })
  f.stop(wide)
  await f.sync()

  const b1Plan = await f.plan(b1, 'src/b')
  assert.equal(b1Plan.parked, 'resources')
  assert.deepEqual(b1Plan.blockers, [wide.id])
  f.stop(b1)
  await f.sync()

  // Pausing Wide drops its barrier so B1 can immediately take src/b.
  await f.control(wide.goalId, { action: 'pause', taskId: wide.id }, 'user')
  assert.equal((await f.started((await f.view()).goals[2].tasks[0])).status, 'running')
})

test('Full writer barrier blocks overlapping cross-coordinator and legacy writers', async t => {
  const f = await fullFixture(t)
  const coordB = addCoordinator(f, 'coord-B')
  await f.tasks.setEnabled('coord-B', true)

  const a1 = await f.start('A1')
  const wide = await f.start('Wide')
  await f.plan(a1, 'src/a')
  await f.work(wide, { action: 'register', plan: 'refactor a+b', writeScopes: ['src/a', 'src/b'] })
  f.stop(wide)
  await f.sync()

  // Peer coordinator registers on src/b -> blocked by Wide's barrier across cwd.
  const bReceipt = await dispatchPeer(f, coordB, 'PeerB')
  const peerB = await pollPeer(f, coordB, bReceipt.tasks[0].id)
  const peerPlan = await f.plan(peerB, 'src/b')
  assert.equal(peerPlan.parked, 'resources')
  assert.deepEqual(peerPlan.blockers, [wide.id])

  // A queued legacy writer overlapping src/b also waits behind Wide's barrier,
  // while a disjoint legacy writer on src/d starts immediately.
  const legacyBlocked = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['src/b'] })
  assert.equal(legacyBlocked.status, 'queued')
  const legacyFree = await f.tasks.create(f.root, { ...taskArgs, writeScopes: ['src/d'] })
  assert.notEqual(legacyFree.status, 'queued')
})

test('Full re-registering scopes wakes a parked peer coordinator waiting on the released grant', async t => {
  const f = await fullFixture(t)
  const coordB = addCoordinator(f, 'coord-B')
  await f.tasks.setEnabled('coord-B', true)

  const a = await f.start('A')
  const bReceipt = await dispatchPeer(f, coordB, 'WideB')
  const wideB = await pollPeer(f, coordB, bReceipt.tasks[0].id)

  // Coord A holds src/a; Coord B waits on src/a + src/b with an active barrier.
  assert.equal((await f.plan(a, 'src/a')).parked, undefined)
  const bPlan = await f.work(wideB, { action: 'register', plan: 'refactor a+b', writeScopes: ['src/a', 'src/b'] })
  assert.equal(bPlan.parked, 'resources')
  assert.deepEqual(bPlan.blockers, [a.id])
  f.stop(wideB)

  const bFile = join(f.cwd, '.pstack', 'workspace-tasks', 'coord-B.json')
  assert.equal(await awaitStatus(bFile, wideB.id, 'parked'), 'parked')
  // Wait past B's own turn/end wakeup window so B has no live tasks or timers
  // left; only A releasing its grant can wake B afterwards.
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal(await persistedStatus(bFile, wideB.id), 'parked')

  // Coord A expands its plan to include src/c, releasing its grant on src/a and
  // parking behind B's barrier. B must wake automatically without manual refresh.
  const expanded = await f.work(a, { action: 'register', plan: 'expand to c', writeScopes: ['src/c'] })
  assert.equal(expanded.parked, 'resources')
  assert.deepEqual(expanded.blockers, [wideB.id])
  f.stop(a)

  assert.equal(await awaitStatus(bFile, wideB.id, 'running'), 'running')
})
