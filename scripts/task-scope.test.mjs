import { runDirectory } from '../lib/run-ledger.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createModeState, registerModeTracking } from '../lib/mode-state.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { registerCollaboration } from '../lib/collaboration.mjs'
import { pathToFileURL } from 'node:url'
import { sessionAuthorization } from '../lib/model-catalog.mjs'

async function fixture(t, config = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-task-scope-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, 'source.js'), 'export const value = 1\n')
  const hooks = new Map(), definitions = new Map(), sessions = new Map(), messages = [], state = createModeState()
  const settings = normalizeConfig({ collaboration: 'per-task', aliases: 'work-mode', ...config })
  let failSend = false
  const ctx = { on(name, callback) { if (!hooks.has(name)) hooks.set(name, []); hooks.get(name).push(callback) },
    get: name => name === 'sessions' ? { get: id => sessions.get(id), list: () => [...sessions.values()] }
      : name === 'tools' ? { register: (definition, options) => definitions.set(definition.name, { ...definition, options }) }
      : name === 'agents' ? { get: () => ({ send(message) { if (failSend) throw new Error('delivery failed'); messages.push(message) } }) } : undefined }
  const emit = (name, ...args) => { for (const callback of hooks.get(name) ?? []) callback(...args) }
  const session = (id, parentSession) => {
    const events = [], value = { id, header: { cwd, ...(parentSession ? { origin: 'subagent', parentSession } : {}) },
      snapshotEvents: () => events, isOwnSeq: () => true,
      deriveMessages: () => events.filter(event => event.type === 'user/message').map(event => event.data),
      append(type, data) { const event = { type, data, seq: events.length }; events.push(event); emit('session/event', value, event) },
    }
    sessions.set(id, value); emit('session/created', value); return value
  }
  const mode = registerModeTracking(ctx, settings, state)
  const runtime = registerSessionRuntime(ctx, settings, mode)
  const panel = registerCollaboration(ctx, { ...settings, runtime })
  const parent = session('root'), agent = { session: parent, options: { provider: 'demo', model: 'parent' } }
  let serial = 0
  const enter = (name = 'pstack') => {
    const message = { id: `entry-${++serial}`, role: 'user', source: { kind: 'skill-invocation', name, form: 'instructions' }, content: [] }
    parent.append('user/message', message); return message
  }
  const preStep = async (message = { role: 'user', source: { kind: 'user' }, content: [] }) => hooks.get('agent/pre-step')[0](
    { agent, signal: new AbortController().signal, modelSelection: agent.options }, async () => ({ kind: 'enter', messages: [message] }))
  const call = (args, callId = 'round') => definitions.get('pstack_collaboration').execute(args, { agent, callId, signal: new AbortController().signal })
  const end = async (kind = 'completed') => { parent.append('turn/end', { turn: 1, reason: { kind } }); await Promise.resolve() }
  return { ctx, emit, definitions, session, parent, agent, state, mode, runtime, panel, enter, preStep, call, end, messages,
    failSend: value => { failSend = value } }
}

test('cancelling an empty stage releases its hold and permits per-task exit at root turn end', async t => {
  const f = await fixture(t)
  await f.preStep(f.enter())
  await f.call({ action: 'start', title: 'No successful startups', participants: 2 })
  await f.end()
  assert.equal(f.mode.isActive(f.parent), true, 'the empty active stage still holds this workflow')
  await f.call({ action: 'cancel', groupId: 'round', summary: 'Startup failed; no checks performed' })
  await f.end()
  assert.equal(f.panel.query('root', 'round').status, 'cancelled')
  assert.equal(f.mode.isActive(f.parent), false)
  assert.equal(f.state.query('root').mode, 'off')
})

test('per-task ends at the root turn boundary, disables tools and preflight, and explicit alias re-entry works', async t => {
  const f = await fixture(t)
  await f.preStep(f.enter())
  assert.equal(f.mode.isActive(f.parent), true)
  await f.runtime.closeout(f.agent, 'read-only')
  assert.equal(f.mode.isActive(f.parent), true, 'a mid-turn closeout is not the task boundary')
  await f.end()
  assert.equal(f.state.query('root').mode, 'off')
  assert.equal(f.mode.isActive(f.parent), false)
  assert.equal(f.definitions.has('pstack_preflight'), false)
  assert.equal(f.definitions.has('pstack_verify'), false)
  for (const name of ['pstack_closeout', 'pstack_collaboration']) {
    assert.equal(f.definitions.get(name).options.when({ agent: f.agent }), false, name)
  }
  assert.equal((await f.preStep()).messages.length, 1)
  await assert.rejects(f.call({ action: 'start', title: 'Ordinary follow-up' }), /Load \/pstack/)
  await f.preStep(f.enter('work-mode'))
  assert.equal(f.mode.isActive(f.parent), true)
  assert.equal((await f.preStep()).messages.length, 2)
  await f.end()
  assert.equal(f.parent.deriveMessages().filter(message => message.source.name === 'pstack-off').length, 2)
})

test('a pending human choice survives a turn boundary and failed delivery; the continued turn then exits', async t => {
  const f = await fixture(t, { humanConfirmation: true })
  await f.preStep(f.enter())
  await f.call({ action: 'start', phase: 'work', participants: 1, title: 'One scoped proposal' })
  const child = f.session('candidate', 'root')
  f.parent.append('subagent/catalog', { childId: child.id, name: 'candidate' })
  f.emit('subagent/start', { id: child.id, parentSessionId: 'root', runId: 'candidate-run' })
  f.emit('subagent/end', { id: child.id, runId: 'candidate-run', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Proposal evidence' }] })
  await f.call({ action: 'finish', groupId: 'round', summary: 'Await a preference' })
  await f.end()
  assert.equal(f.mode.isActive(f.parent), true)
  f.failSend(true)
  assert.throws(() => f.panel.select('root', 'round', 'candidate'), /delivery failed/)
  await f.end('cancelled')
  assert.equal(f.mode.isActive(f.parent), true)
  f.failSend(false)
  f.panel.select('root', 'round', 'candidate')
  assert.equal(f.mode.isActive(f.parent), true, 'choosing must not disable the continuation before it runs')
  await f.preStep(f.messages[0])
  await f.end()
  assert.equal(f.mode.isActive(f.parent), false)
})

test('unfinished children retain a completed parent task, while cancelling that task leaves ordinary mode', async t => {
  const f = await fixture(t)
  await f.preStep(f.enter())
  f.session('worker', 'root')
  f.emit('subagent/start', { id: 'worker', parentSessionId: 'root', runId: 'work-1' })
  await f.end()
  assert.equal(f.mode.isActive(f.parent), true)
  f.emit('subagent/end', { id: 'worker', runId: 'work-1' })
  await f.preStep()
  await f.end()
  assert.equal(f.mode.isActive(f.parent), false)
  await f.preStep(f.enter())
  f.emit('subagent/start', { id: 'worker', parentSessionId: 'root', runId: 'work-2' })
  await f.end('aborted')
  assert.equal(f.mode.isActive(f.parent), false)
})

test('gated persists between tasks; always is active before entry but explicit off wins', async t => {
  const gated = await fixture(t, { collaboration: 'gated' })
  assert.equal(gated.mode.isActive(gated.parent), false)
  await gated.preStep(gated.enter())
  await gated.end()
  assert.equal(gated.mode.isActive(gated.parent), true)
  const always = await fixture(t, { collaboration: 'always' })
  assert.equal(always.mode.isActive(always.parent), true)
  assert.equal((await always.preStep()).messages.length, 2)
  assert.equal(always.parent.snapshotEvents().some(event => event.type === 'subagent/model-selection-policy'), false)
  always.enter('pstack-off')
  assert.equal(always.mode.isActive(always.parent), false)
  assert.equal((await always.preStep()).messages.length, 1)
})

test('reload honors a saved automatic exit and expires an ended legacy per-task session without granting permission', async t => {
  const f = await fixture(t)
  await f.preStep(f.enter()); await f.end()
  const restored = registerModeTracking(f.ctx, normalizeConfig({ collaboration: 'per-task' }), createModeState())
  assert.equal(restored.isActive(f.parent), false)
  const past = f.session('legacy')
  past.append('user/message', { id: 'past-entry', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' } })
  // Simulate a pre-fix log that ended without an automatic exit marker.
  past.snapshotEvents().push({ type: 'turn/end', data: { reason: { kind: 'completed' } }, seq: 1 })
  const next = registerModeTracking(f.ctx, normalizeConfig({ collaboration: 'per-task' }), createModeState())
  assert.equal(next.isActive(past), false)
  assert.equal(past.snapshotEvents().some(event => event.type === 'subagent/model-selection-policy'), false)
})

test('an old turn cannot close a newer entry or write an exit after disposal', async t => {
  const f = await fixture(t)
  await f.preStep(f.enter())
  f.parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.enter('work-mode')
  await Promise.resolve()
  assert.equal(f.mode.isActive(f.parent), true)
  f.parent.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const count = f.parent.snapshotEvents().length
  f.emit('session/disposed', f.parent)
  await Promise.resolve()
  assert.equal(f.parent.snapshotEvents().length, count)
  assert.equal(f.mode.isActive(f.parent), false)
})

test('installed host supports durable task exit and bounded candidate/review stages', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async () => {
  const root = process.env.DSH_HOST_MODULE_ROOT.replace(/\/?$/, '/')
  const host = name => import(pathToFileURL(root + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const sessionApi = await host('dsh-session')
  const ctx = new Context()
  let sessions, create
  if (sessionApi.SessionStore) {
    sessions = new sessionApi.SessionStore(ctx)
    create = id => sessions.create(id)
  } else {
    // 0.3 splits mutable sessions/store from immutable session contracts.
    const { SessionStore } = await host('dsh-session-store')
    const { SessionDataService, ArraySessionData } = await host('dsh-session-data')
    const data = new SessionDataService(ctx)
    sessions = new SessionStore(ctx)
    await Promise.resolve()
    create = id => {
      const memory = new ArraySessionData({ header: sessionApi.buildSessionHeader(id), events: [], inheritedEventCount: 0 }, data)
      const session = sessions.prepare(memory, { mode: 'create' })
      sessions.enter(session); sessions.announce(session); return session
    }
  }
  const state = createModeState(), mode = registerModeTracking(ctx, normalizeConfig({ collaboration: 'per-task' }), state)
  ctx.provide('subagentModelSelection', { allowedRoutes: () => [{ provider: 'demo', model: 'authorized' }] })
  const session = create('native-task-scope')
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [{ type: 'text', text: 'Read-only scoped work' }] }, { surfaceOp: 'append' })
  assert.equal(mode.isActive(session), true)
  assert.deepEqual(sessionAuthorization({ session }, undefined, ctx).routes, ['demo/authorized'])
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await Promise.resolve()
  assert.equal(mode.isActive(session), false)
  assert.equal(state.query(session.id).mode, 'off')
  assert.equal(session.deriveMessages().at(-1).source.name, 'pstack-off')
  assert.ok(session.snapshotEvents().every(event => !event.type.startsWith('pstack/')))
  assert.ok(session.snapshotEvents().every(event => event.type !== 'subagent/model-selection-policy'))
  const { ToolsService } = await host('dsh-tools')
  const { agentEvents } = await host('dsh-agent')
  ctx.provide('systemPrompt', { tools: () => () => {} })
  const tools = new ToolsService(ctx)
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  tools.setRoot(new NativeToolRegistry())
  const panel = registerCollaboration(ctx, { discussionAgents: 3, runtime: { isActive: mode.isActive, canList: mode.canList, retain: mode.retain, release: mode.release, query: () => null } })
  const agent = { id: 'native-lead', sessionId: session.id, session, ctx }
  assert.deepEqual(tools.getAll(agent), [])
  ctx.emit('agent/inbox/claimed', { agent, message: { source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' } } })
  assert.equal(mode.isActive(session), false, 'claiming an instruction does not authorize execution')
  assert.deepEqual(tools.getAll(agent).map(tool => tool.name), ['pstack_collaboration'])
  session.append('user/message', { id: 'second-entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  const call = (args, callId = 'work') => tools.get('pstack_collaboration', agent).execute(args, { agent, callId, signal: new AbortController().signal })
  await call({ action: 'start', title: 'Three candidates' })
  for (const id of ['a', 'b', 'c']) {
    const child = create(`native-${id}`)
    const exec = { agent, name: 'subagent', arguments: { name: id }, token: Symbol(id) }
    assert.equal(tools.checkGuards(exec), undefined)
    await agentEvents(ctx, agent).waterfall('tools/execute', exec, async () => {
      ctx.emit('subagent/start', { id: child.id, parentSessionId: session.id, runId: id })
      ctx.emit('subagent/end', { id: child.id, parentSessionId: session.id, runId: id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: `Candidate ${id}` }] })
      return { isError: false, value: {}, content: [] }
    })
  }
  assert.equal(tools.checkGuards({ agent, name: 'subagent', arguments: {}, token: Symbol('fourth') }).info.code, 'PSTACK_PARTICIPANT_LIMIT')
  await call({ action: 'finish', groupId: 'work', summary: 'Three candidate results' })
  await call({ action: 'start', phase: 'review', title: 'One reviewer' }, 'review')
  const judge = create('native-judge'), exec = { agent, name: 'subagent', arguments: {}, token: Symbol('judge') }
  assert.equal(tools.checkGuards(exec), undefined)
  await agentEvents(ctx, agent).waterfall('tools/execute', exec, async () => {
    ctx.emit('subagent/start', { id: judge.id, parentSessionId: session.id, runId: 'judge' })
    ctx.emit('subagent/end', { id: judge.id, parentSessionId: session.id, runId: 'judge', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Compared all three candidates' }] })
    return { isError: false, value: {}, content: [] }
  })
  await call({ action: 'finish', groupId: 'review', summary: 'Review complete' })
  assert.equal(panel.query(session.id, 'review').agents.length, 1)
  ctx.emit('agent/inbox/claimed', { agent, message: { source: { kind: 'skill-invocation', name: 'pstack-off', form: 'instructions' } } })
  assert.deepEqual(tools.getAll(agent), [])
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await Promise.resolve()
  assert.equal(mode.isActive(session), false)
})

test('run ledger follows runtime boundaries, native children and scheduled workers without invoking tools or models', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-host-'))
  const previous = process.env.PSTACK_RUNS_ROOT
  process.env.PSTACK_RUNS_ROOT = root
  t.after(async () => {
    if (previous === undefined) delete process.env.PSTACK_RUNS_ROOT
    else process.env.PSTACK_RUNS_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  const f = await fixture(t)
  const calls = []
  const get = f.ctx.get
  f.ctx.get = name => {
    if (name === 'llm') return { call: () => calls.push('model') }
    if (name === 'tools') return { ...get(name), execute: () => calls.push('tool') }
    return get(name)
  }
  for (const tool of f.definitions.values()) tool.execute = () => calls.push(tool.name)
  const cwd = f.parent.header.cwd
  const read = async task => JSON.parse(await readFile(join(runDirectory(cwd, root), task + '.json')))
  const answer = (session, inputTokens) => session.append('assistant/message', { turn: 1, step: 1,
    usage: { inputTokens, outputTokens: 2 }, message: { source: { provider: 'demo', model: 'actual' }, content: ['PRIVATE'] } })
  await f.preStep(f.enter())
  const taskId = f.runtime.taskId(f.parent)
  answer(f.parent, 10)
  const child = f.session('native', 'root')
  child.header.agentPreset = 'pstack-readonly'
  answer(child, 999)
  child.isOwnSeq = seq => seq > 0
  f.emit('subagent/start', { id: child.id, parentSessionId: 'root', runId: 'first' })
  answer(child, 20)
  f.emit('subagent/end', { id: child.id, runId: 'first', stopReason: 'completed' })
  const job = { id: 'task-1', coordinatorTaskId: taskId, batchId: 'batch-1', sessionId: 'worker', status: 'running', prompt: 'PRIVATE' }
  f.runtime.recordWorkers([job])
  const worker = f.session('worker')
  answer(worker, 30)
  const nested = f.session('nested', 'worker')
  f.emit('subagent/start', { id: nested.id, parentSessionId: worker.id, runId: 'nested-run' })
  answer(nested, 40)
  nested.append('turn/end', { reason: { kind: 'completed' } })
  worker.append('turn/end', { reason: { kind: 'completed' } })
  f.runtime.recordWorkers([{ ...job, status: 'completed' }])
  const closeout = await f.runtime.closeout(f.agent, 'read-only')
  await f.end()
  await f.preStep(f.enter())
  const second = f.runtime.taskId(f.parent)
  answer(f.parent, 4)
  await f.end('aborted')
  await f.runtime.flushRuns()
  const run = await read(taskId)
  assert.equal(run.complete, true)
  assert.equal(run.tokens.total, 108)
  assert.deepEqual(run.sessions.map(s => [s.role, s.parentSession]), [
    ['root', null], ['subagent', 'root'], ['worker', 'root'], ['subagent', 'worker']])
  assert.equal(run.sessions[3].batchId, 'batch-1')
  assert.deepEqual(run.sessions[0].closeout, [closeout.verdict])
  assert.equal(run.sessions[1].preset, 'pstack-readonly')
  assert.equal(run.sessions[0].skills[0].name, 'pstack')
  assert.doesNotMatch(JSON.stringify(run), /PRIVATE/)
  assert.equal((await read(second)).tokens.total, 6)
  assert.equal((await read(second)).sessions[0].status, 'aborted')
  assert.deepEqual(calls, [])
  assert.equal(f.messages.length, 0)
})

test('the runLedger setting disables runtime recording while the default stays enabled', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-setting-'))
  const previous = process.env.PSTACK_RUNS_ROOT
  process.env.PSTACK_RUNS_ROOT = root
  t.after(async () => {
    if (previous === undefined) delete process.env.PSTACK_RUNS_ROOT
    else process.env.PSTACK_RUNS_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  const off = await fixture(t, { runLedger: false })
  await off.preStep(off.enter())
  off.parent.append('assistant/message', { turn: 1, step: 1,
    usage: { inputTokens: 5, outputTokens: 2 },
    message: { source: { provider: 'demo', model: 'actual' }, content: [{ type: 'text', text: 'PRIVATE' }] } })
  await off.runtime.flushRuns()
  const disabledDir = runDirectory(off.parent.header.cwd, root)
  assert.deepEqual(await readdir(disabledDir).catch(() => []), [])
  const on = await fixture(t)
  await on.preStep(on.enter())
  on.parent.append('assistant/message', { turn: 1, step: 1,
    usage: { inputTokens: 5, outputTokens: 2 },
    message: { source: { provider: 'demo', model: 'actual' }, content: [{ type: 'text', text: 'PRIVATE' }] } })
  await on.runtime.flushRuns()
  const enabledDir = runDirectory(on.parent.header.cwd, root)
  assert.equal((await readdir(enabledDir)).length, 1)
})
