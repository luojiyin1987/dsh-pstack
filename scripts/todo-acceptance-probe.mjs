/** Offline-only native todo fixture, mounted by the isolated acceptance runner. */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { intake, requestDecision } from '../lib/workspace-goals.mjs'
import { readTodos } from '../lib/todo-lifecycle.mjs'

export const name = 'pstack-todo-acceptance-probe'
export const inject = ['agents', 'agentPresets', 'tools', 'webServer']
export function apply(ctx) {
  const home = process.env.PSTACK_ACCEPTANCE_HOME
  if (!home || home !== process.env.DSH_HOME) throw new Error('Todo probe requires isolated DSH_HOME')
  let owned
  const dispose = ctx.webServer.register({ kind: 'exact', path: '/api/pstack-acceptance/todo', auth: 'required',
    async handler(req, res) {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      try {
        let body = ''; for await (const chunk of req) body += chunk
        const { action } = JSON.parse(body)
        const restore = action === 'restore-full'
        if (action === 'create' || restore) {
          await owned?.dispose()
          const cwd = join(home, 'todo-workspace')
          await mkdir(cwd, { recursive: true })
          const sessionId = randomUUID()
          if (restore) {
            // Restore a real pending approval. Pause the worker so answering cannot trigger inference.
            const tree = { data: { version: 1, coordinatorSessionId: sessionId, enabled: true, nextId: 1, tasks: [] } }
            const { data, goal, tasks: [worker] } = intake(tree, {
              title: '订单与库存联调', prompt: '核对订单与库存接口', criteria: ['库存变更符合订单数量'],
            }, '验证订单与库存联调', randomUUID(), randomUUID())
            requestDecision(goal, worker, { action: 'upgrade', question: '需要独立评审库存接口' })
            Object.assign(worker, { status: 'parked', phase: 'approval', paused: true })
            delete worker.park
            goal.status = 'approval'
            const dir = join(cwd, '.pstack/workspace-tasks')
            await mkdir(dir, { recursive: true })
            await writeFile(join(dir, sessionId + '.json'), JSON.stringify(data))
          }
          owned = await ctx.agents.create({ sessionId, meta: { cwd },
            setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx) } })
          const session = owned.agent.session
          session.append('turn/start', { turn: 1 })
          session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'skill-invocation', name: 'pstack', form: 'instructions' },
            content: [{ type: 'text', text: 'PSTACK todo lifecycle acceptance — offline, no inference.' }] }, { surfaceOp: 'append' })
          session.append('session/title', { title: restore ? 'PSTACK Full acceptance' : 'PSTACK todo lifecycle acceptance', messageSeqs: [], source: { kind: 'user' } })
        }
        if (!owned) throw new Error('Create the fixture first')
        const agent = owned.agent
        if (action === 'create' || action === 'complete') {
          const todos = action === 'create' ? Array.from({ length: 8 }, (_, i) => ({ content: `Acceptance step ${i + 1}`, status: i ? 'pending' : 'in_progress' }))
            : readTodos(agent.session).map(item => ({ ...item, status: 'completed' }))
          const batch = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(5000),
            calls: [{ type: 'tool-call', id: randomUUID(), name: 'todo_write', arguments: JSON.stringify({ todos }) }] })
          if (batch.results[0].result.isError) throw new Error(JSON.stringify(batch.results[0].result))
        } else if (action === 'end' || restore) {
          agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          await Promise.resolve()
        } else throw new Error('Unknown action')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: agent.session.id, todos: readTodos(agent.session) }))
      } catch (error) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })) }
    } })
  ctx.effect(() => async () => { dispose(); await owned?.dispose() })
}
