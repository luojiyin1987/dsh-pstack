import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, chmod, rm, cp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { verifyProject, REVIEW_POLICY } from '../lib/verification.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

if (!process.env.DSH_PSTACK_CACHE_KEY_DIR) {
  const cacheKeyDir = mkdtempSync(join(tmpdir(), 'pstack-reuse-cache-key-'))
  process.env.DSH_PSTACK_CACHE_KEY_DIR = cacheKeyDir
  after(() => rmSync(cacheKeyDir, { recursive: true, force: true }))
}

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-cache-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const binary = join(cwd, 'codex')
  await writeFile(binary, '#!/bin/sh\nexit 0\n'); await chmod(binary, 0o755)
  await writeFile(join(cwd, 'source.js'), 'source')
  const settings = normalizeConfig({ verificationCli: 'codex', cliPaths: { codex: binary } })
  let count = 0, prompts = [], version = 'fixture-1'
  const options = { spawn: (_path, args, opts) => {
    count++
    const flagAt = args.indexOf('--output-last-message')
    if (flagAt < 0) process.exit(0)
    const dest = args[flagAt + 1]
    return spawn(process.execPath, ['-e', `let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{require('node:fs').writeFileSync(${JSON.stringify(dest)}, JSON.stringify({verdict:'PASS',summary:'fixture',findings:[]}));console.log(JSON.stringify({type:'turn.completed'}))})`], opts)
  }, runReviewer: async (...args) => {
    prompts.push(args[2])
    const { runReviewer } = await import('../lib/verification.mjs')
    return runReviewer(...args)
  } }
  const verify = (scope = 'review source', config = settings) => verifyProject(config, cwd, scope, new AbortController().signal, options)
  options.probeVersion = async () => version
  return { cwd, settings, verify, count: () => count, prompts, options, setVersion: next => { version = next } }
}

test('identity reuse hit spawns no reviewer, retains origin, and logs degradation', async t => {
  const f = await fixture(t)
  const fresh = await f.verify(), reused = await f.verify()
  assert.equal(f.count(), 1)
  assert.equal(fresh.reused, false)
  assert.equal(reused.reused, true)
  assert.deepEqual(reused.reusedFrom, { evidence: fresh.evidence, timestamp: fresh.timestamp })
  assert.equal(reused.cacheKey, fresh.cacheKey)
  assert.match(await readFile(join(f.cwd, 'decisions.tsv'), 'utf8'), /reuse independent review with degradation/)
  assert.ok(f.prompts[0].startsWith(REVIEW_POLICY))
  assert.ok(f.prompts[0].indexOf('Evidence bundle:') < f.prompts[0].indexOf('Scope:'))
  assert.match(f.prompts[0], /at most 4 commands/)
})

test('two concurrent identical verifies spawn one process and return the same result', async t => {
  const f = await fixture(t)
  const [a, b] = await Promise.all([f.verify(), f.verify()])
  assert.equal(f.count(), 1)
  assert.deepEqual(a, b)
})

test('reuse off bypasses populated cache and performs two fresh reviews', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  // A cache read would visibly fail by reusing this valid entry.
  const cachePath = join(f.cwd, '.pstack', 'verification-cache', `${first.cacheKey}.json`)
  const original = await readFile(cachePath, 'utf8')
  let cacheReads = 0
  f.options.readCache = async () => { cacheReads++; throw new Error('off must not read cache') }
  const off = { ...f.settings, verificationReuse: 'off' }
  const a = await f.verify('review source', off), b = await f.verify('review source', off)
  assert.equal(f.count(), 3)
  assert.equal(cacheReads, 0)
  assert.equal(a.reused, false); assert.equal(b.reused, false)
  assert.notEqual(a.id, b.id)
  assert.equal(await readFile(cachePath, 'utf8'), original)
})

test('fingerprint, scope, reviewer bytes and corrupted stored identity invalidate reuse', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  const path = join(f.cwd, '.pstack', 'verification-cache', `${first.cacheKey}.json`)
  const stored = JSON.parse(await readFile(path, 'utf8')); stored.fingerprint = 'wrong'
  await writeFile(path, JSON.stringify(stored))
  assert.equal((await f.verify()).reused, false)
  await writeFile(join(f.cwd, 'source.js'), 'changed')
  assert.notEqual((await f.verify()).cacheKey, first.cacheKey)
  await f.verify('different scope')
  await writeFile(join(f.cwd, 'codex'), '#!/bin/sh\nexit 1\n')
  await f.verify('different scope')
  assert.equal(f.count(), 5)
})

test('review settings normalize bounded optional defaults', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.verificationReuse, 'reuse')
  assert.equal(defaults.verificationMaxCommands, 4)
  assert.equal(defaults.verificationEvidenceCharacters, 24000)
  const invalid = normalizeConfig({ verificationReuse: 'unknown', verificationMaxCommands: -1, verificationEvidenceCharacters: 0 })
  assert.equal(invalid.verificationReuse, 'reuse')
  assert.equal(invalid.verificationMaxCommands, 4)
  assert.equal(invalid.verificationEvidenceCharacters, 24000)
  // A zero command budget would invite a rubber stamp, so the floor is one command.
  assert.equal(normalizeConfig({ verificationMaxCommands: 0 }).verificationMaxCommands, 4)
})

test('a waiter that cancels does not cancel the shared review another caller is waiting on', async t => {
  const f = await fixture(t)
  const first = f.verify()
  // Wait until the leading review actually spawned, so the next call joins a live flight.
  for (let attempt = 0; attempt < 200 && f.count() === 0; attempt++) await new Promise(r => setTimeout(r, 10))
  assert.equal(f.count(), 1)
  const second = new AbortController()
  const waiting = verifyProject(f.settings, f.cwd, 'review source', second.signal, f.options)
  second.abort(new Error('caller gave up'))
  await assert.rejects(waiting, /caller gave up/)
  const value = await first
  assert.equal(value.reused, false)
  assert.equal(f.count(), 1)
  // The cancelled waiter must not poison the flight for the next caller.
  assert.equal((await f.verify()).reused, true)
})

test('a fabricated cache entry and receipt cannot grant a PASS without a reviewer run', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  assert.equal(first.verdict, 'PASS')
  // Rewrite both workspace-controlled files as if an always-PASS reviewer had run on other code.
  const cachePath = join(f.cwd, '.pstack', 'verification-cache', `${first.cacheKey}.json`)
  const receiptPath = join(f.cwd, first.evidence)
  const stored = JSON.parse(await readFile(cachePath, 'utf8'))
  const forged = { ...stored.result, reused: false, timestamp: '2026-01-01T00:00:00.000Z', summary: 'forged' }
  await writeFile(cachePath, JSON.stringify({ ...stored, result: forged }))
  await writeFile(receiptPath, JSON.stringify(forged))
  const second = await f.verify()
  assert.equal(second.reused, false, 'an unsigned edit must be a cache miss')
  assert.equal(f.count(), 2)
})

test('a reused receipt cannot rename its own reviewer, id or scope', async t => {
  const f = await fixture(t)
  await f.verify()
  const forgeries = [{ id: 'forged-verification-id' }, { reviewer: 'cli:never-executed' }, { taskScope: 'forged scope' }]
  let expected = 1
  for (const forgery of forgeries) {
    const [field] = Object.keys(forgery)
    const cachePath = join(f.cwd, '.pstack', 'verification-cache', `${(await latestCacheKey(f.cwd))}.json`)
    const entry = JSON.parse(await readFile(cachePath, 'utf8'))
    const receiptPath = join(f.cwd, entry.result.evidence)
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    // Both workspace-controlled files stay consistent with each other and keep the original
    // signature: only a signature covering these fields can reject the edit.
    await writeFile(cachePath, JSON.stringify({ ...entry, result: { ...entry.result, ...forgery } }))
    await writeFile(receiptPath, JSON.stringify({ ...receipt, ...forgery }))
    const result = await f.verify()
    assert.equal(result.reused, false, `a forged ${field} must not be reusable`)
    assert.notEqual(result[field], forgery[field])
    expected++
    assert.equal(f.count(), expected)
  }
})

test('two installations that ship identical launcher bytes are not the same reviewer', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  const copy = join(f.cwd, 'codex-copy')
  await writeFile(copy, await readFile(join(f.cwd, 'codex')))
  await chmod(copy, 0o755)
  const second = await f.verify('review source', { ...f.settings, cliPaths: { codex: copy } })
  assert.equal(second.reused, false, 'an identical launcher elsewhere is a different installation')
  assert.notEqual(second.cacheKey, first.cacheKey)
  assert.equal(f.count(), 2)
})

test('a reviewer backend upgrade invalidates a cached verdict', async t => {
  const f = await fixture(t)
  await f.verify()
  assert.equal(f.count(), 1)
  // An unchanged launcher can exec a separately updated backend: only the version probe sees it.
  f.setVersion('fixture-2')
  const after = await f.verify()
  assert.equal(after.reused, false, 'a new backend version must not reuse the old verdict')
  assert.equal(f.count(), 2)
})

test('reviewer configuration changes invalidate a cached verdict', async t => {
  const f = await fixture(t)
  const home = await mkdtemp(join(tmpdir(), 'pstack-codex-home-'))
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  await writeFile(join(home, 'config.toml'), 'model = "first"\n')
  const first = await f.verify()
  assert.equal((await f.verify()).reused, true)
  assert.equal(f.count(), 1)
  // The executable, its path and the environment are unchanged; only the settings differ.
  await writeFile(join(home, 'config.toml'), 'model = "second"\n')
  const after = await f.verify()
  assert.equal(after.reused, false, 'changed reviewer settings must not reuse the old verdict')
  assert.notEqual(after.cacheKey, first.cacheKey)
  assert.equal(f.count(), 2)
})

test('a copied workspace does not inherit another workspace verdict', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  assert.equal(f.count(), 1)
  // Same bytes, different absolute path: the reviewer reads the root, so this is a new question.
  const twin = await mkdtemp(join(tmpdir(), 'pstack-cache-twin-'))
  t.after(() => rm(twin, { recursive: true, force: true }))
  await cp(f.cwd, twin, { recursive: true, verbatimSymlinks: true })
  const copied = await verifyProject(f.settings, twin, 'review source', new AbortController().signal, f.options)
  assert.equal(copied.reused, false, 'a copied receipt must not answer for another workspace')
  assert.notEqual(copied.cacheKey, first.cacheKey)
  assert.equal(f.count(), 2)
})

test('an unestablishable reviewer identity is never cached', async t => {
  const f = await fixture(t)
  f.options.probeVersion = async () => { throw new Error('probe failed') }
  const a = await f.verify(), b = await f.verify()
  // Distinct reviewers would otherwise collapse onto one constant identity and share a receipt.
  assert.equal(f.count(), 2)
  assert.equal(a.reused, false)
  assert.equal(b.reused, false)
  const entries = await readdir(join(f.cwd, '.pstack', 'verification-cache')).catch(() => [])
  assert.deepEqual(entries, [])
})

test('a failed version probe is treated as an unestablished identity', async t => {
  const f = await fixture(t)
  // A launcher whose backend cannot be identified must not cache, unlike a throwing probe.
  f.options.probeVersion = async () => null
  const a = await f.verify(), b = await f.verify()
  assert.equal(f.count(), 2)
  assert.equal(a.reused, false); assert.equal(b.reused, false)
  const entries = await readdir(join(f.cwd, '.pstack', 'verification-cache')).catch(() => [])
  assert.deepEqual(entries, [])
})

test('a receipt records a platform-independent evidence path', async t => {
  const f = await fixture(t)
  const first = await f.verify()
  // Windows join() would record backslashes, which the receipt validator never accepts.
  assert.match(first.evidence, /^\.pstack\/verification\/[a-f0-9-]+\.json$/)
  assert.equal((await f.verify()).reused, true)
})

test('aborting during a cache-hit read cannot hand back a cached verdict', async t => {
  const f = await fixture(t)
  const fresh = await f.verify()
  assert.equal(fresh.reused, false)
  assert.equal(fresh.verdict, 'PASS')

  let releaseRead, reads = 0
  const gate = new Promise(resolve => { releaseRead = resolve })
  f.options.readCache = async path => { reads++; await gate; return readFile(path, 'utf8') }

  const controller = new AbortController()
  const pending = verifyProject(f.settings, f.cwd, 'review source', controller.signal, f.options)
  for (let attempt = 0; attempt < 200 && reads === 0; attempt++) await new Promise(r => setTimeout(r, 10))
  assert.equal(reads, 1, 'the cache read must be in flight before the abort')
  controller.abort(new Error('caller cancelled'))
  releaseRead()
  const result = await pending
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /已取消/)
  assert.equal(result.reused, false)
  assert.equal(f.count(), 1, 'a cancelled cache hit must not spawn a fresh reviewer')
})

test('an abort during cache-hit log preparation records no reuse row and returns BLOCKED', async t => {
  const f = await fixture(t)
  const fresh = await f.verify()
  assert.equal(fresh.reused, false)
  assert.equal(fresh.verdict, 'PASS')
  const decisionLog = join(f.cwd, 'decisions.tsv')
  const before = await readFile(decisionLog, 'utf8')
  const entriesBefore = await readdir(join(f.cwd, '.pstack', 'verification-cache'))

  const controller = new AbortController()
  let finalized = false
  // The reuse finalization seam runs after the decision-log path validation, mkdir and
  // header creation, immediately before the terminal signal check. Aborting here is the
  // deterministic analogue of an abort landing during recordReview's async mkdir: the old
  // code appended the PASS reuse row before its post-check, leaving a PASS row beside a
  // BLOCKED result with a different id.
  f.options.beforeReuseFinalize = async () => {
    finalized = true
    controller.abort(new Error('caller cancelled'))
  }
  const result = await verifyProject(f.settings, f.cwd, 'review source', controller.signal, f.options)
  assert.equal(finalized, true, 'the reuse finalization seam must run before the reuse row is locked in')
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /已取消/)
  assert.equal(result.reused, false)
  // A cancelled cache hit must not append a PASS/ISSUES reuse row: the decision log is
  // byte-identical to its pre-call state, keeping evidence, decision and result consistent.
  assert.equal(await readFile(decisionLog, 'utf8'), before)
  assert.deepEqual(await readdir(join(f.cwd, '.pstack', 'verification-cache')), entriesBefore)
  assert.equal(f.count(), 1, 'a cancelled cache hit must not spawn a fresh reviewer')
})

test('an abort after the reviewer exits cannot cache or return PASS', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  const real = f.options.runReviewer
  f.options.runReviewer = async (...args) => {
    const run = await real(...args)
    // The reviewer has already exited and dropped its abort listener, so this abort lands
    // after `close` but before the receipt/fingerprint/cache writes finish.
    controller.abort(new Error('caller cancelled'))
    return run
  }
  const result = await verifyProject(f.settings, f.cwd, 'review source', controller.signal, f.options)
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /已取消/)
  assert.equal(result.reused, false)
  const entries = await readdir(join(f.cwd, '.pstack', 'verification-cache')).catch(() => [])
  assert.deepEqual(entries, [], 'a cancelled review must not be cached')
})

test('an abort during the final receipt/decision/cache persistence phase cannot cache or return PASS', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  let finalized = false
  // The finalization seam runs after the reviewer exited and all preparation (receipt and
  // cache directories, decision-log header, cache secret) is done, immediately before the
  // terminal signal check. Aborting here is the deterministic analogue of the old
  // post-snapshot window where receipt/cache writes could still turn cancellation into PASS.
  f.options.beforeFinalize = async () => {
    finalized = true
    controller.abort(new Error('caller cancelled'))
  }
  const result = await verifyProject(f.settings, f.cwd, 'review source', controller.signal, f.options)
  assert.equal(finalized, true, 'the finalization seam must run before the verdict is locked in')
  assert.equal(result.verdict, 'BLOCKED', JSON.stringify(result))
  assert.match(result.summary, /已取消/)
  assert.equal(result.reused, false)
  // The persisted receipt must agree with the returned verdict on BLOCKED.
  const receipt = JSON.parse(await readFile(join(f.cwd, result.evidence), 'utf8'))
  assert.equal(receipt.verdict, 'BLOCKED')
  assert.equal(receipt.id, result.id)
  assert.equal(receipt.summary, result.summary)
  // The decision log must record BLOCKED for this verification, never a PASS row.
  assert.match(await readFile(join(f.cwd, 'decisions.tsv'), 'utf8'), new RegExp(`BLOCKED: reviewer=cli:codex verification=${result.id}`))
  // No cache entry may exist for a cancelled review.
  const entries = await readdir(join(f.cwd, '.pstack', 'verification-cache')).catch(() => [])
  assert.deepEqual(entries, [], 'a cancelled review must not be cached')
})

async function latestCacheKey(cwd) {
  const { readdir } = await import('node:fs/promises')
  const files = await readdir(join(cwd, '.pstack', 'verification-cache'))
  return files.filter(name => name.endsWith('.json')).at(-1).replace(/\.json$/, '')
}
