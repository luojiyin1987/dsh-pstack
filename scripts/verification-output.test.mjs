import { registerDelegation } from '../lib/delegation.mjs'
import { registerCollaboration } from '../lib/collaboration.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, readdir, writeFile, chmod, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { registerWorkspaceTasks } from '../lib/workspace-tasks.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

if (!process.env.DSH_PSTACK_CACHE_KEY_DIR) {
  const cacheKeyDir = mkdtempSync(join(tmpdir(), 'pstack-output-cache-key-'))
  process.env.DSH_PSTACK_CACHE_KEY_DIR = cacheKeyDir
  after(() => rmSync(cacheKeyDir, { recursive: true, force: true }))
}

test('preflight, PASS/BLOCKED verification and root-write closeout cross the installed native JSON output validator', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const host = name => import(pathToFileURL(`${process.env.DSH_HOST_MODULE_ROOT}/${name}/lib/index.js`).href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session-store')
  const { SessionDataService, ArraySessionData } = await host('dsh-session-data')
  const { buildSessionHeader } = await host('dsh-session')
  const { createToolResultMessage } = await host('dsh-llm')
  const { ToolsService } = await host('dsh-tools')
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-native-verify-output-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const original = await mkdtemp(join(tmpdir(), 'pstack-native-original-'))
  t.after(() => rm(original, { recursive: true, force: true }))
  const script = join(cwd, 'reviewer.mjs'), binary = join(cwd, 'codex')
  await writeFile(script, `import {readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';
const mode=await readFile(join(process.cwd(),'mode'),'utf8');if(mode==='exit')process.exit(7);console.log(JSON.stringify({type:'turn.completed'}));const flagAt=process.argv.indexOf('--output-last-message');if(flagAt<0)process.exit(0);const dest=process.argv[flagAt+1];await writeFile(dest,JSON.stringify({verdict:'PASS',summary:'Deterministic native output check',findings:[]}));`)
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`); await chmod(binary, 0o755)
  const ctx = new Context(), data = new SessionDataService(ctx), sessions = new SessionStore(ctx)
  await Promise.resolve()
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0, context: () => () => {} })
  const tools = new ToolsService(ctx); tools.setRoot(new NativeToolRegistry())
  const session = sessions.prepare(new ArraySessionData({ header: { ...buildSessionHeader('verify-output'), cwd: original }, events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(session); sessions.announce(session)
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  ctx.provide('workingDirectory', { get: target => target.snapshotEvents().findLast(e => e.type === 'workspace-root/change')?.data.cwd ?? target.header.cwd })
  const settings = normalizeConfig({ verificationCli: 'codex', cliPaths: { codex: binary } })
  const runtime = registerSessionRuntime(ctx, settings)
  const agent = { id: session.id, sessionId: session.id, session, ctx, options: { provider: 'demo', model: 'parent' } }
  const before = await runtime.inspect(agent)
  assert.ok(before.project.decisionLog.command.includes(original))
  session.append('workspace-root/change', { cwd })
  assert.equal(session.header.cwd, original)
  const preflight = await runtime.prepare({}, { agent, signal: new AbortController().signal })
  assert.ok(preflight.project.decisionLog.command.includes(cwd))
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'root-author', role: 'assistant', source: agent.options, content: [{ type: 'text', text: 'Write one scoped file' }] } }, { surfaceOp: 'append' })
  const path = join(cwd, 'root-created.mjs')
  session.append('tool/call', { turn: 1, step: 1, callId: 'root-write', name: 'write', arguments: JSON.stringify({ file_path: 'root-created.mjs' }) })
  await writeFile(path, 'export const value = 1\n')
  session.append('tool/result', { turn: 1, step: 1, message: { id: 'root-result', role: 'tool', source: { kind: 'tool-result', callId: 'root-write' }, content: [] } }, { surfaceOp: 'append' })
  for (const [mode, verdict] of [['pass', 'PASS'], ['exit', 'BLOCKED']]) {
    await writeFile(join(cwd, 'mode'), mode)
    const batch = await tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `verify-${mode}`, name: 'pstack_verify', arguments: JSON.stringify({ scope: 'Check the exact output serialization boundary' }) }] })
    const result = batch.results[0].result
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal(result.value.verdict, verdict)
    assert.deepEqual(JSON.parse(JSON.stringify(result.value)), result.value)
    assert.equal(result.value.diagnostics.spawnError, null)
    const stored = JSON.parse(await readFile(join(cwd, result.value.evidence), 'utf8'))
    assert.deepEqual(stored.diagnostics, result.value.diagnostics)
    const rendered = JSON.stringify(result.content)
    assert.ok(rendered.includes('eventsInEvidence'))
    assert.ok(!rendered.includes('recentEvents'))
    assert.ok(rendered.includes(result.value.evidence))
    assert.equal(runtime.query(session.id).verification.id, result.value.id)
  }
  const closeout = await tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'closeout-output', name: 'pstack_closeout', arguments: JSON.stringify({ kind: 'code' }) }] })
  const result = closeout.results[0].result
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), result.value)
  assert.equal(result.value.writingEvidence.length, 1)
  assert.equal(JSON.parse(result.content[0].text).writes[0].path, 'root-created.mjs')
  assert.equal(result.value.writingEvidence[0].runId, null, 'a root write has no child run id')
  assert.deepEqual(await readdir(original), [])

  // Exercise the installed host validator, without starting a live model.
  const child = sessions.prepare(new ArraySessionData({ header: { ...buildSessionHeader('worker'), cwd },
    events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(child); sessions.announce(child)
  const { createScope } = await host('dsh-scope')
  const worker = { ...agent, session: child, sessionId: child.id, id: child.id }
  const workerScope = createScope(ctx, worker)
  worker.ctx = workerScope.ctx
  t.after(() => workerScope.dispose())
  let running = true
  const lite = sessions.prepare(new ArraySessionData({ header: { ...buildSessionHeader('lite'), cwd },
    events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(lite); sessions.announce(lite)
  const intakeWorker = { ...agent, session: lite, sessionId: lite.id, id: lite.id }
  const liteScope = createScope(ctx, intakeWorker)
  intakeWorker.ctx = liteScope.ctx
  t.after(() => liteScope.dispose())
  ctx.provide('sessionController', {
    create: async () => ({ sessionId: running ? child.id : lite.id }),
    resolveAgent: async id => ({ agent: id === child.id ? worker : id === lite.id ? intakeWorker : agent }),
    state: async ({ sessionId }) => ({ running: sessionId === lite.id || running && sessionId === child.id, queue: [], pendingInput: [] }),
    wait() {}, cancel() {}, prompt: async () => ({ accepted: true }),
  })
  const tasks = registerWorkspaceTasks(ctx, settings, runtime)
  registerDelegation(ctx, runtime)
  registerCollaboration(ctx, { ...settings, runtime })
  const names = owner => tools.getAll(owner).map(tool => tool.name).sort()
  const common = ['pstack_closeout', 'pstack_collaboration', 'pstack_implement', 'pstack_subagent', 'pstack_verify']
  assert.deepEqual(names(worker), [], 'ordinary session')
  assert.deepEqual(names(agent), common)
  await tasks.setEnabled(session.id, true)
  assert.deepEqual(names(agent), ['pstack_task_create', 'pstack_task_status', 'pstack_task_output', 'pstack_task_control', 'pstack_task_batch'].sort())
  let sequence = 0
  const run = async (name, args) => {
    const batch = await tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `task-${++sequence}`, name: `pstack_task_${name}`, arguments: JSON.stringify(args) }] })
    const { result } = batch.results[0]
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  assert.deepEqual(await run('status', {}), { tasks: [] })
  assert.deepEqual(await run('status', { timeoutSeconds: 0 }), { tasks: [] })
  // Retain the legacy assigned-worker validator and its persisted review receipts.
  let created = await tasks.create(agent, { title: 'Native', writeScopes: ['worker-file'], prompt: 'Test the native validator',
    resourcePools: [{ name: 'environment', candidates: ['env:demo'], guardTools: ['deploy_demo'] }] })
  assert.equal(created.status, 'starting')
  const deadline = Date.now() + 3000
  while (created.status === 'starting' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
    created = await run('status', { taskId: created.id })
  }
  assert.equal(created.status, 'running', JSON.stringify(created))
  for (const timeoutSeconds of [0, 0.01]) {
    const value = await run('status', { timeoutSeconds })
    assert.deepEqual(value.tasks.map(task => task.id), [created.id])
  }
  assert.equal((await run('status', { timeoutSeconds: 0, taskId: created.id })).id, created.id)

  child.append('turn/start', { turn: 1 })
  assert.deepEqual(names(worker), [...common, 'pstack_resource'].sort())
  const use = async args => {
    const batch = await tools.execute({ agent: worker, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `resource-${++sequence}`, name: 'pstack_resource', arguments: JSON.stringify(args) }] })
    const result = batch.results[0].result
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  let invocations = 0
  const removeDemo = tools.register({ name: 'deploy_demo', description: 'Offline fixture, counts calls only',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() { invocations++; return 'ok' } })
  const deploy = async () => (await tools.execute({ agent: worker, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: `demo-${++sequence}`, name: 'deploy_demo', arguments: '{}' }] })).results[0].result
  assert.equal((await deploy()).error.info.code, 'PSTACK_RESOURCE_REQUIRED')
  const granted = await use({ action: 'acquire', pools: ['environment'] })
  assert.equal(granted.resources[0].id, 'env:demo')
  assert.equal((await deploy()).isError, false)
  assert.equal((await run('status', { taskId: created.id })).resource.state, 'held')
  assert.equal((await use({ action: 'release', leaseId: granted.leaseId })).status, 'released')
  assert.equal((await deploy()).error.info.code, 'PSTACK_RESOURCE_REQUIRED')
  assert.equal(invocations, 1)
  removeDemo()
  await writeFile(join(cwd, 'mode'), 'pass')
  await writeFile(join(cwd, 'worker-file'), 'fixture')
  const audit = await run('status', { taskId: created.id, resourceAudit: true })
  assert.equal(audit.requests[0].state, 'released')
  const review = await tools.execute({ agent: worker, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'review-worker', name: 'pstack_verify', arguments: '{"scope":"Worker files"}' }] })
  assert.equal(review.results[0].result.value.verdict, 'PASS')
  const record = JSON.parse(await readFile(join(cwd, review.results[0].result.value.assignmentEvidence), 'utf8'))
  assert.deepEqual(record.changes.map(row => row.path), ['worker-file'])
  assert.equal(record.resources[0].requests[0].leaseId, granted.leaseId)
  const proofPath = join(cwd, review.results[0].result.value.assignmentEvidence)
  const originalProof = await readFile(proofPath)
  await writeFile(proofPath, '{}')
  const tampered = await runtime.closeout(worker, 'code')
  assert.equal(tampered.verdict, 'NOT_VERIFIED')
  assert.equal(tampered.verificationCurrent, false)
  assert.ok(tampered.nextActions.some(action => action.includes('pstack_verify')))
  await writeFile(proofPath, originalProof)
  const call = { type: 'tool-call', id: 'audit-worker', name: 'pstack_closeout', arguments: '{"kind":"code"}' }
  child.append('tool/call', { turn: 1, step: 1, callId: call.id, name: call.name, arguments: call.arguments })
  const receipt = (await tools.execute({ agent: worker, signal: new AbortController().signal, calls: [call] })).results[0].result
  assert.equal(receipt.isError, false, JSON.stringify(receipt))
  assert.equal(receipt.value.verdict, 'VERIFIED', JSON.stringify(receipt.value))
  assert.deepEqual(JSON.parse(receipt.content[0].text).writingEvidence, receipt.value.writingEvidence)
  child.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
    callId: call.id, content: receipt.content, isError: receipt.isError }) }, { surfaceOp: 'append' })
  child.append('assistant/message', { turn: 1, step: 2, stream: [], message: { id: 'final', role: 'assistant',
    source: agent.options, content: [{ type: 'text', text: 'PASS' }] } }, { surfaceOp: 'append' })
  child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  running = false
  const delivered = await run('status', { taskId: created.id })
  assert.equal(delivered.status, 'completed', JSON.stringify(delivered))
  assert.equal(delivered.verdict, 'VERIFIED')
  assert.equal(child.header.cwd, cwd)
  assert.equal(tasks.isWorker(child.id), true)
  assert.equal(tasks.visible({ session: child }), false)
  assert.ok(!tools.get('pstack_task_create', worker))
  assert.ok(tools.get('pstack_task_create', agent))
  assert.deepEqual(names(worker), common, 'worker has its own /pstack but cannot schedule sessions')
  const intake = await tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'new-goal', name: 'pstack_task_create', arguments: JSON.stringify({
      title: 'Full intake', prompt: 'Update module', criteria: ['Integration passes'] }) }] })
  assert.equal(intake.results[0].result.isError, false)
  assert.equal(intake.concluded, true)
  const dispatched = intake.results[0].result.value
  assert.equal(dispatched.mode, 'lite')
  const until = Date.now() + 3000
  while ((await run('status', { taskId: dispatched.id })).status === 'starting' && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(names(intakeWorker), ['pstack_check','pstack_work'])
  const submit = async (id, args) => tools.execute({ agent: intakeWorker, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id, name: 'pstack_work', arguments: JSON.stringify(args) }] })
  assert.equal((await submit('plan', { action: 'register', plan: 'change file', writeScopes: ['src'] })).results[0].result.value.phase, 'implementation')
  // Native tool policy must allow the exact nested check while rejecting
  // direct worker shell calls. Keep this host fixture independent of OS sandboxes.
  const removeShell = tools.register({ name: 'bash', description: 'Test runner fixture',
    parameters: { type: 'object', additionalProperties: true },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'passed' }] },
    execute: async args => {
      assert.match(args.command, /node --test$/)
      return { exitCode: 0, stdout: { text: 'tests 1 passed' } }
    },
  })
  const runTool = async (name, args) => (await tools.execute({ agent: intakeWorker, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'full-' + name, name, arguments: JSON.stringify(args) }] })).results[0].result
  assert.equal((await runTool('bash', { command: 'node --test' })).isError, true)
  const check = await runTool('pstack_check', { suite: 'node' })
  assert.equal(check.value?.passed, true, JSON.stringify(check))
  removeShell()
  assert.equal((await submit('upgrade', { action: 'upgrade', question: 'Need independent review' })).concluded, true)
  assert.equal((await tasks.full.center(session.id)).goals[0].approvals[0].authority, 'user')
  session.append('user/message', { id: 'exit', role: 'user', source: { kind: 'skill-invocation', name: 'pstack-off', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  assert.deepEqual(names(agent), [])
  assert.deepEqual(names(worker), common)
  assert.ok((await readFile(join(cwd, created.auditLog), 'utf8')).includes(receipt.value.verificationId))
})
