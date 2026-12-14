/** Mounted only by acceptance.mjs in its disposable DSH_HOME. Never a product bundle row. */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { syncHostAuthorization } from '../lib/host-authorization.mjs'
import { normalizeConfig } from '../lib/settings.mjs'
import { sessionAuthorization } from '../lib/model-catalog.mjs'

export const name = 'pstack-acceptance-probe'
export const inject = ['agents', 'agentPresets', 'tools', 'webServer', 'settings', 'subagentModelSelection']

export function apply(ctx) {
  const home = process.env.PSTACK_ACCEPTANCE_HOME
  if (!home || home !== process.env.DSH_HOME) throw new Error('Acceptance probe requires its isolated DSH_HOME')
  const authOff = ctx.webServer.register({ kind: 'exact', path: '/api/pstack-acceptance/authorization', auth: 'required',
    async handler(req, res) {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      const ns = 'subagent-model-selection-settings'
      const read = () => ctx.settings.describe().find(row => row.ns === ns)
      const original = read()
      try {
        await ctx.settings.mutate(ns, [
          { op: 'set', path: ['enabled'], value: false },
          { op: 'set', path: ['allowedModels'], value: [{ provider: 'preserved', model: 'existing' }] },
          { op: 'set', path: ['defaultModel'], value: { provider: 'preserved', model: 'default' } },
        ], original.revision)
        const versionBefore = read().revision
        const scoped = { get: key => key === 'llm' ? { resolveModelInfo: async () => ({}) } : ctx.get(key) }
        const settings = normalizeConfig({ models: { 'feature-refactoring': 'openai/acceptance-coder' }, pools: { strong: 'vendor/acceptance-review@high,cli:codex' } })
        const result = await syncHostAuthorization(scoped, settings)
        const current = read()
        const effective = sessionAuthorization({ session: {}, options: { provider: 'parent', model: 'base' } }, undefined, scoped)
        const stable = JSON.stringify(current.value)
        await syncHostAuthorization(scoped, { ...settings, autoAuthorizeModels: false })
        const optOutUntouched = JSON.stringify(read().value) === stable
        await syncHostAuthorization(scoped, settings)
        const value = { result, enabled: current.value.enabled, allowedModels: current.value.allowedModels,
          defaultModel: current.value.defaultModel, effective, optOutUntouched,
          persistedRevisionChanged: current.revision > versionBefore, repeatedWriteSkipped: read().revision === current.revision }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value))
      } catch (error) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })) }
      finally {
        const current = read()
        await ctx.settings.mutate(ns, [
          { op: 'set', path: ['enabled'], value: original.value.enabled },
          { op: 'set', path: ['allowedModels'], value: original.value.allowedModels },
          original.value.defaultModel ? { op: 'set', path: ['defaultModel'], value: original.value.defaultModel } : { op: 'unset', path: ['defaultModel'] },
        ], current.revision)
      }
    } })
  const off = ctx.webServer.register({ kind: 'exact', path: '/api/pstack-acceptance/research', auth: 'required',
    async handler(req, res) {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      const cwd = join(home, 'research-workspace')
      await mkdir(cwd, { recursive: true })
      await writeFile(join(cwd, 'readable.txt'), 'research-read-ok\n')
      const quote = value => `'${value.replaceAll("'", "'\\''")}'`
      const commands = [
        ['write', { path: join(cwd, 'fs-write'), content: 'blocked' }],
        ['edit', { path: join(cwd, 'readable.txt'), old_string: 'research-read-ok', new_string: 'modified' }],
        ['bash', { description: 'Read a research fixture', command: `cat ${quote(join(cwd, 'readable.txt'))}`, workdir: cwd, timeoutMs: 3000 }],
        ['bash', { description: 'Probe research sandbox write refusal', command: `printf blocked > ${quote(join(cwd, 'shell-write'))}`, workdir: cwd, timeoutMs: 3000 }],
        ['bash', { description: 'Probe blocked research escalation', command: 'true', sandbox_permissions: 'workspace-write', justification: 'Acceptance-only escalation probe', timeoutMs: 3000 }],
        ['pstack_delegate', { description: 'Probe blocked nested delegation', prompt: 'Do not run; the read-only guard must reject this call.' }],
      ]
      let owned
      try {
        owned = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd, agentPreset: 'pstack-readonly' },
          setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'pstack-readonly') } })
        const agent = owned.agent, results = []
        for (const [name, args] of commands) {
          const batch = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(8000),
            calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }] })
          results.push(batch.results[0].result)
        }
        const exists = async path => { try { await access(join(cwd, path)); return true } catch { return false } }
        const result = { tools: ctx.tools.getAll(agent).map(tool => tool.name),
          modes: agent.session.snapshotEvents().filter(event => event.type === 'sandbox/mode').map(event => event.data.mode),
          fsDenied: results[0].isError && results[1].isError,
          readSucceeded: results[2].value?.exitCode === 0 && results[2].value?.stdout?.text?.includes('research-read-ok'),
          shellDenied: results[3].value?.sandbox?.mode === 'read-only' && results[3].value?.sandbox?.denied === true,
          enforcement: results[3].value?.sandbox?.enforcement ?? null,
          escalationDenied: results[4].error?.info?.code === 'PSTACK_READONLY',
          delegationDenied: results[5].error?.info?.code === 'PSTACK_READONLY',
          fsWriteExists: await exists('fs-write'), shellWriteExists: await exists('shell-write') }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message }))
      } finally { await owned?.dispose() }
    } })
  ctx.effect(() => () => { authOff(); off() })
}
