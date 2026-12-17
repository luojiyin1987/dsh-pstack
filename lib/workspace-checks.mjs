import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, realpath, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { projectFingerprint } from './project-checks.mjs'

// Only nested native calls from this runner may use the shell. Retain the
// host's approvals, timeout and sandbox. Never accept shell source from a worker.
const calls = new AsyncLocalStorage()
export function isCheck(exec) {
  const call = calls.getStore()
  return call && call.agent === exec.agent && exec.name === 'bash' && exec.arguments?.command === call.command
}
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const suites = {
  node: 'node --test', npm: 'npm test', check: 'npm run check', integration: 'npm run test:integration',
  e2e: 'npm run test:e2e', pytest: 'python3 -m pytest', cargo: 'cargo test', go: 'go test ./...',
}
export const suiteNames = Object.keys(suites)

export async function requiredSuites(cwd) {
  let manifest
  try { manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
  return ['integration', 'e2e'].filter(name => manifest?.scripts?.['test:' + name])
}

export async function runCheck(tools, exec, cwd, task, suite) {
  if (!suiteNames.includes(suite)) throw new Error('Unknown suite')
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pstack-check-')))
  try {
    let sandbox
    if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
      const profile = '(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (literal "/dev/null") (subpath ' + JSON.stringify(dir) + '))'
      sandbox = '/usr/bin/sandbox-exec -p ' + quote(profile)
    } else if (process.platform === 'linux') {
      sandbox = '/usr/bin/bwrap --die-with-parent --unshare-net --ro-bind / / --dev /dev --proc /proc --bind ' + quote(dir) + ' ' + quote(dir)
    } else throw new Error('No supported read-only test sandbox. Report BLOCKED.')
    const scratch = ['TMPDIR', 'npm_config_cache', 'GOCACHE', 'CARGO_TARGET_DIR'].map(key => key + '=' + quote(dir))
    const command = sandbox + ' /usr/bin/env PYTHONDONTWRITEBYTECODE=1 ' + scratch.join(' ') + ' ' + suites[suite]
    const before = await projectFingerprint(cwd, task.auditLog, task.writeScopes)
    const batch = await calls.run({ agent: exec.agent, command }, () => tools.execute({ agent: exec.agent, signal: exec.signal,
      calls: [{ type: 'tool-call', name: 'bash', id: exec.callId + '-test', arguments: JSON.stringify({
        command, description: 'Run isolated project ' + suite + ' tests', timeoutMs: 120000,
      }) }] }))
    const result = batch.results[0]?.result
    const value = result?.value
    if (!Number.isInteger(value?.exitCode)) throw new Error(result?.error?.message || 'No terminal test result. Report BLOCKED.')
    const after = await projectFingerprint(cwd, task.auditLog, task.writeScopes)
    const full = [value.stdout?.text, value.stderr?.text].filter(Boolean).join('\n')
    const output = full.slice(-2400)
    // "0 tests" / "tests 0" normally proves an empty suite. Cargo prints
    // "running 0 tests" for its empty doc-test target after a passing unit-test
    // run, so only reject it when the run shows no actual passing test line.
    // Classify on the full combined output so a long run cannot hide either
    // marker behind the storage truncation.
    const empty = /\b(?:tests 0|0 tests)\b/i.test(full)
    const cargoPassed = suite === 'cargo' && /^test\s+.+?\.\.\.\s+ok$/im.test(full)
    return { suite, at: Date.now(), output, exitCode: value.exitCode, fingerprint: before,
      passed: before === after && !result.isError && value.exitCode === 0 && !value.timedOut && !value.aborted && !(empty && !cargoPassed) }
  } finally { await rm(dir, { recursive: true, force: true }) }
}
