// Workspace release Pill. GitHub Actions owns all registry and Release uploads.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = 'zzalancelot/dsh-pstack'
const first = '0.70.2'
const bootstrap = 'chore: backfill GitHub release v0.70.2'
const log = 'CHANGELOG.md'
const read = file => readFileSync(file, 'utf8')
const json = file => JSON.parse(read(file))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
const requireState = (ok, message) => { if (!ok) throw new Error(message) }
const actions = 'https://github.com/' + repo + '/actions/workflows/publish.yml'

async function checkRelease(tag) {
  const response = await fetch('https://api.github.com/repos/' + repo + '/releases/tags/' + tag,
    { signal: AbortSignal.timeout(15000) })
  requireState(response.ok, tag + ' 尚未确认发布完成 (HTTP ' + response.status + ')。请检查或重跑 ' + actions)
  const release = await response.json()
  requireState(release.tag_name === tag && !release.draft && release.assets.some(asset =>
    asset.name === 'ds-harness-pstack-' + tag.slice(1) + '.tgz' && asset.state === 'uploaded'),
    tag + ' 的安装附件未就绪，请检查 ' + actions)
}

function nextFiles(pkg, previous, changes) {
  const parts = pkg.version.split('.')
  parts[2] = String(Number(parts[2]) + 1)
  const version = parts.join('.')
  const lock = json('package-lock.json')
  const manifest = json('dsh-plugin.json')
  requireState([manifest.version, lock.version, lock.packages[''].version].every(v => v === pkg.version),
    '插件、npm 包与锁文件的版本不一致。')
  pkg.version = lock.version = lock.packages[''].version = manifest.version = version
  const encode = data => JSON.stringify(data, null, 2) + '\n'
  const files = { 'package.json': encode(pkg), 'package-lock.json': encode(lock), 'dsh-plugin.json': encode(manifest) }
  for (const path of ['README.md', 'README.zh.md', 'docs/GUIDE.md', 'docs/GUIDE.zh.md']) {
    const source = read(path)
    requireState(source.includes(pkg.name + '@' + previous), '未找到安装示例 ' + path)
    files[path] = source.replaceAll(pkg.name + '@' + previous, pkg.name + '@' + version)
  }
  const history = read(log)
  requireState(history.startsWith('## v' + previous + '\n'), 'CHANGELOG.md 与当前版本不匹配。')
  files[log] = '## v' + version + '\n\n' + changes + '\n\nInstall / 安装  `' + pkg.name + '@' + version +
    '`\n\n[Full changelog](https://github.com/' + repo + '/compare/v' + previous + '...v' + version + ')\n\n' + history
  return files
}

export async function release({ preview = false, verify = checkRelease,
  firstCommit = 'c9caf061a42959222a3dce4c9759ea9a83f0d44a' } = {}) {
  const clean = () => requireState(!git('status', '--porcelain'), '工作树不干净。请先提交或妥善保存改动，再点击发版。')
  clean()
  requireState(git('branch', '--show-current') === 'main', '仅允许在 main 分支发版。')
  requireState(/^(?:git@github\.com:|https:\/\/github\.com\/)zzalancelot\/dsh-pstack(?:\.git)?$/i.test(git('config', '--get', 'remote.origin.url')),
    'origin 不是目标仓库 zzalancelot/dsh-pstack。')
  const pkg = json('package.json')
  const current = pkg.version
  requireState(pkg.name === 'ds-harness-pstack' && /^\d+\.\d+\.\d+$/.test(current), '包名或版本号不正确。')
  const head = git('rev-parse', 'HEAD')
  const refs = new Map(git('ls-remote', '--refs', 'origin', 'refs/heads/main', 'refs/tags/v*')
    .split('\n').map(line => line.split('\t').reverse()))
  const main = refs.get('refs/heads/main')
  requireState(main, '无法确认远程 main。')
  try { git('merge-base', '--is-ancestor', main, head) }
  catch { throw new Error('请先同步 origin/main，确认历史完整后再发版。') }
  const tag = 'v' + current
  const existing = refs.get('refs/tags/' + tag)
  const subject = git('log', '-1', '--format=%s')
  let backfill = false
  let files
  if (existing) {
    await verify(tag)
    git('merge-base', '--is-ancestor', existing, head)
    requireState(existing !== head && subject !== bootstrap, '当前版本已发布，没有新的提交。')
    const changes = git('log', '--no-merges', '--format=- %s (%h)', existing + '..' + head)
      .split('\n').filter(line => line && !line.startsWith('- ' + bootstrap + ' (')).join('\n')
    requireState(changes, '没有新的发布内容。')
    files = nextFiles(pkg, current, changes)
  } else if (current === first) {
    backfill = true
    git('merge-base', '--is-ancestor', firstCommit, head)
    if (!existsSync(log)) files = { [log]: read('.github/first-release.md') }
    else requireState(subject === bootstrap && main !== head, '首次发版已请求。请检查或重跑 ' + actions)
  } else {
    // A rejected atomic push leaves the prepared release commit on main.
    requireState(subject === 'chore: release ' + tag && main !== head && read(log).startsWith('## ' + tag + '\n'),
      '缺少对应远程标签，请先检查上次发布。')
  }
  const target = 'v' + pkg.version
  requireState(!refs.has('refs/tags/' + target), target + ' 标签已存在，停止发布。')
  console.log(backfill ? '补发 GitHub Release v0.70.2，沿用原 npm 包。' : '提交发版请求 ' + target)
  if (preview) return
  clean()
  requireState(git('rev-parse', 'HEAD') === head, '当前提交已变化，请重新发版。')
  if (files) {
    for (const [path, content] of Object.entries(files)) writeFileSync(path, content)
    git('add', '--', ...Object.keys(files))
    git('commit', '-m', backfill ? bootstrap : 'chore: release ' + target, '--', ...Object.keys(files))
  }
  clean()
  const commit = git('rev-parse', 'HEAD')
  // Only push this commit and its own tag. Never trigger the historical v0.70.2 workflow.
  git('push', '--atomic', 'origin', commit + ':refs/heads/main',
    ...(backfill ? [] : [commit + ':refs/tags/' + target]))
  console.log('已推送 ' + target + ' 的发版请求，最终结果请查看 ' + actions)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireState(!process.argv[2] || process.argv[2] === '--dry-run', 'Usage: node scripts/release.mjs [--dry-run]')
    await release({ preview: process.argv[2] === '--dry-run' })
  } catch (error) {
    console.error('发版停止：' + error.message)
    process.exitCode = 1
  }
}
