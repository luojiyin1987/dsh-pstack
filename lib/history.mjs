// DSH keeps the immutable events. Replace only complete, old tool exchanges
// on its model surface, using the native shadow-price + replacement protocol.
import { randomUUID } from 'node:crypto'
import { registerPublicTool } from './tool-surface.mjs'
import { billionContextPresent } from './exit-mode.mjs'

const tools = new Set(['read', 'read_file', 'grep', 'glob', 'ls', 'list_directory', 'search_files', 'bash', 'job_output'])
const marker = 'pstack-history-v1'
const isIndex = message => message?.source?.kind === 'pstack-audit' && message.source.archive === marker

// Reject partial steps, public prose, projected/previously pruned records,
// failures, attachments and any unfamiliar blocks. Never index private reasoning.
function exchange(rows, start) {
  const event = rows[start]
  if (event?.type !== 'assistant/message' || event.surfaceOp !== 'append' || event.data.interrupted) return
  const { turn, step, message } = event.data
  const calls = new Map()
  for (const part of message.content) {
    if (part.type === 'reasoning') continue
    if (part.type !== 'tool-call' || !tools.has(part.name) || !part.id || calls.has(part.id)) return
    calls.set(part.id, part)
  }
  if (!calls.size) return
  const end = start + 1 + calls.size
  const results = []
  for (let i = start + 1; i < end; i++) {
    const row = rows[i]
    if (row?.type !== 'tool/result' || row.surfaceOp !== 'append' || row.data.error ||
        row.data.turn !== turn || row.data.step !== step) return
    const result = row.data.message
    const id = result.source?.callId
    if (!calls.has(id) || result.isError || !result.content.every(b => b.type === 'text' && typeof b.text === 'string')) return
    results.push({ call: calls.get(id), content: result.content })
    calls.delete(id)
  }
  return { end, turn, results }
}

function eligibleTurns(events, turn) {
  const eligible = new Set()
  let current, managed, final, compacting = false
  for (const { type, data, surfaceOp } of events) {
    if (type === 'compaction/start') compacting = true
    if (type === 'compaction/end') compacting = false
    if (type === 'turn/start') {
      current = data.turn
      managed = final = false
    }
    if (type === 'user/message' && surfaceOp === 'append') {
      if (data.source?.kind === 'pstack-audit') managed = true
      if (data.source?.kind === 'skill-invocation' && data.source.name === 'pstack-off') managed = false
    }
    if (type === 'assistant/message') {
      final = data.turn === current && !data.interrupted && data.message.content.some(p => p.type === 'text' && p.text.trim()) &&
        !data.message.content.some(p => p.type === 'tool-call')
    }
    if (type === 'turn/end') {
      if (managed && final && current === data.turn && current < turn - 1 && data.reason?.kind === 'completed') eligible.add(current)
      current = undefined
    }
  }
  return !compacting && current === turn ? eligible : new Set()
}

export function historyPlan(events, nodes, turn, price) {
  const eligible = eligibleTurns(events, turn)
  if (!eligible.size) return []
  const rows = nodes.map(seq => events[seq])
  // Even an otherwise valid local pair is unsafe if a different step
  // crosses the cut. Be conservative with incomplete or corrupt surfaces.
  const pending = new Set()
  for (const row of rows) {
    if (row?.type === 'assistant/message') {
      if (pending.size) return []
      for (const part of row.data.message.content) {
        if (part.type !== 'tool-call') continue
        if (!part.id || pending.has(part.id)) return []
        pending.add(part.id)
      }
    } else if (row?.type === 'tool/result' && !pending.delete(row.data.message.source?.callId)) return []
  }
  if (pending.size) return []
  const inputs = []
  let saved = 0, total = 0
  const costs = rows.map(row => {
    const message = row.type === 'user/message' ? row.data : row.data.message
    const cost = message.content.length ? price(message) : 0
    total += cost
    return cost
  })
  for (let start = 0; start < rows.length;) {
    let end = start, group
    const counts = new Map()
    while ((group = exchange(rows, end)) && eligible.has(group.turn) && rows[start].data.turn === group.turn) {
      for (const { call } of group.results) counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
      end = group.end
    }
    if (end === start) { start++; continue }
    const shadowedSeqs = nodes.slice(start, end)
    const shadowedTokenCount = costs.slice(start, end).reduce((n, cost) => n + cost, 0)
    const first = shadowedSeqs[0], last = shadowedSeqs.at(-1)
    const label = [...counts].map(([tool, n]) => tool + '×' + n).join(', ')
    const index = {
      id: randomUUID(), role: 'user', source: { kind: 'pstack-audit', form: 'notice', archive: marker, first,
        summary: 'pstack 历史工具记录' },
      content: [{ type: 'text', text: `Past turn ${rows[start].data.turn}: ${label}. Use pstack_recall(id=${first}) for details before relying on old results.` }],
    }
    const gain = shadowedTokenCount - price(index)
    if (gain >= 512) {
      inputs.push(['compaction/prune', { shadowedRange: { start: first, end: last }, shadowedSeqs, shadowedTokenCount }],
        ['user/message', index, { surfaceOp: { op: 'replace', startSeq: first, endSeq: last }, sourceEventSeqs: shadowedSeqs }])
      saved += gain
    }
    start = end
  }
  // Replacing a prefix can break a provider cache. Amortize that cost across
  // turns instead of rewriting a rolling window on every model request.
  return saved >= 32768 && saved >= total / 4 ? inputs : []
}

export async function recallHistory(session, { id, offset = 0, find }) {
  if (![id, offset].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid history page')
  const events = await session.readEvents()
  const index = session.surface.nodes.map(seq => events[seq]).find(e => e?.type === 'user/message' &&
    isIndex(e.data) && e.data.source.first === id && e.surfaceOp?.op === 'replace' && e.surfaceOp.startSeq === id)
  if (!index || !session.isOwnSeq(index.seq)) throw Error('No such visible pstack history in this session')
  const rows = index.sourceEventSeqs.map(seq => {
    const event = events[seq]
    if (!session.isOwnSeq(seq) || !event || session.deriveEventMessage(event) !== event.data.message) throw Error('History unavailable')
    return event
  })
  const lines = []
  if (find !== undefined && (typeof find !== 'string' || !find.length || find.length > 256)) throw Error('Invalid search')
  // Search original text before JSON escaping. A hit selects its whole
  // exchange, with the same paging and no regular expressions.
  for (let i = 0; i < rows.length;) {
    const group = exchange(rows, i)
    if (!group) throw Error('Invalid history range')
    for (const { call, content } of group.results) {
      const output = content.map(b => b.text)
      if (find && ![call.name, call.arguments, ...output].some(text => text.includes(find))) continue
      lines.push(JSON.stringify({ name: call.name, arguments: call.arguments, output }))
    }
    i = group.end
  }
  if (!lines.length && find) return { id, offset, nextOffset: null, text: '', matched: false }
  const text = lines.join('\n')
  if (offset >= text.length) throw Error('Offset beyond history')
  let end = Math.min(text.length, offset + 8192)
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
  return { id, offset, nextOffset: end < text.length ? end : null, text: text.slice(offset, end) }
}

export function registerHistory(ctx, allowed) {
  const registry = ctx.get('tools')
  const supported = session => !session.header?.parentSession && session.header?.origin !== 'subagent' &&
    session.inheritedEventCount === 0 && typeof session.readEvents === 'function' && typeof session.isOwnSeq === 'function'
  const visible = agent => supported(agent.session) && allowed(agent) &&
    (typeof ctx.get('tokenMeter')?.estimateMessage === 'function' || agent.session.deriveMessages().some(isIndex))
  registerPublicTool(registry, {
    name: 'pstack_recall', description: 'Read past tool data only. Optional literal find filters calls. Page with nextOffset and same filter.',
    parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: {
      id: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 },
      find: { type: 'string', minLength: 1, maxLength: 256 },
    } },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (!visible(exec.agent)) throw Error('History unavailable')
      return recallHistory(exec.agent.session, args)
    },
  }, visible)
  return async ({ agent, signal, turn }) => {
    if (signal.aborted || !Number.isSafeInteger(turn) || turn < 3) return
    try {
      const session = agent.session
      const meter = ctx.get('tokenMeter')
      if (!visible(agent) || !meter?.estimateMessage || !session.surface?.nodes ||
          !registry.get?.('pstack_recall', agent) || billionContextPresent(ctx, agent)) return
      const events = await session.readEvents()
      if (signal.aborted || events.length !== session.seq || !visible(agent)) return
      const nodes = [...session.surface.nodes]
      const batch = historyPlan(events, nodes, turn, message => meter.estimateMessage(message))
      // Don't make an earlier version of projected content recoverable.
      for (const [type, data] of batch) {
        if (type !== 'compaction/prune') continue
        for (const seq of data.shadowedSeqs) {
          if (session.deriveEventMessage(events[seq]) !== events[seq].data.message) return
        }
      }
      if (batch.length) session.append(batch)
    } catch (error) {
      ctx.logger?.warn?.('pstack history skipped: ' + error.message)
    }
  }
}
