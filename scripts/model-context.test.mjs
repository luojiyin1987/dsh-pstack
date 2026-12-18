import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { preflightNotice, reviewNotice } from '../lib/model-context.mjs'
import { normalizeConfig, renderSettings } from '../lib/settings.mjs'

test('the entry workflow still directs users to every bundled playbook and engineering skill', async () => {
  const assets = new URL('../assets/', import.meta.url)
  const workflow = await readFile(new URL('SKILL.md', assets), 'utf8')
  const names = new Set(workflow.match(/[a-z0-9-]+/g))
  for (const file of await readdir(new URL('playbooks/', assets))) {
    if (file.endsWith('.md')) assert.ok(names.has(file.slice(0, -3)), file)
  }
  for (const skill of await readdir(new URL('skills/', assets), { withFileTypes: true })) {
    if (skill.isDirectory() && !['pill', 'pstack-off'].includes(skill.name)) assert.ok(names.has(skill.name), skill.name)
  }
})

test('active settings retain gates, effort overrides, limits and independent review', () => {
  const settings = normalizeConfig({ aliases: 'focus', verificationBar: 'strict', verificationCli: 'codex',
    collaboration: 'per-task', humanConfirmation: true, autoAuthorizeModels: false, taskConcurrency: 2,
    discussionAgents: 4, models: { 'bug-fix': 'demo/code', 'perf-issue': 'demo/code@max', legacy: 'cli:example' },
    efforts: { 'bug-fix': 'high', 'perf-issue': 'low' }, pools: { strong: 'demo/code,other/model' } })
  const text = renderSettings(settings, [{ route: 'other/model', served: false, error: 'catalogue missing' }], true)
  for (const expected of ['/focus', 'Only this task', 'strict', 'NOT VERIFIED', 'wait for user selection',
    'auto-authorization disabled', 'concurrency 2', 'limit: 4', 'demo/code@high', 'demo/code@max',
    'cli:example', 'demo/code,other/model', 'catalogue missing', 'pstack_verify (codex)', 'pstack_closeout']) {
    assert.ok(text.includes(expected), expected)
  }
  assert.doesNotMatch(text, /@max@low/)
})

test('developer run-ledger setting defaults on and preserves an explicit opt-out', () => {
  assert.equal(normalizeConfig({}).runLedger, true)
  assert.equal(normalizeConfig({ runLedger: false }).runLedger, false)
  assert.equal(normalizeConfig({ runLedger: true }).runLedger, true)
})

test('preflight preserves route distinctions, errors and entry issues without expanding repeated candidates', () => {
  const route = { route: 'demo/model', effort: 'high', status: 'available', mechanism: 'native-explicit', spawnVerified: false }
  const denied = { ...route, effort: 'max', status: 'blocked', reason: 'unsupported effort' }
  const selected = { ...route, spawnVerified: true, spawnObservation: { turn: 4 } }
  const result = {
    status: 'degraded', message: 'review blocked', authorization: { known: true, routes: [route.route] },
    health: [{ route: route.route, efforts: ['high'] }],
    roles: { code: route, review: denied, other: { status: 'inherit' } }, extraBindings: { legacy: selected },
    pools: { strong: { status: 'available', candidates: [denied, route, selected], selected: route },
      medium: { status: 'blocked', candidates: [denied] }, weak: { status: 'empty' } },
    project: { decisionLog: { command: 'check' } }, entryAuthorization: { message: 'audit', issues: ['missing permission'] },
  }
  const original = structuredClone(result)
  const notice = preflightNotice(result, true)
  const view = JSON.parse(notice.split('\n')[1])
  assert.deepEqual(result, original)
  assert.equal(view.routes.length, 3)
  assert.equal(view.roles.other, 'inherit')
  assert.equal(view.pools.strong.selected, view.roles.code)
  assert.deepEqual(view.pools.strong.candidates, [view.roles.review, view.roles.code, view.extraBindings.legacy])
  assert.equal(view.pools.medium.selected, null)
  assert.equal(view.pools.weak, 'empty')
  assert.deepEqual(view.routes[view.roles.review], { ...denied, advertisedEfforts: ['high'] })
  assert.equal(view.routes[view.extraBindings.legacy].observed.turn, 4)
  assert.deepEqual(view.entryAuthorization, result.entryAuthorization)
  assert.deepEqual(view.project, result.project)
  assert.match(notice, /review blocked/)
})

test('review text stays bounded as event counts grow while evidence, findings and raw data survive', () => {
  const diagnostics = { stage: 'tool-execution', categories: ['network'], timings: { commandCount: 4 },
    recentEvents: Array(5000).fill({ type: 'item.started', itemType: 'reasoning', atMs: 1234 }) }
  const result = { id: 'r', verdict: 'BLOCKED', evidence: '.pstack/verification/r.json', taskScope: 'scope',
    findings: [{ title: 'regression', evidence: 'log' }], diagnostics, reused: true, reusedFrom: { timestamp: 'time' } }
  const view = reviewNotice({ scope: 'scope' }, result)
  assert.ok(JSON.stringify(view).length * 100 < JSON.stringify(result).length)
  assert.equal(view.diagnostics.eventsInEvidence, 5000)
  assert.equal(view.diagnostics.timings.commandCount, 4)
  assert.equal(result.diagnostics.recentEvents.length, 5000)
  assert.equal(result.taskScope, 'scope')
  assert.deepEqual(view.findings, result.findings)
  assert.equal(view.verdict, result.verdict)
  assert.deepEqual(view.reusedFrom, result.reusedFrom)
  assert.equal(reviewNotice({ scope: 'different' }, result).taskScope, 'scope')
  const missing = { ...result, evidence: undefined }
  assert.equal(reviewNotice({}, missing), missing)
})

test('unchanged entry and preflight reuse only live identical history', async () => {
  const { retainedEntry, retainedNotice } = await import('../lib/model-context.mjs')
  const entry = { id: 'first', source: { kind: 'skill-invocation', name: 'focus', form: 'instructions' },
    content: [{ type: 'text', text: '## Active settings\n' + 'configuration '.repeat(500) }] }
  const audit = { source: { kind: 'pstack-audit' }, content: [{ type: 'text', text: 'ready'.repeat(400) }] }
  const user = { source: { kind: 'user' }, content: entry.content }
  const history = [entry, audit]
  const session = { deriveMessages: () => history }
  const incoming = { ...entry, id: 'new' }
  const render = () => retainedEntry(session, [user, incoming], ['focus'])
  const [original, repeated] = render()
  assert.equal(original, user)
  assert.equal(repeated.id, 'new')
  assert.deepEqual(repeated.source, entry.source)
  assert.ok(repeated.content[0].text.length * 100 < entry.content[0].text.length)
  const text = audit.content[0].text
  assert.equal(retainedNotice(session, text, true), text)
  assert.equal(retainedNotice(session, 'blocked', false), 'blocked')
  assert.ok(retainedNotice(session, text, false).length < 50)
  history.push(repeated)
  assert.deepEqual(render()[1], repeated)
  history.push({ source: { kind: 'compact-checkpoint' } })
  assert.equal(render()[1], incoming)
  assert.equal(retainedNotice(session, text, false), text)
  history.pop()
  history.push({ source: { kind: 'skill-invocation', name: 'pstack-off' } })
  assert.equal(render()[1], incoming)
  history.pop()
  incoming.content = [{ type: 'text', text: '## Active settings\nnew' }]
  assert.equal(render()[1], incoming)
})

test('large unrelated host allowlists do not flood preflight or alter authorization', () => {
  const route = 'demo/model'
  const routes = Array.from({ length: 10000 }, (_, i) => 'unrelated/' + i).concat(route)
  const authorization = { known: true, routes, reason: 'host' }
  const result = { authorization, entryAuthorization: { routes, issues: ['check'], message: 'audit' },
    status: 'ready', roles: { code: { route, status: 'available' } }, extraBindings: {}, pools: {} }
  const text = preflightNotice(result, true)
  assert.ok(text.length < 1000)
  const view = JSON.parse(text.split('\n')[1])
  assert.equal(view.authorization.totalRoutes, routes.length)
  assert.deepEqual(view.authorization.configuredRoutes, [route])
  assert.deepEqual(view.entryAuthorization.issues, ['check'])
  assert.equal(result.authorization.routes.length, 10001)
})

test('root projection groups repeated writes without touching attribution or failed checks', async () => {
  const { closeoutNotice } = await import('../lib/model-context.mjs')
  const receipt = { verdict: 'NOT_VERIFIED', issues: [{ message: 'missing proof' }], writingEvidence:
    Array.from({ length: 256 }, (_, i) => ({ path: 'a', actor: 'agent', route: i === 255 ? 'other' : 'model',
      tool: 'write', afterHash: 'a'.repeat(64), beforeHash: 'b'.repeat(64), callId: String(i) })) }
  assert.equal(closeoutNotice(receipt), receipt)
  const view = closeoutNotice({ ...receipt, coordinator: true })
  assert.deepEqual(view.writes.map(w => [w.route, w.count]), [['model', 255], ['other', 1]])
  assert.deepEqual(view.issues, receipt.issues)
  assert.equal(view.verdict, 'NOT_VERIFIED')
  assert.equal(receipt.writingEvidence.length, 256)
  assert.ok(JSON.stringify(view).length * 100 < JSON.stringify(receipt).length)
})

test('integration briefing keeps latest proofs, earlier failures, exact criteria and retry context', async () => {
  const { acceptanceContext } = await import('../lib/workspace-goals.mjs')
  const output = 'nonempty test evidence'.repeat(100)
  const pass = { id: 'one', passed: true, output, suite: 'node', fingerprint: 'current' }
  const deliveries = [{ id: 'a', checks: [{ ...pass, id: 'old' }, { ...pass, id: 'failed', passed: false, output: 'regression' }, pass] },
    { id: 'b', checks: [{ ...pass, id: 'two', suite: 'integration' }] }]
  const body = JSON.stringify({ original: 'line one\nline two', objective: 'do it', revisions: ['new'], deliveries })
  const view = acceptanceContext(body + '\nPrevious failure: missing coverage')
  assert.equal(view.original, 'line one\nline two')
  assert.deepEqual(view.revisions, ['new'])
  assert.equal(view.retry, 'Previous failure: missing coverage')
  assert.deepEqual(view.deliveries[0].checks, deliveries[0].checks.slice(1))
  assert.equal(view.deliveries[0].supersededPasses, 1)
  assert.equal(view.deliveries[1].checks[0].sameOutputAsCheckId, 'one')
  assert.equal(view.deliveries[1].checks[0].fingerprint, 'current')
  assert.equal(view.deliveries[1].checks[0].output, undefined)
  assert.equal(acceptanceContext('legacy'), 'legacy')
})
