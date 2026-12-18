import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { historyPlan, recallHistory, registerHistory } from '../lib/history.mjs'

const large = '输出👏 data '.repeat(18000)
function fixture() {
  const events = []
  const add = (type, data, surfaceOp) => events.push({ seq: events.length, type, data, surfaceOp })
  const user = (kind, text) => add('user/message', { id: 'u' + events.length, role: 'user', source: { kind }, content: [{ type: 'text', text }] }, 'append')
  const answer = (turn, step, content) => add('assistant/message', { turn, step, stream: [],
    message: { id: 'a' + events.length, role: 'assistant', source: { provider: 'demo', model: 'demo' }, content } }, 'append')
  const call = id => ({ type: 'tool-call', id, name: 'read', arguments: '{"path":"source"}' })
  const result = (callId, text) => add('tool/result', { turn: 1, step: 1,
    message: { id: 'r' + events.length, role: 'tool', source: { kind: 'tool-result', callId }, content: [{ type: 'text', text }] } }, 'append')
  add('turn/start', { turn: 1 })
  user('user', 'Keep all constraints')
  user('pstack-audit', 'preflight')
  answer(1, 1, [{ type: 'reasoning', text: 'excluded' }, call('a'), call('b')])
  result('b', large)
  result('a', 'other')
  answer(1, 2, [{ type: 'text', text: 'Original conclusion' }])
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  add('turn/start', { turn: 2 })
  user('user', 'new instruction')
  answer(2, 3, [{ type: 'text', text: 'Latest answer' }])
  add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  add('turn/start', { turn: 3 })
  return events
}
const plan = events => historyPlan(events, events.filter(e => e.surfaceOp).map(e => e.seq), 3, m => JSON.stringify(m.content).length / 4)

test('archive preserves turn boundaries and refuses failures, prose, mixed media and malformed pairs', () => {
  const inputs = plan(fixture())
  assert.equal(inputs.length, 2)
  assert.deepEqual(inputs[0][1].shadowedSeqs, [3, 4, 5])
  assert.deepEqual(inputs[1][2].sourceEventSeqs, [3, 4, 5])
  for (const change of [
    e => e[2].data.source.kind = 'user', e => e[4].data.message.isError = true,
    e => e[5].data.message.source.callId = 'b', e => e[7].data.reason.kind = 'aborted',
    e => e[3].data.message.content.push({ type: 'text', text: 'never remove' }),
    e => e[4].data.message.content.push({ type: 'image' }), e => e[4].surfaceOp = { op: 'replace' },
    e => e[3].data.message.content[2].name = 'write', e => e[4].data.message.content[0].text = 'tiny',
    e => e[4].data.step++, e => e[6].data.interrupted = true, e => e[12].data.turn = 2,
    e => e.push({ type: 'compaction/start' }), e => e[3].data.message.content.pop(),
  ]) {
    const events = fixture()
    change(events)
    assert.deepEqual(plan(events), [], String(change))
  }
})

test('recovery is paged, restricted to visible own markers and excludes reasoning and raw metadata', async () => {
  const events = fixture()
  const [, data, intent] = plan(events)[1]
  events.push({ type: 'user/message', seq: events.length, data, ...intent })
  const session = { readEvents: async () => events, deriveEventMessage: e => e.data.message, surface: { nodes: [events.length - 1] }, isOwnSeq: () => true }
  let offset = 0, text = ''
  do {
    const page = await recallHistory(session, { id: 3, offset })
    assert.ok(page.text.length <= 8192 && !/[\uD800-\uDBFF]$/.test(page.text))
    text += page.text
    offset = page.nextOffset
  } while (offset !== null)
  assert.doesNotMatch(text, /excluded|Keep all constraints/)
  assert.deepEqual(text.split('\n').map(s => JSON.parse(s).output), [[large], ['other']])
  for (const id of [1, 4, -1, NaN]) await assert.rejects(recallHistory(session, { id }))
  const hit = await recallHistory(session, { id: 3, find: 'other' })
  assert.deepEqual(JSON.parse(hit.text).output, ['other'])
  assert.equal((await recallHistory(session, { id: 3, find: 'excluded' })).matched, false)
  const projected = { ...session, deriveEventMessage: () => null }
  await assert.rejects(recallHistory(projected, { id: 3 }))
  session.isOwnSeq = () => false
  await assert.rejects(recallHistory(session, { id: 3 }))
  session.surface.nodes = []
  await assert.rejects(recallHistory(session, { id: 3 }))
})

test('installed DSH atomically replaces old exchanges, replays, meters and recovers them', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async () => {
  const host = name => import(pathToFileURL(process.env.DSH_HOST_MODULE_ROOT + '/' + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session-store')
  const { ArraySessionData, SessionDataService } = await host('dsh-session-data')
  const { buildSessionHeader } = await host('dsh-session')
  const { TokenMeter } = await host('dsh-token-meter')
  const { ToolsService } = await host('dsh-tools')
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  const ctx = new Context(), data = new SessionDataService(ctx), sessions = new SessionStore(ctx)
  await Promise.resolve()
  ctx.provide('systemPrompt', { tools: () => () => {} })
  const registry = new ToolsService(ctx)
  registry.setRoot(new NativeToolRegistry())
  const meter = new TokenMeter(ctx)
  const prepare = (id, events = []) => sessions.prepare(new ArraySessionData({ header: buildSessionHeader(id), events, inheritedEventCount: 0 }, data),
    { mode: events.length ? 'restore' : 'create' })
  const session = prepare('history')
  sessions.enter(session)
  sessions.announce(session)
  for (const e of fixture()) {
    const { turn, step } = e.data
    if (e.type === 'assistant/message') session.append('step/start', { turn, step })
    session.append(e.type, e.data, e.surfaceOp && { surfaceOp: e.surfaceOp })
    if ([5, 6, 10].includes(e.seq)) session.append('step/end', { turn, step })
  }
  const agent = { session, id: session.id, ctx }
  const run = registerHistory(ctx, () => true)
  const payload = { agent, signal: new AbortController().signal, turn: 3 }
  const before = meter.measure(session).surfaceTokens
  await run({ ...payload, turn: 2 })
  assert.equal(session.seq, 19)
  await run({ ...payload, signal: AbortSignal.abort() })
  await run({ ...payload, agent: { ...agent, ctx: { get: key => key === 'biliBasicCompactionPolicy' ? { owner: 'billion-context' } : undefined } } })
  assert.equal(session.seq, 19)
  await run(payload)
  assert.equal(session.seq, 21)
  const after = meter.measure(session).surfaceTokens
  assert.ok(after * 100 < before, [before, after].join(' -> '))
  await run(payload)
  assert.equal(session.seq, 21)
  const messages = session.deriveMessages()
  assert.deepEqual(messages.map(m => m.content[0].text).filter(s => !s.includes('pstack_recall')),
    ['Keep all constraints', 'preflight', 'Original conclusion', 'new instruction', 'Latest answer'])
  const replay = prepare('replay', structuredClone(await session.readEvents()))
  assert.deepEqual(replay.deriveMessages(), messages)
  assert.equal(meter.measure(replay).surfaceTokens, after)
  const batch = await registry.execute({ agent, signal: payload.signal, calls: [
    { type: 'tool-call', id: 'recall', name: 'pstack_recall', arguments: '{"id":4}' },
  ] })
  assert.equal(batch.results[0].result.isError, false)
  assert.match(batch.results[0].result.value.text, /输出/)
})
