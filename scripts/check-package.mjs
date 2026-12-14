#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFile, access } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = async name => JSON.parse(await readFile(new URL(name, root), 'utf8'))
const pkg = await read('package.json')
const manifest = await read('dsh-plugin.json')
const lock = await read('package-lock.json')
const client = await readFile(new URL('client.js', root), 'utf8')
assert.equal(client.match(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/)?.[1], pkg.name, 'browser module id must match the installed package name')
assert.equal(manifest.name, pkg.name, 'plugin and npm names must match')
assert.equal(manifest.version, pkg.version, 'plugin and npm versions must match')
assert.equal(lock.version, pkg.version, 'lockfile version must match')
assert.equal(lock.packages[''].version, pkg.version, 'lockfile root version must match')
assert.equal(lock.name, pkg.name, 'lockfile name must match')
assert.equal(pkg.private, undefined, 'package must be publishable')
assert.equal(pkg.publishConfig.access, 'public')
for (const path of [manifest.facets.host.entry, pkg.dsh.bundle.patch]) await access(new URL(path, root))
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, `v${pkg.version}`, 'release tag must be v<package version>')
}
console.log(`${pkg.name}@${pkg.version}: npm, plugin and lockfile metadata agree`)
