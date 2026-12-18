#!/usr/bin/env node
/** Pack the real artifact, install it without the checkout, then load every skill. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const destination = resolve(root, 'artifacts')
const temporary = await mkdtemp(join(tmpdir(), 'dsh-pstack-pack-'))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (command, args, cwd, env = process.env) => execFileSync(command, args, {
  cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
})
const github = process.argv[2] === '--github'
const upstream = 'ds-harness-pstack'
const scoped = '@zzalancelot/' + upstream

// Repackage only the verified tarball. The checkout and the npm / Release
// artifact must retain their original identities.
async function prepareMirror(version) {
  assert.match(version, /^\d+\.\d+\.\d+$/)
  run('tar', ['-xzf', join(destination, upstream + '-' + version + '.tgz')], temporary)
  const dir = join(temporary, 'package')
  for (const file of ['package.json', 'dsh-plugin.json']) {
    const path = join(dir, file)
    const manifest = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(manifest.name, upstream)
    assert.equal(manifest.version, version)
    manifest.name = scoped
    if (file === 'package.json') {
      manifest.repository = { type: 'git', url: 'https://github.com/zzalancelot/dsh-pstack.git' }
      manifest.publishConfig = { registry: 'https://npm.pkg.github.com', access: 'public', provenance: false }
    }
    await writeFile(path, JSON.stringify(manifest, null, 2) + '\n')
  }
  const patch = join(dir, 'cordis.patch.yml')
  const rows = await readFile(patch, 'utf8')
  const reference = /^([ \t]*name: ')ds-harness-pstack(\/[^']*)?'/gm
  const names = [...rows.matchAll(reference)]
  assert.deepEqual(names.map(match => match[2] || '').sort(), ['', '/native-delegate', '/research-policy'])
  await writeFile(patch, rows.replace(reference, "$1" + scoped + "$2'"))
  const client = join(dir, 'client.js')
  const source = await readFile(client, 'utf8')
  assert.ok(source.includes("id: '" + upstream + "'") && source.includes("const bundle of ['" + upstream + "'"))
  await writeFile(client, source
    .replace("id: '" + upstream + "'", "id: '" + scoped + "'")
    .replace("const bundle of ['" + upstream + "'", "const bundle of ['" + scoped + "', '" + upstream + "'"))
  return dir
}

try {
  await mkdir(destination, { recursive: true })
  const source = github ? await prepareMirror(process.argv[3]) : root
  // npm versions mix lifecycle stdout into --json. Run the same prepack hook
  // explicitly, then suppress its duplicate execution while collecting the report.
  if (!github) process.stdout.write(run(npm, ['run', 'prepack'], root))
  // Some bundled runtimes expose pnpm through a command named npm. Probe the
  // actual pack command, which can differ from the parent script launcher.
  const pnpm = /Usage:\s+pnpm pack/i.test(run(npm, ['pack', '--help'], root))
  const report = JSON.parse(run(npm, ['pack', pnpm ? '--config.ignore-scripts=true' : '--ignore-scripts',
    '--json', '--pack-destination', destination], source))
  if (!pnpm) assert.equal(report.length, 1)
  const packed = pnpm ? report : report[0]
  packed.filename = basename(packed.filename)
  const tarball = join(destination, packed.filename)
  const bytes = await readFile(tarball)
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  if (pnpm) Object.assign(packed, { size: bytes.length, entryCount: packed.files.length, integrity })
  else assert.equal(packed.integrity, integrity, 'packed artifact integrity mismatch')
  const paths = new Set(packed.files.map(file => file.path))
  for (const required of ['index.js', 'client.js', 'dsh-plugin.json', 'cordis.patch.yml',
    'lib/workspace-full.mjs', 'lib/workspace-goals.mjs', 'lib/workspace-checks.mjs', 'lib/workspace-approvals.mjs',
    'icon.svg', 'assets/registry.json', 'assets/avatar/lauren-tan-original.gif', 'LICENSE', 'NOTICE', 'LICENSES/pstack-MIT.txt',
    'locale/en.json', 'locale/zh.json', 'docs/GUIDE.md', 'docs/GUIDE.zh.md']) {
    assert.ok(paths.has(required), `missing package file: ${required}`)
  }
  for (const path of paths) {
    assert.ok(!/(^|\/)(node_modules|\.git|\.github|\.audit|\.pstack|artifacts)(\/|$)/.test(path), `unexpected packaged directory: ${path}`)
    assert.ok(!/(^|\/)(\.env(?:\..*)?|\.npmrc|\.DS_Store)$/.test(path), `unexpected local file: ${path}`)
  }
  await writeFile(join(temporary, 'package.json'), '{"private":true,"type":"module"}\n')
  const install = pnpm
    ? ['add', '--offline', '--ignore-scripts', '--store-dir', join(temporary, 'store'), tarball]
    : ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', tarball]
  run(npm, install, temporary)
  const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  const installed = join(temporary, 'node_modules', pkg.name)
  const plugin = JSON.parse(await readFile(join(installed, 'dsh-plugin.json'), 'utf8'))
  assert.equal(plugin.name, pkg.name)
  assert.equal(plugin.version, pkg.version)
  const patch = await readFile(join(installed, 'cordis.patch.yml'), 'utf8')
  for (const suffix of ['', '/native-delegate', '/research-policy']) {
    assert.ok(patch.includes("name: '" + pkg.name + suffix + "'"), 'Invalid Cordis plugin reference ' + suffix)
  }
  for (const script of ['check-assets.mjs', 'check-links.mjs', 'check-client.mjs']) {
    process.stdout.write(run(process.execPath, [join(installed, 'scripts', script)], temporary))
  }
  process.stdout.write(run(process.execPath, ['--test', '--test-name-pattern=^Full ',
    join(installed, 'scripts/workspace-tasks.test.mjs')], temporary))
  await writeFile(join(temporary, 'smoke.mjs'), `
    import assert from 'node:assert/strict';
    import { readFile, access } from 'node:fs/promises';
    import { apply } from '${pkg.name}';
    import pkg from '${pkg.name}/package.json' with { type: 'json' };
    let provider;
    apply({ get: () => undefined, skills: { registerProvider: factory => { provider = factory(); } } }, {});
    const entries = await provider.list();
    assert.ok(entries.some(entry => entry.name === 'pstack'));
    for (const entry of entries) {
      const skill = await provider.get(entry);
      assert.ok(skill.content.length > 0, entry.name);
      await access(skill.resourceBase.path);
    }
    for (const specifier of ['${pkg.name}/client', '${pkg.name}/icon', '${pkg.name}/cordis.patch.yml',
      '${pkg.name}/native-delegate', '${pkg.name}/research-policy']) {
      await readFile(new URL(import.meta.resolve(specifier)));
    }
    console.log(pkg.name + ': loaded ' + entries.length + ' skills from installed tarball');
  `)
  process.stdout.write(run(process.execPath, [join(temporary, 'smoke.mjs')], temporary,
    { ...process.env, DSH_HOME: join(temporary, 'dsh-home') }))
  await writeFile(join(destination, github ? 'github-package-report.json' : 'package-report.json'), JSON.stringify(packed, null, 2) + '\n')
  console.log(`Verified ${tarball} (${packed.entryCount} files, ${packed.size} bytes)`)
} finally {
  await rm(temporary, { recursive: true, force: true })
}
