#!/usr/bin/env node
/**
 * Acceptance test for scripts/check-decisions.mjs.
 *
 * A checker nobody has tried to fool is a hope, not a gate. This builds a
 * throwaway repository holding a copy of the real log, freezes a baseline, then
 * appends one legal row and six broken ones. Each broken row must be rejected
 * for the stated reason, and the untouched copy must pass.
 *
 *   node scripts/test-check-decisions.mjs
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir, devNull } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const LOG = join(REPO, 'decisions.tsv')

const scratch = mkdtempSync(join(tmpdir(), 'dsh-pstack-decisions-'))
const logPath = join(scratch, 'decisions.tsv')
const baselinePath = join(scratch, '.decisions-baseline')

process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = devNull
delete process.env.GIT_CONFIG_COUNT
delete process.env.GIT_CONFIG

function git(args) {
  return execFileSync('git', args, { cwd: scratch, encoding: 'utf8' })
}

function audit() {
  const result = spawnSync(process.execPath, [join(HERE, 'check-decisions.mjs')], { cwd: scratch, encoding: 'utf8' })
  return { code: result.status ?? 1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

const CASES = [
  {
    name: 'legal append',
    expect: 0,
    row: '2026-12-10T14:05:00+08:00\tchecker\tadded the acceptance test\tthe gate must be provable\tREADME.md:1\tPASS',
  },
  {
    name: 'narrative evidence',
    expect: 0,
    reason: 'prefer a pointer',
    row: '2026-12-10T14:06:00+08:00\tchecker\twrote a sentence instead of a pointer\ttesting\tprovider returned 60 candidates and all bodies loaded\tPASS',
  },
  {
    name: 'missing path',
    expect: 0,
    reason: 'does not resolve',
    row: '2026-12-10T14:07:00+08:00\tchecker\tpointed at nothing\ttesting\tscripts/does-not-exist.mjs\tPASS',
  },
  {
    name: 'line past the end',
    expect: 0,
    reason: 'past the end',
    row: '2026-12-10T14:08:00+08:00\tchecker\tpointed past the end\ttesting\tREADME.md:99999\tPASS',
  },
  {
    name: 'unknown result',
    expect: 0,
    reason: 'not one of the documented result words',
    row: '2026-12-10T14:09:00+08:00\tchecker\tinvented a result\ttesting\tREADME.md:1\tlooks good to me',
  },
  {
    name: 'timestamp without offset',
    expect: 1,
    reason: 'not an ISO8601 instant',
    row: '2026-12-10 14:10:00\tchecker\twrote a local time\ttesting\tREADME.md:1\tPASS',
  },
  {
    name: 'unresolved pull request',
    expect: 0,
    reason: 'cannot be verified offline',
    row: '2026-12-10T14:12:00+08:00\tchecker\tclaimed a pull request\ttesting\tpr:owner/repo#42\tPASS',
  },
  {
    name: 'pull request number zero',
    expect: 0,
    reason: 'prefer a pointer',
    row: '2026-12-10T14:13:00+08:00\tchecker\tused #0\ttesting\tpr:owner/repo#0\tPASS',
  },
  {
    name: 'missing commit',
    expect: 0,
    reason: 'no such commit',
    row: '2026-12-10T14:14:00+08:00\tchecker\tpointed at nothing\ttesting\tcommit:0000000000000000000000000000000000000000\tPASS',
  },
  {
    name: 'no baseline',
    expect: 2,
    reason: 'no baseline',
    removeBaseline: true,
    row: '2026-12-10T14:15:00+08:00\tchecker\twrote without a baseline\ttesting\tREADME.md:1\tPASS',
  },
  {
    name: 'rewritten history',
    expect: 1,
    reason: 'history was rewritten',
    rewrite: (text) => text.replace('accepted', 'approved'),
  },
  {
    name: 'five cells',
    expect: 1,
    reason: 'cells, expected 6',
    row: '2026-12-10T14:11:00+08:00\tchecker\tforgot a column\tREADME.md:1\tPASS',
  },
]

let failures = 0
const report = []

try {
  cpSync(LOG, logPath)
  writeFileSync(join(scratch, 'README.md'), 'scratch repo for the decision-log acceptance test\n')
  git(['init', '-q'])
  git(['add', '-A'])
  git(['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'seed'])
  const baseline = git(['rev-parse', 'HEAD']).trim()
  writeFileSync(baselinePath, `${baseline}\n`)
  git(['add', '-A'])
  git(['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'baseline'])
  const original = readFileSync(logPath, 'utf8')

  for (const testCase of CASES) {
    writeFileSync(logPath, testCase.rewrite === undefined ? original : testCase.rewrite(original))
    if (testCase.row !== undefined) appendFileSync(logPath, `${testCase.row}\n`)
    if (testCase.removeBaseline === true) rmSync(baselinePath, { force: true })
    const result = audit()
    const wrongReason = testCase.reason !== undefined && !result.output.includes(testCase.reason)
    const passed = result.code === testCase.expect && !wrongReason
    if (!passed) failures += 1
    report.push(
      `${passed ? 'ok  ' : 'FAIL'}  ${testCase.name}: exit ${result.code}, expected ${testCase.expect}` +
        (wrongReason ? ` (missing reason: ${testCase.reason})` : ''),
    )
    if (!passed) report.push(result.output.trimEnd())
    if (testCase.removeBaseline === true) writeFileSync(baselinePath, `${baseline}\n`)
  }

  writeFileSync(logPath, original)
  const clean = audit()
  if (clean.code !== 0) {
    failures += 1
    report.push(`FAIL  untouched copy: exit ${clean.code}, expected 0`)
    report.push(clean.output.trimEnd())
  } else {
    report.push('ok    untouched copy: exit 0')
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

console.log(report.join('\n'))
console.log(failures === 0 ? `\nall ${CASES.length + 1} cases behaved` : `\n${failures} case(s) misbehaved`)
process.exit(failures === 0 ? 0 : 1)
