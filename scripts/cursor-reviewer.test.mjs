import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, writeFile, chmod, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { verifyProject, runReviewer, REVIEW_POLICY } from '../lib/verification.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import { buildReviewerInvocation, parseCursorReport, supportsIndependentReview, reviewerConfigurationPath, isValidCursorReport } from '../lib/reviewer-adapter.mjs'

if (!process.env.DSH_PSTACK_CACHE_KEY_DIR) {
  const cacheKeyDir = mkdtempSync(join(tmpdir(), 'pstack-cursor-cache-key-'))
  process.env.DSH_PSTACK_CACHE_KEY_DIR = cacheKeyDir
  after(() => rmSync(cacheKeyDir, { recursive: true, force: true }))
}

const envelope = (result, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: typeof result === 'string' ? result : JSON.stringify(result), ...extra })
const diagnostics = () => ({ timeoutMs: 1000, stage: 'output-observed', stdoutBytes: 0, stderrBytes: 0, eventCounts: {}, recentEvents: [], categories: [], dropped: 0, timings: {} })

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-cursor-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const binary = join(cwd, 'cursor-agent')
  await writeFile(binary, '#!/bin/sh\nexit 0\n'); await chmod(binary, 0o755)
  await writeFile(join(cwd, 'source.js'), 'source')
  const home = await mkdtemp(join(tmpdir(), 'pstack-cursor-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousConfigDir = process.env.CURSOR_CONFIG_DIR
  process.env.CURSOR_CONFIG_DIR = home
  t.after(() => { if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR; else process.env.CURSOR_CONFIG_DIR = previousConfigDir })
  const settings = normalizeConfig({ verificationCli: 'cursor', cliPaths: { cursor: binary } })
  const state = { code: 0, cancelled: false, timedOut: false, report: { verdict: 'PASS', summary: 'fixture', findings: [] }, stdout: null }
  const calls = []
  const options = {
    probeVersion: async () => 'cursor-fixture-1',
    runReviewer: async (path, args, prompt, spawnCwd, signal, timeoutMs, runOptions) => {
      calls.push({ path, args, prompt, spawnCwd, timeoutMs, runOptions })
      return { code: state.code, cancelled: state.cancelled, timedOut: state.timedOut,
        stdout: state.stdout ?? envelope(state.report), diagnostics: diagnostics() }
    },
  }
  const verify = (scope = 'review source', config = settings) => verifyProject(config, cwd, scope, new AbortController().signal, options)
  return { cwd, home, settings, verify, calls, state, options }
}

test('supportsIndependentReview covers codex and cursor only', () => {
  assert.equal(supportsIndependentReview('codex'), true)
  assert.equal(supportsIndependentReview('cursor'), true)
  assert.equal(supportsIndependentReview('kimi'), false)
  assert.equal(supportsIndependentReview(''), false)
})

test('reviewerConfigurationPath resolves the cursor config dir by Cursor precedence and keeps the codex mapping', () => {
  const prev = { CODEX_HOME: process.env.CODEX_HOME, CURSOR_HOME: process.env.CURSOR_HOME, CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  const restore = key => { if (prev[key] === undefined) delete process.env[key]; else process.env[key] = prev[key] }
  try {
    // The legacy CURSOR_HOME must not influence the resolved path anymore.
    delete process.env.CURSOR_HOME
    delete process.env.XDG_CONFIG_HOME

    // 1. CURSOR_CONFIG_DIR wins when nonempty.
    process.env.CURSOR_CONFIG_DIR = '/tmp/cursor-cfg'
    assert.equal(reviewerConfigurationPath('cursor'), join('/tmp/cursor-cfg', 'cli-config.json'))

    // XDG_CONFIG_HOME is ignored while CURSOR_CONFIG_DIR is set.
    process.env.XDG_CONFIG_HOME = '/tmp/cursor-xdg'
    assert.equal(reviewerConfigurationPath('cursor'), join('/tmp/cursor-cfg', 'cli-config.json'))

    // A whitespace-only CURSOR_CONFIG_DIR falls through to XDG_CONFIG_HOME/cursor.
    process.env.CURSOR_CONFIG_DIR = '   '
    assert.equal(reviewerConfigurationPath('cursor'), join('/tmp/cursor-xdg', 'cursor', 'cli-config.json'))

    // 2. XDG_CONFIG_HOME/cursor when CURSOR_CONFIG_DIR is unset and XDG_CONFIG_HOME is set.
    delete process.env.CURSOR_CONFIG_DIR
    assert.equal(reviewerConfigurationPath('cursor'), join('/tmp/cursor-xdg', 'cursor', 'cli-config.json'))

    // 3. ~/.cursor fallback when neither override is set.
    delete process.env.XDG_CONFIG_HOME
    assert.equal(reviewerConfigurationPath('cursor'), join(homedir(), '.cursor', 'cli-config.json'))

    // Codex mapping is unchanged.
    process.env.CODEX_HOME = '/tmp/codex-home'
    assert.equal(reviewerConfigurationPath('codex'), join('/tmp/codex-home', 'config.toml'))
  } finally {
    for (const key of Object.keys(prev)) restore(key)
  }
  assert.equal(reviewerConfigurationPath('kimi'), '')
})

test('buildReviewerInvocation emits cursor flags without codex structured-output flags', () => {
  const cursor = buildReviewerInvocation('cursor', { scratch: '/s', schemaPath: '/schema.json', outputPath: '/out.json', sourceRoot: '/src' })
  assert.deepEqual(cursor.args, ['-p', '--mode', 'ask', '--sandbox', 'enabled', '--trust', '--output-format', 'json', '--workspace', '/src'])
  assert.equal(cursor.promptOverStdin, false)
  assert.equal(cursor.captureStdout, true)
  assert.ok(!cursor.args.includes('--output-schema') && !cursor.args.includes('--output-last-message'))
  assert.ok(!cursor.args.includes('--yolo') && !cursor.args.includes('--force'))

  const codex = buildReviewerInvocation('codex', { scratch: '/s', schemaPath: '/schema.json', outputPath: '/out.json', sourceRoot: '/src' })
  assert.ok(codex.args.includes('--output-schema') && codex.args.includes('--output-last-message') && codex.args.at(-1) === '-')
  assert.equal(codex.promptOverStdin, true)
  assert.equal(codex.captureStdout, false)

  assert.equal(buildReviewerInvocation('kimi', { scratch: '/s', schemaPath: '/schema.json', outputPath: '/out.json', sourceRoot: '/src' }), null)
})

test('parseCursorReport accepts a successful envelope and strictly validates the inner report', () => {
  assert.deepEqual(parseCursorReport(envelope({ verdict: 'PASS', summary: 'ok', findings: [] })),
    { report: { verdict: 'PASS', summary: 'ok', findings: [] }, valid: true })
  assert.deepEqual(parseCursorReport(envelope({ verdict: 'ISSUES', summary: 'found', findings: [{ title: 't', evidence: 'e' }] })),
    { report: { verdict: 'ISSUES', summary: 'found', findings: [{ title: 't', evidence: 'e' }] }, valid: true })
  // free text inside `.result` never parses as a report
  assert.deepEqual(parseCursorReport(envelope('Reply exactly OK')), { report: null, valid: false })
  // `.result` JSON missing required fields still parses, but is not a valid report
  const missing = parseCursorReport(envelope({ verdict: 'PASS' }))
  assert.equal(missing.valid, false)
  assert.deepEqual(missing.report, { verdict: 'PASS' })
  // finding carries an extra key the REVIEW_SCHEMA forbids
  assert.equal(parseCursorReport(envelope({ verdict: 'PASS', summary: 'ok', findings: [{ title: 't', evidence: 'e', extra: true }] })).valid, false)
  // bad verdict value
  assert.equal(parseCursorReport(envelope({ verdict: 'MAYBE', summary: 'ok', findings: [] })).valid, false)
})

test('parseCursorReport rejects error envelopes and non-object output', () => {
  const pass = { verdict: 'PASS', summary: 'ok', findings: [] }
  assert.deepEqual(parseCursorReport(envelope(pass, { is_error: true })), { report: null, valid: false })
  assert.deepEqual(parseCursorReport(envelope(pass, { subtype: 'error' })), { report: null, valid: false })
  assert.deepEqual(parseCursorReport(envelope(pass, { type: 'turn.completed' })), { report: null, valid: false })
  assert.deepEqual(parseCursorReport(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 42 })), { report: null, valid: false })
  assert.deepEqual(parseCursorReport('not json at all'), { report: null, valid: false })
  assert.deepEqual(parseCursorReport(''), { report: null, valid: false })
})

test('isValidCursorReport mirrors the strict REVIEW_SCHEMA', () => {
  assert.equal(isValidCursorReport({ verdict: 'BLOCKED', summary: 'missing evidence', findings: [] }), true)
  assert.equal(isValidCursorReport({ verdict: 'PASS', summary: 'ok', findings: [{ title: 't', evidence: 'e' }], extra: 1 }), false, 'top-level extra keys are rejected: only verdict/summary/findings are allowed')
  assert.equal(isValidCursorReport(null), false)
  assert.equal(isValidCursorReport([]), false)
  assert.equal(isValidCursorReport({ verdict: 'PASS', summary: 'ok', findings: ['not an object'] }), false)
})

test('runReviewer round-trips a multi-byte character split across stdout chunks and the report still validates', async () => {
  const report = { verdict: 'PASS', summary: '好', findings: [{ title: '标题', evidence: '证据' }] }
  const envelopeText = envelope(report)
  const full = Buffer.from(envelopeText, 'utf8')
  // 好 is U+597D = E5 A5 BD. Split right after its first byte so neither chunk is
  // valid UTF-8 on its own; a per-chunk toString would emit U+FFFD replacement chars.
  const cut = full.indexOf(Buffer.from([0xe5, 0xa5, 0xbd])) + 1
  assert.ok(cut > 0 && cut < full.length, 'split point must fall inside the multi-byte character')

  const fakeSpawn = () => {
    const stdout = new EventEmitter(), stderr = new EventEmitter(), stdin = new EventEmitter()
    stdin.end = () => {}
    const proc = new EventEmitter()
    proc.stdout = stdout; proc.stderr = stderr; proc.stdin = stdin; proc.pid = 1; proc.kill = () => {}
    setImmediate(() => {
      stdout.emit('data', full.subarray(0, cut))
      stdout.emit('data', full.subarray(cut))
      proc.emit('close', 0, null)
    })
    return proc
  }

  const run = await runReviewer('/fake/cursor-agent', ['-p'], 'prompt', tmpdir(), new AbortController().signal, 5000,
    { spawn: fakeSpawn, captureStdout: true, promptOverStdin: true })
  assert.equal(run.code, 0)
  assert.equal(run.stdout, envelopeText, 'multi-byte characters must decode exactly once, not per chunk')
  const parsed = parseCursorReport(run.stdout)
  assert.equal(parsed.valid, true)
  assert.equal(parsed.report.summary, '好')
  assert.equal(parsed.report.findings[0].title, '标题')
})

test('cursor PASS review delivers the prompt positionally and keeps source read-only in a scratch', async t => {
  const f = await fixture(t)
  const result = await f.verify('Review this fixture')
  assert.equal(result.verdict, 'PASS', JSON.stringify(result))
  assert.equal(result.modelDiversity, 'not-verified')
  assert.equal(f.calls.length, 1)
  const call = f.calls[0]
  assert.equal(call.path, f.settings.cliPaths.cursor)
  // Cursor receives the prompt once, as a positional argument, never over stdin.
  assert.equal(call.args.at(-1), call.prompt)
  assert.ok(call.prompt.startsWith(REVIEW_POLICY))
  assert.ok(call.prompt.includes('Evidence bundle:') && call.prompt.includes('Scope:'))
  assert.equal(call.runOptions.promptOverStdin, false)
  assert.equal(call.runOptions.captureStdout, true)
  assert.equal(call.runOptions.env.TMPDIR, call.spawnCwd)
  assert.ok(call.spawnCwd.endsWith('scratch'), `expected scratch cwd, got ${call.spawnCwd}`)
  assert.notEqual(call.spawnCwd, f.cwd)
  assert.ok(!call.args.includes('--output-schema') && !call.args.includes('--output-last-message'))
  // The source workspace is unchanged after a read-only review.
  assert.equal(await readFile(join(f.cwd, 'source.js'), 'utf8'), 'source')
})

test('cursor ISSUES review returns findings and is not reused as a PASS', async t => {
  const f = await fixture(t)
  f.state.report = { verdict: 'ISSUES', summary: 'found a defect', findings: [{ title: 'broken', evidence: 'reproduced' }] }
  const result = await f.verify()
  assert.equal(result.verdict, 'ISSUES')
  assert.deepEqual(result.findings, [{ title: 'broken', evidence: 'reproduced' }])
  assert.equal(result.summary, 'found a defect')
})

test('cursor invalid JSON, is_error, nonzero exit, timeout and cancellation stay BLOCKED', async t => {
  const f = await fixture(t)
  f.state.stdout = envelope('Reply exactly OK')
  assert.equal((await f.verify()).verdict, 'BLOCKED')

  f.state.stdout = envelope({ verdict: 'PASS', summary: 'ok', findings: [] }, { is_error: true })
  assert.equal((await f.verify()).verdict, 'BLOCKED')

  f.state.stdout = null; f.state.report = { verdict: 'PASS', summary: 'ok', findings: [] }
  f.state.code = 7
  assert.equal((await f.verify()).verdict, 'BLOCKED')
  f.state.code = 0

  f.state.timedOut = true
  const timed = await f.verify()
  assert.equal(timed.verdict, 'BLOCKED')
  assert.match(timed.summary, /超时/)
  f.state.timedOut = false

  f.state.cancelled = true
  const cancelled = await f.verify()
  assert.equal(cancelled.verdict, 'BLOCKED')
  assert.match(cancelled.summary, /已取消/)
})

test('cursor unavailable executable and unsupported adapters stay BLOCKED without a reviewer run', async t => {
  const f = await fixture(t)
  const missing = await verifyProject(normalizeConfig({ verificationCli: 'cursor', cliPaths: { cursor: '/nonexistent/cursor-agent' } }),
    f.cwd, 'review source', new AbortController().signal, { probeVersion: f.options.probeVersion })
  assert.equal(missing.verdict, 'BLOCKED')
  assert.match(missing.summary, /不可执行/)

  const unsupported = await verifyProject(normalizeConfig({ verificationCli: 'kimi', cliPaths: { kimi: f.settings.cliPaths.cursor } }),
    f.cwd, 'review source', new AbortController().signal, { probeVersion: f.options.probeVersion })
  assert.equal(unsupported.verdict, 'BLOCKED')
  assert.match(unsupported.summary, /只读调用适配器/)
})

test('a cursor reviewer that mutates source is BLOCKED by the fingerprint backstop', async t => {
  const f = await fixture(t)
  f.options.runReviewer = async () => {
    await writeFile(join(f.cwd, 'source.js'), 'mutated')
    return { code: 0, cancelled: false, timedOut: false, stdout: envelope({ verdict: 'PASS', summary: 'claimed pass', findings: [] }), diagnostics: diagnostics() }
  }
  const result = await f.verify()
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /工作区发生变化/)
  assert.equal(await readFile(join(f.cwd, 'source.js'), 'utf8'), 'mutated')
})

test('cursor reviewer identity reuse hits the cache and a changed cli-config.json invalidates it', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  assert.equal(first.reused, false)
  const reused = await f.verify()
  assert.equal(reused.reused, true)
  assert.equal(reused.cacheKey, first.cacheKey)
  assert.equal(f.calls.length, 1, 'a cache hit must not spawn another reviewer')

  await writeFile(join(f.home, 'cli-config.json'), 'model = "first"\n')
  const withConfig = await f.verify('review source')
  assert.equal(withConfig.reused, false)
  assert.equal(f.calls.length, 2)

  await writeFile(join(f.home, 'cli-config.json'), 'model = "second"\n')
  const changed = await f.verify('review source')
  assert.equal(changed.reused, false, 'changed cursor settings must not reuse the prior verdict')
  assert.notEqual(changed.cacheKey, withConfig.cacheKey)
  assert.equal(f.calls.length, 3)
})

async function abortFixture(t, settings) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-cursor-abort-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const binary = join(cwd, 'cursor-agent')
  await writeFile(binary, '#!/bin/sh\nexit 0\n'); await chmod(binary, 0o755)
  await writeFile(join(cwd, 'source.js'), 'source')
  const home = await mkdtemp(join(tmpdir(), 'pstack-cursor-abort-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousConfigDir = process.env.CURSOR_CONFIG_DIR
  process.env.CURSOR_CONFIG_DIR = home
  t.after(() => { if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR; else process.env.CURSOR_CONFIG_DIR = previousConfigDir })
  const state = { spawned: 0 }
  const options = {
    probeVersion: async () => 'cursor-abort-fixture-1',
    // A real long-lived child keeps the review in flight so the abort hits the genuine
    // AbortController path, rather than a fake runner result that ignores the signal.
    spawn: (_path, _args, opts) => { state.spawned++; return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], opts) },
    runReviewer: async (...args) => (await import('../lib/verification.mjs')).runReviewer(...args),
  }
  const config = settings ?? normalizeConfig({ verificationCli: 'cursor', cliPaths: { cursor: binary } })
  return { cwd, config, options, state }
}

async function runAborted(cwd, config, options, state) {
  const controller = new AbortController()
  const pending = verifyProject(config, cwd, 'review source', controller.signal, options)
  for (let attempt = 0; attempt < 200 && state.spawned === 0; attempt++) await new Promise(r => setTimeout(r, 10))
  assert.equal(state.spawned, 1, 'the reviewer must be running before the abort')
  controller.abort(new Error('caller cancelled'))
  const result = await pending
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /已取消/)
  assert.equal(result.reused, false)
  return result
}

test('aborting the initiating controller during a running cursor review resolves BLOCKED, not AbortError, and caches nothing', async t => {
  const f = await abortFixture(t)
  await runAborted(f.cwd, f.config, f.options, f.state)
  const entries = await readdir(join(f.cwd, '.pstack', 'verification-cache')).catch(() => [])
  assert.deepEqual(entries, [], 'a cancelled review must not be cached')
})

test('verificationReuse off has the same cancellation parity and caches nothing', async t => {
  const f = await abortFixture(t)
  const off = { ...f.config, verificationReuse: 'off' }
  await runAborted(f.cwd, off, f.options, f.state)
  const entries = await readdir(join(f.cwd, '.pstack', 'verification-cache')).catch(() => [])
  assert.deepEqual(entries, [], 'reuse off must not cache a cancelled review')
})

test('an abort during reviewer identity lookup resolves BLOCKED in reuse, off and unidentifiable modes', async t => {
  for (const reuse of ['reuse', 'off']) {
    const f = await fixture(t)
    let release, probed = false
    const gate = new Promise(resolve => { release = resolve })
    f.options.probeVersion = async () => { probed = true; await gate; return 'cursor-fixture-1' }
    const controller = new AbortController()
    const config = reuse === 'off' ? { ...f.settings, verificationReuse: 'off' } : f.settings
    const pending = verifyProject(config, f.cwd, 'review source', controller.signal, f.options)
    for (let attempt = 0; attempt < 200 && !probed; attempt++) await new Promise(r => setTimeout(r, 10))
    assert.equal(probed, true, 'the identity probe must be in flight before the abort')
    controller.abort(new Error('caller cancelled'))
    release()
    const result = await pending
    assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
    assert.match(result.summary, /已取消/)
    assert.equal(result.reused, false)
    assert.equal(f.calls.length, 0, `no reviewer may launch after identity-lookup cancellation (reuse=${reuse})`)
  }

  // An unidentifiable reviewer (probe fails) plus an abort must also resolve BLOCKED, not reject.
  const f = await fixture(t)
  let release, probed = false
  const gate = new Promise(resolve => { release = resolve })
  f.options.probeVersion = async () => { probed = true; await gate; throw new Error('probe failed') }
  const controller = new AbortController()
  const pending = verifyProject(f.settings, f.cwd, 'review source', controller.signal, f.options)
  for (let attempt = 0; attempt < 200 && !probed; attempt++) await new Promise(r => setTimeout(r, 10))
  assert.equal(probed, true, 'the identity probe must be in flight before the abort')
  controller.abort(new Error('caller cancelled'))
  release()
  const result = await pending
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /已取消/)
  assert.equal(result.reused, false)
  assert.equal(f.calls.length, 0, 'an unidentifiable reviewer must not launch after cancellation')
})
