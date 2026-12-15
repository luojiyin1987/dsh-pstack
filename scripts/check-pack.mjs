#!/usr/bin/env node
/** Pack the real artifact, install it without the checkout, then load every skill. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const destination = resolve(root, 'artifacts')
const temporary = await mkdtemp(join(tmpdir(), 'dsh-pstack-pack-'))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (command, args, cwd, env = process.env) => execFileSync(command, args, {
  cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
})
try {
  await mkdir(destination, { recursive: true })
  // npm versions mix lifecycle stdout into --json. Run the same prepack hook
  // explicitly, then suppress its duplicate execution while collecting the report.
  process.stdout.write(run(npm, ['run', 'prepack'], root))
  const report = JSON.parse(run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', destination], root))
  assert.equal(report.length, 1)
  const packed = report[0]
  const paths = new Set(packed.files.map(file => file.path))
  for (const required of ['index.js', 'client.js', 'dsh-plugin.json', 'cordis.patch.yml',
    'icon.svg', 'assets/registry.json', 'assets/avatar/lauren-tan-original.gif', 'LICENSE', 'NOTICE', 'LICENSES/pstack-MIT.txt',
    'locale/en.json', 'locale/zh.json', 'docs/GUIDE.md', 'docs/GUIDE.zh.md']) {
    assert.ok(paths.has(required), `missing package file: ${required}`)
  }
  for (const path of paths) {
    assert.ok(!/(^|\/)(node_modules|\.git|\.github|\.audit|\.pstack|artifacts)(\/|$)/.test(path), `unexpected packaged directory: ${path}`)
    assert.ok(!/(^|\/)(\.env(?:\..*)?|\.npmrc|\.DS_Store)$/.test(path), `unexpected local file: ${path}`)
  }
  const tarball = join(destination, packed.filename)
  await writeFile(join(temporary, 'package.json'), '{"private":true,"type":"module"}\n')
  run(npm, ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', tarball], temporary)
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const installed = join(temporary, 'node_modules', pkg.name)
  for (const script of ['check-assets.mjs', 'check-links.mjs', 'check-client.mjs']) {
    process.stdout.write(run(process.execPath, [join(installed, 'scripts', script)], temporary))
  }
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
    for (const specifier of ['${pkg.name}/client', '${pkg.name}/icon', '${pkg.name}/cordis.patch.yml']) {
      await readFile(new URL(import.meta.resolve(specifier)));
    }
    console.log(pkg.name + ': loaded ' + entries.length + ' skills from installed tarball');
  `)
  process.stdout.write(run(process.execPath, [join(temporary, 'smoke.mjs')], temporary,
    { ...process.env, DSH_HOME: join(temporary, 'dsh-home') }))
  await writeFile(join(destination, 'package-report.json'), JSON.stringify(packed, null, 2) + '\n')
  console.log(`Verified ${tarball} (${packed.entryCount} files, ${packed.size} bytes)`)
} finally {
  await rm(temporary, { recursive: true, force: true })
}
