// Offline prompt fixtures. No model calls. Use --samples to pipe the actual
// generated text to a local tokenizer of choice. Counts exclude host framing.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.js'
import { normalizeConfig } from '../lib/settings.mjs'
import { registerSessionRuntime } from '../lib/session-runtime.mjs'
import { registerWorkspaceTasks } from '../lib/workspace-tasks.mjs'
import { registerDelegation } from '../lib/delegation.mjs'
import { registerCollaboration } from '../lib/collaboration.mjs'
import { registerPillTool } from '../lib/pill-tool.mjs'
import { createReviewDiagnostics } from '../lib/review-diagnostics.mjs'
import { REVIEW_POLICY } from '../lib/verification.mjs'

const cwd = await mkdtemp(join(tmpdir(), 'pstack-measure-'))
const samples = {}
const routes = ['demo/code', 'demo/review', 'other/fast']
const configured = {
  verificationCli: 'codex',
  models: { 'feature-refactoring': routes[0], 'bug-fix': routes[0], 'perf-issue': routes[0], hillclimb: routes[2], 'judgment-and-prose': routes[1] },
  pools: { strong: routes.join(','), medium: routes.slice(1).join(','), weak: routes[2] },
}
async function measure(config, profile) {
  const hooks = new Map(), definitions = new Map()
  const settings = normalizeConfig({ ...config, runLedger: false })
  const signal = new AbortController().signal
  const session = id => ({ id, header: { cwd }, snapshotEvents: () => [], append() {},
    deriveMessages: () => [{ source: { kind: 'skill-invocation', name: 'pstack' } }] })
  const root = session('root'), worker = session('worker')
  const agent = { session: root, options: { provider: 'demo', model: 'code' } }
  let provider
  const services = {
    llm: { resolveModelInfo: () => ({ reasoning: { efforts: [{ id: 'high' }] } }), resolveCallConfig() {} },
    subagentModelSelection: { allowedRoutes: () => routes.map(route => { const [provider, model] = route.split('/'); return { provider, model } }) },
    tools: { register: (definition, options) => definitions.set(definition.name, { definition, options }),
      execute() {}, get: () => ({ parameters: { properties: { provider: {}, model: {}, reasoning_effort: {} } } }) },
    sessions: { get: id => id === 'root' ? root : worker, list: () => [] },
  }
  const ctx = { get: key => services[key], on: (name, fn) => hooks.set(name, fn), effect() {} }
  apply({ ...ctx, get: key => key === 'llm' || key === 'tools' || key === 'sessions' ? services[key] : undefined,
    skills: { registerProvider: factory => { provider = factory() } } }, config)
  const entry = (await provider.list()).find(item => item.name === 'pstack')
  samples[profile + 'Entry'] = (await provider.get(entry)).content
  hooks.clear()
  definitions.clear()
  const runtime = registerSessionRuntime(ctx, settings)
  const preStep = hooks.get('agent/pre-step')
  const decision = await preStep({ agent, signal }, async () => ({ kind: 'enter', messages: root.deriveMessages() }))
  samples[profile + 'Preflight'] = decision.messages.at(-1).content[0].text.replaceAll(cwd, '/workspace')
  const invocation = { source: { kind: 'skill-invocation', form: 'instructions', name: 'pstack' },
    content: [{ type: 'text', text: samples[profile + 'Entry'] }] }
  root.deriveMessages = () => [invocation, decision.messages.at(-1)]
  const repeat = message => preStep({ agent, signal }, async () => ({ kind: 'enter', messages: [message] }))
  const followup = await repeat({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] })
  samples[profile + 'FollowupNotice'] = followup.messages.at(-1).content[0].text.replaceAll(cwd, '/workspace')
  const reentry = await repeat(invocation)
  samples[profile + 'Reentry'] = reentry.messages[0].content[0].text
  registerDelegation(ctx, runtime)
  registerCollaboration(ctx, { ...settings, runtime })
  registerPillTool(ctx)
  const catalog = () => JSON.stringify([...definitions.values()].filter(({ options }) => options.when({ agent }))
    .map(({ definition: { name, description, parameters } }) => ({ name, description, parameters })))
  samples[profile + 'Tools'] = catalog()
  if (profile !== 'configured') return
  const verify = definitions.get('pstack_verify').definition
  for (const n of [20, 5000]) {
    const events = createReviewDiagnostics(600000)
    for (let i = 0; i < n; i++) events.output('stdout', '{"type":"item.completed","item":{"type":"reasoning"}}\n')
    const diagnostics = events.finish({ exitCode: 0 })
    // Normalize clock fields to keep the same synthetic payload across runs.
    diagnostics.recentEvents.forEach((event, i) => { event.atMs = i })
    diagnostics.lastActivityMs = diagnostics.durationMs = n - 1
    Object.assign(diagnostics.timings, { firstStdoutLineAt: 0, firstEventAt: 0, lastEventAt: n - 1,
      exitAt: n - 1, durationMs: n - 1 })
    const receipt = { id: 'abc', reviewer: 'cli:codex', verdict: 'PASS', summary: 'Regression checks passed.', findings: [],
      diagnostics, evidence: '.pstack/verification/abc.json', fingerprint: 'a'.repeat(64), cacheKey: 'b'.repeat(64), reused: false }
    samples['receipt' + n] = verify.output.render({}, receipt)[0].text
  }
  services.sessionController = {
    create: () => ({ sessionId: worker.id }), resolveAgent: () => ({ agent: { session: worker } }),
    state: ({ sessionId }) => ({ running: sessionId === worker.id, queue: [], pendingInput: [] }), cancel() {}, wait() {},
    prompt: request => { samples.workerKickoff = request.content[0].text; return { accepted: true } },
  }
  const tasks = registerWorkspaceTasks(ctx, settings, runtime)
  await tasks.setEnabled('root', true)
  samples.taskModeTools = catalog()
  let task = await tasks.full.dispatch(agent, { title: 'Update', prompt: 'Update src/main.js and test it.' }, 'measure')
  const deadline = Date.now() + 3000
  while (task.status === 'starting' && Date.now() < deadline) {
    await delay(10)
    task = await tasks.get(agent, task.id)
  }
  if (task.status !== 'running' || !samples.workerKickoff) throw new Error(task.error || 'Worker did not start')
}
try {
  await measure({}, 'default')
  await measure(configured, 'configured')
  samples.workerRules = await readFile(new URL('../assets/worker.md', import.meta.url), 'utf8')
  samples.workflow = await readFile(new URL('../assets/SKILL.md', import.meta.url), 'utf8')
  samples.reviewerPolicy = REVIEW_POLICY
  const bytes = Object.fromEntries(Object.entries(samples).map(([key, value]) => [key, Buffer.byteLength(value)]))
  console.log(JSON.stringify(process.argv.includes('--samples') ? samples : { bytes }, null, 2))
} finally { await rm(cwd, { recursive: true, force: true }) }
