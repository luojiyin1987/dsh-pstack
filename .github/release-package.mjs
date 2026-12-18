import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const [action, version] = process.argv.slice(2)
assert.match(version, /^\d+\.\d+\.\d+$/)
assert.ok(['publish', 'attach', 'source'].includes(action))
const name = 'ds-harness-pstack'
const file = name + '-' + version + '.tgz'
const path = 'artifacts/' + file
const registry = 'https://registry.npmjs.org/' + name
const hash = data => 'sha512-' + createHash('sha512').update(data).digest('base64')
const backfill = version === '0.70.2'
const expected = backfill
  ? 'sha512-8322qfHqwfIwAk8Z0gF5cFkMoPIPLxs0sRopGLzkpWH7V8xssLMjHBI1/HIMme24hRLYAKzyuBh6LLtiO7DKJw=='
  : hash(readFileSync(path))

// A failed lookup is not permission to publish. Only an explicit 404 is.
async function registered() {
  const response = await fetch(registry + '/' + version, { signal: AbortSignal.timeout(15000) })
  if (response.status === 404) return false
  assert.ok(response.ok, 'npm lookup failed: ' + response.status)
  const pkg = await response.json()
  assert.equal(pkg.name, name)
  assert.equal(pkg.version, version)
  assert.equal(pkg.dist.integrity, expected, 'npm already has different bytes for this version')
  return true
}

if (action === 'publish') {
  assert.ok(!backfill, 'Never republish 0.70.2')
  if (!(await registered())) {
    const [major, minor, patch] = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim().split('.').map(Number)
    assert.ok(major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))), 'Trusted publishing needs npm >= 11.5.1')
    execFileSync('npm', ['publish', path, '--provenance', '--access', 'public'], { stdio: 'inherit' })
  }
} else {
  for (let retry = 0; !(await registered()); retry++) {
    assert.ok(!backfill && retry < 10, 'Published version missing from npm')
    await delay(5000)
  }
  if (backfill) {
    const response = await fetch(registry + '/-/' + file, { signal: AbortSignal.timeout(60000) })
    assert.ok(response.ok, 'Cannot download original npm package')
    const original = Buffer.from(await response.arrayBuffer())
    assert.equal(hash(original), expected)
    writeFileSync(path, original)
  }
}

if (action === 'attach') {
  const notes = readFileSync('CHANGELOG.md', 'utf8').split(/\n## v\d+\.\d+\.\d+\n/)[0]
  assert.ok(notes.startsWith('## v' + version + '\n'), 'Missing changelog entry for this release')
  writeFileSync('artifacts/notes.md', notes.slice(notes.indexOf('\n')).trim() + '\n')
}
