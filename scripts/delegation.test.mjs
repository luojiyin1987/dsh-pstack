import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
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
  return { tools, runtime, dispatched, native, exec, args, definitions, setPrepared: value => { prepared = value },
    call: (value = args) => definitions.get('pstack_subagent').execute(value, exec) }
}

test('one entry resolves its binding and forwards exact route/effort into the native pipeline', async () => {
  const f = fixture()
  assert.equal((await f.call()).access, 'read-only')
  const args = JSON.parse(f.dispatched[0].calls[0].arguments)
  assert.equal(f.dispatched[0].calls[0].name, 'pstack_delegate')
  assert.ok(args.prompt.startsWith(await readFile(new URL('../assets/worker.md', import.meta.url), 'utf8')))
  assert.match(args.prompt, /must not delegate again/)
  assert.doesNotMatch(args.prompt, /Read .*worker\.md/)
  assert.ok(args.prompt.endsWith(f.args.prompt))
  assert.deepEqual({ ...args, prompt: f.args.prompt }, { description: f.args.description, prompt: f.args.prompt, provider: 'vendor', model: 'code', reasoning_effort: 'high', agent_preset: 'pstack-readonly' })
  await assert.rejects(f.call({ ...f.args, access: 'workspace-write' }), /pstack_implement/)
  await f.definitions.get('pstack_implement').execute(f.args, f.exec)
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
  const { apply: nativeSubagent } = await import('ds-harness-pstack/native-delegate')
  const { SubagentError } = await host('dsh-subagent')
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
  let routes, starts = 0, serial = 0, writeBarrier, releaseWrites, writing = 0
  const usedNames = new Set()
  ctx.provide('subagentModelSelection', { allowedRoutes: () => routes, defaultRoute: () => undefined })
  ctx.provide('llm', { resolveModelInfo: async () => ({ reasoning: { efforts: [] } }), resolveCallConfig: async () => ({}) })
  ctx.provide('agentPresets', {})
  ctx.provide('sandboxPolicy', {})
  const provider = { name: 'spawn', capabilities: { agentOptions: true, agentPreset: true, depthLimit: true } }
  ctx.provide('subagents', { getProvider: () => provider, resolveMaxDepth: value => value ?? 2, maxActiveSubagents: 5,
    async startActivation(spec) {
      assert.equal(spec.agentOptions, undefined, 'inherited entries must not inject provider/model or effort')
      if (usedNames.has(spec.name)) throw new SubagentError(`agent name "${spec.name}" is already used by another subagent you created; choose another name`, 'DUPLICATE_AGENT_NAME')
      usedNames.add(spec.name)
      starts++
      const child = create(`child-${starts}`, { origin: 'subagent', parentSession: spec.parent.session.id, agentPreset: spec.agentPreset ?? 'standard' })
      ctx.emit('agent/created', { agent: { session: child, ctx } })
      if (spec.agentPreset === 'pstack-readonly') assert.equal(child.snapshotEvents().find(event => event.type === 'sandbox/mode').data.mode, 'read-only')
      spec.parent.session.append('subagent/catalog', { childId: child.id, name: spec.name, label: spec.label, version: 3 })
      ctx.emit('subagent/start', { id: child.id, parentSessionId: spec.parent.session.id, runId: child.id })
      if (writeBarrier) {
        const path = join(cwd, `${child.id}.mjs`), callId = `write-${child.id}`
        child.append('assistant/message', { turn: 1, step: 1, stream: [], message: { id: `message-${child.id}`, role: 'assistant', source: { provider: 'demo', model: 'code' }, content: [{ type: 'text', text: 'Implementing the assigned file' }] } }, { surfaceOp: 'append' })
        child.append('tool/call', { turn: 1, step: 1, callId, name: 'write', arguments: JSON.stringify({ file_path: path, content: 'export const value = 1\n' }) })
        if (++writing === 3) releaseWrites()
        await writeBarrier
        await writeFile(path, 'export const value = 1\n')
        child.append('tool/result', { turn: 1, step: 1, message: { id: `result-${child.id}`, role: 'tool', source: { kind: 'tool-result', callId }, content: [{ type: 'text', text: 'Written' }] } }, { surfaceOp: 'append' })
        child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      }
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
  const settings = normalizeConfig({ models: { 'judgment-and-prose': 'inherit', 'bug-fix': 'demo/code' }, discussionAgents: 3, humanConfirmation: true })
  const runtime = registerSessionRuntime(ctx, settings)
  const panel = registerCollaboration(ctx, { ...settings, runtime })
  // Real preset policy mounts after the root's quota/audit guards.
  applyResearchPolicy(ctx)
  assert.equal(registerDelegation(ctx, runtime), true)
  assert.deepEqual(tools.getAll(agent).map(tool => tool.name).sort(), ['pstack_closeout', 'pstack_collaboration', 'pstack_implement', 'pstack_subagent'])
  assert.equal(tools.get('pstack_delegate', agent), undefined)
  const dispatch = async (name, args, owner = agent) => {
    const batch = await tools.execute({ calls: [{ type: 'tool-call', id: `call-${name}-${++serial}`, name, arguments: JSON.stringify(args) }], agent: owner, signal: new AbortController().signal })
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

  await agentEvents(ctx, agent).waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
  const pair = (await dispatch('pstack_collaboration', { action: 'start', title: 'GUARD-2-SLOTS-V2', participants: 2 })).value.groupId
  const inherited = { ...args, name: 'guard-check-1' }
  assert.equal((await dispatch('pstack_subagent', inherited)).isError, false)
  const probe = { session: sessions.get('child-2'), ctx, id: 'child-2', sessionId: 'child-2' }
  const nested = await dispatch('pstack_delegate', { description: 'Probe nested delegation', prompt: 'Do not start', name: 'nested-probe' }, probe)
  assert.equal(nested.error?.info?.code, 'PSTACK_READONLY')
  assert.equal(starts, 2)
  const wrappedNested = await dispatch('pstack_subagent', { ...inherited, name: 'nested-wrapper-probe' }, probe)
  assert.equal(wrappedNested.error?.info?.code, 'PSTACK_READONLY')
  assert.equal(starts, 2)
  const second = await dispatch('pstack_subagent', { ...inherited, name: 'guard-check-2' })
  assert.equal(second.isError, false, JSON.stringify(second))
  assert.equal(second.value.route, 'inherit')
  assert.equal(starts, 3)
  const full = await dispatch('pstack_delegate', { description: 'Probe readonly before full quota', prompt: 'Do not start' }, probe)
  assert.equal(full.error?.info?.code, 'PSTACK_READONLY')
  assert.ok(full.content.some(block => block.text?.includes('[PSTACK_READONLY]')))
  assert.equal(starts, 3)
  const overQuota = await dispatch('pstack_subagent', { ...inherited, name: 'over-quota' })
  assert.equal(overQuota.isError, true)
  assert.match(overQuota.error.message, /本阶段最多 2 个 Agent/)
  assert.equal(starts, 3)
  assert.equal((await dispatch('pstack_collaboration', { action: 'finish', groupId: pair, summary: 'Permission rejection consumed no slot and both inherited entries succeeded' })).value.status, 'awaiting-user')
  const audit = runtime.query(parent.id).closeout
  assert.equal(audit.kind, 'read-only')
  assert.equal(audit.verdict, 'VERIFIED', JSON.stringify(audit))
  assert.equal(audit.fallbackReason, '')
  assert.equal(audit.issues.some(issue => issue.kind === 'routing'), false)
  assert.ok(audit.issues.some(issue => issue.kind === 'policy' && issue.code === 'PSTACK_READONLY'))
  panel.select(parent.id, pair, 'child-3')
  assert.equal((await dispatch('pstack_closeout', { kind: 'read-only' })).value.kind, 'read-only')

  // The same parent keeps committed child names between tasks. Correcting an
  // input error must not require a new session, fallback or explicit model.
  await agentEvents(ctx, agent).waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
  const retryGroup = (await dispatch('pstack_collaboration', { action: 'start', title: 'Same conversation name retry', participants: 2 })).value.groupId
  const duplicate = await dispatch('pstack_subagent', inherited)
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.error.message, /\[DUPLICATE_AGENT_NAME\].*guard-check-1/)
  assert.equal(starts, 3)
  const renamed = await dispatch('pstack_subagent', { ...inherited, name: 'guard-check-1-r2' })
  assert.equal(renamed.isError, false, JSON.stringify(renamed))
  assert.equal(renamed.value.route, 'inherit')
  assert.equal((await dispatch('pstack_subagent', { ...inherited, name: 'guard-check-2-r2' })).isError, false)
  assert.equal(starts, 5, 'the failed startup released its participant reservation')
  assert.equal((await dispatch('pstack_collaboration', { action: 'finish', groupId: retryGroup, summary: 'Corrected duplicate name; two real inherited participants' })).value.status, 'awaiting-user')
  const retryAudit = runtime.query(parent.id).closeout
  assert.equal(retryAudit.kind, 'read-only')
  assert.equal(retryAudit.verdict, 'VERIFIED')
  assert.equal(retryAudit.fallbackReason, '')
  assert.ok(retryAudit.issues.some(issue => issue.kind === 'usage' && issue.code === 'DUPLICATE_AGENT_NAME'))
  assert.equal(retryAudit.issues.some(issue => issue.kind === 'routing'), false)
  assert.equal((await dispatch('pstack_collaboration', { action: 'cancel', groupId: retryGroup, summary: 'Must not bypass human choice' })).isError, true)
  panel.select(parent.id, retryGroup, 'child-5')

  const empty = (await dispatch('pstack_collaboration', { action: 'start', title: 'Failed empty stage', participants: 2 })).value.groupId
  assert.equal((await dispatch('pstack_subagent', inherited)).isError, true)
  const emptyFinish = await dispatch('pstack_collaboration', { action: 'finish', groupId: empty, summary: 'Cannot claim two participants' })
  assert.match(emptyFinish.error.message, /requires 2 distinct agents; observed 0/)
  assert.equal((await dispatch('pstack_collaboration', { action: 'cancel', groupId: empty, summary: 'Startup failed; no participants; acceptance not performed' })).value.status, 'cancelled')
  assert.equal(panel.query(parent.id, empty).status, 'cancelled')
  const reopened = (await dispatch('pstack_collaboration', { action: 'start', title: 'Next stage after cancellation', participants: 2 })).value.groupId
  assert.equal((await dispatch('pstack_collaboration', { action: 'cancel', groupId: reopened, summary: 'Empty regression stage complete' })).value.status, 'cancelled')
  await agentEvents(ctx, agent).waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
  const writeGroup = (await dispatch('pstack_collaboration', { action: 'start', title: 'Three concurrent real file writes', participants: 3 })).value.groupId
  writeBarrier = new Promise(resolve => { releaseWrites = resolve })
  const work = await Promise.all(['implementation', 'edge-cases', 'cli'].map(name => dispatch('pstack_implement', { ...args, name })))
  assert.ok(work.every(result => !result.isError), JSON.stringify(work))
  assert.equal(runtime.query(parent.id).writingRoutes['demo/code'], 3)
  assert.equal(runtime.query(parent.id).writingEvidence.length, 3)
  assert.deepEqual(runtime.query(parent.id).writingEvidence.map(row => row.path).sort(), ['child-6.mjs', 'child-7.mjs', 'child-8.mjs'])
  assert.equal((await dispatch('pstack_collaboration', { action: 'finish', groupId: writeGroup, summary: 'Three real concurrent writes observed by exact file' })).value.status, 'awaiting-user')
  panel.select(parent.id, writeGroup, 'child-8')
  writeBarrier = undefined
  // Revoke after the wrapper prepared its binding: the inner native tool must
  // re-read host authorization rather than trusting a stale successful check.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'pstack_delegate') routes = []
    return next()
  })
  const revoked = await dispatch('pstack_subagent', { ...args, binding: 'bug-fix' })
  assert.equal(revoked.isError, true)
  assert.match(revoked.error.message, /授权阻止|not allowed/)
  assert.equal(starts, 8)
  routes = []
  const blocked = await dispatch('pstack_subagent', { ...args, binding: 'bug-fix' })
  assert.equal(blocked.isError, true)
  assert.equal(starts, 8)
  parent.append('user/message', { id: 'exit', role: 'user', source: { kind: 'skill-invocation', name: 'pstack-off', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  assert.equal((await dispatch('pstack_subagent', args)).isError, true)
  assert.equal(starts, 8)
  assert.equal(agentEvents(ctx, agent) !== undefined, true)
})

test('the explicit implementation tool reuses native delegation and the module instructions', async () => {
  const f = fixture()
  f.runtime.assignment = () => ({ writeScopes: ['lib/a'] })
  const tool = f.definitions.get('pstack_implement')
  assert.equal((await tool.execute(f.args, f.exec)).access, 'workspace-write')
  const call = f.dispatched[0].calls[0]
  assert.equal(call.name, 'pstack_delegate')
  const args = JSON.parse(call.arguments)
  assert.equal(args.agent_preset, undefined)
  assert.ok(args.prompt.includes('lib/a'))
  assert.equal((await f.call()).access, 'read-only')
})
