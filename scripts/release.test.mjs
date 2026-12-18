import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readProjectActions } from '../lib/project-actions.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pstack-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '0' }
  const cwd = join(dir, 'work')
  mkdirSync(cwd)
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const write = (path, content) => writeFileSync(join(cwd, path), content)
  const read = path => readFileSync(join(cwd, path), 'utf8')
  return { cwd, git, env, write, read }
}

test('release Pill backfills once, waits for GitHub, then pushes a single atomic patch tag', async t => {
  const { actions, issues } = await readProjectActions(process.cwd())
  assert.deepEqual(issues, [])
  const button = actions.find(action => action.label === '发版')
  assert.equal(button.confirm, true)
  assert.match(button.command, /node scripts\/release\.mjs$/)
  const { cwd, git, env, write, read } = fixture(t)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('init', '-q', '--bare', '../origin.git')
  const url = 'git@github.com:zzalancelot/dsh-pstack.git'
  git('remote', 'add', 'origin', url)
  git('config', 'url.' + join(cwd, '..', 'origin.git') + '.insteadOf', url)
  mkdirSync(join(cwd, '.github'))
  mkdirSync(join(cwd, 'docs'))
  write('.github/first-release.md', readFileSync(new URL('../.github/first-release.md', import.meta.url)))
  const pkg = { name: 'ds-harness-pstack', version: '0.70.2' }
  write('package.json', JSON.stringify(pkg))
  write('dsh-plugin.json', JSON.stringify(pkg))
  write('package-lock.json', JSON.stringify({ ...pkg, packages: { '': pkg } }))
  const docs = ['README.md', 'README.zh.md', 'docs/GUIDE.md', 'docs/GUIDE.zh.md']
  for (const file of docs) write(file, 'ds-harness-pstack@0.70.2')
  git('add', '.')
  git('commit', '-qm', 'original')
  const first = git('rev-parse', 'HEAD')
  git('push', '-q', 'origin', 'main')
  const run = (args = {}, error) => {
    const code = 'import { release } from ' + JSON.stringify(new URL('release.mjs', import.meta.url).href) +
      '; await release({firstCommit:"' + first + '",verify:async()=>{},...' + JSON.stringify(args) + '})'
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, cwd, encoding: 'utf8' })
    if (!error) return assert.equal(result.status, 0, result.stderr)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, error)
  }
  run({ preview: true })
  assert.equal(git('status', '--porcelain'), '')
  run()
  assert.equal(git('log', '-1', '--format=%s'), 'chore: backfill GitHub release v0.70.2')
  assert.match(read('CHANGELOG.md'), /^## v0\.70\.2/)
  assert.equal(git('ls-remote', '--tags', 'origin'), '')
  run({}, /首次发版已请求/)
  git('push', '-q', 'origin', first + ':refs/tags/v0.70.2')
  run({}, /没有新的提交/)
  write('feature', 'test')
  run({}, /工作树不干净/)
  git('add', 'feature')
  git('commit', '-qm', 'fix: improve startup')
  run()
  for (const path of docs) assert.equal(read(path), 'ds-harness-pstack@0.70.3')
  for (const path of ['package.json', 'dsh-plugin.json', 'package-lock.json']) {
    assert.equal(JSON.parse(read(path)).version, '0.70.3')
  }
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].version, '0.70.3')
  assert.match(read('CHANGELOG.md'), /^## v0\.70\.3\n\n- fix: improve startup/)
  assert.match(read('CHANGELOG.md'), /## v0\.70\.2/)
  for (const ref of ['refs/heads/main', 'refs/tags/v0.70.3']) {
    assert.equal(git('ls-remote', 'origin', ref).split('\t')[0], git('rev-parse', 'HEAD'))
  }
  run({}, /没有新的提交/)
})

test('registry retries only accept identical bytes and select only the latest changelog section', t => {
  const { cwd, env, write, read } = fixture(t)
  mkdirSync(join(cwd, 'artifacts'))
  const version = '0.70.3'
  const integrity = 'sha512-' + createHash('sha512').update('verified').digest('base64')
  write('artifacts/ds-harness-pstack-0.70.3.tgz', 'verified')
  write('CHANGELOG.md', '## v0.70.3\n\nChanges\n\n## v0.70.2\n\nPrevious version')
  const script = new URL('../.github/release-package.mjs', import.meta.url).href
  function run(action, hash, release = version) {
    const data = { name: 'ds-harness-pstack', version: release, dist: { integrity: hash } }
    const code = 'globalThis.fetch = async () => Response.json(' + JSON.stringify(data) + '); await import("' + script + '")'
    return spawnSync(process.execPath, ['--input-type=module', '-e', code, 'fixture', action, release],
      { cwd, env: { ...env, PATH: cwd }, encoding: 'utf8' })
  }
  assert.match(run('publish', integrity, '0.70.2').stderr, /Never republish/)
  assert.match(run('publish', 'wrong').stderr, /different bytes/)
  assert.match(run('source', 'wrong').stderr, /different bytes/)
  assert.match(run('source', 'wrong', '0.70.2').stderr, /different bytes/)
  write('artifacts/notes.md', 'Existing release notes')
  const source = run('source', integrity)
  assert.equal(source.status, 0, source.stderr)
  assert.equal(read('artifacts/notes.md'), 'Existing release notes')
  for (const action of ['publish', 'attach']) {
    const result = run(action, integrity)
    assert.equal(result.status, 0, result.stderr)
  }
  assert.equal(read('artifacts/notes.md'), 'Changes\n')
})

test('GitHub Packages mirror checks scoped bytes and never retries an ambiguous upload', t => {
  const { cwd, env, write } = fixture(t)
  mkdirSync(join(cwd, 'artifacts'))
  const name = '@zzalancelot/ds-harness-pstack'
  const version = '0.70.2'
  const filename = 'zzalancelot-ds-harness-pstack-0.70.2.tgz'
  const integrity = 'sha512-' + createHash('sha512').update('mirror').digest('base64')
  write('artifacts/' + filename, 'mirror')
  write('artifacts/github-package-report.json', JSON.stringify({ name, version, filename, integrity }))
  const script = new URL('../.github/github-package.mjs', import.meta.url).href
  const run = responses => {
    // Do not allow either registry access or a real npm process in this fixture.
    const code = `
      import assert from 'node:assert/strict'
      import cp from 'node:child_process'
      import { syncBuiltinESMExports } from 'node:module'
      cp.execFileSync = (cmd, args) => {
        assert.equal(cmd, 'npm')
        console.log(JSON.stringify(args))
      }
      syncBuiltinESMExports()
      const queue = ${JSON.stringify(responses)}
      globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://npm.pkg.github.com/@zzalancelot%2fds-harness-pstack')
        assert.equal(options.headers.authorization, 'Bearer fixture')
        const response = queue.shift()
        assert.ok(response)
        return typeof response === 'number' ? new Response(null, { status: response }) : Response.json(response)
      }
      await import('${script}')
      assert.equal(queue.length, 0)
    `
    return spawnSync(process.execPath, ['--input-type=module', '-e', code, 'fixture', version],
      { cwd, env: { ...env, PATH: cwd, NODE_AUTH_TOKEN: 'fixture' }, encoding: 'utf8' })
  }
  const exists = { name, versions: { [version]: { name, version, dist: { integrity } } } }
  const create = run([404, exists])
  assert.equal(create.status, 0, create.stderr)
  assert.match(create.stdout, /"publish","artifacts\/zzalancelot-ds-harness-pstack-0.70.2.tgz"/)
  assert.match(create.stdout, /--registry=https:\/\/npm.pkg.github.com/)
  assert.match(create.stdout, /--ignore-scripts/)
  assert.match(create.stdout, /--tag=latest/)
  const older = run([{ name, versions: {}, 'dist-tags': { latest: '0.70.10' } }, exists])
  assert.equal(older.status, 0, older.stderr)
  assert.match(older.stdout, /--tag=historical/)
  const retry = run([exists])
  assert.equal(retry.status, 0, retry.stderr)
  assert.doesNotMatch(retry.stdout, /"publish"/)
  for (const response of [401, 403, 500, { name, versions: { [version]: { name, version, dist: { integrity: 'sha512-other' } } } }]) {
    const failure = run([response])
    assert.notEqual(failure.status, 0)
    assert.doesNotMatch(failure.stdout, /"publish"/)
  }
  write('artifacts/' + filename, 'modified')
  assert.match(run([]).stderr, /archive changed/)
})
