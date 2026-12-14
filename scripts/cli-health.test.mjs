import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkCli } from '../lib/cli-health.mjs'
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
  const settings = { cliPaths: { codex: path, custom: path } }
  assert.deepEqual(await checkCli(settings, 'codex'), { id: 'codex', path, available: true, reviewSupported: true })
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
  assert.equal((await request({ id: 'codex', path: path + '.missing' })).result.cli.available, false)
  assert.equal((await request({ id: 'codex', path: 'relative/path' })).status, 400)
  assert.equal((await request({ id: 'bad id', path })).status, 400)
  assert.equal((await request(null)).status, 400)
  assert.equal((await request({}, 'GET')).status, 405)
})
