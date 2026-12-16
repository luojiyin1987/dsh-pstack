import { createHash, randomUUID } from 'node:crypto'

const identifier = { type: 'string', minLength: 1, maxLength: 128 }
// Keep existing leases compatible. A separate prefix prevents a short
// literal filename from aliasing a digest of a longer path.
export function filePool(path) {
  const name = 'file:' + path.normalize('NFC')
  return name.length <= identifier.maxLength ? name : 'file-sha256:' + createHash('sha256').update(name).digest('hex')
}

export const resourcePoolsSchema = {
  type: 'array', minItems: 1,
  description: 'Coordinator: identify exclusive resources by contention before dispatch. Each pool supplies one interchangeable unit per acquisition. Reuse stable non-secret IDs across sessions. Omit for freely shared work.',
  items: { type: 'object', additionalProperties: false, required: ['name', 'candidates'],
    properties: { name: identifier, candidates: { type: 'array', minItems: 1, items: identifier },
      guardTools: { type: 'array', items: identifier, maxItems: 32, description: 'Optional exact tool names dedicated to this resource. These require a lease in this worker.' },
    } },
}

export function resourcePools(input) {
  if (input === undefined) return undefined
  const names = new Set(), units = new Set()
  function unique(value, seen) {
    if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f]/.test(value)) throw new Error('Invalid resource name or ID')
    const id = value.trim().normalize('NFC')
    if (seen.has(id)) throw new Error('Duplicate resource name or ID within task')
    seen.add(id)
    return id
  }
  if (!Array.isArray(input) || !input.length) throw new Error('Expected at least one resource pool')
  return input.map(pool => {
    if (!Array.isArray(pool?.candidates) || !pool.candidates.length) throw new Error('Expected at least one compatible resource ID')
    const result = { name: unique(pool.name, names), candidates: pool.candidates.map(id => unique(id, units)) }
    if (pool.guardTools !== undefined) {
      const tools = new Set()
      if (!Array.isArray(pool.guardTools) || pool.guardTools.length > 32) throw new Error('Invalid guardTools')
      result.guardTools = pool.guardTools.map(value => {
        const tool = unique(value, tools)
        if (tool.startsWith('pstack_')) throw new Error('Cannot guard pstack workflow tools')
        return tool
      })
    }
    return result
  })
}

// Only granted leases survive a restart. A waiting tool call cannot survive
// its host, so never reserve a unit for a disconnected waiter.
const pending = Symbol('resource request')
export function resourceStatus(task) {
  if (!task.resourcePools) return undefined
  const lease = task.resourceLease
  if (lease) return { state: 'held', ...lease, heldMs: elapsed(lease.since) }
  if (task[pending]) return { state: 'waiting', waitMs: elapsed(task[pending].since), since: task[pending].since, pools: task[pending].pools.map(pool => pool.name) }
  const last = task.resourceHistory?.at(-1)
  if (last && ['timeout', 'reclaimed', 'cancelled', 'interrupted'].includes(last.state)) {
    return { state: last.state, pools: last.pools, waitMs: last.waitMs, heldMs: last.heldMs }
  }
  if (task.resourceUse) return { state: 'released', ...task.resourceUse }
  return { state: 'unrequested', pools: task.resourcePools.map(pool => pool.name) }
}

const elapsed = (from, to = Date.now()) => Math.max(0, to - from)
const duration = ms => ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's'

export function resourceLabel(task) {
  const current = resourceStatus(task)
  if (current?.state === 'waiting') return '等待资源 ' + current.pools.join('、') + ' · ' + duration(current.waitMs)
  if (current?.state === 'held') return '占用 ' + current.resources.map(item => item.id).join('、') + ' · ' + duration(current.heldMs)
  if (current?.state === 'released') return '已释放 ' + current.resources.map(item => item.id).join('、') + (current.heldMs == null ? '' : ' · 等待 ' + duration(current.waitMs) + ' · 占用 ' + duration(current.heldMs))
  const reason = { timeout: '等待超时', cancelled: '申请取消', reclaimed: '已回收', interrupted: '申请中断' }[current?.state]
  return reason ? reason + ' · ' + current.pools.join('、') : ''
}

export function resourceIssue(task) {
  if (!task.resourcePools) return
  if (task.resourceLease) return '独占资源尚未释放，结束占用并调用 pstack_resource release 后再收尾。'
  if (task[pending]) return '独占资源仍在排队，相关工作尚未完成。'
  const missing = task.resourcePools.filter(pool => !task.resourceUse?.usedPools?.includes(pool.name))
  if (missing.length) return '尚无以下独占资源的使用与释放记录：' + missing.map(pool => pool.name).join('、')
}

function endRequest(record, state) {
  const endedAt = Date.now()
  if (record.since == null) return { ...record, state, endedAt, waitMs: elapsed(record.requestedAt, endedAt) }
  return { ...record, state, releasedAt: endedAt, heldMs: elapsed(record.since, endedAt) }
}

// A disconnected waiter can never receive a lease. Its actual stop time is
// unknown, so don't charge the downtime to the queue.
export function recoverWaiter(task) {
  const record = task.resourceHistory?.at(-1)
  if (record?.state !== 'queued') return false
  Object.assign(record, { state: 'interrupted', detectedAt: Date.now() })
  return true
}

export function resourceMetrics(tasks, now = Date.now()) {
  const pools = new Map()
  for (const task of tasks) for (const pool of task.resourcePools ?? []) {
    if (!pools.has(pool.name)) pools.set(pool.name, new Set())
    for (const id of pool.candidates) pools.get(pool.name).add(id)
  }
  const records = tasks.flatMap(task => task.resourceHistory ?? [])
  return [...pools].map(([name, ids]) => {
    const requests = records.filter(r => r.pools.includes(name))
    const events = []
    let start = Infinity, end = 0, heldMs = 0, waitMs = 0, held = 0, waiting = 0, peak = 0
    for (const r of requests) {
      start = Math.min(start, r.requestedAt)
      end = Math.max(end, r.releasedAt ?? r.endedAt ?? r.detectedAt ?? now)
      if (r.state === 'queued') waiting++
      if (r.state === 'held') held++
      waitMs += r.waitMs ?? (r.state === 'queued' ? elapsed(r.requestedAt, now) : 0)
      if (r.since == null) continue
      // Timestamps can coincide for a grant and release within one millisecond.
      if (r.occupancy) peak = Math.max(peak, r.occupancy[name] ?? 0)
      heldMs += r.heldMs ?? elapsed(r.since, now)
      events.push([r.since, 1])
      if (r.releasedAt != null) events.push([r.releasedAt, -1])
    }
    let count = 0
    for (const [, delta] of events.sort((a, b) => a[0] - b[0] || a[1] - b[1])) peak = Math.max(peak, count += delta)
    const windowMs = elapsed(start, end)
    return { name, capacity: ids.size, held, waiting, requests: requests.length,
      conflicts: requests.filter(r => r.blockedPools?.includes(name)).length,
      reclaimed: requests.filter(r => r.state === 'reclaimed').length,
      peak: Math.max(peak, events.length ? 1 : 0), waitMs, heldMs, windowMs,
      utilization: windowMs ? Math.round(100 * heldMs / (ids.size * windowMs)) : null }
  })
}

// All mutations below run inside the same per-coordinator lock as the task
// store. Waiting on a tool result must never keep that lock.
export function createResourceScheduler(save, shutdown, locked) {
  async function stop(tree, task, entry, state, error) {
    if (task[pending] !== entry) return
    const record = endRequest(entry.record, state)
    task.resourceHistory[task.resourceHistory.length - 1] = record
    try { await save(tree) } catch (failure) { error = failure }
    entry.finish({ status: 'busy', requestId: record.requestId, waitMs: record.waitMs,
      retry: 'Continue independent work, then acquire again before using the resources.' }, error)
  }

  async function drain(tree) {
    const busy = new Set(tree.data.tasks.flatMap(t => t.resourceLease?.resources.map(item => item.id) ?? []))
    // FIFO among requests that can run. A blocked bundle takes no partial
    // allocation and does not prevent another compatible unit being used.
    for (const task of tree.waiters ?? []) {
      const request = task[pending]
      if (!request) continue
      const { signal, active, record } = request
      if (signal.aborted || !active()) {
        await stop(tree, task, request, 'cancelled', signal.reason ?? new Error('Resource request no longer active'))
        continue
      }
      if (record.queuedAt != null && Date.now() >= request.deadline) {
        await stop(tree, task, request, 'timeout')
        continue
      }
      const resources = request.pools.map(pool => ({
        name: pool.name, id: pool.candidates.find(id => !busy.has(id)),
      }))
      const blocked = resources.filter(item => !item.id).map(item => item.name)
      if (blocked.length) {
        if (record.queuedAt == null) {
          record.queuedAt = Date.now()
          record.blockedPools = blocked
          try { await save(tree) } catch (error) {
            task.resourceHistory.pop()
            request.finish(null, error)
          }
        }
        continue
      }
      const since = Date.now()
      const occupancy = Object.fromEntries(resources.map(({ name }) => [name, 1 + tree.data.tasks.filter(
        t => t.coordinatorTaskId === task.coordinatorTaskId && t.resourceLease?.resources.some(resource => resource.name === name)).length]))
      const lease = { leaseId: randomUUID(), requestId: record.requestId, resources, since,
        requestedAt: record.requestedAt, waitMs: record.queuedAt == null ? 0 : elapsed(record.requestedAt, since) }
      const index = task.resourceHistory.length - 1
      task.resourceHistory[index] = { ...record, ...lease, occupancy, state: 'held' }
      task.resourceLease = lease
      try {
        await save(tree)
      } catch (error) {
        delete task.resourceLease
        task.resourceHistory[index] = record
        await stop(tree, task, request, 'interrupted', error)
        continue
      }
      if (signal.aborted || !active()) {
        const held = task.resourceHistory[index]
        task.resourceHistory[index] = endRequest(held, 'cancelled')
        delete task.resourceLease
        try {
          await save(tree)
          request.finish(null, signal.reason ?? new Error('Resource request interrupted'))
        } catch (error) {
          task.resourceLease = lease
          task.resourceHistory[index] = held
          request.finish(null, error)
        }
      } else request.finish({ status: 'acquired', ...lease })
      if (task.resourceLease) for (const item of resources) busy.add(item.id)
    }
  }

  async function request(tree, task, args, signal, active) {
    signal = AbortSignal.any([shutdown, signal].filter(Boolean))
    signal.throwIfAborted()
    if (!task.resourcePools || !active()) throw new Error('No active assignment for exclusive resources')
    const lease = task.resourceLease
    if (args.action === 'release') {
      if (!lease || args.leaseId !== lease.leaseId) throw new Error('Missing, foreign or stale resource lease')
      const previous = task.resourceUse
      const history = task.resourceHistory, held = history?.at(-1)
      const record = endRequest(held ?? lease, 'released')
      if (held) history[history.length - 1] = record
      task.resourceUse = { resources: lease.resources, releasedAt: record.releasedAt, heldMs: record.heldMs,
        waitMs: lease.waitMs ?? 0, count: (previous?.count ?? 0) + 1,
        usedPools: [...new Set([...(previous?.usedPools ?? []), ...lease.resources.map(item => item.name)])] }
      delete task.resourceLease
      try { await save(tree) } catch (error) {
        task.resourceLease = lease
        if (held) history[history.length - 1] = held
        task.resourceUse = previous
        throw error
      }
      await drain(tree)
      return { status: 'released', ...record }
    }
    if (args.action !== 'acquire') throw new Error('Expected acquire or release')
    const names = args.pools ?? task.resourcePools.map(pool => pool.name)
    if (!Array.isArray(names) || !names.length) throw new Error('Specify at least one resource pool')
    const pools = task.resourcePools.filter(pool => names.includes(pool.name))
    if (names.length !== pools.length) throw new Error('Unknown or duplicate resource pool')
    if (lease) {
      if (lease.resources.length !== pools.length || lease.resources.some(item => !names.includes(item.name))) {
        throw new Error('Release the current lease before requesting another set of pools')
      }
      return { status: 'acquired', ...lease }
    }
    if (task[pending]) throw new Error('Resource request already queued')
    const timeout = args.timeoutSeconds ?? 90
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > 120) throw new Error('Invalid resource wait timeout')
    tree.waiters ??= new Set()
    let resolve, timer
    const result = new Promise(complete => { resolve = complete })
    const record = { requestId: randomUUID(), requestedAt: Date.now(), pools: names, state: 'queued' }
    task.resourceHistory ??= []
    task.resourceHistory.push(record)
    const cancel = (state, error) => locked(tree.session.id, () => stop(tree, task, entry, state, error))
    const abort = () => cancel('cancelled', signal.reason)
    const entry = {
      record, since: record.requestedAt, deadline: record.requestedAt + timeout * 1000, pools, signal, active,
      finish(value, error) {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        tree.waiters.delete(task)
        delete task[pending]
        resolve({ value, error })
      },
    }
    task[pending] = entry
    tree.waiters.add(task)
    signal.addEventListener('abort', abort, { once: true })
    await drain(tree)
    if (task[pending]) {
      const remaining = entry.deadline - Date.now()
      if (remaining <= 0) await stop(tree, task, entry, 'timeout')
      else timer = setTimeout(() => cancel('timeout'), remaining)
    }
    return { result }
  }

  function retire(task) {
    const record = task.resourceHistory?.at(-1)
    if (record && (task[pending] || task.resourceLease)) {
      task.resourceHistory[task.resourceHistory.length - 1] = endRequest(record, task.resourceLease ? 'reclaimed' : 'cancelled')
    }
    task[pending]?.finish(null, new Error('Resource task has stopped'))
    delete task.resourceLease
  }
  return { request, drain, retire }
}
