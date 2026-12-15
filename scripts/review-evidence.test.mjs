import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { buildReviewEvidence, collectReviewEvidence } from '../lib/review-evidence.mjs'

// Test repositories must not inherit runner/user Git filters (e.g. Git LFS on
// Ubuntu). These environment changes affect only this isolated Node test worker
// and its subprocesses, never the user's Git configuration or runtime policy.
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = devNull
delete process.env.GIT_CONFIG_COUNT
delete process.env.GIT_CONFIG

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pstack-evidence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('evidence rendering is pure, deterministic and obeys even tiny character budgets', () => {
  const snapshot = { repository: true, head: 'abc', branch: 'main', changedPaths: [' M a.js'], diff: 'x'.repeat(50000) }
  for (const budget of [1, 12, 100, 24000]) {
    const settings = { verificationEvidenceCharacters: budget }
    const a = buildReviewEvidence(snapshot, settings)
    assert.equal(a, buildReviewEvidence(snapshot, settings))
    assert.ok(a.length <= budget)
  }
})

test('git evidence includes staged and unstaged tracked diff, excluding logs, metadata and outside files', async t => {
  const root = await fixture(t)
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-q'])
  await writeFile(join(root, 'source.js'), 'original\n')
  await writeFile(join(root, 'decisions.tsv'), 'secret-log\n')
  await mkdir(join(root, '.pstack'))
  await writeFile(join(root, '.pstack', 'receipt'), 'secret-receipt\n')
  git(['add', '.'])
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'])
  await writeFile(join(root, 'source.js'), 'staged\n'); git(['add', 'source.js'])
  await writeFile(join(root, 'source.js'), 'unstaged\n')
  await writeFile(join(root, 'decisions.tsv'), 'changed-secret-log\n')
  await writeFile(join(root, '.pstack', 'receipt'), 'changed-secret-receipt\n')
  await symlink('/etc/passwd', join(root, 'outside'))
  const a = await collectReviewEvidence(root)
  assert.equal(a, await collectReviewEvidence(root))
  assert.match(a, /unstaged/)
  assert.match(a, /source.js/)
  assert.ok(a.length <= 24000)
  assert.doesNotMatch(a, /secret-log|secret-receipt|root:.*:0:0/)
})

test('non-repository manifest is deterministic and missing git produces an empty reasoned bundle', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'source.js'), 'source')
  await writeFile(join(root, 'decisions.tsv'), 'log')
  const a = await collectReviewEvidence(root)
  assert.equal(a, await collectReviewEvidence(root))
  assert.match(a, /source.js/)
  assert.doesNotMatch(a, /decisions.tsv/)
  const missing = await collectReviewEvidence(root, {}, { git: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } })
  assert.match(missing, /git unavailable; empty evidence bundle/)
  assert.doesNotMatch(missing, /source.js/)
})

test('an untracked secret file never contributes its bytes, only its name', async t => {
  const root = await fixture(t)
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-q'])
  await writeFile(join(root, 'source.js'), 'original\n')
  git(['add', '.'])
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'])
  await writeFile(join(root, '.env'), 'API_KEY=super-secret-value\n')
  const bundle = await collectReviewEvidence(root)
  assert.match(bundle, /\.env/)
  assert.doesNotMatch(bundle, /super-secret-value/)
})

test('staged content is visible before the first commit', async t => {
  const root = await fixture(t)
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-q'])
  await writeFile(join(root, 'staged.js'), 'export const staged = 1\n')
  git(['add', 'staged.js'])
  // No commit yet: comparing against the index would report nothing at all.
  const bundle = await collectReviewEvidence(root)
  assert.match(bundle, /staged\.js/)
  assert.match(bundle, /export const staged = 1/)
})

test('repository clean filters never run during evidence collection', async t => {
  const root = await fixture(t)
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const marker = join(root, 'filter-ran')
  git(['init', '-q'])
  await writeFile(join(root, 'filthy.js'), 'export const value = 1\n')
  await writeFile(join(root, '.gitattributes'), '*.js filter=tripwire\n')
  git(['add', '.'])
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'])
  // Configure the driver after the commit: git add itself would run the filter.
  // Absolute path and builtin redirection: an empty PATH would not stop this.
  git(['config', 'filter.tripwire.clean', `printf x > ${JSON.stringify(marker)}; /bin/cat`])
  // An unstaged worktree change is the path that makes Git convert through the clean filter.
  await writeFile(join(root, 'filthy.js'), 'export const value = 2\n')
  // A hostile attribute file must not reach a shell while the host collects evidence.
  const bundle = await collectReviewEvidence(root).catch(() => '')
  assert.equal(existsSync(marker), false, 'clean filter executed on the host')
  assert.match(bundle, /defines a clean filter/)
  assert.doesNotMatch(bundle, /export const value = 2/)
})

test('an inherited global clean filter still withholds evidence instead of running host commands', async t => {
  const root = await fixture(t)
  execFileSync('git', ['init', '-q'], { cwd: root })
  await writeFile(join(root, 'source.js'), 'source\n')
  const marker = join(root, 'global-filter-ran'), config = join(root, 'global.gitconfig')
  await writeFile(config, `[filter "ci-lfs"]\n  clean = "printf x > ${marker}"\n`)
  const previous = process.env.GIT_CONFIG_GLOBAL
  t.after(() => { process.env.GIT_CONFIG_GLOBAL = previous })
  process.env.GIT_CONFIG_GLOBAL = config
  const evidence = await collectReviewEvidence(root)
  assert.match(evidence, /defines a clean filter/)
  assert.doesNotMatch(evidence, /source\.js/)
  assert.equal(existsSync(marker), false)
})

test('staged content survives a worktree restored to the committed bytes', async t => {
  const root = await fixture(t)
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-q'])
  await writeFile(join(root, 'source.js'), 'committed\n')
  git(['add', '.'])
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'])
  await writeFile(join(root, 'source.js'), 'staged-only-content\n')
  git(['add', 'source.js'])
  // Worktree back to the committed bytes: a HEAD-to-worktree diff would now be empty.
  await writeFile(join(root, 'source.js'), 'committed\n')
  const bundle = await collectReviewEvidence(root)
  assert.match(bundle, /staged-only-content/, 'staged bytes must reach the reviewer')
})
