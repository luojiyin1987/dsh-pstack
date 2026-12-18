import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRunLedger, runDirectory } from '../lib/run-ledger.mjs'
import { foldSessionUsage, totalsOfBuckets } from '../lib/session-usage.mjs'

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'pstack-ledger-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const cwd = join(base, 'project'), root = join(base, 'host')
  await mkdir(cwd)
  const dir = runDirectory(cwd, root)
  const events = []
  const session = { id: 'root', snapshotEvents: () => events }
  const read = async key => JSON.parse(await readFile(join(dir, key + '.json')))
  const cli = (...args) => spawnSync(process.execPath,
    [fileURLToPath(new URL('./pstack-runs.mjs', import.meta.url)), ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, PSTACK_RUNS_ROOT: root } })
  function open(options = {}) {
    const ledger = createRunLedger({ root, ...options })
    const start = key => ledger.start(session, cwd, key, [{ kind: 'user', text: 'SECRET' }])
    const emit = (type, data, surfaceOp) => {
      const event = { type, data, seq: events.length, surfaceOp }
      events.push(event)
      ledger.event(session, event)
    }
    return { ledger, start, emit }
  }
  return { open, session, events, dir, cwd, root, read, cli }
}

const step = { turn: 2, step: 1 }
const message = inputTokens => ({ ...step, message: { source: { provider: 'demo', model: 'actual/v2' },
  content: ['SECRET'], reasoning: 'SECRET' }, usage: { inputTokens, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 } })

test('projection reconciliation, data minimization, readable comparisons and explicit export', async t => {
  const f = await fixture(t)
  const { ledger, start, emit } = f.open()
  start('old')
  emit('request/header', { header: { config: { provider: 'demo', model: 'requested', reasoning_effort: 'high', key: 'SECRET' } } })
  emit('assistant/attempt', { ...step, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: message(900).usage } }] })
  emit('assistant/message', message(20))
  emit('llm/retry-started', { ...step, error: 'SECRET' })
  emit('assistant/message', message(10))
  emit('tool/call', { ...step, name: 'bash', callId: 'SECRET', arguments: { command: 'echo SECRET' } })
  emit('tool/result', { message: { source: { callId: 'SECRET' }, content: [{ type: 'tool-result', isError: true, text: 'SECRET' }] } })
  emit('skill/loaded', { name: 'review', content: 'SECRET' })
  ledger.outcome(f.session, 'verification', { verdict: 'BLOCKED', summary: 'SECRET' })
  emit('turn/end', { reason: { kind: 'error', message: 'SECRET' } })
  await ledger.flush()
  const run = await f.read('old')
  assert.doesNotMatch(JSON.stringify(run), /SECRET|echo|requested/)
  const folded = foldSessionUsage(f.events)
  assert.equal(run.tokens.total, totalsOfBuckets(folded.byRoute.get('demo/actual/v2')).totalTokens)
  assert.deepEqual(run.tokens, { input: 30, output: 4, cacheRead: 6, cacheWrite: 8, total: 48 })
  assert.equal(run.sessions[0].calls.length, 2)
  assert.deepEqual(await readdir(f.cwd), [])
  start('new')
  emit('assistant/message', message(5))
  emit('turn/end', { reason: { kind: 'completed' } })
  await ledger.flush()
  const show = f.cli('show', 'old')
  assert.equal(show.status, 0, show.stderr)
  assert.equal(f.cli('--', 'show', 'old').stdout, show.stdout)
  for (const word of ['bash/failed','load/review','demo/actual/v2@high','BLOCKED','1 retries']) assert.ok(show.stdout.includes(word))
  const diff = f.cli('diff', 'old', 'new').stdout
  for (const word of ['paths differ','total 48 → 14 delta -34','route demo/actual/v2','session root','tool bash 19']) assert.ok(diff.includes(word), diff)
  assert.equal(f.cli('export', 'old').status, 0)
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd, '.pstack/runs/old.json'))), run)
  assert.equal(f.cli('export', '../old').status, 1)
})

test('missing observations, shutdown and reload leave independent incomplete records and isolate corruption', async t => {
  const f = await fixture(t)
  const { ledger, start } = f.open()
  start('open')
  ledger.child({ id: 'missing', parentSessionId: 'root', runId: 'job' }, new Map())
  await ledger.shutdown()
  const old = await f.read('open')
  assert.equal(old.complete, false)
  assert.equal(old.tokens, null)
  assert.ok(old.issues.includes('missing-log'))
  assert.ok(old.issues.includes('disposed'))
  await writeFile(join(f.dir, 'bad.json'), '{')
  const next = f.open()
  next.start('next')
  await next.ledger.shutdown()
  assert.deepEqual(await f.read('open'), old)
  const list = f.cli('list')
  assert.match(list.stdout, /next/)
  assert.match(list.stderr, /Unreadable run/)
  assert.equal(f.cli('show', 'bad').status, 1)
})

test('failed writes recover, retention is bounded and disabling recording leaves no file', async t => {
  const f = await fixture(t)
  await writeFile(f.root, 'blocked')
  const { ledger, start, emit } = f.open({ keep: 2 })
  start('first')
  await ledger.flush()
  await rm(f.root)
  emit('turn/end', { reason: { kind: 'aborted' } })
  await ledger.flush()
  assert.ok((await f.read('first')).issues.includes('storage-error'))
  await utimes(join(f.dir, 'first.json'), 1, 1)
  for (const key of ['second', 'third']) {
    start(key)
    await ledger.flush()
  }
  const off = f.open({ runLedger: false })
  off.start('disabled')
  await off.ledger.flush()
  const envOff = f.open({ enabled: false })
  envOff.start('disabled-by-env')
  await envOff.ledger.flush()
  assert.equal((await readdir(f.dir)).length, 2)
  assert.deepEqual((await readdir(f.dir)).sort(), ['second.json', 'third.json'])
})

test('retention does not disconnect another running coordinator in the workspace', async t => {
  const f = await fixture(t)
  const { start, emit, ledger } = f.open({ keep: 1 })
  start('earlier')
  emit('assistant/message', message(5))
  ledger.start({ id: 'other', snapshotEvents: () => [] }, f.cwd, 'later', [])
  await ledger.flush()
  assert.deepEqual(await readdir(f.dir), ['later.json'])
  emit('turn/end', { reason: { kind: 'completed' } })
  await ledger.flush()
  assert.deepEqual(await readdir(f.dir), ['earlier.json'])
  assert.equal((await f.read('earlier')).complete, true)
})

test('retrying a native session replays no earlier usage, and missing catalog children stay visible', async t => {
  const f = await fixture(t)
  const { start, emit, ledger } = f.open()
  start('retry')
  emit('assistant/message', message(1))
  emit('subagent/catalog', { childId: 'lost', label: 'SECRET' })
  const events = [{ seq: 0, type: 'assistant/message', data: message(1) }]
  const child = { id: 'agent', snapshotEvents: () => events, inheritedEventCount: 1 }
  const sessions = new Map([[child.id, child]])
  for (const runId of ['a', 'b']) {
    events.push({ seq: events.length, type: 'assistant/message', data: message(2) })
    ledger.child({ id: child.id, parentSessionId: 'root', runId }, sessions)
    ledger.end({ id: child.id, runId, stopReason: runId === 'a' ? 'error' : 'completed' })
  }
  emit('turn/end', { reason: { kind: 'completed' } })
  await ledger.flush()
  const run = await f.read('retry')
  assert.equal(run.tokens.total, 32)
  assert.deepEqual(run.sessions.map(row => row.status), ['completed', 'error', 'completed'])
  assert.deepEqual(run.issues, ['missing-child'])
  assert.doesNotMatch(JSON.stringify(run), /SECRET/)
})

test('native prunes preserve event continuity without recording phantom results', async t => {
  const f = await fixture(t)
  const { ledger, start, emit } = f.open()
  start('pruned')
  emit('assistant/message', message(10))
  emit('tool/call', { ...step, name: 'read', callId: 'read-id' })
  const result = { message: { source: { callId: 'read-id' } } }
  emit('tool/result', result, 'append')
  emit('compaction/prune', { shadowedSeqs: [2] })
  emit('tool/result', result, { op: 'replace', startSeq: 2, endSeq: 2 })
  emit('turn/end', { reason: { kind: 'completed' } })
  await ledger.flush()
  const run = await f.read('pruned')
  assert.deepEqual(run.issues, [])
  assert.deepEqual(run.sessions[0].tools, [{ ...step, name: 'read', outcome: 'ok' }])
})
