import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, chmod, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runReviewer, verifyProject } from '../lib/verification.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

if (!process.env.DSH_PSTACK_CACHE_KEY_DIR) {
  const cacheKeyDir = mkdtempSync(join(tmpdir(), 'pstack-diag-cache-key-'))
  process.env.DSH_PSTACK_CACHE_KEY_DIR = cacheKeyDir
  after(() => rmSync(cacheKeyDir, { recursive: true, force: true }))
}

test('timeout evidence retains progress metadata without retaining tokens, messages, tool arguments or output', async () => {
  const secret = 'sk-private-fixture-secret'
  const script = `console.log(JSON.stringify({type:'turn.started',secret:'${secret}'}));console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command:'echo ${secret}'}}));console.error('Authorization: Bearer ${secret}; connection reset');setTimeout(()=>{},60000)`
  const run = await runReviewer(process.execPath, ['-e', script], '', tmpdir(), new AbortController().signal, 250)
  assert.deepEqual(JSON.parse(JSON.stringify(run)), run, 'timeout return must be lossless JSON before the native tool boundary')
  assert.equal(run.timedOut, true)
  assert.equal(run.diagnostics.stage, 'tool-execution')
  assert.equal(run.diagnostics.eventCounts['turn.started'], 1)
  assert.ok(run.diagnostics.categories.includes('network'))
  assert.ok(run.diagnostics.durationMs >= 200)
  assert.ok(run.diagnostics.stdoutBytes > 0 && run.diagnostics.stderrBytes > 0)
  assert.equal(JSON.stringify(run).includes(secret), false)
  assert.equal(JSON.stringify(run).includes('echo'), false)
})

test('spawn failure produces diagnostic evidence and oversized/unrecognized events cannot leak raw output', async () => {
  const failed = await runReviewer('/nonexistent/pstack-reviewer-fixture', [], '', tmpdir(), new AbortController().signal, 1000)
  assert.equal(failed.diagnostics.spawnError, 'ENOENT')
  assert.notEqual(failed.code, 0)
  const script = `console.log(JSON.stringify({type:'secret-unknown-event',value:'private-content'}));console.log('x'.repeat(100000));console.log(JSON.stringify({type:'turn.completed',response:'private-content'}))`
  const run = await runReviewer(process.execPath, ['-e', script], '', tmpdir(), new AbortController().signal, 1000)
  assert.deepEqual(JSON.parse(JSON.stringify(run)), run, 'successful return must be lossless JSON')
  assert.equal(run.code, 0)
  assert.equal(JSON.stringify(run).includes('private-content'), false)
  assert.equal(JSON.stringify(run).includes('secret-unknown-event'), false)
  assert.ok(JSON.stringify(run.diagnostics).length < 8000)
})

test('verification passes dedicated scratch permissions, uses the configured timeout and persists sanitized diagnostics', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-review-config-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const script = join(cwd, 'fake-codex.mjs'), binary = join(cwd, 'codex')
  await writeFile(script, `import assert from 'node:assert/strict';import {writeFile,mkdtemp} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
const args=process.argv;const flagAt=args.indexOf('--output-last-message');if(flagAt<0)process.exit(0);const scratch=args[args.indexOf('-C')+1];assert.notEqual(scratch,process.cwd());assert.equal(tmpdir(),scratch);assert.equal(args[args.indexOf('--sandbox')+1],'workspace-write');assert.ok(args.includes('sandbox_workspace_write.writable_roots=[]'));assert.ok(args.includes('sandbox_workspace_write.exclude_slash_tmp=true'));const dir=await mkdtemp(join(tmpdir(),'fixture-'));await writeFile(join(dir,'tasks.json'),'[]');console.log(JSON.stringify({type:'turn.completed',private:'sk-secret-output'}));const dest=args[flagAt+1];await writeFile(dest,JSON.stringify({verdict:'PASS',summary:'Scratch fixture executed',findings:[]}));`)
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`); await chmod(binary, 0o755)
  const settings = normalizeConfig({ verificationCli: 'codex', cliPaths: { codex: binary }, verificationTimeoutSeconds: 75 })
  const result = await verifyProject(settings, cwd, 'Run tests using only temporary fixtures', new AbortController().signal)
  assert.equal(result.verdict, 'PASS', JSON.stringify(result))
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, 'PASS tool value must survive a lossless JSON round trip')
  assert.equal(result.diagnostics.timeoutMs, 75000)
  assert.deepEqual(result.isolation, { source: 'read-only', temporaryFixtures: 'dedicated-scratch' })
  const stored = await readFile(join(cwd, result.evidence), 'utf8')
  assert.equal(stored.includes('sk-secret-output'), false)
  assert.ok(JSON.parse(stored).diagnostics.eventCounts['turn.completed'])
  const { evidence, ...returned } = result
  assert.deepEqual(JSON.parse(stored), returned, 'disk evidence and returned review fields must agree')
})

test('diagnostics retain a bounded full timeline with explicit plugin phases', async () => {
  const { createReviewDiagnostics } = await import('../lib/review-diagnostics.mjs')
  const diagnostic = createReviewDiagnostics(1000)
  diagnostic.phase('spawnedAt', 0)
  for (let i = 0; i < 5100; i++) diagnostic.output('stdout', JSON.stringify({ type: 'item.started', item: { type: i % 2 ? 'reasoning' : 'command_execution', text: 'sk-secret-output' } }) + '\n')
  const result = diagnostic.finish()
  assert.equal(result.recentEvents.length, 5000)
  assert.equal(result.dropped, 100)
  assert.equal(result.timings.eventCount, 5100)
  assert.equal(result.timings.droppedEvents, 100)
  assert.equal(result.timings.commandCount, 2550)
  assert.equal(result.timings.reasoningCount, 2550)
  for (const name of ['spawnedAt', 'firstStdoutLineAt', 'firstEventAt', 'firstCommandAt', 'lastEventAt', 'exitAt', 'durationMs']) assert.equal(typeof result.timings[name], 'number')
  assert.equal(JSON.stringify(result).includes('sk-secret-output'), false)
})

test('diagnostic item counts deduplicate command lifecycle and include completed-only reasoning', async () => {
  const { createReviewDiagnostics } = await import('../lib/review-diagnostics.mjs')
  const diagnostic = createReviewDiagnostics(1000)
  for (const type of ['item.started', 'item.completed']) diagnostic.output('stdout', JSON.stringify({ type, item: { type: 'command_execution', id: 'one' } }) + '\n')
  diagnostic.output('stdout', JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', id: 'two' } }) + '\n')
  const { timings } = diagnostic.finish()
  assert.equal(timings.commandCount, 1)
  assert.equal(timings.reasoningCount, 1)
})
