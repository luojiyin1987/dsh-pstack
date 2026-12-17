import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerCollaboration } from '../lib/collaboration.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { configRevision } from '../lib/settings-persistence.mjs'
import { normalizeConfig, renderSettings } from '../lib/settings.mjs'

function fixture(options = {}) {
  const listeners = new Map()
  const sessions = new Map()
  let tool, registration
  const sent = []
  const guards = []
  let sendError = false
  const emit = (name, ...args) => listeners.get(name)?.(...args)
  const ctx = {
    on: (name, callback) => listeners.set(name, callback),
    get: name => name === 'sessions' ? { get: id => sessions.get(id), list: () => [...sessions.values()] }
      : name === 'tools' ? { register: (definition, options) => { tool = definition; registration = options },
        ...(options.legacyHooks ? {} : { guard: guard => { guards.push(guard) } }) }
      : name === 'agents' ? { get: id => sessions.has(id) ? { send: (...args) => { if (sendError) throw new Error('delivery failed'); sent.push(args) } } : undefined } : undefined,
  }
  const session = (id, seed = [], inherited = 0) => {
    const log = [...seed]
    const value = { id, header: {}, snapshotEvents: () => log,
      isOwnSeq: seq => seq >= inherited,
      deriveMessages: () => [{ source: { kind: 'skill-invocation', name: 'pstack' } }],
      append(type, data) {
        const event = { type, data, seq: log.length, time: Date.now() }
        log.push(event)
        emit('session/event', value, event)
        return event
      },
    }
    sessions.set(id, value)
    emit('session/created', value)
    return value
  }
  const parent = session('parent')
  const panel = registerCollaboration(ctx, options)
  const call = (args, id = 'panel-1', owner = parent) => tool.execute(args, {
    agent: { session: owner }, callId: id, signal: new AbortController().signal,
  })
  const startChild = (id, runId = `run-${id}`, owner = parent) => {
    const child = session(id)
    owner.append('subagent/catalog', { childId: id, name: id, label: `Task ${id}`, version: 3 })
    emit('subagent/start', { parentSessionId: owner.id, id, runId, local: true, provider: 'local' })
    return child
  }
  const endChild = (id, stopReason = 'completed', blocks = [{ type: 'text', text: `Result ${id}` }], runId = `run-${id}`) =>
    emit('subagent/end', { parentSessionId: parent.id, id, runId, stopReason, lastAssistantMessage: blocks })
  const dispatch = async (args, body, owner = parent, name = 'subagent') => {
    const exec = { agent: { session: owner }, name, arguments: args, token: {}, signal: new AbortController().signal }
    let result
    try {
      const policy = await emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
      const denial = policy.kind === 'allow' ? guards.map(guard => guard(exec)).find(Boolean) : policy
      result = denial ? { isError: true, error: { message: denial.reason, info: denial.info } }
        : await emit('tools/execute', exec, body)
    } catch (error) { result = { isError: true, error: { message: error.message, info: error.info } } }
    emit('tools/result', exec, result)
    return result
  }
  return { ctx, emit, session, parent, panel, call, startChild, endChild, dispatch, guards, tool: () => tool, registration: () => registration, sent, failSend: () => { sendError = true } }
}

test('an empty failed discussion can be cancelled without claiming its required participants finished', async () => {
  const f = fixture({ discussionAgents: 3, humanConfirmation: true })
  await f.call({ action: 'start', title: 'Failed starts', participants: 2 })
  await assert.rejects(f.call({ action: 'finish', groupId: 'panel-1', summary: 'No actual participants' }), /requires 2 distinct agents; observed 0/)
  await assert.rejects(f.call({ action: 'cancel', groupId: 'wrong', summary: 'Wrong session/group' }), /No active/)
  await assert.rejects(f.call({ action: 'cancel', groupId: 'panel-1' }), /Explain why/)
  assert.deepEqual(await f.call({ action: 'cancel', groupId: 'panel-1', summary: 'Duplicate names prevented all startups; checks not performed' }), { groupId: 'panel-1', status: 'cancelled' })
  const cancelled = f.panel.query('parent', 'panel-1')
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.agents.length, 0)
  assert.equal(cancelled.humanChoice, undefined)
  assert.match(cancelled.summary, /checks not performed/)
  assert.equal((await f.call({ action: 'start', title: 'Corrected round', participants: 2 }, 'panel-2')).status, 'running')
})

for (const legacyHooks of [false, true]) test(`cancellation cannot bypass a pending startup or existing participant (legacy=${legacyHooks})`, async () => {
  const f = fixture({ discussionAgents: 2, legacyHooks })
  await f.call({ action: 'start', title: 'Startup in flight', participants: 2 })
  let release
  const waiting = new Promise(resolve => { release = resolve })
  const start = f.dispatch({ name: 'first' }, async () => {
    await waiting
    f.startChild('first')
    return { isError: false }
  })
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(f.call({ action: 'cancel', groupId: 'panel-1', summary: 'Must not release an admitted startup' }), /Only an empty/)
  release(); await start
  await assert.rejects(f.call({ action: 'cancel', groupId: 'panel-1', summary: 'Running child remains' }), /Only an empty/)
  f.endChild('first')
  await assert.rejects(f.call({ action: 'cancel', groupId: 'panel-1', summary: 'Completed child still counts' }), /Only an empty/)
})

for (const legacyHooks of [false, true]) test(`readonly rejection takes priority over quota and consumes no participant slot (legacy=${legacyHooks})`, async () => {
  const f = fixture({ discussionAgents: 2, legacyHooks })
  await f.call({ action: 'start', title: 'GUARD-2-SLOTS-V2', participants: 2 })
  const first = f.startChild('first')
  first.header.agentPreset = 'pstack-readonly'
  const attempt = () => f.dispatch({ name: 'nested' }, async () => assert.fail('nested child must not start'), first, 'pstack_delegate')
  assert.equal((await attempt()).error.info.code, 'PSTACK_READONLY')
  f.endChild(first.id)
  const second = await f.dispatch({ name: 'second' }, async () => { f.startChild('second'); return { isError: false } }, f.parent, 'pstack_delegate')
  assert.equal(second.isError, false)
  assert.equal((await attempt()).error.info.code, 'PSTACK_READONLY')
  f.endChild('second')
  assert.equal((await f.dispatch({ name: 'third' }, async () => assert.fail('quota must remain enforced'))).error.info.code, 'PSTACK_PARTICIPANT_LIMIT')
  assert.equal((await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Two legitimate participants only' })).status, 'completed')
})

for (const codeChanged of [false, true]) test(`automatic closeout infers read-only scope for policy observations but retains changed-code checks (changed=${codeChanged})`, async () => {
  const calls = [], audit = { codeChanged, verificationRequired: false, verification: null, issues: [{ kind: 'policy', code: 'PSTACK_READONLY', message: 'Readonly boundary enforced' }] }
  const runtime = { query: () => audit, closeout: async (_agent, kind) => {
    calls.push(kind); audit.closeout = { kind, verdict: codeChanged ? 'NOT_VERIFIED' : 'VERIFIED' }
  } }
  const f = fixture({ discussionAgents: 1, runtime })
  await f.call({ action: 'start', title: 'Policy-only closeout' })
  f.startChild('researcher'); f.endChild('researcher')
  const result = await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Research completed' })
  assert.deepEqual(calls, [codeChanged ? 'code' : 'read-only'])
  assert.equal(result.status, codeChanged ? 'not-verified' : 'completed')
})

for (const legacyHooks of [false, true]) test(`discussion cap reserves concurrent startups and refuses the fourth participant before execution (legacy=${legacyHooks})`, async () => {
  const f = fixture({ discussionAgents: 3, legacyHooks })
  await f.call({ action: 'start', title: 'Three coder limit' })
  let release, started = 0
  const ready = new Promise(resolve => { release = resolve })
  const running = ['a', 'b', 'c'].map(id => f.dispatch({ name: id }, async () => {
    started++
    await ready
    f.startChild(id); f.endChild(id)
    return { isError: false }
  }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(started, 3)
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 0)
  await assert.rejects(f.call({ action: 'finish', groupId: 'panel-1', summary: 'Premature' }), /still starting/)
  const forbidden = await f.dispatch({ name: 'd' }, async () => { started++; f.startChild('d'); return { isError: false } })
  assert.equal(forbidden.isError, true)
  assert.equal(forbidden.error.info.code, 'PSTACK_PARTICIPANT_LIMIT')
  assert.match(forbidden.error.message, /最多 3/)
  assert.equal(started, 3)
  release(); assert.ok((await Promise.all(running)).every(result => !result.isError))
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 3)
  // Completed seats still belong to this round; completing a worker is not an
  // invitation to add a fourth distinct proposal to the same discussion.
  assert.equal((await f.dispatch({ name: 'd' }, async () => { throw new Error('must not execute') })).error.info.code, 'PSTACK_PARTICIPANT_LIMIT')
  assert.equal((await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Three real results' })).status, 'completed')
  await f.call({ action: 'start', title: 'A separate next round' }, 'panel-2')
  assert.equal((await f.dispatch({ name: 'd' }, async () => { f.startChild('d'); return { isError: false } })).isError, false)
})

test('three proposal seats and one later judge are separate bounded stages, each able to finish', async () => {
  const f = fixture({ discussionAgents: 3 })
  await f.call({ action: 'start', phase: 'work', title: 'Candidate proposals' })
  for (const id of ['a', 'b', 'c']) {
    assert.equal((await f.dispatch({ name: id }, async () => { f.startChild(id); f.endChild(id); return { isError: false } })).isError, false)
  }
  await assert.rejects(f.call({ action: 'start', phase: 'review', title: 'Premature judge' }, 'review'), /current collaboration/)
  await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Three alternatives, judge next' })
  await f.call({ action: 'start', phase: 'review', title: 'Independent judge' }, 'review')
  assert.equal(f.panel.query('parent', 'review').targetCount, 1)
  assert.equal(f.panel.query('parent', 'review').participantLimit, 3)
  assert.equal((await f.dispatch({ name: 'judge' }, async () => { f.startChild('judge'); f.endChild('judge'); return { isError: false } })).isError, false)
  assert.equal((await f.dispatch({ name: 'extra-judge' }, async () => { throw new Error('must not run') })).isError, true)
  assert.equal((await f.call({ action: 'finish', groupId: 'review', summary: 'Judge compared the alternatives' })).status, 'completed')
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 3)
  assert.equal(f.panel.query('parent', 'review').agents.length, 1)
  await f.call({ action: 'start', participants: 2, title: 'Final two slices' }, 'tail')
  f.startChild('slice-1'); f.endChild('slice-1'); f.startChild('slice-2'); f.endChild('slice-2')
  assert.equal((await f.call({ action: 'finish', groupId: 'tail', summary: 'Final partial stage' })).status, 'completed')
})

test('stage counts cannot exceed the configured ceiling, even for a review stage', async () => {
  const f = fixture({ discussionAgents: 3 })
  for (const participants of [0, 4, 5, 1.5, '1']) {
    await assert.rejects(f.call({ action: 'start', phase: 'review', participants, title: 'Invalid capacity' }), /integer from 1 to 3/)
    assert.equal(f.panel.query('parent', 'panel-1'), null)
  }
})

test('published participants replace their reserved seats without double counting and descendant delegation shares the round cap', async () => {
  const f = fixture({ discussionAgents: 3 })
  await f.call({ action: 'start', title: 'Catalog before tool return' })
  let release
  const wait = new Promise(resolve => { release = resolve })
  const running = ['a', 'b', 'c'].map(id => f.dispatch({ name: id }, async () => {
    f.startChild(id)
    await wait
    return { isError: false }
  }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 3)
  const nested = await f.dispatch({ name: 'nested' }, async () => { throw new Error('must not execute') }, f.ctx.get('sessions').get('a'))
  assert.equal(nested.error.info.code, 'PSTACK_PARTICIPANT_LIMIT')
  release(); assert.ok((await Promise.all(running)).every(result => !result.isError))
})

test('failed startup and a later policy rejection release seats, and caps stay isolated between sessions', async () => {
  const f = fixture({ discussionAgents: 1 })
  await f.call({ action: 'start', title: 'One seat' })
  assert.equal((await f.dispatch({ name: 'failed' }, async () => { throw new Error('startup failed') })).isError, true)
  const prepared = { agent: { session: f.parent }, name: 'subagent', arguments: {}, token: {} }
  assert.equal(f.guards[0](prepared), undefined)
  f.emit('tools/result', prepared, { isError: true }) // Denied after admission, before dispatch.
  assert.equal((await f.dispatch({}, async () => { f.startChild('automatic-name'); return { isError: false } })).isError, false)
  const other = f.session('other-parent')
  await f.call({ action: 'start', title: 'Independent seat' }, 'other-round', other)
  assert.equal((await f.dispatch({ name: 'other-child' }, async () => { f.startChild('other-child', 'other-run', other); return { isError: false } }, other)).isError, false)
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 1)
  assert.equal(f.panel.query('other-parent', 'other-round').agents.length, 1)
})

test('human confirmation waits for a real choice, gates tools and submits exactly one follow-up', async () => {
  const f = fixture({ humanConfirmation: true, discussionAgents: 3 })
  await f.call({ action: 'start', title: 'Three proposals' })
  f.startChild('a'); f.endChild('a')
  await assert.rejects(f.call({ action: 'finish', groupId: 'panel-1', summary: 'Too few' }), /requires 3/)
  for (const id of ['b', 'c']) { f.startChild(id); f.endChild(id) }
  const result = await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Compare three proposals', selected: ['a'], selectionReason: 'Model recommendation' })
  assert.equal(result.status, 'awaiting-user')
  assert.deepEqual(f.panel.query('parent', 'panel-1').selected, [])
  f.parent.append('turn/end', { reason: { kind: 'cancelled' } })
  assert.equal(f.panel.query('parent', 'panel-1').status, 'awaiting-user')
  assert.equal((await f.emit('tools/pre-execute', { agent: { session: f.parent }, name: 'write' }, async () => ({ kind: 'allow' }))).kind, 'deny')
  assert.throws(() => f.panel.select('other-parent', 'panel-1', 'b'), /不在等待/)
  assert.throws(() => f.panel.select('parent', 'panel-1', 'missing'), /只能选择/)
  const chosen = f.panel.select('parent', 'panel-1', 'b')
  assert.equal(chosen.humanChoice, 'b')
  assert.deepEqual(chosen.selected, ['b'])
  assert.equal(f.sent.length, 1)
  assert.equal((await f.emit('tools/pre-execute', { agent: { session: f.parent }, name: 'write' }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.match(f.sent[0][0].content[0].text, /agentId=b/)
  assert.deepEqual(f.sent[0].slice(1), ['next-step', true])
  assert.throws(() => f.panel.select('parent', 'panel-1', 'a'), /已经选择/)
  assert.equal(f.sent.length, 1)
  assert.equal(f.parent.snapshotEvents().some(event => event.type.startsWith('pstack/')), false)
})

test('failed choice delivery leaves confirmation pending and failed proposals cannot be selected', async () => {
  const f = fixture({ humanConfirmation: true, discussionAgents: 2 })
  await f.call({ action: 'start', title: 'Two proposals' })
  f.startChild('a'); f.endChild('a')
  f.startChild('b'); f.endChild('b', 'error')
  await f.call({ action: 'finish', groupId: 'panel-1', summary: 'One viable proposal' })
  assert.throws(() => f.panel.select('parent', 'panel-1', 'b'), /只能选择/)
  f.failSend()
  assert.throws(() => f.panel.select('parent', 'panel-1', 'a'), /delivery failed/)
  assert.equal(f.panel.query('parent', 'panel-1').status, 'awaiting-user')
  assert.deepEqual(f.panel.query('parent', 'panel-1').selected, [])
})

test('discussion settings default to three and clamp invalid persisted counts without enabling confirmation', () => {
  assert.equal(normalizeConfig({}).discussionAgents, 3)
  assert.equal(normalizeConfig({}).humanConfirmation, false)
  for (const count of [0, 6, 1.5, '3']) assert.equal(normalizeConfig({ discussionAgents: count }).discussionAgents, 3)
  for (const count of [1, 5]) assert.equal(normalizeConfig({ discussionAgents: count, humanConfirmation: true }).discussionAgents, count)
  assert.match(renderSettings(normalizeConfig({ humanConfirmation: true, discussionAgents: 5 }), []), /participant limit: 5 per stage/)
})

test('settings API validates integer discussion counts and selection API binds session, round and child', async () => {
  const f = fixture({ humanConfirmation: true, discussionAgents: 1 })
  await f.call({ action: 'start', title: 'One proposal' })
  f.startChild('a'); f.endChild('a')
  await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Ready' })
  let handler, saved
  registerConfigRoute({ ...f.ctx, fiber: { entry: {} }, effect() {}, get: key => key === 'webServer' ? { register: spec => { handler = spec.handler } }
    : key === 'configEditor' ? { edit: async (_entry, change) => { saved = change({}) } } : f.ctx.get(key) }, normalizeConfig({}), f.panel)
  const request = async (url, body) => {
    if (url.endsWith('/config')) body = { revision: configRevision({}), ...body }
    let status, data
    await handler({ method: 'POST', url, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
      { writeHead: code => { status = code }, end: bytes => { data = JSON.parse(bytes) } })
    return { status, data }
  }
  for (const count of [0, 6, 2.5, '3']) assert.equal((await request('/api/dsh-pstack/config', { discussionAgents: count })).status, 400)
  assert.equal((await request('/api/dsh-pstack/config', { discussionAgents: 5, humanConfirmation: true })).status, 200)
  assert.equal(saved.discussionAgents, 5); assert.equal(saved.humanConfirmation, true)
  assert.equal((await request('/api/dsh-pstack/collaboration/select', { session: 'wrong', group: 'panel-1', agent: 'a' })).status, 409)
  assert.equal((await request('/api/dsh-pstack/collaboration/select', { session: 'parent', group: 'panel-1', agent: 'a' })).status, 200)
  assert.equal(f.sent.length, 1)
})

test('three real participants stream public text and tools, then receive an evidenced selection below the columns', async () => {
  const f = fixture()
  assert.deepEqual(await f.call({ action: 'start', title: '并行评审' }), { groupId: 'panel-1', status: 'running' })
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 0)
  assert.equal(f.panel.query('another-parent', 'panel-1'), null)
  const children = ['agent-a', 'agent-b', 'agent-c'].map(id => f.startChild(id))
  const child = children[0]
  child.append('request/context', { provider: 'provider-a', model: 'model-a' })
  f.emit('agent/assistant-stream', { agent: { session: child }, frame: { type: 'start', attemptId: 'attempt', revision: 1 } })
  const chunk = (revision, type, text) => f.emit('agent/assistant-stream', { agent: { session: child },
    frame: { type: 'chunk', attemptId: 'attempt', revision, chunk: { type, text } } })
  chunk(2, 'reasoning-delta', 'PRIVATE REASONING')
  chunk(3, 'text-delta', '正在核对接口')
  chunk(3, 'text-delta', 'DUPLICATE')
  chunk(4, 'tool-call-delta', 'SECRET ARGUMENT')
  child.append('tool/call', { callId: 't-1', name: 'read', arguments: 'PRIVATE PATH AND CONTENT' })
  child.append('tool/result', { message: { source: { callId: 't-1' }, content: [{ type: 'text', text: 'PRIVATE TOOL OUTPUT' }] } })
  let view = f.panel.query('parent', 'panel-1')
  assert.equal(view.agents.length, 3)
  assert.equal(view.agents[0].progress, '正在核对接口')
  assert.equal(view.agents[0].model, 'provider-a/model-a')
  assert.equal(view.agents[0].activity[0].status, 'completed')
  assert.ok(!JSON.stringify(view).includes('PRIVATE'))
  assert.ok(!JSON.stringify(view).includes('SECRET'))
  assert.ok(!JSON.stringify(view).includes('DUPLICATE'))
  await assert.rejects(f.call({ action: 'finish', groupId: 'panel-1', summary: 'Too early' }), /not settled/)
  child.append('assistant/message', { message: { content: [{ type: 'reasoning', text: 'PRIVATE REASONING' }, { type: 'text', text: '接口检查通过' }] } })
  f.endChild('agent-a')
  f.endChild('agent-b', 'error', [{ type: 'text', text: '接口不支持，无法完成' }])
  f.endChild('agent-c')
  await assert.rejects(f.call({ action: 'finish', groupId: 'panel-1', summary: 'Pick', selected: ['agent-b'], selectionReason: 'invalid' }), /completed members/)
  await assert.rejects(f.call({ action: 'finish', groupId: 'panel-1', summary: 'Pick', selected: ['agent-a'] }), /Explain/)
  await f.call({ action: 'finish', groupId: 'panel-1', summary: '采用 A 并补充 C 的边界检查。B 未完成。', selected: ['agent-a'], selectionReason: 'A 提供了可重跑的验证，且改动范围最小。' })
  view = f.panel.query('parent', 'panel-1')
  assert.equal(view.status, 'completed')
  assert.deepEqual(view.selected, ['agent-a'])
  assert.equal(view.agents[1].status, 'error')
  assert.equal(view.agents[0].conclusion, 'Result agent-a')
  assert.ok(!JSON.stringify(view).includes('PRIVATE'))
  child.append('request/context', { provider: 'unrelated', model: 'later-run' })
  child.append('assistant/message', { message: { content: [{ type: 'text', text: 'A later task outside the panel' }] } })
  assert.equal(f.panel.query('parent', 'panel-1').agents[0].model, 'provider-a/model-a')
  assert.equal(f.panel.query('parent', 'panel-1').agents[0].progress, '接口检查通过')
  view.agents.length = 0
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 3)
})

test('lifecycle epochs, separate rounds, interruptions and explicit exit stay distinct', async () => {
  const f = fixture()
  await f.call({ action: 'start', title: 'Round one' })
  const child = f.startChild('agent-a')
  await assert.rejects(f.call({ action: 'start', title: 'overlap' }, 'other-panel'), /current collaboration/)
  f.endChild('agent-a', 'aborted')
  await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Agent A 已取消，未验证。' })
  await f.call({ action: 'start', title: 'Round two' }, 'panel-2')
  f.emit('subagent/start', { parentSessionId: 'parent', id: child.id, runId: 'second-run' })
  f.endChild('agent-a', 'completed') // A late end from the old run cannot settle a new run.
  assert.equal(f.panel.query('parent', 'panel-2').agents[0].status, 'running')
  f.parent.append('user/message', { source: { kind: 'skill-invocation', name: 'pstack-off' } })
  assert.equal(f.panel.query('parent', 'panel-2').status, 'exited')
  assert.equal(f.panel.query('parent', 'panel-2').agents[0].status, 'running')
  assert.equal(f.panel.query('parent', 'panel-1').status, 'completed')
  f.endChild('agent-a', 'aborted', [], 'second-run')
  assert.equal(f.panel.query('parent', 'panel-2').agents[0].status, 'cancelled')
  await f.call({ action: 'start', title: 'Round three' }, 'panel-3')
  f.parent.append('turn/end', { reason: { kind: 'cancelled' } })
  assert.equal(f.panel.query('parent', 'panel-3').status, 'interrupted')
})

test('the panel is live presentation only and never writes a custom event type', async () => {
  const f = fixture()
  await f.call({ action: 'start', title: 'Live only' })
  f.startChild('agent-a')
  f.endChild('agent-a')
  await f.call({ action: 'finish', groupId: 'panel-1', summary: 'Verified result' })
  // A custom event type cannot carry the `ignorable` marker through
  // Session.append(), so writing one made the whole log unreadable to this
  // harness. The panel therefore keeps its state in memory and leaves the log alone.
  assert.ok(f.parent.snapshotEvents().every(event => !String(event.type).startsWith('pstack/')))
  assert.equal(f.panel.query('parent', 'panel-1').summary, 'Verified result')
  // A reload starts empty rather than replaying, and never inherits another session.
  const restored = registerCollaboration(f.ctx)
  assert.equal(restored.query('parent', 'panel-1'), null)
  f.session('fork', f.parent.snapshotEvents(), f.parent.snapshotEvents().length)
  assert.equal(restored.query('fork', 'panel-1'), null)
  f.emit('session/disposed', f.parent)
  assert.equal(restored.query('parent', 'panel-1'), null)
})

test('the panel API requires the exact session and refuses mutations', async () => {
  const f = fixture()
  await f.call({ action: 'start', title: 'Authenticated route' })
  let handler, route
  registerConfigRoute({ get: key => key === 'webServer' ? { register: spec => { route = spec; handler = spec.handler } } : undefined,
    effect: () => {} }, normalizeConfig({}), f.panel)
  assert.equal(route.auth, 'required')
  const request = async (session, method = 'GET') => {
    let status, data
    await handler({ url: `/api/dsh-pstack/collaboration?session=${session}&group=panel-1`, method },
      { writeHead: value => { status = value }, end: value => { data = JSON.parse(value) } })
    return { status, data }
  }
  assert.equal((await request('parent')).data.group.title, 'Authenticated route')
  assert.equal((await request('other')).status, 404)
  assert.equal((await request('parent', 'POST')).status, 405)
})

test('a plugin reload starts empty and never replays the previous panel', async () => {
  const f = fixture()
  await f.call({ action: 'start', title: 'In flight' })
  f.startChild('agent-a')
  // Nothing is written to the log, so a reload has nothing to replay. That is the
  // price of never emitting an unmarked custom event type, and it is the right
  // trade: a replayed panel is worth less than a readable session.
  const restored = registerCollaboration(f.ctx)
  assert.equal(restored.query('parent', 'panel-1'), null)
  // The live instance keeps what it folded in memory; registering a second
  // instance replaces the listeners, which this fixture models faithfully.
  assert.equal(f.panel.query('parent', 'panel-1').agents[0].status, 'running')
})

test('unsupported hosts advertise an honest fallback; tool activation respects mode and child ownership', () => {
  const unavailable = registerCollaboration({ get: () => undefined })
  assert.equal(unavailable.enabled, false)
  const settings = normalizeConfig({})
  assert.match(renderSettings(settings, [], false), /live panels are unavailable/)
  assert.match(renderSettings(settings, [], true), /pstack_collaboration.*available/)
  const f = fixture()
  assert.equal(f.registration().when({ agent: { session: f.parent } }), true)
  assert.equal(f.registration().when({ agent: { session: { ...f.parent, header: { origin: 'subagent' } } } }), false)
  assert.equal(f.registration().when({ agent: { session: { ...f.parent,
    deriveMessages: () => [{ source: { kind: 'skill-invocation', name: 'pstack-off' } }] } } }), false)
})

test('native DSH Tool registry, SessionStore and event carrier support live collaboration without log writes', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const root = process.env.DSH_HOST_MODULE_ROOT.replace(/\/?$/, '/')
  const host = name => import(pathToFileURL(root + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session')
  if (!SessionStore) { t.skip('Requires the legacy 0.2 SessionStore/policy API; current host task/guard coverage is in task-scope.test.mjs'); return }
  const { ToolsService } = await host('dsh-tools')
  const { agentEvents } = await host('dsh-agent')
  const ctx = new Context()
  const sessions = new SessionStore(ctx)
  ctx.provide('systemPrompt', { tools: () => () => {} })
  const tools = new ToolsService(ctx)
  const panel = registerCollaboration(ctx)
  assert.equal(panel.enabled, true)
  const parent = sessions.create('session-panel-native')
  parent.append('user/message', { id: 'prompt', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [{ type: 'text', text: 'Instructions' }] }, { surfaceOp: 'append' })
  const definition = tools.get('pstack_collaboration')
  await definition.execute({ action: 'start', title: 'Native panel' }, { agent: { session: parent }, callId: 'native-call', signal: new AbortController().signal })
  const child = sessions.create('session-panel-native-child', { meta: { parentSession: parent.id, origin: 'subagent' } })
  parent.append('subagent/catalog', { version: 3, mode: 'continuable', childId: child.id, childCreatedAt: Date.now(), name: 'agent-a', label: 'Native worker' })
  ctx.emit('subagent/start', { id: child.id, parentSessionId: parent.id, runId: 'native-run', provider: 'local', local: true })
  const agent = { id: 'native-agent', sessionId: child.id, session: child, ctx }
  const dispatch = agentEvents(ctx, agent)
  dispatch.emit('agent/assistant-stream', { frame: { type: 'start', attemptId: 'native-attempt', revision: 1, turn: 1, step: 1 } })
  dispatch.emit('agent/assistant-stream', { frame: { type: 'chunk', attemptId: 'native-attempt', revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: 'Native public progress' } } })
  assert.equal(panel.query(parent.id, 'native-call').agents[0].progress, 'Native public progress')
  ctx.emit('subagent/end', { id: child.id, parentSessionId: parent.id, runId: 'native-run', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Native conclusion' }] })
  await definition.execute({ action: 'finish', groupId: 'native-call', summary: 'Native summary', selected: ['agent-a'], selectionReason: 'Verified evidence' }, { agent: { session: parent }, signal: new AbortController().signal })
  assert.equal(panel.query(parent.id, 'native-call').status, 'completed')
  assert.equal(parent.deriveMessages().length, 1) // Presentation facts never inflate model-facing history.
  // Exercise the installed monotonic guard, not only a fake pre-execute hook.
  // A new round has its own budget; starting calls occupy it before any child exists.
  const cappedCtx = new Context(), cappedSessions = new SessionStore(cappedCtx)
  cappedCtx.provide('systemPrompt', { tools: () => () => {} })
  const cappedTools = new ToolsService(cappedCtx)
  const cappedPanel = registerCollaboration(cappedCtx, { discussionAgents: 3 })
  const cappedParent = cappedSessions.create('session-native-capped')
  cappedParent.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  const cappedAgent = { id: 'cap-lead', sessionId: cappedParent.id, session: cappedParent, ctx: cappedCtx }
  await cappedTools.get('pstack_collaboration').execute({ action: 'start', title: 'Cap before publication' }, { agent: cappedAgent, callId: 'native-cap-round', signal: new AbortController().signal })
  const execs = ['a', 'b', 'c', 'd'].map(name => ({ agent: cappedAgent, name: 'subagent', arguments: { name }, token: Symbol(name) }))
  for (const exec of execs.slice(0, 3)) assert.equal(cappedTools.checkGuards(exec), undefined)
  assert.equal(cappedTools.checkGuards(execs[0]), undefined) // Idempotent per execution token.
  assert.equal(cappedTools.checkGuards(execs[3]).info.code, 'PSTACK_PARTICIPANT_LIMIT')
  assert.equal(cappedPanel.query(cappedParent.id, 'native-cap-round').agents.length, 0)
  agentEvents(cappedCtx, cappedAgent).emit('tools/result', execs[0], { isError: true, error: { message: 'cancelled before dispatch' }, content: [] })
  assert.equal(cappedTools.checkGuards(execs[3]), undefined)
  const replay = registerCollaboration({ get: name => name === 'tools' ? { register: () => {} } : ctx.get(name), on: () => {} })
  assert.equal(replay.query(parent.id, 'native-call'), null)
  assert.ok(parent.snapshotEvents().every(event => !event.type.startsWith('pstack/')))
})

test('overlapping delegates get a passive panel and public summary without affecting explicit stages', async () => {
  const f = fixture({ runtime: { isActive: () => true, query: () => null } })
  f.startChild('one')
  f.startChild('two')
  f.startChild('three')
  assert.equal(f.panel.query('parent', 'auto-one').agents.length, 3)
  assert.equal(f.panel.query('parent', 'auto-two'), null)
  for (const id of ['one', 'two', 'three']) f.endChild(id)
  f.parent.append('assistant/message', { message: { content: [{ type: 'text', text: 'Three results' }] } })
  assert.equal(f.panel.query('parent', 'auto-one').summary, 'Three results')
  assert.equal(f.panel.query('parent', 'auto-one').status, 'completed')
  await f.call({ action: 'start', title: 'explicit', participants: 1 })
  f.startChild('four')
  assert.equal(f.panel.query('parent', 'auto-four'), null)
  assert.equal(f.panel.query('parent', 'panel-1').agents.length, 1)
})

test('managed Standard workers cannot bypass the configured stage limit', async () => {
  const f = fixture({ discussionAgents: 1, runtime: { assignment: () => ({ goalId: 'G-1' }), isActive: () => true } })
  const dispatch = body => f.dispatch({}, body, f.parent, 'pstack_delegate')
  const denied = await dispatch(() => assert.fail('no stage'))
  assert.equal(denied.error.info.code, 'PSTACK_PARTICIPANT_LIMIT')
  await assert.rejects(f.call({ action: 'start', title: 'oversize', participants: 2 }), /integer/)
  await f.call({ action: 'start', title: 'normal' })
  const first = await dispatch(() => {
    f.startChild('first')
    return { isError: false }
  })
  assert.equal(first.isError, false)
  const second = await dispatch(() => assert.fail('over limit'))
  assert.equal(second.error.info.code, 'PSTACK_PARTICIPANT_LIMIT')
})
