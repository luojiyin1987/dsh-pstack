import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
test('native DSH compactor replaces history and retains the exit instruction', {skip: !process.env.DSH_HOST_MODULE_ROOT}, async t => {
  const root = process.env.DSH_HOST_MODULE_ROOT.replace(/\/?$/, '/')
  const host = name => import(pathToFileURL(root + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const { Session } = await host('dsh-session')
  if (!Session?.create) { t.skip('Requires the legacy 0.2 compactor Session.create API'); return }
  const { createUserMessage, createSystemMessage } = await host('dsh-llm')
  const { TokenMeter } = await host('dsh-token-meter')
  const { BasicCompactionEngine } = await host('dsh-compaction-basic')
  const { registerExitCommand } = await import('../lib/exit-mode.mjs')
  const ctx = new Context()
  const meter = new TokenMeter(ctx)
  const session = Session.create('pstack-native-exit-probe')
  session.append('system/message', {message:createSystemMessage('Follow user instructions and preserve pending work.')}, {surfaceOp:'append'})
  for(let i=0;i<4;i++) session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Task history. '.repeat(3000)}]}), {surfaceOp:'append'})
  session.append('user/message',createUserMessage({source:{kind:'skill-invocation',name:'pstack',form:'instructions'},content:[{type:'text',text:'pstack mode on; pending: fix export, preserve user files.'}]}), {surfaceOp:'append'})
  const before = meter.measure(session).surfaceTokens
  const beforeCount = session.deriveMessages().length
  let flushes=0, summaries=0, command
  const services = { tokenMeter:meter,sessions:{flush:async()=>{flushes++}}, commands:{register:def=>{command=def;return ()=>{}}} }
  const engine = Object.create(BasicCompactionEngine.prototype)
  Object.defineProperty(engine,'ctx',{value:{...services,waterfall:()=>false}})
  engine.summarize=async input=>{
   summaries++
   assert.ok(input.messages.length>0)
   return {summary:[{type:'text',text:'Pending: fix export. Preserve user files. Earlier exploratory output is omitted.'}],provider:'offline-fixture',model:'deterministic-summary'}
  }
  services.compaction=engine
  const agent={session,options:{},whenIdle:async()=>{},runMaintenance:operation=>operation(new AbortController().signal)}
  registerExitCommand({get:key=>services[key],effect:()=>{}},{exitCompactMinTokens:8000})
  const result=await command.handler({agent,rawInput:'',commandId:'native-off-1',signal:new AbortController().signal})

  assert.equal(result.kind,'success')
  const after=meter.measure(session).surfaceTokens
  const messages=session.deriveMessages()
  assert.ok(after<before)
  assert.ok(messages.length<beforeCount)
  assert.equal(messages.at(-1).source.name,'pstack-off')
  assert.equal(summaries,1)
  assert.ok(flushes>=1)
  console.log(JSON.stringify({beforeTokens:before,afterTokens:after,beforeMessages:beforeCount,afterMessages:messages.length,nativeReplacementGeneration:session.surface.replaceGeneration,exitInstructionRetained:true,summaryCalls:summaries},null,2))


})

test('native SessionStore events track skill entry and isolate unrelated sessions', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const root = process.env.DSH_HOST_MODULE_ROOT.replace(/\/?$/, '/')
  const host = name => import(pathToFileURL(root + name + '/lib/index.js').href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session')
  if (!SessionStore) { t.skip('Requires the legacy 0.2 SessionStore API; current host lifecycle coverage is in task-scope.test.mjs'); return }
  const { createUserMessage } = await host('dsh-llm')
  const { createModeState, registerModeTracking } = await import('../lib/mode-state.mjs')
  const ctx = new Context()
  const sessions = new SessionStore(ctx)
  const state = createModeState()
  registerModeTracking(ctx, { aliases: ['work-mode'] }, state)
  const first = sessions.create('session-native-skill')
  const second = sessions.create('session-native-other')
  const append = name => first.append('user/message', createUserMessage({
    source: { kind: 'skill-invocation', name, form: 'instructions' },
    content: [{ type: 'text', text: 'Skill instructions' }],
  }), { surfaceOp: 'append' })
  assert.equal(state.query(first.id).known, false)
  append('pstack')
  assert.equal(state.query(first.id).mode, 'on')
  assert.equal(state.query(second.id).known, false)
  append('pstack-off')
  assert.equal(state.query(first.id).mode, 'off')
  append('work-mode')
  assert.equal(state.query(first.id).mode, 'on')
  assert.equal(state.query(second.id).known, false)
})
