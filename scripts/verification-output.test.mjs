import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, mkdir, writeFile, chmod, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { registerWorkspaceTasks } from '../lib/workspace-tasks.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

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
  const preflight = await tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'preflight-output', name: 'pstack_preflight', arguments: '{}' }] })
  assert.equal(preflight.results[0].result.isError, false, JSON.stringify(preflight.results[0].result))
  assert.ok(preflight.results[0].result.value.project.decisionLog.command.includes(cwd))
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
    assert.equal(runtime.query(session.id).verification.id, result.value.id)
  }
  const closeout = await tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'closeout-output', name: 'pstack_closeout', arguments: JSON.stringify({ kind: 'code' }) }] })
  const result = closeout.results[0].result
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), result.value)
  assert.equal(result.value.writingEvidence.length, 1)
  assert.equal(result.value.writingEvidence[0].runId, null, 'a root write has no child run id')
  assert.deepEqual(await readdir(original), [])

  // Exercise the installed host validator, without starting a live model.
  const child = sessions.prepare(new ArraySessionData({ header: { ...buildSessionHeader('worker'), cwd },
    events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(child); sessions.announce(child)
  let running = true
  ctx.provide('sessionController', {
    create: async () => ({ sessionId: child.id }),
    resolveAgent: async id => ({ agent: id === child.id ? { session: child } : agent }),
    state: async ({ sessionId }) => ({ running: running && sessionId === child.id, queue: [], pendingInput: [] }),
    wait() {}, cancel() {}, prompt: async () => ({ accepted: true }),
  })
  ctx.provide('worktrees', { async create() {
    const path = join(cwd, 'worker')
    await mkdir(path)
    child.append('workspace-root/change', { cwd: path })
    return { path, branch: 'worker', baseCommit: 'a'.repeat(40) }
  } })
  const tasks = registerWorkspaceTasks(ctx, settings, runtime)
  await tasks.setEnabled(session.id, true)
  let sequence = 0
  const run = async (name, args) => {
    const batch = await tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `task-${++sequence}`, name: `pstack_task_${name}`, arguments: JSON.stringify(args) }] })
    const { result } = batch.results[0]
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  assert.deepEqual(await run('list', {}), { tasks: [] })
  assert.deepEqual(await run('wait', { timeoutSeconds: 0 }), { tasks: [] })
  const created = await run('create', { title: 'Native', prompt: 'Test the native validator' })
  assert.equal(created.status, 'running', JSON.stringify(created))
  for (const name of ['list', 'wait']) {
    const value = await run(name, name === 'wait' ? { timeoutSeconds: 0 } : {})
    assert.deepEqual(value.tasks.map(task => task.id), [created.id])
  }
  assert.equal((await run('wait', { timeoutSeconds: 0, taskId: created.id })).id, created.id)

  const worker = { ...agent, session: child, sessionId: child.id, id: child.id }
  child.append('turn/start', { turn: 1 })
  await writeFile(join(created.worktreePath, 'mode'), 'pass')
  const review = await tools.execute({ agent: worker, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'review-worker', name: 'pstack_verify', arguments: '{"scope":"Worker files"}' }] })
  assert.equal(review.results[0].result.value.verdict, 'PASS')
  const call = { type: 'tool-call', id: 'audit-worker', name: 'pstack_closeout', arguments: '{"kind":"code"}' }
  child.append('tool/call', { turn: 1, step: 1, callId: call.id, name: call.name, arguments: call.arguments })
  const receipt = (await tools.execute({ agent: worker, signal: new AbortController().signal, calls: [call] })).results[0].result
  assert.equal(receipt.isError, false, JSON.stringify(receipt))
  assert.equal(receipt.value.verdict, 'VERIFIED', JSON.stringify(receipt.value))
  child.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
    callId: call.id, content: receipt.content, isError: receipt.isError }) }, { surfaceOp: 'append' })
  child.append('assistant/message', { turn: 1, step: 2, stream: [], message: { id: 'final', role: 'assistant',
    source: agent.options, content: [{ type: 'text', text: 'PASS' }] } }, { surfaceOp: 'append' })
  child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  running = false
  const delivered = await run('get', { taskId: created.id })
  assert.equal(delivered.status, 'completed', JSON.stringify(delivered))
  assert.equal(delivered.verdict, 'VERIFIED')
})
