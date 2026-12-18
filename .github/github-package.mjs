// The GitHub job gets packages:write only for uploading the already tested copy.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const registry = 'https://npm.pkg.github.com'
const name = '@zzalancelot/ds-harness-pstack'
const version = process.argv[2]
assert.match(version, /^\d+\.\d+\.\d+$/)
assert.ok(process.env.NODE_AUTH_TOKEN, 'GitHub Packages requires a workflow token')
const report = JSON.parse(readFileSync('artifacts/github-package-report.json', 'utf8'))
assert.equal(report.name, name)
assert.equal(report.version, version)
assert.equal(report.filename, 'zzalancelot-ds-harness-pstack-' + version + '.tgz')
const path = 'artifacts/' + report.filename
const hash = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64')
assert.equal(hash(readFileSync(path)), report.integrity, 'Scoped archive changed after verification')

function request(url) {
  assert.equal(new URL(url).origin, registry)
  return fetch(url, {
    headers: { authorization: 'Bearer ' + process.env.NODE_AUTH_TOKEN, 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(30000),
  })
}

async function lookup() {
  const response = await request(registry + '/' + name.replace('/', '%2f'))
  if (response.status === 404) return {}
  assert.ok(response.ok, 'GitHub Packages lookup failed: ' + response.status)
  const metadata = await response.json()
  assert.equal(metadata.name, name)
  const published = metadata.versions[version]
  if (!published) return { latest: metadata['dist-tags']?.latest }
  assert.equal(published.name, name)
  assert.equal(published.version, version)
  let integrity = published.dist.integrity
  if (!integrity?.startsWith('sha512-')) {
    const archive = await request(published.dist.tarball)
    assert.ok(archive.ok, 'Cannot verify the existing GitHub package')
    integrity = hash(Buffer.from(await archive.arrayBuffer()))
  }
  assert.equal(integrity, report.integrity, 'GitHub Packages has different bytes for this version')
  return { verified: true }
}

const previous = await lookup()
if (!previous.verified) {
  // Backfilling an older package must not move the latest tag backwards.
  const older = previous.latest && version.localeCompare(previous.latest, 'en', { numeric: true }) < 0
  execFileSync('npm', ['publish', path, '--registry=' + registry, '--ignore-scripts',
    '--access=public', '--provenance=false', '--tag=' + (older ? 'historical' : 'latest')], { stdio: 'inherit' })
  for (let retry = 0; !(await lookup()).verified; retry++) {
    assert.ok(retry < 10, 'GitHub Packages version is not visible after publish')
    await delay(5000)
  }
}
console.log('Verified ' + name + '@' + version + ' on GitHub Packages')
