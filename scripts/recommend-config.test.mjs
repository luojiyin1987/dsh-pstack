import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRecommendationPrompt, recommendConfiguration, validateRecommendation } from '../lib/recommend-config.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

const rows = [
  { route: 'vendor/code', provider: 'vendor', model: 'code', name: 'Code', contextWindow: 200000, maxTokens: 32000,
    efforts: ['low', 'high'], defaultEffort: 'high', modalities: ['text'] },
  { route: 'other/pro', provider: 'other', model: 'pro', name: 'Pro', contextWindow: 400000, maxTokens: 64000,
    efforts: ['high', 'max'], defaultEffort: 'max', modalities: ['text', 'image'] },
  { route: 'broken/model', provider: 'broken', model: 'model', error: 'missing credential' },
]

const plan = {
  models: {
    'feature-refactoring': 'vendor/code',
    'bug-fix': 'vendor/code',
    'perf-issue': 'vendor/code',
    hillclimb: 'vendor/code',
    'judgment-and-prose': 'other/pro',
  },
  efforts: {
    'feature-refactoring': 'high',
    'bug-fix': 'high',
    'perf-issue': 'high',
    hillclimb: 'low',
    'judgment-and-prose': 'max',
  },
  pools: {
    strong: 'vendor/code@high,other/pro@max',
    medium: 'other/pro@high',
    weak: 'vendor/code@low',
  },
  verificationCli: 'codex',
}

test('recommendation prompt includes every configured route, capability and local CLI', () => {
  const prompt = buildRecommendationPrompt({
    rows,
    clis: [{ id: 'codex', available: true, path: '/bin/codex' }, { id: 'cursor', available: true, path: '/bin/agent' }],
    current: { models: { hillclimb: 'vendor/code' }, efforts: { hillclimb: 'high' }, pools: {}, verificationCli: 'codex' },
  })
  for (const route of ['vendor/code', 'other/pro', 'broken/model']) assert.ok(prompt.includes(route))
  assert.ok(prompt.includes('UNAVAILABLE: missing credential'))
  assert.ok(prompt.includes('cli:codex') && prompt.includes('independentReview=yes'))
  assert.ok(prompt.includes('cli:cursor') && prompt.includes('independentReview=yes'))
  assert.ok(prompt.includes('efforts=low,high'))
  assert.ok(prompt.includes('不能写进 models 或 pools'))
})

test('recommendation accepts fenced JSON and uses the host default model', async () => {
  const calls = []
  const ctx = { get: name => name === 'llm' ? {
    async *stream(options) {
      calls.push(options)
      yield { type: 'text-delta', text: '```json\n' + JSON.stringify(plan) + '\n```' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  } : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'vendor', model: 'code', reasoningEffort: 'high' }) } : undefined }
  const result = await recommendConfiguration(ctx, { rows, clis: [{ id: 'codex', available: true, path: '/bin/codex' }],
    current: { models: {}, efforts: {}, pools: {}, verificationCli: '' } })
  assert.deepEqual(result.recommendation, plan)
  assert.deepEqual(result.source, { provider: 'vendor', model: 'code', reasoningEffort: 'high' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'vendor')
  assert.equal(calls[0].model, 'code')
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(calls[0].tools, undefined)
  assert.ok(calls[0].messages[0].content[0].text.includes('vendor/code'))
})

test('recommendation rejects invented routes, unsupported efforts and CLI pool candidates', () => {
  const clis = [{ id: 'codex', available: true, path: '/bin/codex' }, { id: 'cursor', available: true, path: '/bin/agent' }]
  assert.throws(() => validateRecommendation({ ...plan, models: { ...plan.models, 'bug-fix': 'vendor/missing' } }, rows, clis),
    /not an available native route/)
  assert.throws(() => validateRecommendation({ ...plan, efforts: { ...plan.efforts, hillclimb: 'max' } }, rows, clis),
    /not offered by vendor\/code/)
  assert.throws(() => validateRecommendation({ ...plan, pools: { ...plan.pools, medium: 'cli:cursor' } }, rows, clis),
    /unavailable route/)
  assert.throws(() => validateRecommendation({ ...plan, pools: { ...plan.pools, strong: 'vendor/code@max' } }, rows, clis),
    /unsupported effort/)
  assert.equal(validateRecommendation({ ...plan, verificationCli: 'cursor' }, rows, clis).verificationCli, 'cursor')
  assert.throws(() => validateRecommendation({ ...plan, verificationCli: 'kimi' }, rows, clis),
    /unavailable or unsupported/)
  assert.throws(() => validateRecommendation({ ...plan, verificationCli: 'codex' }, rows, []),
    /unavailable or unsupported/)
})

test('recommendation allows deliberate inheritance and rejects unfinished streams', async () => {
  const inherited = validateRecommendation({
    ...plan,
    models: { ...plan.models, hillclimb: 'inherit' },
    efforts: { ...plan.efforts, hillclimb: '' },
  }, rows, [{ id: 'codex', available: true, path: '/bin/codex' }])
  assert.equal(inherited.models.hillclimb, 'inherit')
  assert.equal(inherited.efforts.hillclimb, '')

  const ctx = { get: name => name === 'llm' ? {
    async *stream() {
      yield { type: 'text-delta', text: JSON.stringify(plan) }
      yield { type: 'finish', reason: { kind: 'error' } }
    },
  } : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'vendor', model: 'code' }) } : undefined }
  await assert.rejects(recommendConfiguration(ctx, { rows, clis: [], current: {} }), /did not complete/)
})

test('recommend endpoint composes the catalogue and returns a validated plan without saving', async () => {
  let handler
  const streams = []
  // The endpoint checks executable availability without running the reviewer.
  // Use a known executable so this fixture never depends on a Codex installation.
  const config = { models: { 'bug-fix': 'vendor/code' }, cliPaths: { codex: process.execPath }, verificationCli: '' }
  const ctx = {
    effect() {},
    fiber: { entry: { options: { config } } },
    get: name => name === 'webServer' ? { register: spec => { handler = spec.handler } }
      : name === 'llm' ? {
        listProviders: () => [{ id: 'vendor' }, { id: 'other' }],
        listModels: async provider => provider === 'vendor' ? ['code'] : ['pro'],
        resolveModelInfo: async (provider, model) => {
          const row = rows.find(item => item.provider === provider && item.model === model)
          if (row?.error) throw new Error(row.error)
          return { name: row.name, context: { contextWindow: row.contextWindow }, defaultMaxTokens: row.maxTokens,
            reasoning: { efforts: row.efforts.map(id => ({ id })), defaultEffort: row.defaultEffort },
            inputModalities: row.modalities }
        },
        async *stream(options) {
          streams.push(options)
          yield { type: 'text-delta', text: JSON.stringify(plan) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
      : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'vendor', model: 'code' }) }
        : undefined,
  }
  registerConfigRoute(ctx, normalizeConfig(config))
  let status, data
  await handler({ method: 'POST', url: '/api/dsh-pstack/recommend' },
    { writeHead: code => { status = code }, end: bytes => { data = JSON.parse(bytes) } })
  assert.equal(status, 200, data.reason)
  assert.equal(data.ok, true)
  assert.deepEqual(data.recommendation, plan)
  assert.equal(config.verificationCli, '')
  assert.equal(streams.length, 1)
  const prompt = streams[0].messages[0].content[0].text
  assert.ok(prompt.includes('vendor/code'))
  assert.ok(prompt.includes('cli:codex') && prompt.includes(process.execPath))
  assert.ok(!JSON.stringify(data).includes('missing credential'))
})
