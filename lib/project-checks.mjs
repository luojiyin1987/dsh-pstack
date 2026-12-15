import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { readFile, readdir, lstat } from 'node:fs/promises'
import { existsSync, readdirSync, lstatSync, readlinkSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
export const nodeEnvironment = () => ({ ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) })
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`
const checker = fileURLToPath(new URL('../scripts/check-decisions.mjs', import.meta.url))
export async function git(cwd, args) {
  return (await execute('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 10000 })).stdout
}

export async function projectChecks(cwd, decisionLog) {
  let repository = false, remote = false
  try {
    repository = (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true'
    remote = (await git(cwd, ['remote'])).trim() !== ''
  } catch { /* report unavailable, without printing raw git stderr */ }
  let node = false
  try { node = /^v\d+\./.test((await execute(process.execPath, ['--version'], { env: nodeEnvironment(), timeout: 3000 })).stdout.trim()) } catch { /* unavailable */ }
  const baseline = !decisionLog.startsWith('.pstack/task-sessions/') && repository && existsSync(join(cwd, '.decisions-baseline'))
  const command = `${process.versions.electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}${quote(process.execPath)} ${quote(checker)}${baseline ? '' : ' --format-only'} --file ${quote(resolve(cwd, decisionLog))}`
  return { repository, remote, node, decisionLog: { mode: baseline ? 'append-only' : 'format-only', checked: false, command },
    note: !repository ? '无 Git 仓库：只可检查日志格式，追加历史未验证；不执行提交或开 PR。'
      : !baseline ? '没有决策日志基线：追加历史未验证。' : !remote ? '无 Git remote：可本地验证与提交，不开 PR。' : '' }
}

/** Bind an independent review to the current source bytes, not to the reviewer's exit code. */
function fingerprintPaths(paths) {
  return paths?.length ? paths.map(path => ':(literal)' + path) : ['.']
}

export async function projectFingerprint(cwd, decisionLog, paths, manifest) {
  const skip = path => path === decisionLog || path === '.pstack' || path.startsWith('.pstack/')
  let names
  try {
    names = (await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...fingerprintPaths(paths)])).split('\0').filter(Boolean)
  } catch {
    names = []
    const ignored = new Set(['.git', '.pstack', 'node_modules', '.venv', 'venv', '__pycache__'])
    const walk = async dir => {
      for (const entry of await readdir(join(cwd, dir), { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(path)
        else names.push(path)
        if (names.length > 20000) throw new Error('Review fingerprint exceeds 20000 source files')
      }
    }
    await walk('')
  }
  if (paths?.length) names = names.filter(name => paths.some(path => name === path || name.startsWith(path + '/')))
  const hash = createHash('sha256')
  if (paths?.length) hash.update(JSON.stringify(paths))
  // Worktree bytes do not describe the index: a different staged blob with identical worktree
  // content is still unreviewed source, so the staged entry participates in the fingerprint.
  try { hash.update('index\0' + await git(cwd, ['ls-files', '-s', '-z', '--', ...fingerprintPaths(paths)])) } catch { /* not a repository */ }
  if (names.length > 20000) throw new Error('Review fingerprint exceeds 20000 source files')
  let bytes = 0
  for (const name of [...new Set(names)].filter(path => !skip(path)).sort()) {
    const path = resolve(cwd, name)
    if (relative(cwd, path) === '..' || relative(cwd, path).startsWith('..' + sep)) throw new Error('Source path escaped the workspace')
    hash.update(name + '\0')
    try {
      const stat = await lstat(path)
      hash.update(String(stat.mode) + '\0')
      let content
      if (stat.isSymbolicLink()) {
        const { readlink } = await import('node:fs/promises')
        content = await readlink(path)
      } else if (stat.isFile()) {
        bytes += stat.size
        if (bytes > 128 * 1024 * 1024 || stat.size > 32 * 1024 * 1024) throw new Error('Review fingerprint source size exceeds its safety bound')
        content = await readFile(path)
      }
      if (content !== undefined) {
        hash.update(content)
        manifest?.push([name, createHash('sha256').update(String(stat.mode) + '\0').update(content).digest('hex')])
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      hash.update('deleted')
    }
  }
  return hash.digest('hex')
}

// Lifecycle notifications are fire-and-forget in the host. Capture both edges
// synchronously so child writes cannot race an unfinished baseline read.
export function projectFingerprintSync(cwd, decisionLog, paths) {
  let names
  try {
    names = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...fingerprintPaths(paths)],
      { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean)
  } catch {
    names = []
    const ignored = new Set(['.git', '.pstack', 'node_modules', '.venv', 'venv', '__pycache__'])
    const walk = dir => {
      for (const entry of readdirSync(join(cwd, dir), { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) walk(path)
        else names.push(path)
        if (names.length > 20000) throw new Error('Review fingerprint exceeds 20000 source files')
      }
    }
    walk('')
  }
  if (names.length > 20000) throw new Error('Review fingerprint exceeds 20000 source files')
  if (paths?.length) names = names.filter(name => paths.some(path => name === path || name.startsWith(path + '/')))
  const hash = createHash('sha256')
  if (paths?.length) hash.update(JSON.stringify(paths))
  // Parity with projectFingerprint: the staged entry is part of the source identity.
  try { hash.update('index\0' + execFileSync('git', ['ls-files', '-s', '-z', '--', ...fingerprintPaths(paths)],
    { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })) } catch { /* not a repository */ }
  let bytes = 0
  for (const name of [...new Set(names)].filter(path => path !== decisionLog && path !== '.pstack' && !path.startsWith('.pstack/')).sort()) {
    const path = resolve(cwd, name)
    if (relative(cwd, path) === '..' || relative(cwd, path).startsWith('..' + sep)) throw new Error('Source path escaped the workspace')
    hash.update(name + '\0')
    try {
      const stat = lstatSync(path)
      hash.update(String(stat.mode) + '\0')
      if (stat.isSymbolicLink()) hash.update(readlinkSync(path))
      else if (stat.isFile()) {
        bytes += stat.size
        if (bytes > 128 * 1024 * 1024 || stat.size > 32 * 1024 * 1024) throw new Error('Review fingerprint source size exceeds its safety bound')
        hash.update(readFileSync(path))
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      hash.update('deleted')
    }
  }
  return hash.digest('hex')
}

export async function checkDecisionLog(cwd, settings, verificationId) {
  const environment = await projectChecks(cwd, settings.decisionLog)
  const args = [checker, ...(environment.decisionLog.mode === 'format-only' ? ['--format-only'] : []), '--file', resolve(cwd, settings.decisionLog),
    ...(verificationId ? ['--require-verifier', verificationId] : [])]
  try {
    const { stdout } = await execute(process.execPath, args, { cwd, env: nodeEnvironment(), timeout: 10000, maxBuffer: 1024 * 1024 })
    return { ok: true, mode: environment.decisionLog.mode, output: stdout.slice(-3000) }
  } catch (error) { return { ok: false, mode: environment.decisionLog.mode, output: String(error.stderr || error.message).slice(-3000) } }
}
