import test from 'node:test'
import assert from 'node:assert/strict'
import { syncHostAuthorization } from '../lib/host-authorization.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import { createEntryAuthorization } from '../lib/entry-authorization.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { configRevision } from '../lib/settings-persistence.mjs'

function fixture(value = { enabled: false, allowedModels: [], defaultModel: { provider: 'keep', model: 'default' } }) {
  let state = structuredClone(value), revision = 0
  const writes = [], hooks = {}, effects = [], catalog = []
  const forms = {
    describe: () => [{ ns: 'subagent-model-selection-settings', revision, value: structuredClone(state) }],
    async mutate(ns, ops, expected) {
      assert.equal(ns, 'subagent-model-selection-settings'); assert.equal(expected, revision)
      writes.push(ops)
      for (const op of ops) state[op.path[0]] = structuredClone(op.value)
      revision++
    },
  }
  const host = { allowedRoutes: () => state.enabled ? state.allowedModels : undefined }
  const ctx = { on: (name, cb) => { hooks[name] = cb }, effect: cb => effects.push(cb()),
    get: key => key === 'settings' ? forms : key === 'subagentModelSelection' ? host
      : key === 'llm' ? { resolveModelInfo: async (_provider, model) => { catalog.push(model); if (model === 'missing') throw new Error('not advertised'); return {} } } : undefined }
  return { ctx, forms, host, writes, hooks, effects, catalog, state: () => state,
    change: patch => { state = { ...state, ...patch }; revision++ } }
}

test('default authorization enables native selection and unions only configured native models while preserving host defaults', async () => {
  const f = fixture({ enabled: false, allowedModels: [{ provider: 'existing', model: 'route' }], defaultModel: { provider: 'keep', model: 'default' } })
  const settings = normalizeConfig({ models: { 'feature-refactoring': 'openai/code', extra: 'cli:codex' }, pools: { strong: 'openai/code@high,vendor/fast@low,vendor/missing' } })
  assert.equal(settings.autoAuthorizeModels, true)
  const result = await syncHostAuthorization(f.ctx, settings)
  assert.equal(result.status, 'authorized')
  assert.deepEqual(result.routes, ['existing/route', 'openai/code', 'vendor/fast'])
  assert.match(result.issues.join(), /vendor\/missing/)
  assert.equal(f.state().enabled, true)
  assert.deepEqual(f.state().defaultModel, { provider: 'keep', model: 'default' })
  assert.equal(f.catalog.includes('codex'), false)
  assert.equal((await syncHostAuthorization(f.ctx, settings)).status, 'existing')
  assert.equal(f.writes.length, 1, 'repeated preflight/entry must not rewrite identical settings')
})

test('inherit-only entry can seed the parent route, while an empty startup never writes an invalid empty allowlist', async () => {
  const f = fixture(), settings = normalizeConfig({})
  assert.equal((await syncHostAuthorization(f.ctx, settings)).status, 'skipped')
  assert.equal(f.writes.length, 0)
  const session = { requestHeader: () => ({ config: { provider: 'parent', model: 'current' } }) }
  assert.equal((await syncHostAuthorization(f.ctx, settings, { agent: { session } })).status, 'authorized')
  assert.deepEqual(f.state().allowedModels, [{ provider: 'parent', model: 'current' }])
})

test('an explicit opt-out does not enable or alter host settings', async () => {
  const f = fixture()
  assert.equal((await syncHostAuthorization(f.ctx, normalizeConfig({ autoAuthorizeModels: false, models: { 'bug-fix': 'vendor/code' } }))).status, 'existing')
  assert.equal(f.writes.length, 0)
  assert.equal(f.catalog.length, 0)
})

test('a concurrent host edit is merged on revision conflict without removing its models or default', async () => {
  const f = fixture(), mutate = f.forms.mutate
  let attempts = 0
  f.forms.mutate = async (...args) => {
    if (++attempts === 1) {
      f.change({ allowedModels: [{ provider: 'concurrent', model: 'saved' }], defaultModel: { provider: 'new', model: 'default' } })
      throw Object.assign(new Error('changed'), { code: 'SETTINGS_CONFLICT' })
    }
    return mutate(...args)
  }
  const result = await syncHostAuthorization(f.ctx, normalizeConfig({ models: { 'bug-fix': 'vendor/code' } }))
  assert.equal(result.status, 'authorized')
  assert.deepEqual(result.routes, ['concurrent/saved', 'vendor/code'])
  assert.deepEqual(f.state().defaultModel, { provider: 'new', model: 'default' })
})

test('write failures and an uncommitted live view remain visible failures, never successful authorization', async () => {
  for (const noCommit of [false, true]) {
    const f = fixture()
    f.forms.mutate = async () => { if (!noCommit) throw new Error('read-only profile') }
    const result = await syncHostAuthorization(f.ctx, normalizeConfig({ models: { 'bug-fix': 'vendor/code' } }))
    assert.equal(result.status, 'failed')
    assert.equal(result.issues.length, 1)
    assert.equal(f.host.allowedRoutes(), undefined)
  }
})

test('plugin service readiness starts default synchronization; disposal aborts late metadata writes', async () => {
  const f = fixture()
  let ready, release
  f.ctx.inject = (services, cb) => { assert.deepEqual(services, ['settings', 'subagentModelSelection', 'llm']); ready = cb }
  const previous = f.ctx.get
  f.ctx.get = key => key === 'llm' ? { resolveModelInfo: () => new Promise(resolve => { release = resolve }) } : previous(key)
  createEntryAuthorization(f.ctx, normalizeConfig({ models: { 'bug-fix': 'vendor/code' } }))
  assert.equal(f.writes.length, 0)
  ready(); await new Promise(resolve => setImmediate(resolve))
  f.effects[0]()
  release({}); await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.writes.length, 0)
})

test('default plugin activation synchronizes configured models before any session is opened', async () => {
  const f = fixture()
  let ready
  f.ctx.inject = (_services, cb) => { ready = cb }
  createEntryAuthorization(f.ctx, normalizeConfig({ models: { 'bug-fix': 'vendor/code' } }))
  ready(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.state().enabled, true)
  assert.deepEqual(f.state().allowedModels, [{ provider: 'vendor', model: 'code' }])
})

test('saving the automatic authorization option synchronizes after persistence and supports opting out', async () => {
  const f = fixture()
  const entry = { options: { config: { autoAuthorizeModels: false, models: { 'bug-fix': 'vendor/code' } } } }
  let handler
  const previous = f.ctx.get
  f.ctx.fiber = { entry }
  f.ctx.get = key => key === 'webServer' ? { register: spec => { handler = spec.handler } }
    : key === 'configEditor' ? { edit: async (_entry, change) => { entry.options.config = change(entry.options.config) } } : previous(key)
  registerConfigRoute(f.ctx, normalizeConfig(entry.options.config))
  const request = async value => {
    let status, result
    await handler({ method: 'POST', url: '/api/dsh-pstack/config', async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ revision: configRevision(entry.options.config), autoAuthorizeModels: value }))
    } }, { writeHead: code => { status = code }, end: bytes => { result = JSON.parse(bytes) } })
    return { status, result }
  }
  const enabled = await request(true)
  assert.equal(enabled.status, 200)
  assert.equal(enabled.result.authorization.status, 'authorized')
  assert.equal(f.state().enabled, true)
  assert.equal(entry.options.config.autoAuthorizeModels, true)
  f.change({ enabled: false })
  const disabled = await request(false)
  assert.equal(disabled.status, 200)
  assert.equal(f.state().enabled, false)
  assert.equal(f.writes.length, 1)
  assert.equal((await request('invalid')).status, 400)
})
