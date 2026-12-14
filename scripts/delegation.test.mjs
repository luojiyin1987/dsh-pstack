import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerDelegation } from '../lib/delegation.mjs'
import { apply as applyResearchPolicy } from '../lib/research-policy.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { registerCollaboration } from '../lib/collaboration.mjs'

function fixture() {
  const definitions = new Map(), dispatched = [], agent = { session: { id: 'root', header: {} } }
  let prepared = { resolved: { route: 'vendor/code', status: 'available', invocation: { provider: 'vendor', model: 'code', reasoning_effort: 'high' } } }
  const native = { parameters: { properties: { agent_preset: { enum: ['pstack-readonly'] } } } }
  const runtime = { enabled: true, isActive: () => true, prepare: async () => prepared }
  const tools = { register: tool => definitions.set(tool.name, tool), get: () => native,
    execute: async input => { dispatched.push(input); return { results: [{ result: { isError: false, value: { kind: 'activation', name: 'worker' } } }], additionalContexts: [] } } }
  registerDelegation({ get: () => tools }, runtime)
  const exec = { agent, callId: 'outer', signal: new AbortController().signal }
  const args = { binding: 'bug-fix', description: 'Inspect the failure', prompt: 'Read the named files and return evidence.' }
  return { tools, runtime, dispatched, native, exec, args, setPrepared: value => { prepared = value },
    call: (value = args) => definitions.get('pstack_subagent').execute(value, exec) }
}

test('one entry resolves its binding and forwards exact route/effort into the native pipeline', async () => {
  const f = fixture()
  assert.equal((await f.call()).access, 'read-only')
  const args = JSON.parse(f.dispatched[0].calls[0].arguments)
  assert.equal(f.dispatched[0].calls[0].name, 'pstack_delegate')
  assert.match(args.prompt, /^Read .*assets\/worker.md before anything else\./)
  assert.ok(args.prompt.endsWith(f.args.prompt))
  assert.deepEqual({ ...args, prompt: f.args.prompt }, { description: f.args.description, prompt: f.args.prompt, provider: 'vendor', model: 'code', reasoning_effort: 'high', agent_preset: 'pstack-readonly' })
  await f.call({ ...f.args, access: 'workspace-write' })
  assert.equal(JSON.parse(f.dispatched[1].calls[0].arguments).agent_preset, undefined)
})

test('blocked routes, missing isolation and cancellation never start a writable substitute', async () => {
  const f = fixture()
  f.setPrepared({ resolved: { status: 'blocked', route: 'vendor/code' } })
  await assert.rejects(f.call(), /blocked/)
  assert.equal(f.dispatched.length, 0)
  f.native.parameters.properties.agent_preset.enum = []
  await assert.rejects(f.call(), /No writable fallback/)
  f.exec.signal = AbortSignal.abort(new Error('cancelled'))
  await assert.rejects(f.call(), /cancelled/)
  assert.equal(f.dispatched.length, 0)
})

test('native denials stay failures, deferred contexts are forwarded and inactive sessions cannot delegate', async () => {
  const f = fixture()
  f.tools.execute = async () => ({ results: [{ result: { isError: true, error: { message: 'Host policy denied', info: { code: 'MODEL_ROUTE_NOT_ALLOWED' } } } }] })
  await assert.rejects(f.call(), error => error.code === 'MODEL_ROUTE_NOT_ALLOWED')
  const received = []
  f.exec.deferContext = value => received.push(value)
  f.tools.execute = async () => ({ results: [{ result: { isError: false, value: { kind: 'activation', name: 'worker' } } }], additionalContexts: [{ id: 'native-context' }] })
  await f.call()
  assert.deepEqual(received, [{ id: 'native-context' }])
  f.runtime.isActive = () => false
  await assert.rejects(f.call(), /Load \/pstack/)
})

test('research policy seeds only the readonly preset and requires the sandbox service', () => {
  let listener
  const ctx = { get: () => ({}), on: (_name, callback) => { listener = callback } }
  applyResearchPolicy(ctx)
  const writes = [], session = { header: { agentPreset: 'pstack-readonly' }, append: (...args) => writes.push(args) }
  listener({ agent: { session } })
  assert.deepEqual(writes, [['sandbox/mode', { mode: 'read-only' }]])
  session.header.agentPreset = 'standard'; listener({ agent: { session } })
  assert.equal(writes.length, 1)
  assert.throws(() => applyResearchPolicy({ get: () => undefined }), /requires/)
})

test('installed DSH pipeline preserves authorization, stage quota, human choice and exit for unified delegation', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const host = name => import(pathToFileURL(`${process.env.DSH_HOST_MODULE_ROOT}/${name}/lib/index.js`).href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session-store')
  const { SessionDataService, ArraySessionData } = await host('dsh-session-data')
  const { buildSessionHeader } = await host('dsh-session')
  const { ToolsService } = await host('dsh-tools')
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  const { apply: nativeSubagent } = await host('dsh-tool-subagent')
  const { agentEvents } = await host('dsh-agent')
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-native-journey-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const ctx = new Context(), data = new SessionDataService(ctx), sessions = new SessionStore(ctx)
  await Promise.resolve()
  const create = (id, fields = {}) => {
    const memory = new ArraySessionData({ header: { ...buildSessionHeader(id), cwd, ...fields }, events: [], inheritedEventCount: 0 }, data)
    const session = sessions.prepare(memory, { mode: 'create' })
    sessions.enter(session); sessions.announce(session); return session
  }
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0, context: () => () => {} })
  const tools = new ToolsService(ctx)
  tools.setRoot(new NativeToolRegistry())
  let routes = [{ provider: 'demo', model: 'code' }], starts = 0
  ctx.provide('subagentModelSelection', { allowedRoutes: () => routes, defaultRoute: () => undefined })
  ctx.provide('llm', { resolveModelInfo: async () => ({ reasoning: { efforts: [] } }), resolveCallConfig: async () => ({}) })
  ctx.provide('agentPresets', {})
  ctx.provide('sandboxPolicy', {})
  applyResearchPolicy(ctx)
  const provider = { name: 'spawn', capabilities: { agentOptions: true, agentPreset: true, depthLimit: true } }
  ctx.provide('subagents', { getProvider: () => provider, resolveMaxDepth: value => value ?? 2, maxActiveSubagents: 5,
    async startActivation(spec) {
      starts++
      const child = create(`child-${starts}`, { origin: 'subagent', parentSession: spec.parent.session.id, agentPreset: spec.agentPreset ?? 'standard' })
      ctx.emit('agent/created', { agent: { session: child, ctx } })
      if (spec.agentPreset === 'pstack-readonly') assert.equal(child.snapshotEvents().find(event => event.type === 'sandbox/mode').data.mode, 'read-only')
      spec.parent.session.append('subagent/catalog', { childId: child.id, name: spec.name, label: spec.label, version: 3 })
      ctx.emit('subagent/start', { id: child.id, parentSessionId: spec.parent.session.id, runId: child.id })
      ctx.emit('subagent/end', { id: child.id, parentSessionId: spec.parent.session.id, runId: child.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Fixture conclusion with evidence' }] })
      return { name: spec.name }
    } })
  nativeSubagent(ctx, { provider: 'spawn', toolName: 'pstack_delegate', modelSelection: true, allowedAgentPresets: ['pstack-readonly'], maxDepth: 2 })
  const parent = create('journey-parent')
  parent.append('turn/start', { turn: 1 })
  parent.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  const agent = { id: 'journey-parent', sessionId: parent.id, session: parent, ctx, model: { current: () => ({ provider: 'demo', model: 'code' }) }, options: { provider: 'demo', model: 'code' } }
  const sent = []
  ctx.provide('agents', { get: () => ({ send: value => sent.push(value) }) })
  const settings = normalizeConfig({ models: { 'judgment-and-prose': 'demo/code' }, discussionAgents: 1, humanConfirmation: true })
  const runtime = registerSessionRuntime(ctx, settings)
  const panel = registerCollaboration(ctx, { ...settings, runtime })
  assert.equal(registerDelegation(ctx, runtime), true)
  const dispatch = async (name, args) => {
    const batch = await tools.execute({ calls: [{ type: 'tool-call', id: `call-${name}-${starts}`, name, arguments: JSON.stringify(args) }], agent, signal: new AbortController().signal })
    return batch.results[0].result
  }
  const group = (await dispatch('pstack_collaboration', { action: 'start', title: 'Native user journey', participants: 1 })).value.groupId
  const args = { binding: 'judgment-and-prose', description: 'Inspect source', prompt: 'Read source and report evidence.', name: 'research-a' }
  const first = await dispatch('pstack_subagent', args)
  assert.equal(first.isError, false, JSON.stringify(first))
  assert.equal(starts, 1)
  const extra = await dispatch('pstack_subagent', { ...args, name: 'research-b' })
  assert.equal(extra.isError, true)
  assert.match(extra.error.message, /最多|PSTACK_PARTICIPANT_LIMIT/)
  assert.equal(starts, 1)
  const finish = await dispatch('pstack_collaboration', { action: 'finish', groupId: group, summary: 'One researched proposal' })
  assert.equal(finish.value.status, 'awaiting-user')
  assert.equal((await dispatch('pstack_subagent', args)).isError, true)
  panel.select(parent.id, group, 'child-1')
  assert.equal(sent.length, 1)
  // Revoke after the wrapper prepared its binding: the inner native tool must
  // re-read host authorization rather than trusting a stale successful check.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'pstack_delegate') routes = []
    return next()
  })
  const revoked = await dispatch('pstack_subagent', args)
  assert.equal(revoked.isError, true)
  assert.match(revoked.error.message, /授权阻止|not allowed/)
  assert.equal(starts, 1)
  routes = []
  const blocked = await dispatch('pstack_subagent', args)
  assert.equal(blocked.isError, true)
  assert.equal(starts, 1)
  parent.append('user/message', { id: 'exit', role: 'user', source: { kind: 'skill-invocation', name: 'pstack-off', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  assert.equal((await dispatch('pstack_subagent', args)).isError, true)
  assert.equal(starts, 1)
  assert.equal(agentEvents(ctx, agent) !== undefined, true)
})
