import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { createModeState, registerModeTracking } from '../lib/mode-state.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import { sessionAuthorization } from '../lib/model-catalog.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'

const POLICY = 'subagent/model-selection-policy'
const message = (name, form = 'instructions') => ({ source: { kind: 'skill-invocation', name, form } })

function fixture(config = {}, { origin, resolveModelInfo = async () => ({}), failAppend = false, events = [] } = {}) {
  const hooks = new Map(), state = createModeState(), settings = normalizeConfig({ aliases: 'work-mode', ...config })
  const session = { id: 'entry', header: { origin }, deriveMessages: () => events.filter(e => e.type === 'user/message').map(e => e.data), snapshotEvents: () => events,
    append(type, data) {
      if (failAppend) throw new Error('disk full')
      events.push({ type, data })
    } }
  const ctx = { on: (key, fn) => { if (!hooks.has(key)) hooks.set(key, []); hooks.get(key).push(fn) },
    get: key => key === 'llm' ? { resolveModelInfo } : key === 'sessions' ? { list: () => [session] } : undefined }
  const authorization = registerModeTracking(ctx, settings, state)
  const emit = async (name, data) => { for (const fn of hooks.get(name) ?? []) await fn(session, data) }
  const enter = async (name = 'pstack', form) => {
    const event = { type: 'user/message', data: message(name, form) }
    events.push(event)
    await emit('session/event', event)
    return authorization.ready(session)
  }
  return { session, events, state, ctx, settings, authorization, enter, emit, policies: () => events.filter(e => e.type === POLICY) }
}

test('entry authorizes all verified role, extra and pool routes once, excluding CLI and effort suffixes', async () => {
  const f = fixture({ models: { 'feature-refactoring': 'vendor/code@high', extra: 'cli:/bin/reviewer,other/review@low' },
    pools: { strong: 'vendor/code,third/fast@low', medium: 'cli:codex', weak: 'inherit' } })
  const result = await f.enter()
  assert.equal(result.status, 'authorized')
  assert.deepEqual(result.routes, ['vendor/code', 'other/review', 'third/fast'])
  assert.deepEqual(f.policies().map(e => e.data), [{ allowedModels: [
    { provider: 'vendor', model: 'code' }, { provider: 'other', model: 'review' }, { provider: 'third', model: 'fast' },
  ] }])
  assert.deepEqual(sessionAuthorization({ session: f.session }).routes, result.routes)
  assert.match(result.message, /本会话已授权子模型：vendor\/code/)
  assert.equal((await f.enter()).status, 'existing')
  assert.equal(f.policies().length, 1)
})

test('opting out retains current host settings and never writes the removed legacy policy event', async () => {
  const f = fixture({ autoAuthorizeModels: false, models: { 'feature-refactoring': 'vendor/code' } })
  const previousGet = f.ctx.get
  let routes = [{ provider: 'vendor', model: 'code' }]
  f.ctx.get = key => key === 'subagentModelSelection' ? { allowedRoutes: () => routes } : previousGet(key)
  assert.equal((await f.enter()).status, 'existing')
  assert.equal(f.policies().length, 0)
  const agent = { session: f.session, options: { provider: 'parent', model: 'base' } }
  assert.deepEqual(sessionAuthorization(agent, undefined, f.ctx).routes, ['vendor/code'])
  routes = [{ provider: 'other', model: 'new' }]
  assert.deepEqual(sessionAuthorization(agent, undefined, f.ctx).routes, ['other/new'])
  routes = undefined
  assert.deepEqual(sessionAuthorization(agent, undefined, f.ctx).routes, ['parent/base'])
  routes = []
  assert.deepEqual(sessionAuthorization(agent, undefined, f.ctx).routes, [])
  assert.equal(f.policies().length, 0)
})

test('a current host without readable model settings does not write an unsupported authorization event', async () => {
  const f = fixture({ models: { 'feature-refactoring': 'vendor/code' } })
  const previousGet = f.ctx.get
  f.ctx.get = key => key === 'sessionData' ? {} : previousGet(key)
  assert.equal((await f.enter()).status, 'skipped')
  assert.equal(f.policies().length, 0)
})

test('existing first policy is unchanged without even consulting the catalogue', async () => {
  const policy = { type: POLICY, data: { allowedModels: [{ provider: 'old', model: 'only' }] } }
  const f = fixture({ models: { 'bug-fix': 'vendor/new' } }, { events: [policy], resolveModelInfo: () => assert.fail('must not look up models') })
  const result = await f.enter()
  assert.equal(result.status, 'existing')
  assert.doesNotMatch(result.message, /已授权子模型/)
  assert.deepEqual(f.policies(), [policy])
})

test('empty and CLI-only settings skip the write with a visible parent-only issue', async () => {
  for (const models of [{}, { 'feature-refactoring': 'cli:codex' }]) {
    const f = fixture({ models })
    const result = await f.enter()
    assert.equal(result.status, 'skipped')
    assert.equal(f.policies().length, 0)
    assert.match(result.issues.join(), /仅限父模型/)
    if (Object.keys(models).length) assert.match(result.message, /cli:codex/)
    assert.equal(f.state.query('entry').mode, 'on')
  }
})

test('unserved models and missing catalogue metadata are excluded with reasons', async () => {
  const f = fixture({ pools: { strong: 'vendor/good,vendor/bad,vendor/missing' } }, {
    resolveModelInfo: async (_provider, model) => {
      if (model === 'bad') throw new Error('not served')
      return model === 'missing' ? undefined : {}
    },
  })
  const result = await f.enter()
  assert.deepEqual(result.routes, ['vendor/good'])
  assert.match(result.issues.join(), /vendor\/bad.*not served/)
  assert.match(result.issues.join(), /vendor\/missing.*not reported/)
})

test('exit, child sessions, skill previews and history restoration never grant authorization', async () => {
  const config = { models: { 'bug-fix': 'vendor/code' } }
  const f = fixture(config, { events: [{ type: 'user/message', data: message('pstack') }] })
  assert.equal(f.state.query('entry').mode, 'on')
  assert.equal(await f.authorization.ready(f.session), null)
  await f.enter('pstack', 'preview')
  await f.enter('pstack-off')
  assert.equal(f.state.query('entry').mode, 'off')
  assert.equal(f.policies().length, 0)
  const child = fixture(config, { origin: 'subagent' })
  assert.equal(await child.enter(), null)
  assert.equal(child.policies().length, 0)
})

test('append errors are contained, entry succeeds, and aliases grant the same routes', async () => {
  const config = { models: { 'bug-fix': 'vendor/code' } }
  const failed = fixture(config, { failAppend: true })
  const result = await failed.enter('work-mode')
  assert.equal(failed.state.query('entry').mode, 'on')
  assert.equal(result.status, 'failed')
  assert.match(result.issues.join(), /disk full/)
  assert.equal(failed.policies().length, 0)
  const alias = fixture(config)
  assert.equal((await alias.enter('work-mode')).status, 'authorized')
  assert.equal(alias.policies().length, 1)
})

test('concurrent entries share validation and recheck a policy written by the host while awaiting metadata', async () => {
  for (const hostWrites of [false, true]) {
    let release, lookups = 0
    const blocked = new Promise(resolve => { release = resolve })
    const f = fixture({ models: { 'bug-fix': 'vendor/code' } }, { resolveModelInfo: async () => { lookups++; await blocked; return {} } })
    const first = f.enter(), second = f.enter('work-mode')
    if (hostWrites) f.session.append(POLICY, { allowedModels: [{ provider: 'host', model: 'first' }] })
    release()
    const results = await Promise.all([first, second])
    assert.equal(lookups, 1)
    assert.equal(f.policies().length, 1)
    assert.equal(results[0].status, hostWrites ? 'existing' : 'authorized')
  }
})

test('disposed sessions do not receive late policy writes', async () => {
  let release
  const f = fixture({ models: { 'bug-fix': 'vendor/code' } }, { resolveModelInfo: () => new Promise(resolve => { release = resolve }) })
  const pending = f.enter()
  await f.emit('session/disposed')
  release({})
  assert.equal((await pending).status, 'cancelled')
  assert.equal(f.policies().length, 0)
})

test('entry failures reach runtime preflight and closeout issues', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-entry-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const f = fixture({ models: { 'feature-refactoring': 'cli:missing' } })
  f.session.header.cwd = cwd
  await f.enter()
  const runtime = registerSessionRuntime(f.ctx, f.settings, f.authorization)
  const result = await runtime.inspect({ session: f.session, options: { provider: 'parent', model: 'current' } })
  assert.equal(result.entryAuthorization.status, 'skipped')
  assert.ok(runtime.query(f.session.id).issues.some(issue => issue.kind === 'authorization'))
  assert.ok((await runtime.closeout({ session: f.session }, 'read-only')).issues.some(issue => issue.kind === 'authorization'))
})

test('native session and incremental host projection authorize the same turn after committed entry', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-native-entry-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const root = process.env.DSH_HOST_MODULE_ROOT.replace(/\/?$/, '/')
  const host = name => import(pathToFileURL(root + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session')
  if (!SessionStore) { t.skip('Requires the legacy 0.2 SessionStore/policy API; current host task/guard coverage is in task-scope.test.mjs'); return }
  const { SessionProjectionRegistry } = await host('dsh-session-projection')
  const { ToolsService } = await host('dsh-tools')
  const { agentEvents } = await host('dsh-agent')
  const source = await readFile(root + 'dsh-tool-subagent/lib/index.js', 'utf8')
  const extract = name => {
    const found = source.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0]
    assert.ok(found, `installed host ${name} must be recognizable`)
    return found
  }
  const definition = source.match(/const subagentModelSelectionProjectionDefinition = ([^]*?\n\});/)?.[1]
  assert.ok(definition, 'installed host policy projection must be recognizable')
  const { z } = createRequire(root + 'dsh-tool-subagent/lib/index.js')('zod')
  const native = runInNewContext(`${extract('modelRouteKey')}\n${extract('assertAllowedModelRoutes')}\n${extract('assertAllowedModelSelection')}\n({definition: ${definition}, assert: assertAllowedModelSelection})`, { z$1: z })
  const ctx = new Context(), sessions = new SessionStore(ctx), projections = new SessionProjectionRegistry(ctx)
  const handle = await projections.register(native.definition)
  ctx.provide('systemPrompt', { tools: () => () => {} })
  let release
  const catalogue = new Promise(resolve => { release = resolve })
  ctx.provide('llm', { resolveModelInfo: async () => { await catalogue; return {} }, resolveCallConfig: async config => config })
  const tools = new ToolsService(ctx)
  tools.register({ name: 'subagent', description: 'Offline capability fixture; no model is called.',
    parameters: { type: 'object', properties: { provider: {}, model: {} } },
    output: { schema: { type: 'object' }, render: () => [] }, execute: () => assert.fail('must not spawn a model') })
  const settings = normalizeConfig({ models: { 'feature-refactoring': 'vendor/code' } })
  const authorization = registerModeTracking(ctx, settings, createModeState())
  registerSessionRuntime(ctx, settings, authorization)
  const session = sessions.create('session-entry-native', { meta: { cwd } })
  session.append('user/message', { id: 'old', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier work' }] }, { surfaceOp: 'append' })
  const parent = { provider: 'parent', model: 'current' }, request = { provider: 'vendor', model: 'code' }
  assert.equal(handle.stateOf(session), null)
  assert.throws(() => native.assert(undefined, parent, request), /not allowed/)
  const entry = { id: 'entry', role: 'user', ...message('pstack'), content: [{ type: 'text', text: 'Workflow' }] }
  session.append('user/message', entry, { surfaceOp: 'append' })
  const agent = { id: 'entry-agent', sessionId: session.id, session, ctx, options: parent }
  // Start the very next model step while catalogue validation is still pending.
  const pending = agentEvents(ctx, agent).waterfall('agent/pre-step', { messages: [entry], signal: new AbortController().signal, modelSelection: parent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [entry] }))
  release()
  const admitted = await pending
  const notice = admitted.messages.at(-1).content[0].text
  assert.match(notice, /本会话已授权子模型：vendor\/code/)
  const result = await tools.get('pstack_preflight').execute({ binding: 'feature-refactoring' }, { agent, signal: new AbortController().signal })
  assert.equal(result.resolved.status, 'available')
  assert.deepEqual(JSON.parse(JSON.stringify(handle.stateOf(session))), [request])
  assert.doesNotThrow(() => native.assert({ routes: handle.stateOf(session) }, parent, request))
  const policies = session.snapshotEvents().filter(event => event.type === POLICY)
  assert.equal(policies.length, 1)
  assert.ok(policies[0].seq > session.snapshotEvents().find(event => event.data?.id === 'entry').seq)
  assert.equal(session.deriveMessages().length, 2, 'policy stays outside model-facing history')
  // The actual host projection ignores a subsequent policy; pstack must not rely on it.
  session.append(POLICY, { allowedModels: [{ provider: 'other', model: 'ignored' }] })
  assert.deepEqual(JSON.parse(JSON.stringify(handle.stateOf(session))), [request])
  await handle.dispose()
})
