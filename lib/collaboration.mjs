import { registerPublicTool } from './tool-surface.mjs'
import { modeIsActive } from './mode-command.mjs'
import { randomUUID } from 'node:crypto'
import { readonlyDenial } from './research-policy.mjs'

export const COLLABORATION_TOOL = 'pstack_collaboration'
const EVENT = 'pstack/collaboration'
const LIMIT = 16000
const text = blocks => (blocks ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n').slice(-LIMIT)
const copy = value => JSON.parse(JSON.stringify(value))

/** Presentation state is scoped to real parent sessions; no model reasoning is retained. */
export function registerCollaboration(ctx, { aliases = [], collaboration = 'gated', runtime, humanConfirmation = false, discussionAgents } = {}) {
  const sessions = ctx.get('sessions')
  const tools = ctx.get('tools')
  const parents = new Map()
  const children = new Map()
  // Reservations are dispatch state, not presentation data. Count unpublished
  // startups too: multiple admitted calls can precede the first lifecycle event.
  const reservations = new WeakMap()
  const held = group => {
    if (!reservations.has(group)) reservations.set(group, new Map())
    return reservations.get(group)
  }
  const enabled = typeof tools?.register === 'function' && typeof sessions?.get === 'function' && typeof ctx.on === 'function'
  const modeActive = session => runtime?.isActive ? runtime.isActive(session) : modeIsActive(session, { aliases, collaboration })
  const stateOf = session => {
    if (!parents.has(session.id)) parents.set(session.id, { session, groups: new Map(), active: null })
    return parents.get(session.id)
  }
  const active = session => {
    const state = stateOf(session)
    return state.groups.get(state.active)
  }
  const discussionOf = session => {
    const group = parents.get(session?.id)?.groups.get(parents.get(session?.id)?.active)
    if (group) return { parent: session, group }
    const link = children.get(session?.id)
    return link && parents.get(link.parent.id)?.active === link.group.id ? link : null
  }
  const reservationKey = exec => exec.token ?? exec
  const admit = exec => {
    // A prohibited action must not claim a seat or be masked by a full stage.
    const policy = readonlyDenial(exec)
    if (policy) return policy
    if (!/^(?:subagent(?:_fork)?|pstack_delegate)$/.test(exec.name)) return
    const discussion = discussionOf(exec.agent?.session)
    if (!discussion?.group.targetCount) {
      if (exec.agent?.session && runtime?.assignment?.(exec.agent.session)?.goalId) return {
        reason: 'Managed Standard workers must start a pstack_collaboration stage before delegation.',
        info: { code: 'PSTACK_PARTICIPANT_LIMIT' },
      }
      return
    }
    const { group } = discussion, slots = held(group), key = reservationKey(exec)
    if (slots.has(key)) return
    if (group.agents.length + slots.size >= group.targetCount) return {
      reason: `pstack: 本阶段最多 ${group.targetCount} 个 Agent（包括正在启动的名额），设置上限为 ${group.participantLimit ?? group.targetCount}；不能再启动新的角色。请先汇总本阶段，再单独开启下一阶段。`,
      info: { name: 'PstackParticipantLimitError', code: 'PSTACK_PARTICIPANT_LIMIT' },
    }
    slots.set(key, { caller: exec.agent.session.id, name: exec.arguments?.name })
  }
  const release = exec => {
    const discussion = discussionOf(exec.agent?.session)
    if (discussion) held(discussion.group).delete(reservationKey(exec))
  }
  const fold = (session, event) => {
    if (event.type !== EVENT) return
    const state = stateOf(session)
    const data = event.data
    if (data.action === 'start') {
      state.groups.set(data.id, { id: data.id, title: data.title, status: 'running', agents: [], summary: '', selected: [], selectionReason: '',
        humanConfirmation, phase: data.phase, participantLimit: discussionAgents ?? null, targetCount: data.participants ?? discussionAgents ?? null,
        choiceAvailable: typeof ctx.get('agents')?.get === 'function' })
      state.active = data.id
      runtime?.retain?.(session, data.id)
    } else {
      const group = state.groups.get(data.id)
      if (!group) return
      if (data.action === 'agent') {
        const index = group.agents.findIndex(row => row.id === data.agent.id)
        if (index === -1) group.agents.push(copy(data.agent))
        else Object.assign(group.agents[index], copy(data.agent))
      } else if (['finish', 'exit', 'cancel'].includes(data.action)) {
        Object.assign(group, { status: data.action === 'cancel' ? 'cancelled' : data.action === 'exit' ? 'exited' : data.status ?? 'completed',
          summary: data.summary, selected: data.selected, selectionReason: data.selectionReason })
        if (data.audit) group.audit = data.audit
        if (state.active === data.id && data.status !== 'awaiting-user') { state.active = null; runtime?.release?.(session, data.id) }
      } else if (data.action === 'interrupt') {
        group.status = 'interrupted'
        if (state.active === data.id) state.active = null
        runtime?.release?.(session, data.id)
      }
    }
  }
  // Never append a custom event type. `Session.append()` cannot set the
  // `ignorable` marker that a reader needs to skip an unknown type, so a custom
  // event makes the whole log unreadable to this harness: one session was lost
  // that way. The panel is live presentation only, so fold it in memory instead.
  const write = (session, data) => fold(session, { type: EVENT, data })
  // Passive panels use real, overlapping child runs. They do not reserve
  // seats, hold the mode open or become an explicit decision stage.
  const rowFor = (parent, id, live = false) => {
    let discussion = discussionOf(parent)
    if (!discussion && live && parent.header?.origin !== 'subagent' && modeActive(parent)) {
      const state = stateOf(parent)
      if (!state.auto || state.auto.agents.every(row => !['running', 'pending'].includes(row.status))) {
        state.auto = { id: 'auto-' + id, title: '并行协作', agents: [], status: 'running', selected: [], summary: '' }
        state.groups.set(state.auto.id, state.auto)
      }
      discussion = { parent, group: state.auto }
    }
    if (!discussion) return null
    const { group } = discussion
    let row = group.agents.find(item => item.id === id)
    if (!row) {
      row = { id, name: id, model: '', status: 'pending', progress: '', conclusion: '', activity: [] }
      group.agents.push(row)
    }
    return { parent: discussion.parent, group, row }
  }
  const childEvent = (link, event) => {
    if (!['running', 'awaiting-summary'].includes(link.group.status)) return
    const { row } = link
    if (event.type === 'request/header') {
      const config = event.data.header.config
      row.model = [config.provider, config.model].filter(Boolean).join('/')
    } else if (event.type === 'request/context') {
      row.model = [event.data.provider, event.data.model].filter(Boolean).join('/')
    } else if (event.type === 'assistant/message') {
      const output = text(event.data.message.content)
      if (output) row.progress = output
      delete link.attempt
      delete link.liveText
    } else if (event.type === 'tool/call') {
      row.activity.push({ id: event.data.callId, name: event.data.name, status: 'running' })
      row.activity = row.activity.slice(-6)
    } else if (event.type === 'tool/result') {
      const tool = row.activity.find(item => item.id === event.data.message.source.callId)
      if (tool) tool.status = event.data.message.isError ? 'error' : 'completed'
    }
  }
  const observe = (session, event) => {
    fold(session, event)
    const auto = parents.get(session.id)?.auto
    if (auto && auto.status === 'running' && auto.agents.every(row => !['running', 'pending'].includes(row.status))) {
      if (event.type === 'assistant/message') auto.summary = text(event.data.message.content) || auto.summary
      if (event.type === 'turn/end' || auto.summary) auto.status = auto.agents.every(row => row.status === 'completed') ? 'completed' : 'not-verified'
    }
    const link = children.get(session.id)
    if (link && (typeof session.isOwnSeq !== 'function' || session.isOwnSeq(event.seq))) childEvent(link, event)
    if (event.type === 'subagent/catalog') {
      const found = rowFor(session, event.data.childId, true)
      if (found) {
        found.row.name = event.data.name ?? event.data.label ?? found.row.id
        found.row.label = event.data.label ?? ''
        // The durable catalog is published before subagent/start and tool return.
        // Convert one matching startup reservation into this real participant.
        const slots = held(found.group)
        const reservation = [...slots].find(([, slot]) => slot.caller === session.id && slot.name === event.data.name)
          ?? [...slots].find(([, slot]) => slot.caller === session.id && slot.name === undefined)
        if (reservation) slots.delete(reservation[0])
        children.set(found.row.id, found)
      }
    }
    if (event.type === 'user/message' && event.data.source?.kind === 'skill-invocation' && event.data.source.name === 'pstack-off') {
      const group = active(session)
      if (group) write(session, { action: 'exit', id: group.id, summary: '已退出 pstack，本轮协作展示结束。', selected: [], selectionReason: '' })
    }
    if (event.type === 'turn/end' && event.data.reason.kind !== 'completed') {
      const group = active(session)
      if (group && group.status !== 'awaiting-user') write(session, { action: 'interrupt', id: group.id })
    }
  }
  const restore = session => {
    for (const event of session.snapshotEvents?.() ?? []) {
      if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) continue
      fold(session, event)
      if (event.type === 'subagent/catalog') {
        const found = rowFor(session, event.data.childId)
        if (found) Object.assign(found.row, { name: event.data.name ?? event.data.label ?? found.row.id, label: event.data.label ?? '' })
      }
    }
    // Restore only recorded children, never infer membership from inherited history.
    const group = active(session)
    if (group) {
      group.status = 'awaiting-summary'
      for (const row of group.agents) {
        if (row.status === 'running') row.status = 'unknown'
        children.set(row.id, { parent: session, group, row })
      }
    }
  }
  if (enabled) {
    // Current hosts run this monotonic guard after all policy listeners. Keep a
    // dispatch check as well for older hosts and calls prepared before a reset.
    if (typeof tools.guard === 'function') tools.guard(admit)
    ctx.on('tools/pre-execute', async (exec, next) => {
      const group = parents.get(exec.agent?.session.id)?.groups.get(parents.get(exec.agent?.session.id)?.active)
      if (group?.status === 'awaiting-user') return { kind: 'deny', reason: '等待用户点击“我更倾向这个方案”；不得在用户选择前继续执行。' }
      if (typeof tools.guard !== 'function') {
        const denial = admit(exec)
        if (denial) return { kind: 'deny', ...denial }
      }
      return next()
    })
    ctx.on('tools/execute', async (exec, next) => {
      const discussion = discussionOf(exec.agent?.session)
      const denial = admit(exec)
      if (denial) return { isError: true, error: { message: denial.reason, info: denial.info },
        content: [{ type: 'text', text: `Error: ${denial.reason}` }] }
      try { return await next() }
      finally { if (discussion) held(discussion.group).delete(reservationKey(exec)) }
    })
    // A later policy/approval denial may prevent dispatch entirely.
    ctx.on('tools/result', release)
    ctx.on('session/event', observe)
    ctx.on('session/created', restore)
    ctx.on('session/disposed', session => {
      for (const group of parents.get(session.id)?.groups.values() ?? []) runtime?.release?.(session, group.id)
      parents.delete(session.id)
      for (const [id, link] of children) if (link.parent.id === session.id) children.delete(id)
    })
    ctx.on('subagent/start', info => {
      const parent = sessions?.get(info.parentSessionId)
      if (!parent) return
      const found = rowFor(parent, info.id, true)
      if (!found) return
      found.group.status = 'running'
      Object.assign(found.row, { status: 'running', progress: '', conclusion: '', activity: [], runId: info.runId })
      const child = sessions.get(info.id)
      for (const event of child?.snapshotEvents?.() ?? []) {
        if (child.isOwnSeq(event.seq) && ['request/header', 'request/context'].includes(event.type)) childEvent(found, event)
      }
      children.set(info.id, found)
      write(found.parent, { action: 'agent', id: found.group.id, agent: copy(found.row) })
    })
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const link = children.get(agent.session.id)
      if (!link || !['running', 'awaiting-summary'].includes(link.group.status) || !['running', 'unknown'].includes(link.row.status)) return
      // A received frame proves the restored child is live, even after a plugin reload mid-attempt.
      if ((frame.type === 'start' || frame.type === 'chunk') && link.row.status === 'unknown') {
        link.group.status = 'running'
        link.row.status = 'running'
        link.attempt = frame.attemptId
        link.revision = frame.revision - 1
        link.liveText = ''
      }
      if (frame.type === 'start') {
        link.attempt = frame.attemptId
        link.revision = frame.revision
        link.liveText = ''
      } else if (frame.type === 'chunk' && frame.attemptId === link.attempt && frame.revision > link.revision) {
        link.revision = frame.revision
        if (frame.chunk.type === 'text-delta') {
          link.liveText = (link.liveText + frame.chunk.text).slice(-LIMIT)
        }
      } else if (frame.type === 'end' && frame.attemptId === link.attempt) {
        delete link.attempt
        delete link.liveText
      }
    })
    ctx.on('subagent/end', info => {
      const link = children.get(info.id)
      if (!link || link.row.runId !== info.runId) return
      link.row.status = info.stopReason === 'completed' ? 'completed' : info.stopReason === 'aborted' ? 'cancelled' : 'error'
      link.row.stopReason = info.stopReason
      link.row.conclusion = text(info.lastAssistantMessage)
      if (link.row.progress === link.row.conclusion) link.row.progress = ''
      delete link.liveText
      write(link.parent, { action: 'agent', id: link.group.id, agent: copy(link.row) })
    })
    for (const session of sessions?.list?.() ?? []) restore(session)
    const resultSchema = { type: 'object', properties: { groupId: { type: 'string' }, status: { type: 'string' } }, required: ['groupId', 'status'], additionalProperties: false }
    registerPublicTool(tools, {
      name: COLLABORATION_TOOL,
      description: 'Start panel before spawning. Finish after exact count settles. Cancel only empty stages without pending starts. Include groupId and summary. Panel observes only.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['start', 'finish', 'cancel'] },
        title: { type: 'string', maxLength: 160 },
        phase: { type: 'string', enum: ['work', 'review'], description: 'Default work. Review defaults to one reviewer.' },
        participants: { type: 'integer', minimum: 1, maximum: 5, description: 'Exact count within configured limit.' },
        groupId: { type: 'string' },
        summary: { type: 'string', maxLength: LIMIT },
        selected: { type: 'array', items: { type: 'string' }, maxItems: 64 },
        selectionReason: { type: 'string', maxLength: 4000 },
      }, required: ['action'], additionalProperties: false },
      output: {
        schema: resultSchema,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        presentationMeta: () => ({ pstackCollaboration: true }),
      },
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const session = exec.agent?.session
        if (!session || !modeActive(session)) throw new Error('Load /pstack in this session first.')
        if (args.action === 'start') {
          if (active(session)) throw new Error('Finish the current collaboration before starting another.')
          if (typeof args.title !== 'string' || !args.title.trim() || args.title.length > 160) throw new Error('A short collaboration title is required.')
          if (args.phase !== undefined && !['work', 'review'].includes(args.phase)) throw new Error('Unknown collaboration phase')
          const phase = args.phase ?? 'work'
          const participants = args.participants ?? (phase === 'review' ? 1 : discussionAgents)
          if (participants !== undefined && (!Number.isInteger(participants) || participants < 1 || participants > (discussionAgents ?? 5))) throw new Error(`Stage participants must be an integer from 1 to ${discussionAgents ?? 5}`)
          const id = String(exec.callId)
          write(session, { action: 'start', id, title: args.title.trim(), phase, participants })
          return { groupId: id, status: 'running' }
        }
        if (!['finish', 'cancel'].includes(args.action)) throw new Error('Expected start, finish or cancel.')
        const group = stateOf(session).groups.get(args.groupId)
        if (!group || group.id !== stateOf(session).active) throw new Error('No active collaboration with this id in this session.')
        if (args.action === 'cancel') {
          if (held(group).size || group.agents.length || group.status === 'awaiting-user') throw new Error('Only an empty collaboration with no participants starting can be cancelled.')
          if (typeof args.summary !== 'string' || !args.summary.trim() || args.summary.length > LIMIT) throw new Error('Explain why this empty collaboration was cancelled.')
          write(session, { action: 'cancel', id: group.id, summary: args.summary.trim(), selected: [], selectionReason: '' })
          return { groupId: group.id, status: 'cancelled' }
        }
        if (group.status === 'awaiting-user') return { groupId: group.id, status: group.status }
        if (held(group).size) throw new Error('Some participants are still starting. Wait before summarizing.')
        if (group.agents.some(row => ['running', 'pending', 'unknown'].includes(row.status))) throw new Error('Some participants have not settled. Wait or stop them before summarizing.')
        if (group.targetCount && group.agents.length !== group.targetCount) throw new Error(`This discussion requires ${group.targetCount} distinct agents; observed ${group.agents.length}.`)
        if (typeof args.summary !== 'string' || !args.summary.trim() || args.summary.length > LIMIT) throw new Error('A concise public summary is required.')
        const selected = args.selected ?? []
        if (!Array.isArray(selected) || selected.some(id => !group.agents.some(row => (row.id === id || row.name === id) && row.status === 'completed'))) throw new Error('Selected agents must be completed members of this collaboration.')
        if (selected.length && (typeof args.selectionReason !== 'string' || !args.selectionReason.trim())) throw new Error('Explain the selection using results and evidence.')
        const previousAudit = runtime?.query(session.id)
        if (previousAudit && (previousAudit.verificationRequired || previousAudit.issues.length || previousAudit.verification) && runtime.closeout) {
          await runtime.closeout(exec.agent, previousAudit.closeout?.kind ?? (previousAudit.codeChanged ? 'code' : 'read-only'))
        }
        const audit = runtime?.query(session.id)
        const selectable = group.agents.some(row => row.status === 'completed' && row.conclusion.trim())
        const status = group.humanConfirmation ? selectable ? 'awaiting-user' : 'not-verified' : audit && settingsNeedCloseout(audit) ? 'not-verified' : 'completed'
        write(session, { action: 'finish', id: group.id, status, summary: args.summary.trim(),
          selected: group.humanConfirmation ? [] : group.agents.filter(row => selected.includes(row.id) || selected.includes(row.name)).map(row => row.id),
          selectionReason: String(args.selectionReason ?? '').slice(0, 4000), ...(audit ? { audit } : {}) })
        return { groupId: group.id, status }
      },
    }, agent => runtime?.standard?.(agent) ?? runtime?.canList?.(agent.session) ?? modeActive(agent.session))
  }
  return {
    enabled,
    select(sessionId, groupId, agentId) {
      const state = parents.get(sessionId), group = state?.groups.get(groupId)
      if (!group?.humanConfirmation || group.status !== 'awaiting-user' || state.active !== groupId) throw new Error('此讨论不在等待用户确认，或已经选择。')
      const row = group.agents.find(item => item.id === agentId && item.status === 'completed' && item.conclusion.trim())
      if (!row) throw new Error('只能选择本轮已完成且有结果的方案。')
      const agent = ctx.get('agents')?.get(sessionId)
      if (typeof agent?.send !== 'function') throw new Error('当前宿主不能向原会话提交选择，本轮保持等待。')
      const message = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text',
        text: `我更倾向这个方案：${row.name}（${row.model || '模型未提供'}）。讨论：${group.title}；groupId=${group.id}；agentId=${row.id}。请以此方案继续，仍需正常验证。` }] }
      // send is synchronous; reserve the choice first so a second click cannot enqueue another turn.
      const priorReason = group.selectionReason
      group.status = group.audit && settingsNeedCloseout(group.audit) ? 'not-verified' : 'completed'
      group.selectionReason = `用户选择：${row.name}`
      group.selected = [row.id]; group.humanChoice = row.id; state.active = null
      try { agent.send(message, 'next-step', true); runtime?.release?.(state.session, group.id) }
      catch (error) { group.status = 'awaiting-user'; group.selectionReason = priorReason; group.selected = []; delete group.humanChoice; state.active = groupId; throw error }
      return copy(group)
    },
    query(sessionId, groupId) {
      const group = parents.get(sessionId)?.groups.get(groupId)
      if (!group) return null
      const view = copy(group)
      if (!view.audit && runtime) view.audit = runtime.query(sessionId)
      if (view.status === 'running' && view.agents.length && view.agents.every(row => ['completed', 'cancelled', 'error'].includes(row.status))) view.status = 'awaiting-summary'
      for (const row of view.agents) {
        const link = children.get(row.id)
        if (link?.group === group && link.liveText) row.progress = link.liveText
      }
      return view
    },
  }
}

function settingsNeedCloseout(audit) {
  return (audit.verificationRequired || audit.issues.length > 0 || audit.verification !== null)
    && !['VERIFIED', 'VERIFIED_WITH_DEGRADATION'].includes(audit.closeout?.verdict)
}
