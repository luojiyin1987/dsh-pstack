import test from 'node:test'
import assert from 'node:assert/strict'
import { configRevision, readConfiguration, saveConfiguration } from '../lib/settings-persistence.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

test('a stale window cannot overwrite settings saved by another writer', async () => {
  let current = { discussionAgents: 3, models: { custom: 'keep/me', 'bug-fix': 'inherit' }, futureOption: { enabled: true } }
  let queue = Promise.resolve()
  const editor = { edit: (_entry, change) => {
    const operation = queue.then(() => { current = change(structuredClone(current)) })
    queue = operation.catch(() => {})
    return operation
  } }
  const revision = configRevision(current)
  const results = await Promise.allSettled([
    saveConfiguration(editor, {}, revision, { discussionAgents: 2 }),
    saveConfiguration(editor, {}, revision, { discussionAgents: 5 }),
  ])
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.find(row => row.status === 'rejected').reason.status, 409)
  assert.equal(current.discussionAgents, 2)
  assert.deepEqual(current.models, { custom: 'keep/me', 'bug-fix': 'inherit' })
  assert.deepEqual(current.futureOption, { enabled: true })
  const next = await saveConfiguration(editor, {}, configRevision(current), { models: { 'bug-fix': 'vendor/code' } })
  assert.equal(current.models.custom, 'keep/me')
  assert.equal(next.revision, configRevision(current))
})

test('configuration reads live effective profile values and retains legacy aliases', () => {
  const entry = {}, inherited = { discussionAgents: 1, aliases: 'work' }, override = { discussionAgents: 4 }
  const ctx = { fiber: { entry }, get: () => ({ configuration: () => [{ entry, inherited, override }] }) }
  const first = readConfiguration(ctx, {})
  assert.equal(first.config.discussionAgents, 4)
  assert.deepEqual(first.config.aliases, ['work'])
  override.humanConfirmation = true
  assert.notEqual(readConfiguration(ctx, {}).revision, first.revision)
  assert.equal(configRevision({ a: 1, b: { c: 2, d: 3 } }), configRevision({ b: { d: 3, c: 2 }, a: 1 }))
})

test('save failures are propagated without inventing a saved version', async () => {
  const error = new Error('disk write failed')
  await assert.rejects(saveConfiguration({ edit: async () => { throw error } }, {}, configRevision({}), {}), error)
})

test('HTTP settings require a version and reject stale saves while preserving unknown config', async () => {
  const entry = { options: { config: { futureOption: 'keep', discussionAgents: 3 } } }
  let handler, saves = 0
  const editor = { edit: async (_entry, change) => { const next = change(entry.options.config); entry.options.config = next; saves++ } }
  registerConfigRoute({ fiber: { entry }, effect: () => {}, get: name => name === 'webServer'
    ? { register: spec => { handler = spec.handler } } : name === 'configEditor' ? editor : undefined }, normalizeConfig(entry.options.config))
  const request = async (method, body) => {
    let status, data
    await handler({ method, url: '/api/dsh-pstack/config', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } },
      { writeHead: code => { status = code }, end: bytes => { data = JSON.parse(bytes) } })
    return { status, data }
  }
  assert.equal((await request('POST', { discussionAgents: 1 })).status, 428)
  const original = (await request('GET')).data
  assert.equal((await request('POST', { revision: original.revision, discussionAgents: 2 })).status, 200)
  assert.equal((await request('POST', { revision: original.revision, discussionAgents: 5 })).status, 409)
  const latest = (await request('GET')).data
  assert.equal(latest.config.discussionAgents, 2)
  assert.equal(entry.options.config.futureOption, 'keep')
  assert.equal(saves, 1)
  assert.equal(latest.revision, configRevision(entry.options.config))
})
