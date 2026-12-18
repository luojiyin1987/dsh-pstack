import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, chmod, rm } from 'node:fs/promises'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync, execFileSync } from 'node:child_process'
import { normalizeConfig, renderSettings } from '../lib/settings.mjs'
import { routeHealth, sessionAuthorization } from '../lib/model-catalog.mjs'
import { preflightSession, registerSessionRuntime } from '../lib/session-runtime.mjs'
import { projectChecks, projectFingerprint, projectFingerprintSync, nodeEnvironment } from '../lib/project-checks.mjs'
import { verifyProject, runReviewer } from '../lib/verification.mjs'
import { registerCollaboration } from '../lib/collaboration.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { configRevision } from '../lib/settings-persistence.mjs'
import { readonlyDenial } from '../lib/research-policy.mjs'

// Isolate temporary test repositories and review-cache keys from host Git
// config (e.g. commit.gpgsign / LFS filters) and the user's ~/.dsh directory.
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = devNull
delete process.env.GIT_CONFIG_COUNT
delete process.env.GIT_CONFIG
if (!process.env.DSH_PSTACK_CACHE_KEY_DIR) {
  const cacheKeyDir = mkdtempSync(join(tmpdir(), 'pstack-runtime-cache-key-'))
  process.env.DSH_PSTACK_CACHE_KEY_DIR = cacheKeyDir
  after(() => rmSync(cacheKeyDir, { recursive: true, force: true }))
}

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-runtime-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, 'source.js'), 'export const value = 1\n')
  const worker = join(cwd, 'reviewer.mjs'), binary = join(cwd, 'reviewer')
  await writeFile(worker, `import {readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';
const mode=await readFile(join(process.cwd(),'review-mode'),'utf8').catch(()=> 'pass');
if(mode==='wait') await new Promise(resolve=>setTimeout(resolve,60000));
if(mode==='exit') process.exit(7);
if(mode==='change') await writeFile(join(process.cwd(),'source.js'),'changed during review');
if(process.argv.includes('--version')){console.log('fixture-reviewer 1.0.0');process.exit(0)}
const flagAt=process.argv.indexOf('--output-last-message');if(flagAt<0)process.exit(0);
const dest=process.argv[flagAt+1];
if(mode!=='empty') await writeFile(dest,JSON.stringify({verdict:'PASS',summary:'Fixture review only',findings:mode==='issues'?[{title:'Proven defect',evidence:'fixture command shows mismatch'}]:[]}));`)
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(worker)} "$@"\n`)
  await chmod(binary, 0o755)
  const settings = normalizeConfig({ models: { 'feature-refactoring': 'openai/code', 'judgment-and-prose': 'deepseek/flash', requirements: 'cli:codex', verification: 'cli:codex' },
    cliPaths: { codex: binary }, verificationCli: 'codex', pools: { strong: 'openai/code@high,deepseek/pro@max', medium: 'deepseek/flash@high', weak: '' } })
  const hooks = new Map(), definitions = new Map(), store = new Map()
  const subagents = {
    calls: [],
    async listDescendants(id) { this.calls.push(['listDescendants', id]); return [] },
    async interrupt(id, authority) { this.calls.push(['interrupt', id, authority]) },
  }
  const ctx = {
    on: (name, callback) => { if (!hooks.has(name)) hooks.set(name, []); hooks.get(name).push(callback) },
    get: name => name === 'llm' ? { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }, { id: 'max' }] } }), resolveCallConfig: async value => value }
      : name === 'tools' ? { get: name => name === 'subagent' ? { parameters: { properties: { provider: {}, model: {}, reasoning_effort: {} } } } : definitions.get(name),
        register: (definition, options) => { definitions.set(definition.name, { ...definition, options }); return () => {} } }
      : name === 'sessions' ? { get: id => store.get(id), list: () => [...store.values()] }
      : name === 'subagents' ? subagents
      : undefined,
  }
  const emit = (name, ...args) => { for (const callback of hooks.get(name) ?? []) callback(...args) }
  const session = (id, parentSession) => {
    const events = []
    const value = { id, header: { cwd, ...(parentSession ? { parentSession, origin: 'subagent' } : {}) },
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'flash' } }),
      snapshotEvents: () => events, isOwnSeq: () => true,
      deriveMessages: () => events.filter(event => event.type === 'user/message').map(event => event.data),
      append(type, data) { const event = { seq: events.length, type, data }; events.push(event); emit('session/event', value, event); return event },
    }
    store.set(id, value)
    emit('session/created', value)
    return value
  }
  const parent = session('parent')
  parent.append('user/message', { source: { kind: 'skill-invocation', name: 'pstack' } })
  const agent = { session: parent, options: { provider: 'deepseek', model: 'flash' } }
  const runtime = registerSessionRuntime(ctx, settings)
  const prepare = (args = {}, owner = agent) => runtime.prepare(args, { agent: owner, signal: new AbortController().signal })
  const call = (name, args = {}, owner = agent) => definitions.get(name).execute(args, { agent: owner, callId: `call-${name}`, signal: new AbortController().signal })
  const before = args => hooks.get('tools/pre-execute')[0]({ agent, name: 'subagent', arguments: args }, async () => ({ kind: 'allow' }))
  return { cwd, settings, ctx, hooks, definitions, store, session, parent, agent, runtime, prepare, call, emit, before, binary, subagents }
}

test('preflight uses live parent selection and preserves namespaced model ids', async t => {
  const f = await fixture(t)
  f.agent.model = { current: () => ({ provider: 'deepseek', model: 'pro' }) }
  const live = normalizeConfig({ models: { 'bug-fix': 'deepseek/pro' } })
  assert.equal((await preflightSession(f.ctx, live, f.agent)).roles['bug-fix'].status, 'available')
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'deepseek', model: 'family/model' }] })
  const namespaced = normalizeConfig({ models: { 'bug-fix': 'deepseek/family/model' } })
  assert.deepEqual((await preflightSession(f.ctx, namespaced, f.agent)).roles['bug-fix'].invocation, { provider: 'deepseek', model: 'family/model' })
})

test('readonly policy denials do not poison a later inherited binding or read-only closeout', async t => {
  const f = await fixture(t)
  const signal = new AbortController().signal
  await f.hooks.get('agent/pre-step')[0]({ agent: f.agent, signal }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
  const child = f.session('readonly-probe', 'parent')
  child.header.agentPreset = 'pstack-readonly'
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'probe-run' })
  f.emit('tools/result', { agent: { session: child }, name: 'pstack_delegate', arguments: {} }, {
    isError: true, error: { message: '只读研究代理不能写入文件或继续委派。', info: { code: 'PSTACK_READONLY' } },
  })
  await f.prepare({ binding: 'pool:weak' })
  assert.equal((await f.before({})).kind, 'allow')
  const report = await f.call('pstack_closeout', { kind: 'read-only' })
  assert.equal(report.kind, 'read-only')
  assert.equal(report.verdict, 'VERIFIED')
  assert.equal(report.fallbackReason, '')
  assert.ok(report.issues.some(item => item.kind === 'policy' && item.code === 'PSTACK_READONLY' && item.actor === child.id))
  assert.equal(report.issues.some(item => item.kind === 'routing'), false)

  // A genuine model-route failure still blocks an inherited retry after preflight.
  f.emit('tools/result', { agent: f.agent, name: 'pstack_delegate', arguments: { provider: 'blocked', model: 'route' } }, {
    isError: true, error: { message: 'Model route not allowed', info: { code: 'MODEL_ROUTE_NOT_ALLOWED' } },
  })
  await f.prepare({ binding: 'pool:weak' })
  assert.equal((await f.before({})).kind, 'deny')
  assert.equal((await f.call('pstack_closeout', { kind: 'read-only' })).verdict, 'NOT_VERIFIED')
})

test('a duplicate native child name permits a corrected inherited retry in the same task', async t => {
  const f = await fixture(t)
  await f.hooks.get('agent/pre-step')[0]({ agent: f.agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' } }] }))
  f.emit('tools/result', { agent: f.agent, name: 'pstack_delegate', arguments: { name: 'guard-check-1' } }, {
    isError: true, error: { message: 'agent name "guard-check-1" is already used by another subagent you created; choose another name', info: { code: 'DUPLICATE_AGENT_NAME' } },
  })
  await f.prepare({ binding: 'pool:weak' })
  assert.equal((await f.before({ name: 'guard-check-1-r2' })).kind, 'allow')
  const audit = await f.call('pstack_closeout', { kind: 'read-only' })
  assert.ok(audit.issues.some(item => item.kind === 'usage' && item.code === 'DUPLICATE_AGENT_NAME' && item.message.includes('guard-check-1')))
  assert.equal(audit.issues.some(item => item.kind === 'routing'), false)
  assert.equal(audit.verdict, 'VERIFIED')
  assert.equal(audit.fallbackReason, '')
  // Unknown backend errors must still fail closed, even after preflight.
  f.emit('tools/result', { agent: f.agent, name: 'pstack_delegate', arguments: {} }, {
    isError: true, error: { message: 'unclassified backend failure', info: { code: 'UNKNOWN_BACKEND' } },
  })
  await f.prepare({ binding: 'pool:weak' })
  assert.equal((await f.before({ name: 'guard-check-1-r2' })).kind, 'deny')
})

test('a readonly error code without the readonly caller boundary is not downgraded to an observation', async t => {
  const f = await fixture(t)
  await f.prepare({ binding: 'pool:weak' })
  f.emit('tools/result', { agent: f.agent, name: 'pstack_delegate', arguments: {} }, {
    isError: true, error: { message: '[PSTACK_READONLY] Untrusted backend error', info: { code: 'PSTACK_READONLY' } },
  })
  const issues = f.runtime.query('parent').issues
  assert.equal(issues.some(item => item.kind === 'policy'), false)
  assert.ok(issues.some(item => item.kind === 'routing'))
  assert.equal((await f.before({})).kind, 'deny')
})

test('readonlyDenial blocks pstack_pill for read-only research sessions only', () => {
  const exec = (name, agentPreset) => ({ name, agent: { session: { header: { agentPreset } } } })
  const denial = readonlyDenial(exec('pstack_pill', 'pstack-readonly'))
  assert.ok(denial)
  assert.equal(denial.info.code, 'PSTACK_READONLY')
  assert.match(denial.reason, /只读研究代理/)
  // Normal /pill use in a standard pstack session stays available.
  assert.equal(readonlyDenial(exec('pstack_pill', 'standard')), undefined)
  assert.equal(readonlyDenial(exec('pstack_pill', undefined)), undefined)
  // The read-only preset still denies genuine file writers.
  assert.ok(readonlyDenial(exec('write', 'pstack-readonly')))
})

test('global catalogue success does not authorize a session; blocked and empty pools differ', async t => {
  const f = await fixture(t)
  const catalogue = await routeHealth(f.ctx, f.settings)
  assert.equal(catalogue.find(row => row.route === 'openai/code').served, true)
  assert.equal(catalogue.find(row => row.route === 'openai/code').authorized, null)
  assert.match(renderSettings(f.settings, catalogue), /NOT session spawn authorization/)
  const result = await preflightSession(f.ctx, f.settings, f.agent)
  assert.equal(result.roles['feature-refactoring'].status, 'blocked')
  assert.equal(result.pools.strong.status, 'blocked')
  assert.equal(result.pools.strong.selected, null)
  assert.equal(result.pools.weak.status, 'empty')
  assert.equal(result.pools.medium.status, 'available')
  assert.equal(result.extraBindings.requirements.route, 'cli:codex')
  assert.equal(result.extraBindings.requirements.status, 'available')
  assert.equal(result.project.repository, false)
  assert.equal(result.project.node, true)
  assert.match(result.project.note, /追加历史未验证/)
  assert.ok(f.parent.snapshotEvents().every(event => event.type !== 'subagent/model-selection-policy'))
})

test('all configured extra keys survive projection, and CLI overrides are not restricted to ACP entries', async t => {
  const f = await fixture(t)
  const raw = { requirements: 'cli:codex', verification: 'cli:codex', 'arena-runners': 'openai/code', unknownLegacy: 'deepseek/pro' }
  const settings = normalizeConfig({ models: raw, cliPaths: { codex: f.binary, custom: '/missing' } })
  assert.deepEqual(settings.additionalModels, raw)
  assert.equal(settings.verificationCli, 'codex')
  assert.equal(settings.cliPaths.codex, f.binary)
  const body = renderSettings(settings, [])
  for (const [key, value] of Object.entries(raw)) assert.ok(body.includes(JSON.stringify(key)) && body.includes(JSON.stringify(value)))
  assert.equal(normalizeConfig({ models: raw, verificationCli: '' }).verificationCli, '')
})

test('host policy uses allowedModels, cannot be replaced by a global preference, and never authorizes a metadata-only route', async t => {
  const f = await fixture(t)
  assert.deepEqual(sessionAuthorization(f.agent).routes, ['deepseek/flash'])
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'openai', model: 'code' }] })
  const result = await preflightSession(f.ctx, f.settings, f.agent)
  assert.equal(result.roles['feature-refactoring'].status, 'available')
  assert.equal(result.roles['judgment-and-prose'].status, 'blocked')
  assert.equal(result.pools.strong.selected.route, 'openai/code')
  assert.equal((await f.before({ provider: 'deepseek', model: 'pro' })).kind, 'deny')
  assert.equal((await f.before({ provider: 'openai', model: 'code' })).kind, 'allow')
})

test('pool alternatives use complete eligible invocations and fallback receipts name the selected replacement', async t => {
  const f = await fixture(t)
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'openai', model: 'code' }, { provider: 'deepseek', model: 'pro' }] })
  f.emit('tools/result', { agent: f.agent, name: 'subagent', arguments: { provider: 'openai', model: 'code' } }, { isError: true })
  const result = await f.prepare({ binding: 'pool:strong', route: 'deepseek/pro', fallbackReason: 'openai/code failed; use the authorized deepseek/pro pool member and retain the failed result.' })
  assert.deepEqual(result.resolved.invocation, { provider: 'deepseek', model: 'pro', reasoning_effort: 'max' })
  assert.equal(result.fallback.route, 'deepseek/pro')
  assert.equal((await f.before(result.resolved.invocation)).kind, 'allow')
  await assert.rejects(f.prepare({ binding: 'pool:strong', route: 'outside/model' }), /not a candidate/)
  await assert.rejects(f.prepare({ route: 'deepseek/pro' }), /requires.*binding/)
  assert.equal((await f.prepare({ binding: 'pool:weak' })).resolved.route, 'inherit')
  assert.deepEqual((await f.prepare({ binding: 'pool:weak' })).resolved.invocation, {})
  const denied = await f.prepare({ binding: 'judgment-and-prose', route: 'deepseek/flash' })
  assert.equal(denied.resolved.status, 'blocked')
  assert.equal(denied.resolved.invocation, undefined)
  assert.equal((await f.before({ provider: 'deepseek', model: 'flash' })).kind, 'deny')
})

test('incomplete native selection is a usage error, not an authorization failure, even after tools/result', async t => {
  const f = await fixture(t)
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'deepseek', model: 'pro' }] })
  for (const args of [{ model: 'pro' }, { provider: 'deepseek' }, { reasoning_effort: 'high' }, { provider: '', model: 'pro' }, { provider: 'deepseek', model: 'pro', reasoning_effort: '' }]) {
    const result = await f.before(args)
    assert.equal(result.kind, 'deny')
    assert.match(result.reason, /provider.*model/)
    assert.doesNotMatch(result.reason, /授权阻止/)
    f.emit('tools/result', { agent: f.agent, name: 'subagent', arguments: args }, { isError: true })
  }
  assert.ok(f.runtime.query('parent').issues.some(item => item.kind === 'usage'))
  assert.ok(f.runtime.query('parent').issues.every(item => item.kind !== 'routing'))
  assert.equal((await f.before({ provider: 'deepseek', model: 'pro' })).kind, 'allow')
  assert.equal((await f.before({ provider: 'deepseek', model: 'nope' })).kind, 'deny')
  assert.ok(f.runtime.query('parent').issues.some(item => item.kind === 'routing' && item.route === 'deepseek/nope'))
})

test('an extra discussion seat denied by the count guard does not become a route authorization failure', async t => {
  const f = await fixture(t)
  await f.prepare()
  f.emit('tools/result', { agent: f.agent, name: 'subagent', arguments: { provider: 'openai', model: 'code' } }, {
    isError: true, error: { message: 'pstack: 本轮讨论最多 3 个 Agent', info: { name: 'PstackParticipantLimitError', code: 'PSTACK_PARTICIPANT_LIMIT' } },
  })
  assert.ok(f.runtime.query('parent').issues.every(issue => issue.kind !== 'routing'))
})

test('spawn observation requires a registered child output and survives new tasks without proving their participation', async t => {
  const f = await fixture(t)
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'openai', model: 'code' }] })
  let result = await f.prepare()
  assert.equal(result.roles['feature-refactoring'].spawnVerified, false)
  assert.match(result.roles['feature-refactoring'].spawnMessage, /尚未观测/)
  f.parent.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  assert.equal((await f.prepare()).roles['feature-refactoring'].spawnVerified, false)
  const child = f.session('real-coder', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'real-run' })
  assert.equal((await f.prepare()).roles['feature-refactoring'].spawnVerified, false)
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  result = await f.prepare()
  const observation = result.roles['feature-refactoring'].spawnObservation
  assert.equal(result.roles['feature-refactoring'].spawnVerified, true)
  assert.equal(result.pools.strong.selected.spawnVerified, true)
  assert.equal(observation.childSessionId, child.id)
  assert.ok(Number.isFinite(Date.parse(observation.firstObservedAt)))
  const messages = [{ source: { kind: 'user' } }]
  await f.hooks.get('agent/pre-step')[0]({ agent: f.agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  assert.equal((await f.prepare()).roles['feature-refactoring'].spawnVerified, true)
  assert.deepEqual(f.runtime.query('parent').actualRoutes, {})
  assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
  assert.deepEqual((await f.prepare()).roles['feature-refactoring'].spawnObservation, observation)
  f.emit('session/disposed', f.parent)
  assert.equal((await f.prepare()).roles['feature-refactoring'].spawnVerified, false)
})

test('parent-only coding and a read-only configured coder cannot pass; a real scoped write repairs the participation gate', async t => {
  const f = await fixture(t)
  await f.prepare()
  f.parent.append('assistant/message', { message: { source: { provider: 'deepseek', model: 'flash' } } })
  const dispatch = f.hooks.get('tools/execute')[0]
  await dispatch({ agent: f.agent, name: 'bash' }, async () => {
    await writeFile(join(f.cwd, 'source.js'), 'parent implementation')
    return { isError: false }
  })
  await f.call('pstack_verify', { scope: 'Review implementation' })
  let result = await f.call('pstack_closeout')
  assert.equal(result.verdict, 'NOT_VERIFIED')
  assert.match(result.message, /编码路由未参与/)
  assert.equal(result.writingRoutes['deepseek/flash'], 1)
  const child = f.session('coder', 'parent'), coder = { session: child }
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'coder-run' })
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  await dispatch({ agent: coder, name: 'bash' }, async () => ({ isError: false }))
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED')
  // A review binding selected later must not replace the coding obligation.
  await f.prepare({ binding: 'judgment-and-prose' })
  assert.match((await f.call('pstack_closeout')).message, /feature-refactoring/)
  await dispatch({ agent: coder, name: 'edit' }, async () => {
    await writeFile(join(f.cwd, 'source.js'), 'implementation by configured coder')
    return { isError: false }
  })
  await f.call('pstack_verify', { scope: 'Review coder implementation' })
  result = await f.call('pstack_closeout')
  assert.equal(result.verdict, 'VERIFIED')
  assert.equal(result.writingRoutes['openai/code'], 1)
  assert.ok(result.issues.every(item => item.kind !== 'participation'))
})

test('unrelated writes, failed tools and overlapping mutators do not invent coding participation', async t => {
  const f = await fixture(t)
  await f.prepare()
  f.parent.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  const dispatch = f.hooks.get('tools/execute')[0]
  const outside = await mkdtemp(join(tmpdir(), 'pstack-unrelated-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await dispatch({ agent: f.agent, name: 'write' }, async () => {
    await writeFile(join(outside, 'probe.txt'), 'not repository code')
    return { isError: false }
  })
  await dispatch({ agent: f.agent, name: 'edit' }, async () => ({ isError: true }))
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const pending = dispatch({ agent: f.agent, name: 'bash' }, async () => {
    entered()
    await new Promise(resolve => { release = resolve })
    return { isError: false }
  })
  await ready
  await dispatch({ agent: f.agent, name: 'edit' }, async () => {
    await writeFile(join(f.cwd, 'source.js'), 'overlapping mutation')
    return { isError: false }
  })
  release(); await pending
  assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
  assert.equal(f.runtime.query('parent').codeChanged, true)
})

test('child lifecycle attributes a configured coder without any child tools/execute notification', async t => {
  const f = await fixture(t)
  await f.prepare()
  const child = f.session('event-only-coder', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'event-run' })
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  // Production-shaped: the file really changes, but no child tools hook runs.
  await writeFile(join(f.cwd, 'probe-gpt.txt'), 'delegated implementation\n')
  child.append('turn/end', { reason: { kind: 'completed' } })
  f.emit('session/disposed', child) // Must not double count the completed run.
  assert.equal(f.runtime.query('parent').writingRoutes['openai/code'], 1)
  await f.call('pstack_verify', { scope: 'Review delegated change' })
  const result = await f.call('pstack_closeout')
  assert.ok(result.issues.every(item => !['participation', 'attribution'].includes(item.kind)))
})

test('parent mutation during an event-only child run reports attribution unobserved, not nonparticipation', async t => {
  const f = await fixture(t)
  await f.prepare()
  const child = f.session('overlapped-coder', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'overlap-run' })
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  await writeFile(join(f.cwd, 'probe-gpt.txt'), 'child change')
  f.parent.append('assistant/message', { message: { source: { provider: 'deepseek', model: 'flash' } } })
  await f.hooks.get('tools/execute')[0]({ agent: f.agent, name: 'bash' }, async () => {
    await writeFile(join(f.cwd, 'probe-root.txt'), 'parent change')
    return { isError: false }
  })
  child.append('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
  await f.call('pstack_verify', { scope: 'Review changes' })
  const result = await f.call('pstack_closeout')
  assert.equal(result.verdict, 'NOT_VERIFIED')
  assert.ok(result.issues.some(item => item.kind === 'attribution' && /归因未观测.*overlapped-coder/.test(item.message)))
  assert.ok(result.issues.every(item => item.kind !== 'participation'))
})

test('lifecycle fallback recovers a route learned after tool dispatch without double counting tool evidence', async t => {
  const f = await fixture(t)
  await f.prepare()
  for (const lateRoute of [true, false]) {
    const child = f.session(`late-route-${lateRoute}`, 'parent')
    f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: child.id })
    const output = () => child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
    if (!lateRoute) output()
    await f.hooks.get('tools/execute')[0]({ agent: { session: child }, name: 'write' }, async () => {
      await writeFile(join(f.cwd, 'source.js'), String(lateRoute))
      return { isError: false }
    })
    if (lateRoute) output()
    child.append('turn/end', { reason: { kind: 'completed' } })
  }
  assert.equal(f.runtime.query('parent').writingRoutes['openai/code'], 2)
})

test('lifecycle evidence excludes unchanged, outside, failed, interrupted and concurrent child writes', async t => {
  for (const mode of ['unchanged', 'outside', 'failed-tool', 'failed-turn', 'disposed', 'concurrent', 'unknown-route']) {
    await t.test(mode, async t => {
      const f = await fixture(t)
      await f.prepare()
      const child = f.session('candidate', 'parent')
      f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: mode })
      if (mode !== 'unknown-route') child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
      if (mode === 'concurrent') {
        const peer = f.session('peer', 'parent')
        f.emit('subagent/start', { id: peer.id, parentSessionId: 'parent', runId: 'peer-run' })
      }
      if (mode === 'outside') {
        const outside = await mkdtemp(join(tmpdir(), 'pstack-outside-'))
        t.after(() => rm(outside, { recursive: true, force: true }))
        await writeFile(join(outside, 'unrelated.txt'), 'outside project')
      } else if (mode !== 'unchanged') await writeFile(join(f.cwd, 'source.js'), mode)
      if (mode === 'failed-tool') child.append('tool/result', { message: { content: [{ type: 'tool-result', isError: true }] } })
      if (mode === 'disposed') f.emit('session/disposed', child)
      else child.append('turn/end', { reason: { kind: mode === 'failed-turn' ? 'error' : 'completed' } })
      assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
      const result = await f.call('pstack_closeout')
      assert.ok(result.issues.some(item => item.kind === (['unchanged', 'outside'].includes(mode) ? 'participation' : 'attribution')))
    })
  }
})

test('three event-only coders writing distinct files receive file-level evidence despite overlapping lifetimes', async t => {
  const f = await fixture(t)
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'openai', model: 'code' }] })
  await f.prepare({ binding: 'feature-refactoring' })
  const children = ['implementation', 'edge-cases', 'cli'].map(name => {
    const child = f.session(name, 'parent')
    f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: name })
    child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
    child.append('tool/call', { callId: name, name: 'write', arguments: JSON.stringify({ file_path: join(f.cwd, name + '.mjs') }) })
    return child
  })
  for (const child of children) {
    await writeFile(join(f.cwd, child.id + '.mjs'), `export const name = '${child.id}'\n`)
    child.append('tool/result', { message: { source: { callId: child.id }, content: [] } })
    child.append('turn/end', { reason: { kind: 'completed' } })
  }
  assert.equal(f.runtime.query('parent').writingRoutes['openai/code'], 3)
  const proof = f.runtime.query('parent').writingEvidence
  assert.deepEqual(proof.map(row => row.actor).sort(), ['cli', 'edge-cases', 'implementation'])
  assert.ok(proof.every(row => row.beforeHash === 'missing' && /^[a-f0-9]{64}$/.test(row.afterHash)))
  await f.call('pstack_verify', { scope: 'Review three actual implementations' })
  const report = await f.call('pstack_closeout')
  assert.equal(report.verdict, 'VERIFIED', JSON.stringify(report))
  assert.equal(report.writingEvidence.length, 3)
})

for (const conflict of ['same-file', 'opaque-shell', 'failed-write', 'unchanged-target']) test(`file attribution refuses ${conflict} evidence`, async t => {
  const f = await fixture(t)
  await f.prepare()
  const a = f.session('a', 'parent'), b = f.session('b', 'parent')
  for (const child of [a, b]) {
    f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: child.id })
    child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  }
  a.append('tool/call', { callId: 'a-write', name: 'write', arguments: JSON.stringify({ file_path: join(f.cwd, 'source.js') }) })
  if (['same-file', 'opaque-shell'].includes(conflict)) b.append('tool/call', { callId: 'b-write', name: conflict === 'same-file' ? 'edit' : 'bash', arguments: { file_path: join(f.cwd, 'source.js') } })
  await writeFile(join(f.cwd, conflict === 'unchanged-target' ? 'unrelated.js' : 'source.js'), 'changed')
  a.append('tool/result', { message: { source: { callId: 'a-write' }, isError: conflict === 'failed-write', content: [] } })
  for (const child of [a, b]) child.append('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
  assert.deepEqual(f.runtime.query('parent').writingEvidence, [])
})

test('the same native file write observed by both tool hooks and Session events is credited once', async t => {
  const f = await fixture(t)
  await f.prepare()
  const child = f.session('dual-observer', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'dual' })
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  const args = { file_path: join(f.cwd, 'source.js') }, callId = 'native-write'
  child.append('tool/call', { callId, name: 'write', arguments: JSON.stringify(args) })
  await f.hooks.get('tools/execute')[0]({ agent: { session: child }, callId, name: 'write', arguments: args }, async () => {
    await writeFile(args.file_path, 'one actual change')
    child.append('tool/result', { message: { source: { callId }, content: [] } })
    return { isError: false }
  })
  child.append('turn/end', { reason: { kind: 'completed' } })
  assert.equal(f.runtime.query('parent').writingRoutes['openai/code'], 1)
  assert.equal(f.runtime.query('parent').writingEvidence.length, 1)
})

test('synchronous lifecycle fingerprints match asynchronous source fingerprints', async t => {
  const f = await fixture(t)
  assert.equal(projectFingerprintSync(f.cwd, f.settings.decisionLog), await projectFingerprint(f.cwd, f.settings.decisionLog))
})

test('a staged change with identical worktree bytes moves the fingerprint', async t => {
  const f = await fixture(t)
  const git = args => execFileSync('git', args, { cwd: f.cwd, encoding: 'utf8' })
  git(['init', '-q'])
  await writeFile(join(f.cwd, 'source.js'), 'worktree bytes\n')
  git(['add', 'source.js'])
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'])
  // Same worktree bytes, different staged blob: HEAD..worktree evidence looks unchanged.
  await writeFile(join(f.cwd, 'source.js'), 'modified in worktree\n')
  const unstaged = await projectFingerprint(f.cwd, f.settings.decisionLog)
  git(['add', 'source.js'])
  assert.notEqual(await projectFingerprint(f.cwd, f.settings.decisionLog), unstaged)
})

test('child cwd outside the owner project cannot supply tool or lifecycle participation', async t => {
  const f = await fixture(t)
  await f.prepare()
  const outside = await mkdtemp(join(tmpdir(), 'pstack-child-cwd-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const child = f.session('outside-coder', 'parent')
  child.header.cwd = outside
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'outside-cwd-run' })
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  await f.hooks.get('tools/execute')[0]({ agent: { session: child }, name: 'write' }, async () => {
    await writeFile(join(outside, 'probe.txt'), 'not owner project')
    return { isError: false }
  })
  child.append('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
})

test('provider refusals in child turn/end become a readable branch failure without any successful spawn claim', async t => {
  const f = await fixture(t)
  await f.prepare()
  const child = f.session('refused-reviewer', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'refused-run' })
  child.append('turn/end', { reason: { kind: 'error', error: { message: 'cyber_policy: This content was flagged for possible cybersecurity risk.' } } })
  assert.match(f.runtime.query('parent').issues.find(item => item.kind === 'routing').message, /上游内容策略拒绝.*不自动改写重试/)
  assert.deepEqual(f.runtime.query('parent').observedSpawns, {})
})

test('an authorized catalogue entry is still blocked when the adapter or native selection mechanism rejects it', async t => {
  const f = await fixture(t)
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'openai', model: 'code' }] })
  const brokenAdapter = { get: name => name === 'llm' ? { ...f.ctx.get(name), resolveCallConfig: async () => { throw new Error('adapter unavailable') } } : f.ctx.get(name) }
  const rejected = await preflightSession(brokenAdapter, f.settings, f.agent)
  assert.equal(rejected.roles['feature-refactoring'].status, 'blocked')
  assert.match(rejected.roles['feature-refactoring'].reason, /adapter unavailable/)
  const noSelection = { get: name => name === 'tools' ? { get: () => ({ parameters: { properties: {} } }) } : f.ctx.get(name) }
  assert.equal((await preflightSession(noSelection, f.settings, f.agent)).roles['feature-refactoring'].status, 'blocked')
})

test('a rejected configured route cannot be retried silently as inherit; fallback is explicit and retained', async t => {
  const f = await fixture(t)
  await f.prepare({ binding: 'feature-refactoring' })
  assert.equal((await f.before({ provider: 'openai', model: 'code' })).kind, 'deny')
  assert.equal((await f.before({})).kind, 'deny')
  f.emit('tools/result', { agent: f.agent, name: 'subagent', arguments: { provider: 'openai', model: 'code' } }, { isError: true })
  await f.prepare({ fallbackReason: '本会话未授权编码路由，明确改由父模型处理，独立评审仍需执行。' })
  assert.equal((await f.before({})).kind, 'allow')
  const audit = f.runtime.query('parent')
  assert.ok(audit.issues.some(item => item.message.includes('委派调用失败')))
  assert.match(audit.fallbackReason, /未授权/)
  assert.equal(f.runtime.query('different-session'), null)
})

test('pre-step injects exact session diagnostics before work, and observed model sources stay separate from configured models', async t => {
  const f = await fixture(t)
  const enter = f.hooks.get('agent/pre-step')[0]
  const messages = [{ role: 'user', source: { kind: 'skill-invocation', name: 'pstack' } }]
  const result = await enter({ agent: f.agent, messages, modelSelection: f.agent.options, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  assert.match(result.messages.at(-1).content[0].text, /本会话模型编排受限/)
  assert.ok(!result.messages.at(-1).content[0].text.includes('served=yes'))
  const child = f.session('child', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'child-run' })
  child.append('assistant/message', { message: { source: { provider: 'deepseek', model: 'flash' } } })
  f.parent.append('assistant/message', { message: { source: { provider: 'deepseek', model: 'flash' } } })
  assert.deepEqual(f.runtime.query('parent').actualRoutes, { 'deepseek/flash': 2 })
  assert.equal(f.runtime.query('parent').actualRoutes['openai/code'], undefined)
})

test('independent verification requires a structured PASS, not exit zero, and refuses changed source', async t => {
  const f = await fixture(t), signal = new AbortController().signal
  for (const [mode, expected] of [['pass', 'PASS'], ['issues', 'ISSUES'], ['empty', 'BLOCKED'], ['exit', 'BLOCKED'], ['change', 'BLOCKED']]) {
    await writeFile(join(f.cwd, 'review-mode'), mode)
    const result = await verifyProject(f.settings, f.cwd, 'Check the source contract', signal)
    assert.equal(result.verdict, expected, mode)
    assert.equal(result.reviewer, 'cli:codex')
    assert.ok(result.evidence)
  }
})

test('closeout binds the reviewer, decision row and current bytes, and reports an explicit single-model degradation', async t => {
  const f = await fixture(t)
  await f.prepare({ binding: 'feature-refactoring' })
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED')
  const review = await f.call('pstack_verify', { scope: 'Independently check source.js' })
  assert.equal(review.verdict, 'PASS')
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED') // Unresolved route failure cannot disappear behind a passing review.
  await f.prepare({ fallbackReason: '显式降级为父模型，配置的编码模型未参与。' })
  f.parent.append('assistant/message', { message: { source: { provider: 'deepseek', model: 'flash' } } })
  const result = await f.call('pstack_closeout')
  assert.equal(result.verdict, 'VERIFIED_WITH_DEGRADATION')
  assert.equal(result.log.ok, true)
  assert.equal(result.log.mode, 'format-only')
  assert.equal(result.verificationId, review.id)
  assert.deepEqual(Object.keys(result.actualRoutes), ['deepseek/flash'])
  await writeFile(join(f.cwd, 'source.js'), 'export const value = 2\n')
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED')
})

test('a self-written review row or missing review artifact cannot satisfy the closeout gate', async t => {
  const f = await fixture(t)
  await f.prepare({ fallbackReason: 'Single model substitute' })
  const review = await f.call('pstack_verify', { scope: 'Check source.js' })
  const log = join(f.cwd, 'decisions.tsv')
  await writeFile(log, (await readFile(log, 'utf8')).replace(`reviewer=cli:codex verification=${review.id}`, 'author=self'))
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED')
})

test('collaboration finish cannot mark an unreviewed configured verification gate completed', async t => {
  const f = await fixture(t)
  await f.prepare()
  const panel = registerCollaboration(f.ctx, { ...f.settings, runtime: f.runtime })
  await f.call('pstack_collaboration', { action: 'start', title: 'Runtime status' })
  for (let i = 0; i < 3; i++) {
    const child = f.session(`discussion-${i}`, 'parent')
    f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: `run-${i}` })
    f.emit('subagent/end', { id: child.id, parentSessionId: 'parent', runId: `run-${i}`, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Review conclusion' }] })
  }
  const result = await f.call('pstack_collaboration', { action: 'finish', groupId: 'call-pstack_collaboration', summary: 'Author says done' })
  assert.equal(result.status, 'not-verified')
  assert.equal(panel.query('parent', result.groupId).status, 'not-verified')
  assert.ok(panel.query('parent', result.groupId).audit.issues.length > 0)
})

test('format-only checker works without Git and reviewer identity checks the exact verification id', async t => {
  const f = await fixture(t)
  const review = await verifyProject(f.settings, f.cwd, 'Check source', new AbortController().signal)
  const checker = fileURLToPath(new URL('./check-decisions.mjs', import.meta.url))
  const run = id => spawnSync(process.execPath, [checker, '--format-only', '--file', 'decisions.tsv', '--require-verifier', id], { cwd: f.cwd, env: nodeEnvironment(), encoding: 'utf8' })
  const result = run(review.id)
  assert.equal(result.status, 0)
  assert.match(result.stdout, /FORMAT ONLY.*append-only history NOT VERIFIED/)
  assert.equal(run('different-task').status, 1)
  assert.ok(!result.stderr.includes('fatal: not a git repository'))
})

test('reviewer subprocess cancellation is drained and does not become a passing review', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  const pending = runReviewer('/bin/sh', ['-c', 'sleep 60'], '', f.cwd, controller.signal)
  controller.abort()
  const result = await pending
  assert.equal(result.cancelled, true)
  assert.notEqual(result.code, 0)
})

test('an allowed explicit coding route still cannot disappear into omitted parent arguments', async t => {
  const f = await fixture(t)
  f.parent.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'openai', model: 'code' }, { provider: 'deepseek', model: 'flash' }] })
  const result = await f.prepare({ binding: 'feature-refactoring' })
  assert.equal(result.resolved.route, 'openai/code')
  assert.equal((await f.before({})).kind, 'deny')
  assert.equal((await f.before({ provider: 'openai', model: 'code' })).kind, 'allow')
})

test('turn stopping records NOT_VERIFIED automatically when the author skipped independent review', async t => {
  const f = await fixture(t)
  const enter = f.hooks.get('agent/pre-step')[0]
  const messages = [{ source: { kind: 'skill-invocation', name: 'pstack' } }]
  await enter({ agent: f.agent, messages, modelSelection: f.agent.options, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  await writeFile(join(f.cwd, 'source.js'), 'changed by author without independent review')
  await f.hooks.get('agent/turn-stopping')[0]({ agent: f.agent })
  assert.equal(f.runtime.query('parent').closeout.verdict, 'NOT_VERIFIED')
  assert.match(f.runtime.query('parent').closeout.message, /独立验证/)
})

test('a genuinely unchanged read-only task does not run a paid code reviewer or invent a decision audit', async t => {
  const f = await fixture(t)
  const settings = normalizeConfig({ verificationCli: 'codex', cliPaths: { codex: f.binary } })
  const runtime = registerSessionRuntime(f.ctx, settings)
  const enter = f.hooks.get('agent/pre-step').at(-1)
  const messages = [{ source: { kind: 'skill-invocation', name: 'pstack' } }]
  await enter({ agent: f.agent, messages, modelSelection: f.agent.options, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  const result = await runtime.closeout(f.agent, 'read-only')
  assert.equal(result.verdict, 'VERIFIED')
  assert.equal(result.log.mode, 'not-required')
  assert.equal(runtime.query('parent').verification, null)
})

test('a missing or replaced independent report invalidates delivery even with a PASS decision row', async t => {
  const f = await fixture(t)
  await f.prepare({ fallbackReason: 'Declared fallback' })
  const result = await f.call('pstack_verify', { scope: 'Review current files' })
  await writeFile(join(f.cwd, result.evidence), JSON.stringify({ id: result.id, verdict: 'PASS', reviewer: 'author=self' }))
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED')
  await rm(join(f.cwd, result.evidence))
  assert.equal((await f.call('pstack_closeout')).verdict, 'NOT_VERIFIED')
})

test('finishing a collaboration rechecks source after an earlier verified closeout', async t => {
  const f = await fixture(t)
  await f.prepare({ fallbackReason: 'Declared fallback' })
  await f.call('pstack_verify', { scope: 'Review current files' })
  assert.equal((await f.call('pstack_closeout')).verdict, 'VERIFIED_WITH_DEGRADATION')
  registerCollaboration(f.ctx, { ...f.settings, runtime: f.runtime })
  await f.call('pstack_collaboration', { action: 'start', title: 'Late mutation' })
  for (let i = 0; i < 3; i++) {
    const child = f.session(`discussion-${i}`, 'parent')
    f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: `run-${i}` })
    f.emit('subagent/end', { id: child.id, parentSessionId: 'parent', runId: `run-${i}`, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Review conclusion' }] })
  }
  await writeFile(join(f.cwd, 'source.js'), 'changed after closeout')
  const result = await f.call('pstack_collaboration', { action: 'finish', groupId: 'call-pstack_collaboration', summary: 'Claimed done' })
  assert.equal(result.status, 'not-verified')
})

test('the settings API saves scanned or custom CLI overrides while retaining extra model keys', async t => {
  const f = await fixture(t)
  let handler, saved
  const current = { models: { requirements: 'cli:codex', unknownBinding: 'openai/code' } }
  registerConfigRoute({ fiber: { entry: {} }, effect: () => {}, get: name => name === 'webServer'
    ? { register: spec => { handler = spec.handler } }
    : name === 'configEditor' ? { edit: async (_entry, change) => { saved = change(current) } } : f.ctx.get(name) }, f.settings)
  const payload = { revision: configRevision(current), cliPaths: { 'fixture-reviewer': f.binary }, verificationCli: 'fixture-reviewer' }
  const req = { method: 'POST', url: '/api/dsh-pstack/config', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(payload)) } }
  let status
  await handler(req, { writeHead: value => { status = value }, end: () => {} })
  assert.equal(status, 200)
  assert.equal(saved.cliPaths['fixture-reviewer'], f.binary)
  assert.equal(saved.verificationCli, 'fixture-reviewer')
  assert.deepEqual(saved.models, current.models)
})

test('late output from a previous task cannot prove that a configured coder participated in the new task', async t => {
  const f = await fixture(t)
  const enter = f.hooks.get('agent/pre-step')[0]
  const start = async source => {
    const messages = [{ source }]
    return enter({ agent: f.agent, messages, modelSelection: f.agent.options, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  }
  await start({ kind: 'skill-invocation', name: 'pstack' })
  const child = f.session('old-child', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'old-run' })
  await start({ kind: 'user' })
  child.append('assistant/message', { message: { source: { provider: 'openai', model: 'code' } } })
  assert.equal(f.runtime.query('parent').actualRoutes['openai/code'], undefined)
  const dispatch = f.hooks.get('tools/execute')[0]
  await dispatch({ agent: { session: child }, name: 'edit' }, async () => {
    await writeFile(join(f.cwd, 'source.js'), 'late old task change')
    return { isError: false }
  })
  f.emit('tools/result', { agent: { session: child }, name: 'edit' }, { isError: false })
  child.append('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(f.runtime.query('parent').writingRoutes, {})
  assert.deepEqual(f.runtime.query('parent').attributionGaps, [])
})

test('native host policy and runtime tools reproduce the missing-policy rejection without spending model tokens', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const f = await fixture(t)
  const root = process.env.DSH_HOST_MODULE_ROOT.replace(/\/?$/, '/')
  const host = name => import(pathToFileURL(root + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session')
  if (!SessionStore) { t.skip('Requires the legacy 0.2 SessionStore/policy API; current host task/guard coverage is in task-scope.test.mjs'); return }
  const { ToolsService } = await host('dsh-tools')
  const { agentEvents } = await host('dsh-agent')
  const ctx = new Context(), sessions = new SessionStore(ctx)
  ctx.provide('systemPrompt', { tools: () => () => {} })
  ctx.provide('llm', f.ctx.get('llm'))
  const tools = new ToolsService(ctx)
  const { Config } = await import('../index.js')
  assert.equal(typeof Config, 'function')
  const supplied = Config({ models: { requirements: 'cli:codex', extraBinding: 'openai/code' }, cliPaths: { codex: f.binary } })
  const normalized = normalizeConfig(supplied)
  assert.equal(normalized.additionalModels.requirements, 'cli:codex')
  assert.equal(normalized.additionalModels.extraBinding, 'openai/code')
  assert.equal(normalized.cliPaths.codex, f.binary)
  const runtime = registerSessionRuntime(ctx, f.settings)
  const session = sessions.create('session-native-runtime', { meta: { cwd: f.cwd } })
  session.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [{ type: 'text', text: 'Workflow' }] }, { surfaceOp: 'append' })
  const agent = { id: 'native-parent', sessionId: session.id, session, ctx, options: { provider: 'deepseek', model: 'flash' } }
  const messages = [{ id: 'native-request', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'New task' }] }]
  const admitted = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    messages, signal: new AbortController().signal, modelSelection: agent.options, turn: 1, step: 1,
  }, async () => ({ kind: 'enter', messages }))
  assert.equal(admitted.messages.at(-1).source.kind, 'pstack-audit')
  session.append('user/message', admitted.messages.at(-1), { surfaceOp: 'append' })
  assert.match(session.deriveMessages().at(-1).content[0].text, /本会话模型编排受限/)
  const exec = { agent, callId: 'native-preflight', signal: new AbortController().signal }
  const result = await runtime.prepare({ binding: 'feature-refactoring' }, exec)
  assert.equal(result.resolved.status, 'blocked')
  assert.ok(runtime.query(session.id).issues.length)
  assert.equal(session.snapshotEvents().some(event => event.type === 'subagent/model-selection-policy'), false)
  // The installed host's own assertion agrees with the plugin's verdict.
  const source = await readFile(root + 'dsh-tool-subagent/lib/index.js', 'utf8')
  const assertion = source.match(/function assertAllowedModelSelection\([^]*?\n\}/)?.[0]
  assert.ok(assertion, 'installed host authorization assertion must be recognizable')
  const { runInNewContext } = await import('node:vm')
  const nativeAssert = runInNewContext(`(${assertion})`)
  assert.throws(() => nativeAssert(undefined, agent.options, { provider: 'openai', model: 'code' }), /not allowed/)
  assert.doesNotThrow(() => nativeAssert({ routes: [{ provider: 'openai', model: 'code' }] }, agent.options, { provider: 'openai', model: 'code' }))
  // Use the installed host implementation, not the report's assumption that
  // model-only requests inherit the provider. The host requires the full pair.
  const selection = source.match(/function requestedAgentOptions\([^]*?\n\}/)?.[0]
  const hasRequest = source.match(/function hasDelegationModelRequest\([^]*?\n\}/)?.[0]
  const nonEmpty = source.match(/function assertNonEmpty\([^]*?\n\}/)?.[0]
  assert.ok(selection && hasRequest && nonEmpty)
  const nativeRequest = runInNewContext(`(() => { ${assertion}; ${hasRequest}; ${nonEmpty}; return (${selection}) })()`)
  assert.throws(() => nativeRequest(undefined, { model: 'code' }, true, { routes: [{ provider: 'openai', model: 'code' }] }, agent.options), /supplied together/)
  assert.doesNotThrow(() => nativeRequest(undefined, { provider: 'openai', model: 'code' }, true, { routes: [{ provider: 'openai', model: 'code' }] }, agent.options))
  const routingBeforeUsage = runtime.query(session.id).issues.filter(item => item.kind === 'routing').length
  const incomplete = { agent, name: 'subagent', arguments: Object.freeze({ model: 'code' }) }
  const denied = await agentEvents(ctx, agent).waterfall('tools/pre-execute', incomplete, async () => ({ kind: 'allow' }))
  assert.match(denied.reason, /provider.*model/)
  assert.equal(runtime.query(session.id).issues.filter(item => item.kind === 'routing').length, routingBeforeUsage)
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: {
    id: 'native-author', role: 'assistant', source: { provider: 'deepseek', model: 'flash' }, content: [{ type: 'text', text: 'Implement the scoped source change' }],
  } }, { surfaceOp: 'append' })
  const wrote = await agentEvents(ctx, agent).waterfall('tools/execute', { agent, name: 'edit' }, async () => {
    await writeFile(join(f.cwd, 'source.js'), 'native scoped tool write')
    return { isError: false, value: {}, content: [] }
  })
  assert.equal(wrote.isError, false)
  assert.equal(runtime.query(session.id).writingRoutes['deepseek/flash'], 1)
})

test('a configured coder blocks direct parent file edits before execution but permits coordination and explicit fallback', async t => {
  const f = await fixture(t)
  const dispatch = (name, args, agent = f.agent) => f.hooks.get('tools/pre-execute')[0]({ agent, name, arguments: args }, async () => ({ kind: 'allow' }))
  const denied = await dispatch('write', { file_path: join(f.cwd, 'feature.mjs') })
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.info.code, 'PSTACK_CODING_ROUTE_REQUIRED')
  assert.match(denied.reason, /openai\/code/)
  assert.match(denied.reason, /pstack_implement/)
  assert.equal((await dispatch('read', {})).kind, 'allow')
  assert.equal((await dispatch('write', { file_path: join(f.cwd, f.settings.decisionLog) })).kind, 'allow')
  await f.prepare({ binding: 'judgment-and-prose' })
  assert.equal((await dispatch('edit', { file_path: 'feature.mjs' })).kind, 'deny', 'review preflight cannot override the coding assignment')
  const child = f.session('coder', 'parent')
  assert.equal((await dispatch('write', { file_path: 'feature.mjs' }, { session: child })).kind, 'allow')
  f.settings.models['feature-refactoring'] = 'deepseek/flash@high'
  assert.equal((await dispatch('edit', { path: 'feature.mjs' })).kind, 'allow')
  f.settings.models['feature-refactoring'] = 'inherit'
  assert.equal((await dispatch('edit', {})).kind, 'allow')
  f.settings.models['feature-refactoring'] = 'openai/code'
  await f.prepare({ binding: 'feature-refactoring', fallbackReason: 'Explicit test degradation after a failed coding route; keep it visible.' })
  assert.equal((await dispatch('edit', {})).kind, 'allow')
  assert.match(f.runtime.query('parent').fallbackReason, /Explicit test degradation/)
})

test('execution indicators use observed routes and release completed or disposed workers', async t => {
  const f = await fixture(t)
  await f.prepare({ binding: 'feature-refactoring' })
  assert.equal(f.runtime.execution('parent').coordinator, '')
  assert.deepEqual(f.runtime.execution('parent').participants, [], 'prepared GPT config is not an executing GPT worker')
  f.parent.append('request/context', { provider: 'deepseek', model: 'flash' })
  const child = f.session('actual-coder', 'parent')
  child.append('request/context', { provider: 'openai', model: 'code' })
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'run-actual' })
  const pending = f.session('starting-review', 'parent')
  pending.header.agentPreset = 'pstack-readonly'
  f.emit('subagent/start', { id: pending.id, parentSessionId: 'parent', runId: 'run-pending' })
  const execution = f.runtime.execution('parent')
  assert.equal(execution.coordinator, 'deepseek/flash')
  assert.deepEqual(execution.participants.map(row => row.route), ['openai/code', ''])
  assert.equal(execution.participants[1].label, '研究评审')
  pending.append('request/header', { header: { config: { provider: 'different', model: 'actual' } } })
  assert.equal(f.runtime.execution('parent').participants[1].route, 'different/actual', 'observed model wins over configured model')
  pending.append('assistant/message', { message: { source: { provider: 'fallback', model: 'returned' }, content: [] } })
  assert.equal(f.runtime.execution('parent').participants[1].route, 'fallback/returned', 'actual output supersedes an earlier request route')
  child.append('turn/end', { reason: { kind: 'completed' } })
  f.emit('session/disposed', pending)
  assert.deepEqual(f.runtime.execution('parent').participants, [])
  f.parent.append('user/message', { source: { kind: 'skill-invocation', name: 'pstack-off' } })
  assert.equal(f.runtime.execution('parent'), null)
  assert.equal(f.runtime.execution('unrelated'), null)
})

test('preflight memoizes per task and invalidates settings, fallback and new tasks', async t => {
  const f = await fixture(t)
  let calls = 0
  const originalGet = f.ctx.get
  const llm = originalGet('llm')
  f.ctx.get = name => name === 'llm' ? { ...llm, resolveModelInfo: async (...args) => { calls++; return llm.resolveModelInfo(...args) } } : originalGet(name)
  await f.prepare({ binding: 'pool:weak' })
  const first = calls
  assert.ok(first > 0)
  await f.prepare({ binding: 'judgment-and-prose' })
  assert.equal(calls, first)
  f.settings.verificationMaxCommands++
  await f.prepare()
  assert.ok(calls > first)
  const second = calls
  await f.prepare({ fallbackReason: 'Explicit fallback invalidates preflight' })
  assert.ok(calls > second)
  const third = calls
  const messages = [{ source: { kind: 'user' } }]
  await f.hooks.get('agent/pre-step')[0]({ agent: f.agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  await f.prepare()
  assert.ok(calls > third)
})

test('reused accepted review degrades closeout and exposes its origin and cache key', async t => {
  const f = await fixture(t)
  f.settings.models['feature-refactoring'] = 'inherit'
  const fresh = await f.call('pstack_verify', { scope: 'Review current files' })
  assert.equal((await f.call('pstack_closeout')).verdict, 'VERIFIED')
  const reused = await f.call('pstack_verify', { scope: 'Review current files' })
  assert.equal(reused.reused, true)
  const closeout = await f.call('pstack_closeout')
  assert.equal(closeout.verdict, 'VERIFIED_WITH_DEGRADATION')
  assert.ok(closeout.message.includes(fresh.evidence))
  assert.ok(closeout.message.includes(reused.cacheKey))
})

test('route health probes run concurrently and preserve ordered route errors', async () => {
  let active = 0, maximum = 0
  const releases = []
  const ctx = { get: () => ({ resolveModelInfo: async (provider) => {
    active++; maximum = Math.max(maximum, active)
    await new Promise(resolve => { releases.push(resolve); if (releases.length === 2) releases.forEach(done => done()) })
    active--
    if (provider === 'broken') throw new Error('fixture route failure')
    return { reasoning: { efforts: [{ id: 'high' }] } }
  } }) }
  const settings = normalizeConfig({ models: { 'feature-refactoring': 'working/code', 'bug-fix': 'broken/code' } })
  const rows = await routeHealth(ctx, settings)
  assert.equal(maximum, 2)
  assert.deepEqual(rows.map(row => row.route), ['working/code', 'broken/code'])
  assert.equal(rows[0].served, true)
  assert.equal(rows[1].served, false)
  assert.match(rows[1].error, /fixture route failure/)
})

test('a repeated preflight reports that it answered from the shared memo', async t => {
  const f = await fixture(t)
  const first = await f.prepare({ binding: 'pool:weak' })
  assert.equal(first.memoized, undefined, 'a fresh probe is not marked as memoized')
  const second = await f.prepare({ binding: 'pool:weak' })
  assert.equal(second.memoized, true)
  const { memoized, ...rest } = second
  assert.deepEqual(rest, first, 'memoization must not change the resolved route evidence')
})

test('a root turn/end abort interrupts native subagent descendants, completion does not', async t => {
  const f = await fixture(t)
  await f.prepare()
  const child = f.session('native-child', 'parent')
  f.emit('subagent/start', { id: child.id, parentSessionId: 'parent', runId: 'abort-run' })
  f.subagents.listDescendants = async id => { f.subagents.calls.push(['listDescendants', id]); return [{ kind: 'child', id: child.id }] }

  f.parent.append('turn/end', { reason: { kind: 'aborted' } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(f.subagents.calls.some(call => call[0] === 'listDescendants' && call[1] === 'parent'))
  assert.ok(f.subagents.calls.some(call => call[0] === 'interrupt' && call[1] === child.id && call[2].kind === 'user'))

  // Normal completion must not interrupt descendants.
  f.subagents.calls.length = 0
  f.parent.append('turn/end', { reason: { kind: 'completed' } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(f.subagents.calls.length, 0)
})

test('subagent interruption tolerates a missing service and per-child errors', async t => {
  const f = await fixture(t)
  await f.prepare()
  // A missing subagents service must not throw during the abort cascade.
  const originalGet = f.ctx.get
  f.ctx.get = name => name === 'subagents' ? undefined : originalGet(name)
  f.parent.append('turn/end', { reason: { kind: 'aborted' } })
  await new Promise(resolve => setTimeout(resolve, 30))

  // One failing child must not prevent the remaining children from stopping.
  f.ctx.get = originalGet
  f.subagents.listDescendants = async id => [{ kind: 'child', id: 'bad-child' }, { kind: 'child', id: 'good-child' }, { kind: 'other', id: 'ignored' }]
  const interrupted = []
  f.subagents.interrupt = async (id, authority) => { interrupted.push([id, authority]); if (id === 'bad-child') throw new Error('interrupt failed') }
  f.parent.append('turn/end', { reason: { kind: 'aborted' } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(interrupted, [['bad-child', { kind: 'user' }], ['good-child', { kind: 'user' }]])
})

test('a non-pstack aborted session does not list or interrupt native subagent descendants', async t => {
  const f = await fixture(t)
  const plain = f.session('plain-session')
  f.subagents.listDescendants = async id => { f.subagents.calls.push(['listDescendants', id]); return [{ kind: 'child', id: 'plain-child' }] }
  f.subagents.interrupt = async id => { f.subagents.calls.push(['interrupt', id, { kind: 'user' }]) }

  plain.append('turn/end', { reason: { kind: 'aborted' } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(f.subagents.calls.filter(call => call[0] === 'listDescendants').length, 0)
  assert.equal(f.subagents.calls.filter(call => call[0] === 'interrupt').length, 0)
})

test('a hung native interrupt cannot delay other descendants and repeated IDs are deduplicated', async t => {
  const f = await fixture(t)
  await f.prepare()
  const called = []
  f.subagents.listDescendants = () => ['slow', 'sibling', 'sibling'].map(id => ({ kind: 'child', id }))
  f.subagents.interrupt = id => {
    called.push(id)
    if (id === 'slow') return new Promise(() => {})
  }
  f.parent.append('turn/end', { reason: { kind: 'aborted' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(called, ['slow', 'sibling'])
})

test('Full coordinator intake ends without a workspace review or settlement of background workers', async t => {
  const f = await fixture(t)
  let settlements = 0
  f.runtime.attachWorkspaceTasks({
    assignment: () => null, visible: () => true, full: { notice: () => 'FULL COORDINATOR', status: () => ({ active: 1 }) },
    closeoutIssues: async () => { settlements++; return [] },
  })
  const messages = [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'Implement this' }] }]
  const result = await f.hooks.get('agent/pre-step')[0](
    { agent: f.agent, messages, modelSelection: f.agent.options, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages }))
  assert.match(JSON.stringify(result.messages.at(-1)), /FULL COORDINATOR/)
  await f.hooks.get('agent/turn-stopping')[0]({ agent: f.agent })
  assert.equal(settlements, 0)
  assert.ok(!f.runtime.query('parent').closeout)
})
