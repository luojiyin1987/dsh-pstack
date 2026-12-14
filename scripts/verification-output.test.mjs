import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

test('preflight, PASS/BLOCKED verification and root-write closeout cross the installed native JSON output validator', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const host = name => import(pathToFileURL(`${process.env.DSH_HOST_MODULE_ROOT}/${name}/lib/index.js`).href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session-store')
  const { SessionDataService, ArraySessionData } = await host('dsh-session-data')
  const { buildSessionHeader } = await host('dsh-session')
  const { ToolsService } = await host('dsh-tools')
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-native-verify-output-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const script = join(cwd, 'reviewer.mjs'), binary = join(cwd, 'codex')
  await writeFile(script, `import {readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';
const mode=await readFile(join(process.cwd(),'mode'),'utf8');if(mode==='exit')process.exit(7);console.log(JSON.stringify({type:'turn.completed'}));const flagAt=process.argv.indexOf('--output-last-message');if(flagAt<0)process.exit(0);const dest=process.argv[flagAt+1];await writeFile(dest,JSON.stringify({verdict:'PASS',summary:'Deterministic native output check',findings:[]}));`)
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`); await chmod(binary, 0o755)
  const ctx = new Context(), data = new SessionDataService(ctx), sessions = new SessionStore(ctx)
  await Promise.resolve()
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0, context: () => () => {} })
  const tools = new ToolsService(ctx); tools.setRoot(new NativeToolRegistry())
  const session = sessions.prepare(new ArraySessionData({ header: { ...buildSessionHeader('verify-output'), cwd }, events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(session); sessions.announce(session)
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  const runtime = registerSessionRuntime(ctx, normalizeConfig({ verificationCli: 'codex', cliPaths: { codex: binary } }))
  const agent = { id: session.id, sessionId: session.id, session, ctx, options: { provider: 'demo', model: 'parent' } }
  const preflight = await tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'preflight-output', name: 'pstack_preflight', arguments: '{}' }] })
  assert.equal(preflight.results[0].result.isError, false, JSON.stringify(preflight.results[0].result))
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'root-author', role: 'assistant', source: agent.options, content: [{ type: 'text', text: 'Write one scoped file' }] } }, { surfaceOp: 'append' })
  const path = join(cwd, 'root-created.mjs')
  session.append('tool/call', { turn: 1, step: 1, callId: 'root-write', name: 'write', arguments: JSON.stringify({ file_path: path }) })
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
})
