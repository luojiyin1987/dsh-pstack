import test from 'node:test'
import assert from 'node:assert/strict'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import {
  bucketsFromUsage,
  collectConversationUsage,
  createUsageAccumulator,
  applyUsageEvent,
  foldSessionUsage,
  totalsOfBuckets,
  usageOfEvent,
} from '../lib/session-usage.mjs'

function usage(inputTokens, outputTokens, extra = {}) {
  return { inputTokens, outputTokens, ...extra }
}

const message = (seq, turn, step, sample, source = null) => ({
  seq,
  type: 'assistant/message',
  data: {
    turn, step, usage: sample,
    ...(source ? { message: { source: { kind: 'model', ...source } } } : {}),
  },
})

test('usage sampler reads direct usage and the last stream usage chunk', () => {
  assert.deepEqual(usageOfEvent(message(0, 1, 1, usage(5, 2))), {
    uncachedInputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
  })
  assert.deepEqual(usageOfEvent({
    type: 'assistant/attempt',
    data: { turn: 1, step: 1, stream: [
      { type: 'chunk', chunk: { type: 'text', text: 'x' } },
      { type: 'chunk', chunk: { type: 'usage', usage: usage(7, 3, { cacheReadTokens: 4 }) } },
    ] },
  }), { uncachedInputTokens: 7, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0 })
  assert.equal(usageOfEvent({ type: 'assistant/attempt', data: { stream: [{ type: 'chunk', chunk: { type: 'text' } }] } }), null)
  assert.equal(usageOfEvent({ type: 'user/message', data: { usage: usage(1, 1) } }), null)
  assert.equal(bucketsFromUsage(usage(-1, 1)), null)
  assert.equal(bucketsFromUsage(usage(1, Number.NaN)), null)
})

test('fold replaces a sample for the same turn and step and resets after retry', () => {
  const events = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    message(1, 1, 1, usage(100, 10, { cacheReadTokens: 50, cacheWriteTokens: 5 }), { provider: 'deepseek-official', model: 'deepseek-flash' }),
    message(2, 1, 1, usage(80, 8, { cacheReadTokens: 40 }), { provider: 'deepseek-official', model: 'deepseek-flash' }),
    message(3, 2, 1, usage(20, 2), { provider: 'deepseek-official', model: 'deepseek-flash' }),
    { seq: 4, type: 'llm/retry-started', data: { turn: 2, step: 1, retry: 1 } },
    message(5, 2, 1, usage(30, 3), { provider: 'deepseek-official', model: 'deepseek-flash' }),
    { seq: 6, type: 'request/context', data: { provider: 'openai', model: 'gpt-6.1-sol' } },
    {
      seq: 7, type: 'assistant/attempt',
      data: { turn: 3, step: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: usage(7, 1) } }] },
    },
    message(8, 3, 1, usage(10, 2, { cacheReadTokens: 20 }), { provider: 'openai', model: 'gpt-6.1-sol' }),
  ]
  const folded = foldSessionUsage(events)
  assert.deepEqual(totalsOfBuckets({ ...folded.byRoute.get('deepseek-official/deepseek-flash') }), {
    uncachedInputTokens: 130,
    outputTokens: 13,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
    billedInputTokens: 170,
    totalTokens: 183,
    cacheHitPercent: 23.5,
  })
  assert.deepEqual(totalsOfBuckets({ ...folded.byRoute.get('openai/gpt-6.1-sol') }), {
    uncachedInputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 20,
    cacheWriteTokens: 0,
    billedInputTokens: 30,
    totalTokens: 32,
    cacheHitPercent: 66.7,
  })
})

test('fold excludes inherited prefix usage but keeps its route context', () => {
  const events = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    message(1, 1, 1, usage(50, 5), { provider: 'deepseek-official', model: 'deepseek-flash' }),
    {
      seq: 2, type: 'assistant/attempt',
      data: { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: usage(30, 3) } }] },
    },
    message(3, 1, 1, usage(80, 8), { provider: 'deepseek-official', model: 'deepseek-flash' }),
  ]
  const folded = foldSessionUsage(events, 2)
  assert.deepEqual(folded.byRoute.get('deepseek-official/deepseek-flash'), {
    uncachedInputTokens: 80, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0,
  })
})

test('fold records descriptor labels, catalog labels and unknown routes', () => {
  const accumulator = createUsageAccumulator()
  applyUsageEvent(accumulator, { seq: 0, type: 'subagent/descriptor', data: { label: 'worker label' } })
  applyUsageEvent(accumulator, { seq: 1, type: 'model/selection', data: { provider: 'openai', model: 'gpt-6.1-sol' } })
  applyUsageEvent(accumulator, { seq: 2, type: 'subagent/catalog', data: { childId: 'child-1', label: 'catalog label' } })
  applyUsageEvent(accumulator, message(3, 1, 1, usage(10, 1)))
  assert.equal(accumulator.label, 'worker label')
  assert.equal(accumulator.catalog.get('child-1'), 'catalog label')
  assert.equal(accumulator.byRoute.get('openai/gpt-6.1-sol').uncachedInputTokens, 10)

  const unknown = foldSessionUsage([message(0, 1, 1, usage(4, 1))])
  assert.equal(unknown.byRoute.get('unknown').uncachedInputTokens, 4)
  assert.equal(totalsOfBuckets(unknown.byRoute.get('unknown')).totalTokens, 5)
})

test('fold records catalog spawn turns and stops attributing after turn end', () => {
  const accumulator = createUsageAccumulator()
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 7 } },
    { seq: 1, type: 'subagent/catalog', data: { childId: 'child-7', label: 'round worker' } },
    message(2, 7, 1, usage(9, 1)),
    { seq: 3, type: 'turn/end', data: { turn: 7 } },
    { seq: 4, type: 'subagent/catalog', data: { childId: 'after-end' } },
  ]
  for (const event of events) applyUsageEvent(accumulator, event)
  assert.equal(accumulator.catalogTurn.get('child-7'), 7)
  assert.equal(accumulator.catalogTurn.has('after-end'), false)
  assert.equal(totalsOfBuckets(accumulator.byTurn.get(7).get('unknown')).totalTokens, 10)
})

function makeTree() {
  const rootEvents = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    message(1, 1, 1, usage(100, 10), { provider: 'deepseek-official', model: 'deepseek-flash' }),
    { seq: 2, type: 'subagent/catalog', data: { childId: 'child', label: 'catalog worker' } },
  ]
  const childEvents = [
    { seq: 0, type: 'subagent/descriptor', data: { label: 'Worker A' } },
    { seq: 1, type: 'request/header', data: { header: { config: { provider: 'openai', model: 'gpt-6.1-sol' } } } },
    message(2, 1, 1, usage(50, 5, { cacheReadTokens: 10 }), { provider: 'openai', model: 'gpt-6.1-sol' }),
  ]
  const grandchildEvents = [
    message(1, 1, 1, usage(20, 2), { provider: 'deepseek-official', model: 'deepseek-flash' }),
  ]
  const sideEvents = [
    message(0, 1, 1, usage(1000, 100), { provider: 'openai', model: 'gpt-6.1-sol' }),
  ]
  const sideChildEvents = [
    message(0, 1, 1, usage(2000, 200), { provider: 'openai', model: 'gpt-6.1-sol' }),
  ]
  const sessions = new Map([
    ['root', { header: { id: 'root', createdAt: 1, origin: undefined }, events: rootEvents, inherited: 0 }],
    ['child', { header: { id: 'child', parentSession: 'root', origin: 'subagent', createdAt: 2 }, events: childEvents, inherited: 0 }],
    ['grandchild', { header: { id: 'grandchild', parentSession: 'child', origin: 'subagent', createdAt: 3 }, events: grandchildEvents, inherited: 0 }],
    ['side', { header: { id: 'side', parentSession: 'root', origin: 'side', createdAt: 4 }, events: sideEvents, inherited: 0 }],
    ['side-child', { header: { id: 'side-child', parentSession: 'side', origin: 'subagent', createdAt: 5 }, events: sideChildEvents, inherited: 0 }],
  ])
  const record = (id) => ({ header: sessions.get(id).header, live: false, persisted: true })
  const trace = {
    target: record('root'),
    ancestors: [],
    complete: true,
    descendants: [
      { session: record('child'), descendants: [{ session: record('grandchild'), descendants: [] }] },
      { session: record('side'), descendants: [{ session: record('side-child'), descendants: [] }] },
    ],
  }
  const reads = []
  const disposed = []
  const query = {
    async traceSession(id, signal) {
      assert.equal(id, 'root')
      return trace
    },
    async readTitleSnapshot(id) {
      assert.equal(id, 'root')
      return { session: sessions.get(id).header, title: { title: 'Root conversation' } }
    },
    async observeSession(id, options) {
      assert.equal(options.projectionMode, 'none')
      const session = sessions.get(id)
      return {
        header: session.header,
        inheritedEventCount: session.inherited,
        data: {
          seq: session.events.length,
          async readEvents(from, to) {
            reads.push({ id, from, to })
            return session.events.slice(from, to)
          },
        },
        [Symbol.dispose]() { disposed.push(id) },
      }
    },
  }
  return { query, sessions, reads, disposed, record }
}

test('collectConversationUsage sums the root and subagent subtree and ignores side sessions', async () => {
  const { query, reads, disposed } = makeTree()
  const result = await collectConversationUsage({ sessionQuery: query, sessionId: 'root', signal: new AbortController().signal })
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'root')
  assert.equal(result.sessionCount, 3)
  assert.equal(result.subagentCount, 2)
  assert.equal(result.complete, true)
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.sessions.map(entry => entry.id), ['root', 'child', 'grandchild'])
  assert.equal(result.sessions.find(entry => entry.id === 'root').label, 'Root conversation')
  assert.equal(result.sessions.find(entry => entry.id === 'child').label, 'Worker A')
  assert.equal(result.sessions.find(entry => entry.id === 'root').turn, null)
  assert.equal(result.sessions.find(entry => entry.id === 'child').turn, 1)
  assert.equal(result.sessions.find(entry => entry.id === 'grandchild').turn, 1)
  assert.equal(result.totals.totalTokens, 110 + 65 + 22)
  assert.deepEqual(result.turns.map(entry => [entry.turn, entry.totalTokens, entry.sessionIds]), [
    [1, 197, ['child', 'grandchild']],
  ])
  assert.deepEqual(result.routes.map(route => [route.route, route.totalTokens]), [
    ['deepseek-official/deepseek-flash', 132],
    ['openai/gpt-6.1-sol', 65],
  ])
  assert.ok(reads.some(entry => entry.id === 'child' && entry.from === 0 && entry.to === 3))
  assert.deepEqual([...disposed].sort(), ['child', 'grandchild', 'root'])
})

test('collectConversationUsage caches increments and serializes concurrent polls', async () => {
  const { query, sessions, reads } = makeTree()
  const cache = new Map()
  const first = await collectConversationUsage({ sessionQuery: query, sessionId: 'root', cache })
  const child = sessions.get('child')
  child.events.push(message(3, 2, 1, usage(30, 3), { provider: 'openai', model: 'gpt-6.1-sol' }))
  const [left, right] = await Promise.all([
    collectConversationUsage({ sessionQuery: query, sessionId: 'root', cache }),
    collectConversationUsage({ sessionQuery: query, sessionId: 'root', cache }),
  ])
  assert.equal(first.totals.totalTokens, 197)
  assert.equal(left.totals.totalTokens, 197 + 33)
  assert.equal(right.totals.totalTokens, 197 + 33)
  assert.equal(reads.filter(entry => entry.id === 'child' && entry.from === 0).length, 1)
  assert.ok(reads.filter(entry => entry.id === 'child' && entry.from === 3).length >= 1)
})

function routeFixture(handlerRef) {
  return {
    get(name) {
      if (name === 'webServer') return { register(spec) { handlerRef(spec) } }
      if (name === 'sessionQuery') return handlerRef.query
      return undefined
    },
  }
}

async function invoke(handler, url, method = 'GET') {
  const res = {
    status: 0,
    payload: '',
    writeHead(status) { this.status = status },
    end(payload) { this.payload = payload },
  }
  await handler({ url, method }, res)
  return { status: res.status, body: JSON.parse(res.payload) }
}

test('config route exposes session usage and degrades cleanly', async () => {
  const { query, record } = makeTree()
  const route = {}
  const ctx = routeFixture(spec => { route.handler = spec.handler })
  ctx.effect = () => {}
  ctx.get = name => {
    if (name === 'webServer') return { register(spec) { route.handler = spec.handler } }
    if (name === 'sessionQuery') return query
    return undefined
  }
  registerConfigRoute(ctx, normalizeConfig({}))
  assert.equal(typeof route.handler, 'function')
  const missing = await invoke(route.handler, '/api/dsh-pstack/usage', 'GET')
  assert.equal(missing.status, 400)
  assert.equal(missing.body.ok, false)
  const ok = await invoke(route.handler, '/api/dsh-pstack/usage?session=root', 'GET')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.sessionCount, 3)
  assert.equal(ok.body.pstack, false)
  const method = await invoke(route.handler, '/api/dsh-pstack/usage?session=root', 'POST')
  assert.equal(method.status, 405)

  const always = {}
  const alwaysCtx = {
    effect: () => {},
    get: name => name === 'webServer' ? { register(spec) { always.handler = spec.handler } } : name === 'sessionQuery' ? query : undefined,
  }
  registerConfigRoute(alwaysCtx, normalizeConfig({ collaboration: 'always' }))
  const alwaysOk = await invoke(always.handler, '/api/dsh-pstack/usage?session=root', 'GET')
  assert.equal(alwaysOk.status, 200)
  assert.equal(alwaysOk.body.pstack, true)

  const noQuery = {}
  const noQueryCtx = { effect: () => {}, get: name => name === 'webServer' ? { register(spec) { noQuery.handler = spec.handler } } : undefined }
  registerConfigRoute(noQueryCtx, normalizeConfig({}))
  const unavailable = await invoke(noQuery.handler, '/api/dsh-pstack/usage?session=root')
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.body.ok, false)
  assert.ok(record('root'))
})
