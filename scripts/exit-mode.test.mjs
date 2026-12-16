import assert from 'node:assert/strict'
import test from 'node:test'
import { registerExitCommand, EXIT_INSTRUCTION, BILLION_CONTEXT_RULE } from '../lib/exit-mode.mjs'
import { apply } from '../index.js'

function fixture({ tokens = 16000, idle = Promise.resolve(), compact, threshold, missing = [], aliases = [] } = {}) {
  const messages = [{ role: 'system', content: [], source: { kind: 'system-prompt' } },
    { role: 'user', content: [], source: { kind: 'skill-invocation', name: 'pstack' } }]
  const calls = []
  let handler, teardown
  const session = {
    id: 'session-exit-test',
    deriveMessages: () => messages,
    append: (type, message) => { calls.push(type); messages.push(message) },
  }
  const agent = { session, whenIdle: () => idle }
  const services = {
    commands: { register: definition => { handler = definition.handler; return () => calls.push('unregister') } },
    tokenMeter: { estimateMessage: () => 100000, measure: () => ({ surfaceTokens: 100000 + tokens }) },
    compaction: { compactNow: async (...args) => {
      calls.push('compact')
      if (compact) return compact(...args)
      tokens = 500
      return { summarySeq: 42 }
    } },
    sessions: { flush: async () => calls.push('flush') },
  }
  for (const key of missing) delete services[key]
  const ctx = { get: key => services[key], effect: factory => { teardown = factory() } }
  const registered = registerExitCommand(ctx, { ...(threshold === undefined ? {} : { exitCompactMinTokens: threshold }), aliases })
  const invoke = (options = {}) => handler({ agent, commandId: 'exit-1', rawInput: '', signal: new AbortController().signal, ...options })
  return { calls, messages, agent, services, invoke, registered, teardown: () => teardown() }
}

test('long history compacts once in the original agent and reports the measured reduction', async () => {
  const f = fixture()
  const result = await f.invoke()
  assert.equal(result.kind, 'success')
  assert.match(result.text, /16000 → 500/)
  assert.equal(result.sourceEventSeq, 42)
  assert.equal(f.messages.at(-1).content[0].text, EXIT_INSTRUCTION)
  assert.deepEqual(f.calls, ['user/message', 'compact', 'flush'])
  await f.invoke()
  assert.equal(f.calls.filter(call => call === 'compact').length, 1)
  f.messages.push({ role: 'user', source: { kind: 'skill-invocation', name: 'pstack' } })
  f.services.tokenMeter.measure = () => ({ surfaceTokens: 140000 })
  await f.invoke()
  assert.equal(f.calls.filter(call => call === 'compact').length, 2)
})

test('a committed skill load and native exit update only their own session', async () => {
  const commands = new Map()
  const listeners = new Map()
  let route, provider
  const f = fixture({ tokens: 100 })
  const services = { ...f.services,
    commands: { register: definition => { commands.set(definition.name, definition); return () => {} } },
    webServer: { register: spec => { route = spec.handler; return () => {} } },
  }
  apply({ get: key => services[key], on: (name, callback) => listeners.set(name, callback),
    effect: () => {}, skills: { registerProvider: create => { provider = create() } } }, {})
  const query = async id => {
    let body
    await route({ url: `/api/dsh-pstack/mode?session=${encodeURIComponent(id)}` },
      { writeHead: status => assert.equal(status, 200), end: text => { body = JSON.parse(text) } })
    return body
  }
  assert.equal(commands.has('pstack'), false)
  const entries = await provider.list()
  await provider.get(entries.find(entry => entry.name === 'pstack'))
  assert.equal((await query('session-skill-test')).known, false)
  const session = { ...f.agent.session, id: 'session-skill-test' }
  session.append = (type, data) => {
    f.agent.session.append(type, data)
    listeners.get('session/event')(session, { type, data })
  }
  session.append('user/message', { role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' } })
  assert.equal((await query('session-skill-test')).mode, 'on')
  assert.equal((await query('session-unrelated')).known, false)
  const result = await commands.get('pstack-off').handler({ agent: { ...f.agent, session },
    rawInput: '', commandId: 'exit', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal((await query('session-skill-test')).mode, 'off')
  assert.equal((await query('session-unrelated')).known, false)
})

test('large system prompts do not force a short conversation to summarize', async () => {
  const f = fixture({ tokens: 100 })
  assert.match((await f.invoke()).text, /跳过压缩/)
  assert.deepEqual(f.calls, ['user/message', 'flush'])
})

test('billion-context tools take precedence over native compaction without starting a model turn', async () => {
  for (const tokens of [100, 16000]) {
    const f = fixture({ tokens })
    f.services.tools = { get: name => ['acp_status', 'compress'].includes(name) ? {} : undefined }
    f.services.tokenMeter.measure = () => { throw new Error('native meter must not be used for proxy history') }
    f.agent.followup = () => assert.fail('exit must not start an extra model turn')
    const result = await f.invoke()
    assert.equal(result.kind, 'success')
    assert.match(result.text, /billion-context/)
    assert.match(result.text, /下一条请求前/)
    assert.match(result.text, /尚未执行压缩/)
    assert.equal(result.sourceEventSeq, undefined)
    assert.ok(f.messages.at(-1).content[0].text.includes(BILLION_CONTEXT_RULE))
    assert.deepEqual(f.calls, ['user/message', 'flush'])
    await f.invoke()
    assert.equal(f.calls.filter(call => call === 'user/message').length, 1)
  }
})

test('billion-context gate prevents native fallback when its tools are not ready', async () => {
  const f = fixture({ missing: ['tokenMeter', 'compaction'] })
  f.services.biliBasicCompactionPolicy = { owner: 'billion-context' }
  const result = await f.invoke()
  assert.equal(result.kind, 'success')
  assert.match(result.text, /billion-context/)
  assert.match(f.messages.at(-1).content[0].text, /tools are unavailable or fail/)
  assert.deepEqual(f.calls, ['user/message', 'flush'])
})

test('agent-scoped ACP tools are detected and an automatic or legacy exit receives the rule once', async () => {
  const f = fixture()
  f.messages.push({ role: 'user', source: { kind: 'skill-invocation', name: 'pstack-off' },
    content: [{ type: 'text', text: 'Automatic per-task exit; no compression.' }] })
  f.agent.ctx = { get: key => key === 'tools' ? { get: (name, agent) => {
    assert.equal(agent, f.agent)
    return ['acp_status', 'compress'].includes(name) ? {} : undefined
  } } : undefined }
  const result = await f.invoke()
  assert.match(result.text, /billion-context/)
  assert.ok(f.messages.at(-1).content[0].text.includes(BILLION_CONTEXT_RULE))
  await f.invoke()
  assert.deepEqual(f.calls, ['user/message', 'flush', 'flush'])
})

test('an unrelated compress tool does not disable native compaction', async () => {
  const f = fixture()
  f.services.tools = { get: name => name === 'compress' ? {} : undefined }
  f.services.biliBasicCompactionPolicy = { owner: 'another-plugin' }
  assert.match((await f.invoke()).text, /16000 → 500/)
  assert.deepEqual(f.calls, ['user/message', 'compact', 'flush'])
})

test('busy turns finish before exit is appended; duplicate invocations share the operation', async () => {
  let settle
  const idle = new Promise(resolve => { settle = resolve })
  const f = fixture({ idle })
  const first = f.invoke()
  assert.equal(first, f.invoke())
  await Promise.resolve()
  assert.deepEqual(f.calls, [])
  settle()
  await first
  assert.deepEqual(f.calls, ['user/message', 'compact', 'flush'])
})

test('cancellation while waiting changes no history and unregisters cleanly', async () => {
  const controller = new AbortController()
  const f = fixture({ idle: new Promise(() => {}) })
  const operation = f.invoke({ signal: controller.signal })
  controller.abort()
  assert.equal((await operation).kind, 'error')
  assert.deepEqual(f.calls, [])
  await f.teardown()
  assert.deepEqual(f.calls, ['unregister'])
})

test('unloading cancels queued exit without mutating a running conversation', async () => {
  const f = fixture({ idle: new Promise(() => {}) })
  const operation = f.invoke()
  await f.teardown()
  assert.equal((await operation).kind, 'error')
  assert.deepEqual(f.calls, ['unregister'])
})

test('failed compaction still saves the exit instruction and reports failure honestly', async () => {
  const f = fixture({ compact: () => { throw new Error('summary failed') } })
  const result = await f.invoke()
  assert.match(result.text, /压缩未完成：summary failed/)
  assert.equal(result.sourceEventSeq, undefined)
  assert.equal(f.messages.at(-1).source.name, 'pstack-off')
  assert.equal(f.calls.at(-1), 'flush')
})

test('no useful native range is a no-op, not a successful compression claim', async () => {
  const f = fixture({ compact: () => null })
  const result = await f.invoke()
  assert.match(result.text, /没有可安全压缩/)
  assert.equal(result.sourceEventSeq, undefined)
})

test('missing compactor, failed metering and unavailable persistence have distinct outcomes', async () => {
  const absent = fixture({ missing: ['compaction'] })
  assert.match((await absent.invoke()).text, /未压缩历史/)
  assert.equal(absent.calls.at(-1), 'flush')
  const broken = fixture()
  broken.services.tokenMeter.measure = () => { throw new Error('meter failed') }
  assert.match((await broken.invoke()).text, /meter failed/)
  assert.equal(broken.messages.at(-1).source.name, 'pstack-off')
  assert.equal(broken.calls.at(-1), 'flush')
  const unsaved = fixture()
  unsaved.services.sessions.flush = async () => { throw new Error('disk full') }
  const result = await unsaved.invoke()
  assert.equal(result.kind, 'error')
  assert.match(result.text, /disk full/)
})

test('arguments are rejected before mutating history; unsupported hosts retain the skill fallback', async () => {
  const f = fixture()
  assert.equal((await f.invoke({ rawInput: ' do work' })).kind, 'error')
  assert.deepEqual(f.calls, [])
  assert.equal(fixture({ missing: ['commands'] }).registered, false)
})

test('the provider exposes one exit entry, using the native command or the fallback skill', async () => {
  for (const native of [true, false]) {
    let provider
    const commands = []
    const ctx = {
      get: key => key === 'commands' && native
        ? { register: definition => { commands.push(definition); return () => {} } } : undefined,
      effect: () => {},
      skills: { registerProvider: create => { provider = create() } },
    }
    apply(ctx, {})
    const entries = await provider.list()
    const visible = entries.filter(entry => entry.invocation.userInvocable).map(entry => entry.name)
    assert.deepEqual(visible, native ? ['pstack', 'pill'] : ['pstack', 'pill', 'pstack-off'])
    assert.equal(commands.length, native ? 1 : 0)
    if (native) assert.deepEqual(commands.map(entry => entry.name), ['pstack-off'])
    const exit = await provider.get(entries.find(entry => entry.name === 'pstack-off'))
    assert.ok(exit.content.includes('native compaction'))
    assert.ok(!exit.content.includes('Create a fresh'))
  }
})

test('an alias re-enters after exit and permits the next native exit', async () => {
  const f = fixture({ tokens: 100, aliases: ['work-mode'] })
  await f.invoke()
  f.messages.push({ role: 'user', source: { kind: 'skill-invocation', name: 'work-mode' } })
  const result = await f.invoke()
  assert.equal(result.kind, 'success')
  assert.equal(f.messages.at(-1).source.name, 'pstack-off')
  assert.equal(f.calls.filter(call => call === 'user/message').length, 2)
})
