import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

test('native tool guard blocks a mismatched coordinator before its file tool runs', { skip: !process.env.DSH_HOST_MODULE_ROOT }, async t => {
  const host = name => import(pathToFileURL(`${process.env.DSH_HOST_MODULE_ROOT}/${name}/lib/index.js`).href)
  const { Context } = await host('cordis')
  const { SessionStore } = await host('dsh-session-store')
  const { SessionDataService, ArraySessionData } = await host('dsh-session-data')
  const { buildSessionHeader } = await host('dsh-session')
  const { ToolsService } = await host('dsh-tools')
  const { NativeToolRegistry } = await host('dsh-tool-registry-native')
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-coding-guard-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const ctx = new Context(), data = new SessionDataService(ctx), sessions = new SessionStore(ctx)
  await Promise.resolve()
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0, context: () => () => {} })
  const tools = new ToolsService(ctx); tools.setRoot(new NativeToolRegistry())
  const session = sessions.prepare(new ArraySessionData({ header: { ...buildSessionHeader('coding-guard'), cwd }, events: [], inheritedEventCount: 0 }, data), { mode: 'create' })
  sessions.enter(session); sessions.announce(session)
  session.append('user/message', { id: 'entry', role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' }, content: [] }, { surfaceOp: 'append' })
  registerSessionRuntime(ctx, normalizeConfig({ models: { 'feature-refactoring': 'openai/coder' } }))
  let writes = 0
  tools.register({ name: 'write', description: 'Offline scoped file tool',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) { writes++; await writeFile(args.file_path, 'implementation'); return 'written' } })
  const path = join(cwd, 'code.mjs'), agent = { id: session.id, sessionId: session.id, ctx, session, options: { provider: 'deepseek', model: 'coordinator' } }
  const write = async id => (await tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id, name: 'write', arguments: JSON.stringify({ file_path: path }) }] })).results[0].result
  const blocked = await write('mismatched')
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error.info.code, 'PSTACK_CODING_ROUTE_REQUIRED')
  assert.equal(writes, 0)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  agent.options = { provider: 'openai', model: 'coder' }
  assert.equal((await write('matching')).isError, false)
  assert.equal(writes, 1)
  assert.equal(await readFile(path, 'utf8'), 'implementation')
})
