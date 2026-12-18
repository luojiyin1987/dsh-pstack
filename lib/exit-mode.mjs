import { appendModeInstruction, latestMode, registerModeCommand, waitForIdle } from './mode-command.mjs'
import { settleTodos } from './todo-lifecycle.mjs'

export const BILLION_CONTEXT_RULE = 'Before answering the next request after this exit, if billion-context is enabled and exposes acp_status and compress, use those tools in this same agent to compress eligible consumed history first. Read acp_status for real ranges and follow the live compress schema; never invent message IDs or summaries of unread content. Preserve user constraints, permissions, corrections, verified facts, files and pending work, including this off-mode instruction. Confirm the result with acp_status. If there is no eligible range, skip compression; if the tools are unavailable or fail, report that briefly and continue normally with the retained history. Do not run native /compact or another summarizer alongside billion-context, spawn a compression child, or claim that writing a summary cleared context. This is a one-time exit request, not a requirement to compress before every follow-up.'

export const EXIT_INSTRUCTION = `pstack mode is off. Handle subsequent requests normally in this same agent. Do not apply pstack playbooks, gates, model pools or routine delegation. Preserve user constraints, verified facts and pending work. Resume the mode only when the user explicitly enters it again. For each request, read what it needs: a request that names what it wants is answered from itself, without walking back through the earlier task; a request that points at earlier work is answered from the compacted summary, not from the full transcript. Say which one you did in a clause.`

export function billionContextPresent(ctx, agent) {
  // The gate remains registered even when bili-native is temporarily unavailable;
  // its bundle disables native compaction, so do not fall through to compactNow.
  const policy = agent.ctx?.get?.('biliBasicCompactionPolicy') ?? ctx.get('biliBasicCompactionPolicy')
  const tools = agent.ctx?.get?.('tools') ?? ctx.get('tools')
  return policy?.owner === 'billion-context'
    || Boolean(tools?.get?.('acp_status', agent) && tools?.get?.('compress', agent))
}

function historyTokens(meter, session) {
  const systemTokens = session.deriveMessages().filter(message => message.role === 'system')
    .reduce((total, message) => total + meter.estimateMessage(message), 0)
  return Math.max(0, meter.measure(session).surfaceTokens - systemTokens)
}

/** Register a human command; no model turn is needed to leave the mode. */
export function registerExitCommand(ctx, { exitCompactMinTokens = 8000, aliases = [] } = {}) {
  async function exit(invocation, signal) {
    const { agent, commandId } = invocation
    try {
      await waitForIdle(agent, signal)
      signal.throwIfAborted()
      const todos = settleTodos(agent.session)
      const pending = todos.unfinished ? ` 仍有 ${todos.unfinished} 项计划未完成，已保留为待处理；没有将其标为完成。` : ''
      const meter = ctx.get('tokenMeter')
      const compaction = ctx.get('compaction')
      const sessions = ctx.get('sessions')
      const billion = billionContextPresent(ctx, agent)
      const previousExit = agent.session.deriveMessages().findLast(message => message.source?.kind === 'skill-invocation' && message.source.name === 'pstack-off')
      const hasBillionRule = previousExit?.content?.some(block => block.type === 'text' && block.text.includes(BILLION_CONTEXT_RULE))
      if (latestMode(agent.session, 'pstack', aliases) === 'pstack-off' && (!billion || hasBillionRule)) {
        if (typeof sessions?.flush !== 'function') throw new Error('宿主未提供会话保存服务')
        await sessions.flush(agent.session)
        return { kind: 'success', text: `pstack 已关闭；未重复生成摘要。${pending}` }
      }
      appendModeInstruction(agent.session, 'pstack-off', billion ? `${EXIT_INSTRUCTION} ${BILLION_CONTEXT_RULE}` : EXIT_INSTRUCTION)
      let result
      let text = `已退出 pstack，后续由当前 Agent 正常处理。${pending}`
      try {
        // ACP compression needs the owning model to select ranges and supply a
        // summary. Save the rule for its next turn instead of starting a paid
        // turn from this human command or replacing bili's compression substrate.
        const before = billion || meter === undefined ? null : historyTokens(meter, agent.session)
        if (billion) {
          text += ' 已优先交由 billion-context：当前 Agent 将在下一条请求前调用其工具压缩可处理的历史；本次退出尚未执行压缩。'
        } else if (before === null || typeof compaction?.compactNow !== 'function') {
          text += ' 当前宿主未提供压缩或 Token 计量服务，未压缩历史。'
        } else if (before < exitCompactMinTokens) {
          text += ` 历史约 ${Math.round(before)} Token，低于 ${exitCompactMinTokens}，跳过压缩。`
        } else {
          result = await compaction.compactNow(agent, signal, commandId)
          text += result === null
            ? ' 没有可安全压缩的历史。'
            : ` 历史已压缩：约 ${Math.round(before)} → ${Math.round(historyTokens(meter, agent.session))} Token。`
        }
      } catch (error) {
        text += ` 压缩未完成：${signal.aborted ? '操作已取消' : error.message}。退出指令已保留。`
      }
      if (typeof sessions?.flush !== 'function') {
        return { kind: 'error', text: `${text} 宿主未提供会话保存服务，无法确认退出指令已保存。` }
      }
      await sessions.flush(agent.session)
      return { kind: 'success', text, ...(result === null || result === undefined ? {} : { sourceEventSeq: result.summarySeq }) }
    } catch (error) {
      return { kind: 'error', text: signal.aborted ? '退出操作已取消。' : `退出未完成：${error.message}` }
    }
  }

  return registerModeCommand(ctx, {
    definitionId: 'dsh-pstack/exit',
    name: 'pstack-off',
    description: '退出 pstack，继续使用当前 Agent；优先使用 billion-context 压缩历史',
    usage: '用法：/pstack-off（不带参数），完成后再发送新请求。',
    execute: exit,
  })
}
