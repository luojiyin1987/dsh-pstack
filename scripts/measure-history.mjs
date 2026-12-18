// Read one decompressed DSH v4 JSONL session on stdin. Report only aggregate
// estimates. Never load the session for writing, run tools, or invoke a model.
import { createInterface } from 'node:readline'
import { hostModule } from '../lib/host-module.mjs'
import { historyPlan } from '../lib/history.mjs'

const meterModule = hostModule('@deepseek-ai/dsh-token-meter')
const cordis = hostModule('@deepseek-ai/cordis')
if (!meterModule || !cordis) throw Error('Run with the DSH host modules and its Node runtime')
const { Context } = await import(cordis)
const { TokenMeter } = await import(meterModule)
const meter = new TokenMeter(new Context())
const price = message => message.content.length ? meter.estimateMessage(message) : 0

// Price each original snapshot independently. Rewriting a recorded timeline
// would invalidate subsequent native pruning and compaction references.
const events = [], nodes = []
let turns = 0, eligible = 0, before = 0, after = 0, start
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const event = JSON.parse(line)
    if (!events.length && !Number.isSafeInteger(event.seq) && event.version === 4) continue
    if (event.seq !== events.length) throw Error()
    events.push(event)
    if (event.type === 'turn/start') start = { turn: event.data.turn, length: events.length, nodes: nodes.slice() }
    if (event.type === 'turn/end') start = undefined
    if (start && event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source?.kind === 'pstack-audit') {
      const batch = historyPlan(events.slice(0, start.length), start.nodes, start.turn, price)
      const size = start.nodes.reduce((sum, seq) => {
        const row = events[seq]
        return sum + price(row.type === 'user/message' ? row.data : row.data.message)
      }, 0)
      before += size
      after += size + batch.reduce((sum, [type, data]) =>
        sum + (type === 'compaction/prune' ? -data.shadowedTokenCount : price(data)), 0)
      turns++
      if (batch.length) eligible++
      start = undefined
    }
    const op = event.surfaceOp
    if (op === 'append') nodes.push(event.seq)
    else if (op?.op === 'replace') {
      const left = nodes.indexOf(op.startSeq), right = nodes.indexOf(op.endSeq)
      if (left < 0 || right < left) throw Error()
      nodes.splice(left, right - left + 1, event.seq)
    }
  }
  if (!events.length) throw Error()
} catch {
  // JSON parse errors can contain the input text. Don't expose it.
  throw Error('Expected one contiguous DSH v4 JSONL session. Check input near event ' + events.length)
}
console.log(JSON.stringify({ metric: 'DSH estimated history tokens at pstack turn starts', turns, eligible, before, after }))
