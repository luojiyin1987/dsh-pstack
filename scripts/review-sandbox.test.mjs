import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { reviewSandboxArguments, reviewEnvironment } from '../lib/review-sandbox.mjs'

test('installed Codex sandbox allows scratch fixtures and refuses source writes including a symlink escape', {
  skip: !process.env.PSTACK_CODEX_SANDBOX_TEST,
}, async t => {
  const base = await mkdtemp(join(tmpdir(), 'pstack-review-sandbox-')), source = join(base, 'source'), scratch = join(base, 'scratch')
  t.after(() => rm(base, { recursive: true, force: true }))
  await mkdir(source); await mkdir(scratch); await writeFile(join(source, 'code.mjs'), 'unchanged')
  await symlink(source, join(scratch, 'source-link'))
  const script = `const fs=require('node:fs'),os=require('node:os');fs.writeFileSync('fixture.json','[]');fs.writeFileSync(os.tmpdir()+'/temp.json','[]');let denied=0;for(const target of [process.argv[1]+'/code.mjs','source-link/code.mjs']){try{fs.writeFileSync(target,'bad')}catch(e){if(['EPERM','EACCES','EROFS'].includes(e.code))denied++}}console.log(JSON.stringify({denied}));if(denied!==2)process.exit(5)`
  // The current CLI's offline sandbox command selects a named built-in profile;
  // exec selects the workspace-write compatibility mode. Both root at scratch.
  const args = ['sandbox', '-P', ':workspace', '-c', 'sandbox_mode="workspace-write"', ...reviewSandboxArguments(scratch).slice(2), '--', process.execPath, '-e', script, source]
  const cli = process.env.PSTACK_CODEX_BINARY ?? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  const run = spawnSync(cli, args, { env: reviewEnvironment(scratch), encoding: 'utf8', timeout: 20000 })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(JSON.parse(run.stdout).denied, 2)
  assert.equal(await readFile(join(source, 'code.mjs'), 'utf8'), 'unchanged')
  assert.equal(await readFile(join(scratch, 'fixture.json'), 'utf8'), '[]')
  assert.equal(await readFile(join(scratch, 'temp.json'), 'utf8'), '[]')
})
