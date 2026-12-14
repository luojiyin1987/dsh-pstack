// Persist only an allowlist of event metadata. Model text, tool arguments,
// command output, headers and credentials never enter diagnostic evidence.
const events = new Set(['thread.started', 'turn.started', 'item.started', 'item.updated', 'item.completed', 'turn.completed', 'turn.failed', 'error'])
const items = new Set(['agent_message', 'reasoning', 'command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'todo_list', 'error'])
const categories = {
  authentication: /unauthori[sz]ed|invalid.{0,15}(api.?key|credential)|authentication.{0,30}(failed|required|error)|\b40[13]\b/i,
  quota: /insufficient_quota|quota.{0,20}exceed|credit.{0,20}exhaust/i,
  rate_limit: /rate.?limit|too many requests|\b429\b/i,
  network: /ECONN|ENOTFOUND|EAI_AGAIN|connection.{0,20}(reset|refused|failed)|TLS|SSL|request.{0,20}timed?\s*out|stream disconnected/i,
  sandbox: /sandbox.{0,40}(denied|failed|violation)|operation not permitted|permission denied|read.only file system/i,
  configuration: /invalid.{0,15}config|unknown.{0,15}(argument|option)|unrecognized.{0,15}(argument|option)/i,
}

export function createReviewDiagnostics(timeoutMs, { start = Date.now(), phases = {} } = {}) {
  const timings = { spawnedAt: null, firstStdoutLineAt: null, firstEventAt: null, firstCommandAt: null, lastEventAt: null, exitAt: null, durationMs: 0, commandCount: 0, reasoningCount: 0, eventCount: 0, droppedEvents: 0, ...phases }
  const value = { timeoutMs, stage: 'starting', stdoutBytes: 0, stderrBytes: 0, eventCounts: {}, recentEvents: [], categories: [], dropped: 0, timings }
  let pending = ''
  const counted = new Set(), open = { command_execution: 0, reasoning: 0 }
  const classify = text => {
    for (const [name, pattern] of Object.entries(categories)) if (pattern.test(text) && !value.categories.includes(name)) value.categories.push(name)
  }
  return {
    phase(name, at = Date.now() - start) { timings[name] = at },
    output(channel, chunk) {
      value[`${channel}Bytes`] += chunk.length
      value.lastActivityMs = Date.now() - start
      if (value.stage === 'starting') value.stage = 'output-observed'
      if (channel === 'stderr') { classify(String(chunk).slice(0, 32768)); return }
      pending += String(chunk)
      if (pending.length > 65536) { pending = ''; return }
      let end
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end); pending = pending.slice(end + 1)
        timings.firstStdoutLineAt ??= Date.now() - start
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (!events.has(event.type)) continue
        const entry = { type: event.type, atMs: Date.now() - start }
        const type = event.item?.type
        if (items.has(type)) entry.itemType = type
        value.eventCounts[event.type] = (value.eventCounts[event.type] ?? 0) + 1
        timings.firstEventAt ??= entry.atMs
        timings.lastEventAt = entry.atMs
        timings.eventCount++
        if (type === 'command_execution') {
          timings.firstCommandAt ??= entry.atMs
        }
        if ((type === 'command_execution' || type === 'reasoning') && ['item.started', 'item.completed'].includes(event.type)) {
          const key = event.item?.id ? `${type}:${event.item.id}` : null
          let count = false
          if (key) { count = !counted.has(key); counted.add(key) }
          else if (event.type === 'item.started') { open[type]++; count = true }
          else if (open[type]) open[type]--
          else count = true // Some CLI versions emit completed reasoning only.
          if (count) timings[type === 'command_execution' ? 'commandCount' : 'reasoningCount']++
        }
        value.recentEvents.push(entry)
        if (value.recentEvents.length > 5000) { value.recentEvents.shift(); value.dropped++; timings.droppedEvents++ }
        if (type === 'command_execution' || type === 'mcp_tool_call') value.stage = 'tool-execution'
        else if (event.type === 'turn.started') value.stage = 'model-turn-started'
        else if (event.type === 'turn.completed') value.stage = 'turn-completed'
        if (event.type === 'error' || event.type === 'turn.failed') classify(JSON.stringify(event.error ?? event.message ?? ''))
      }
    },
    // Native tool values must be lossless JSON before serialization. JSON files
    // silently omit undefined, but the tool output validator correctly refuses it.
    finish({ exitCode = null, signal = null, spawnError = null } = {}) {
      timings.durationMs = Date.now() - start
      timings.exitAt ??= timings.durationMs
      return { ...value, durationMs: timings.durationMs, exitCode, signal, spawnError }
    },
  }
}
