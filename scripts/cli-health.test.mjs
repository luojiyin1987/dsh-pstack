import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, rm, readFile, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCli, createCliCheckCache } from '../lib/cli-health.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-cli-check-')), path = join(cwd, 'codex')
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(path, '#!/bin/sh\n[ "$1" = "--version" ] && [ "$#" = "1" ]\n')
  await chmod(path, 0o755)
  return { cwd, path }
}

test('new CLI checks require a successful bounded startup and distinguish review adapter support', async t => {
  const { path, cwd } = await fixture(t)
  const settings = { cliPaths: { codex: path, cursor: path, custom: path } }
  assert.deepEqual(await checkCli(settings, 'codex'), { id: 'codex', path, available: true, reviewSupported: true })
  assert.deepEqual(await checkCli(settings, 'cursor'), { id: 'cursor', path, available: true, reviewSupported: true })
  assert.equal((await checkCli(settings, 'custom')).reviewSupported, false)
  await writeFile(path, '#!/bin/sh\necho private-token >&2\nexit 1\n')
  const failed = await checkCli(settings, 'codex')
  assert.equal(failed.available, false)
  assert.ok(!JSON.stringify(failed).includes('private-token'))
  await chmod(path, 0o644)
  assert.equal((await checkCli(settings, 'codex')).available, false)
  assert.equal((await checkCli({ cliPaths: { codex: cwd } }, 'codex')).available, false)
  await chmod(path, 0o755); await writeFile(path, '#!/bin/sh\nsleep 30\n')
  assert.equal((await checkCli(settings, 'codex', { timeoutMs: 20 })).available, false)
})

test('single CLI endpoint checks an unsaved path without touching settings or any model', async t => {
  const { path } = await fixture(t)
  let handler
  const ctx = { effect() {}, get: name => name === 'webServer' ? { register: spec => { handler = spec.handler } }
    : name === 'configEditor' ? { edit: () => assert.fail('probe must not save') }
      : name === 'llm' ? assert.fail('probe must not use a model') : undefined }
  registerConfigRoute(ctx, normalizeConfig({}))
  const request = async (body, method = 'POST') => {
    let status, result
    await handler({ method, url: '/api/dsh-pstack/cli-check', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
      { writeHead: code => { status = code }, end: bytes => { result = JSON.parse(bytes) } })
    return { status, result }
  }
  assert.deepEqual((await request({ id: 'codex', path })).result, { ok: true, cli: { id: 'codex', path, available: true, reviewSupported: true } })
  assert.deepEqual((await request({ id: 'cursor', path })).result, { ok: true, cli: { id: 'cursor', path, available: true, reviewSupported: true } })
  assert.equal((await request({ id: 'codex', path: path + '.missing' })).result.cli.available, false)
  assert.equal((await request({ id: 'codex', path: 'relative/path' })).status, 400)
  assert.equal((await request({ id: 'bad id', path })).status, 400)
  assert.equal((await request(null)).status, 400)
  assert.equal((await request({}, 'GET')).status, 405)
})

test('settings reopen and route reload reuse CLI startup results; explicit rechecks still run', async t => {
  const { path, cwd } = await fixture(t), count = join(cwd, 'starts'), fail = join(cwd, 'fail')
  await writeFile(path, `#!/bin/sh\necho start >> '${count}'\n[ ! -f '${fail}' ]\n`)
  const entry = { options: { config: { cliPaths: { codex: path }, extraClis: `codex=${path}`, verificationCli: 'codex' } } }
  let handler
  const ctx = { fiber: { entry }, effect() {}, get: name => name === 'webServer' ? { register: spec => { handler = spec.handler } } : undefined }
  const mount = () => registerConfigRoute(ctx, normalizeConfig(entry.options.config))
  const request = async (endpoint, body) => {
    let result
    await handler({ method: body ? 'POST' : 'GET', url: `/api/dsh-pstack/${endpoint}`,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
    { writeHead: code => assert.equal(code, 200), end: bytes => { result = JSON.parse(bytes) } })
    return result
  }
  const cli = async () => (await request('config')).acp.find(cli => cli.id === 'codex')
  mount()
  await request('cli-check', { id: 'codex', path })
  for (let i = 0; i < 3; i++) {
    mount()
    assert.equal((await cli()).checked, true)
    assert.equal((await cli()).available, true)
  }
  assert.equal((await readFile(count, 'utf8')).trim().split('\n').length, 1)
  await writeFile(fail, '')
  await request('cli-check', { id: 'codex', path })
  assert.equal((await cli()).checked, true)
  assert.equal((await cli()).available, false, 'an unchanged binary can fail startup; do not replace the result with existsSync')
  await rm(fail)
  await request('cli-check', { id: 'codex', path })
  assert.equal((await cli()).available, true)
  assert.equal((await readFile(count, 'utf8')).trim().split('\n').length, 3)
  await writeFile(path, '#!/bin/sh\nexit 0\n')
  assert.equal((await cli()).checked, false, 'a changed executable invalidates its previous startup result')
  assert.equal((await cli()).available, false, 'reopening again must not silently trust the changed binary')
})

test('CLI cache is scoped to id and path and invalidates replaced symlink targets and permissions', async t => {
  const { path, cwd } = await fixture(t), link = join(cwd, 'link'), replacement = join(cwd, 'other')
  await symlink(path, link)
  const cache = createCliCheckCache(), cli = { id: 'codex', path: link, available: true, reviewSupported: true }
  cache.remember(cli, cache.identity(link))
  assert.equal(cache.get('codex', link).available, true)
  assert.equal(cache.get('cursor', link), null)
  assert.equal(cache.get('codex', path), null)
  await writeFile(replacement, '#!/bin/sh\nexit 0\n'); await chmod(replacement, 0o755)
  await unlink(link); await symlink(replacement, link)
  assert.equal(cache.get('codex', link).checked, false)
  cache.remember(cli, cache.identity(link))
  await chmod(replacement, 0o644)
  assert.equal(cache.get('codex', link).checked, false)
  const before = cache.identity(link)
  await rm(replacement)
  cache.remember(cli, before)
  assert.equal(cache.get('codex', link).checked, false, 'a binary changed during probing cannot be cached')
})
