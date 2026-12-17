import { randomUUID } from 'node:crypto'

// DSH owns presentation, keyboard handling, the per-session queue and the answer.
// userQuestions can be asked between turns. approval.request requires an open
// tool turn and would keep the coordinator occupied for the entire decision.
function permission(id, question, detail, approve, reject) {
  return { id: 'pstack-approval-' + id, question, detail, options: [{ label: approve }, { label: reject }],
    intent: { kind: 'approval', approve, reject } }
}

function prompt(goal, approval) {
  const label = [goal.id, goal.title, approval.taskIds.join(', ')].join(' · ')
  if (approval.kind === 'upgrade') {
    return permission(approval.id, '允许此任务开启 /pstack 吗？',
      label + '。申请理由为「' + approval.question + '」。仅此任务从 Lite 升级为 Standard，可使用多模型协作和独立评审，可能增加 Token 消耗。拒绝后保持 Lite。',
      '允许开启 /pstack', '保持 Lite')
  }
  const options = approval.choices.map(label => ({ label }))
  // Do not let worker-provided choices impersonate delegation controls.
  const extra = ['交给父会话决定', '本需求后续问题也交给父会话'].map(text => {
    while (approval.choices.includes(text)) text += '（委托）'
    return { label: text }
  })
  return { id: 'pstack-question-' + approval.id, header: label, question: approval.question, options: options.concat(extra) }
}

function decision(item, result) {
  const answer = result?.answers?.[0]
  if (result?.answers?.length !== 1 || answer?.id !== item.id || !Array.isArray(answer.selected)) return
  const { selected, custom } = answer
  if (custom != null && typeof custom !== 'string') return
  if (!item.intent && !selected.length && custom?.trim()) return { action: 'decide', answer: custom.trim() }
  if (selected.length !== 1 || custom?.trim()) return
  const choice = selected[0]
  if (!item.options.some(o => o.label === choice)) return
  if (item.intent) return { action: 'decide', answer: choice === item.intent.approve ? 'approve' : 'reject' }
  if (choice === item.options.at(-1).label) return { action: 'delegate', future: true }
  if (choice === item.options.at(-2).label) return { action: 'delegate' }
  return { action: 'decide', answer: choice }
}

export function nativeApprovals({ ctx, controller, signal, control, warn, wake }) {
  const live = new Map()
  const withdrawn = new Set()
  async function ask(id, item, lifetime) {
    const questions = ctx.get('userQuestions')
    if (!questions?.ask) throw new Error('DSH userQuestions unavailable')
    const { agent } = await controller().resolveAgent(id)
    lifetime.throwIfAborted()
    if (!agent || agent.session?.id !== id) throw new Error('Coordinator unavailable')
    const result = await questions.ask({ agent, signal: lifetime, questions: [item] })
    lifetime.throwIfAborted()
    return decision(item, result)
  }
  function sync(tree) {
    const id = tree.session.id
    for (const goal of tree.data.goals) for (const approval of goal.approvals) {
      const key = approval.id
      if (approval.status !== 'pending' || approval.authority !== 'user' || approval.revision !== goal.revision) {
        live.get(key)?.abort()
        withdrawn.delete(key)
        continue
      }
      if (live.has(key) || withdrawn.has(key) || signal.aborted) continue
      const abort = new AbortController()
      const lifetime = AbortSignal.any([signal, abort.signal])
      live.set(key, abort)
      // Never await DSH input while holding the tree mutation lock. The
      // normal transition rechecks revision, authority and waiting tasks.
      void ask(id, prompt(goal, approval), lifetime).then(async reply => {
        if (!reply) { withdrawn.add(key); return }
        await control(id, { ...reply, approvalId: key, goalId: goal.id, revision: approval.revision }, 'user')
      }).catch(error => {
        if (lifetime.aborted) return
        withdrawn.add(key)
        warn('DSH approval ' + key + ' pending: ' + error.message)
      }).finally(() => live.delete(key))
    }
  }
  async function confirmPause(id, count) {
    const reply = await ask(id, permission('pause-all-' + randomUUID(), '暂停全部任务？',
      '将暂停当前会话下 ' + count + ' 个需求的全部未完成任务，包括正在执行、排队和等待审批的任务。已写入的修改会保留，可在任务与审批中心逐项恢复。',
      '确认全部暂停', '取消'), signal)
    return reply?.answer === 'approve'
  }
  return { sync, confirmPause, dismissed: id => withdrawn.has(id),
    reopen(id, key) { withdrawn.delete(key); wake(id, 0) } }
}
