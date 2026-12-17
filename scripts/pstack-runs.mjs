import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicRun, runDirectory, sumTokens } from '../lib/run-ledger.mjs'

const cwd = process.cwd()
const dir = runDirectory(cwd)
// Some package managers forward npm's argument separator to the script.
const [command = 'list', first, second] = process.argv.slice(process.argv[2] === '--' ? 3 : 2)
const usage = 'Usage: npm run runs -- list | show ID | diff OLD NEW | export ID'
const count = tokens => tokens?.total ?? '?'
const summary = run => [run.taskId, new Date(run.started).toISOString(), run.rootSession,
  run.sessions[0].status, count(run.tokens) + ' tokens', run.sessions.length + ' sessions',
  run.complete ? 'complete' : 'INCOMPLETE ' + run.issues.join(', ')].join('  ')

async function read(key) {
  if (!key || !/^[\w-]+$/.test(key)) throw Error(usage)
  const run = JSON.parse(await readFile(join(dir, key + '.json'), 'utf8'))
  if (run.version !== 1 || run.taskId !== key || !run.sessions?.length || !Array.isArray(run.issues)) {
    throw Error('Invalid run ' + key)
  }
  return run
}

const route = call => call.provider + '/' + call.model + '@' + call.effort + (call.identity === 'hint' ? ' (hint)' : '')
function analyze(run) {
  const groups = new Map(), path = [], names = new Map(), roles = new Map()
  function add(key, calls) {
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(...calls)
  }
  for (const row of run.sessions) {
    const label = row.role + '/' + row.preset
    roles.set(label, (roles.get(label) ?? 0) + 1)
    const slot = label + '#' + roles.get(label)
    names.set(row.id, slot)
    add('session ' + slot, row.calls)
    for (const call of row.calls) add('route ' + route(call), [call])
    const steps = new Map()
    for (const tool of row.tools) {
      const match = tool.turn !== null && tool.step !== null &&
        row.calls.findLast(call => call.turn === tool.turn && call.step === tool.step)
      if (!match) add('tool ' + tool.name, [])
      else {
        if (!steps.has(match)) steps.set(match, [])
        steps.get(match).push(tool.name)
      }
    }
    for (const [call, tools] of steps) add('tool ' + tools.join('+'), [call])
    path.push([slot, names.get(row.parentSession), row.status, row.calls.map(call => [route(call), call.kind]),
      row.tools, row.skills, row.retries])
  }
  return { groups, path: JSON.stringify([path, run.workers.map(w => [w.status, !!w.retryOf])]) }
}

function show(run) {
  console.log(summary(run))
  console.log('Tokens', run.tokens ?? 'unknown')
  for (const worker of run.workers) console.log('Workspace', worker.taskId, worker.batchId, worker.sessionId ?? '-', worker.status, 'retry of', worker.retryOf ?? '-')
  for (const row of run.sessions) {
    console.log(row.role, row.id, 'parent', row.parentSession ?? '-', 'preset', row.preset, 'task', row.taskId,
      row.batchId ?? '', row.status, row.calls.length, 'model calls,', row.retries.length, 'retries')
    console.log('  verification', row.verification.join('/') || '?', 'closeout', row.closeout.join('/') || '?')
    console.log('  skills', row.skills.map(s => s.kind + '/' + s.name).join(', ') || 'unknown')
    console.log('  tools', row.tools.map(t => t.name + '/' + t.outcome).join(', ') || '-')
  }
  console.log('Tokens by group (tool = issuing model step, shared steps grouped)')
  for (const [key, calls] of analyze(run).groups) console.log(key, count(sumTokens(calls)), '(' + calls.length + ' steps)')
}

function diff(old, next) {
  const a = analyze(old), b = analyze(next)
  console.log(summary(old), '\n' + summary(next))
  console.log(a.path === b.path ? 'Observed paths match' : 'Execution paths differ — token changes may reflect different work')
  const delta = (label, x, y) => {
    const change = x == null || y == null ? '?' : (y > x ? '+' : '') + (y - x)
    console.log(label, x ?? '?', '→', y ?? '?', 'delta', change)
  }
  for (const key of ['total','input','output','cacheRead','cacheWrite']) delta(key, old.tokens?.[key], next.tokens?.[key])
  for (const role of ['subagent', 'worker']) {
    const size = run => run.sessions.filter(row => row.role === role).length
    delta(role + 's', size(old), size(next))
  }
  for (const key of ['calls', 'tools', 'retries']) {
    const size = run => run.sessions.reduce((n, row) => n + row[key].length, 0)
    delta(key, size(old), size(next))
  }
  console.log('Tool tokens reflect issuing model steps only. Partial runs show observed subtotals.')
  for (const key of new Set([...a.groups.keys(), ...b.groups.keys()])) {
    const value = groups => groups.has(key) ? sumTokens(groups.get(key))?.total : 0
    delta(key, value(a.groups), value(b.groups))
  }
}

try {
  if (command === 'list') {
    const files = await readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    const runs = []
    for (const file of files.filter(name => name.endsWith('.json'))) {
      try {
        const run = await read(file.slice(0, -5))
        runs.push({ time: run.started, line: summary(run) })
      } catch { console.error('Unreadable run', file) }
    }
    for (const run of runs.sort((a,b) => b.time - a.time)) console.log(run.line)
    if (!runs.length) console.log('No runs for this workspace')
  } else if (command === 'show') show(await read(first))
  else if (command === 'diff') diff(await read(first), await read(second))
  else if (command === 'export') console.log(await atomicRun(join(cwd, '.pstack', 'runs'), await read(first)))
  else throw Error(usage)
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Corrupt run JSON' : error.message)
  process.exitCode = 1
}
