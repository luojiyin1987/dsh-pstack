import { join } from 'node:path'
import { homedir } from 'node:os'
import { reviewSandboxArguments } from './review-sandbox.mjs'

/** Reviewers with a proven read-only invocation and a strict output parser. */
export const SUPPORTED_REVIEWERS = ['codex', 'cursor']

export const supportsIndependentReview = id => SUPPORTED_REVIEWERS.includes(id)

/**
 * Cursor resolves its config directory in ../cursor-config/dist/paths.js exactly as
 * CURSOR_CONFIG_DIR (when nonempty after trim) → XDG_CONFIG_HOME/cursor (when
 * XDG_CONFIG_HOME is set) → ~/.cursor, and reads cli-config.json from that directory.
 */
function cursorConfigDir() {
  const dir = process.env.CURSOR_CONFIG_DIR
  if (dir?.trim()) return dir
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg?.trim() ? join(xdg, 'cursor') : join(homedir(), '.cursor')
}

/**
 * Settings the reviewer reads from disk change the answer while its executable and
 * environment stay put. Codex keeps those in config.toml under CODEX_HOME; Cursor
 * keeps its CLI configuration in cli-config.json under its resolved config
 * directory (CURSOR_CONFIG_DIR, then XDG_CONFIG_HOME/cursor, then ~/.cursor). Only
 * the configuration file is hashed, never the run history that every review rewrites.
 */
export function reviewerConfigurationPath(name) {
  if (name === 'codex') return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml')
  if (name === 'cursor') return join(cursorConfigDir(), 'cli-config.json')
  return ''
}

/**
 * How to invoke a reviewer. Codex receives the prompt over stdin and writes its
 * structured verdict to an output file guarded by --output-schema. Cursor has no
 * --output-schema/--output-last-message, so it prints one JSON envelope to stdout;
 * the prompt is a positional argument and stdin stays unused.
 *
 * The path placeholders keep this function side-effect free: callers pass the real
 * scratch, schema, output and source paths, while cache identity uses empty ones.
 */
export function buildReviewerInvocation(name, { scratch, schemaPath, outputPath, sourceRoot }) {
  if (name === 'codex') {
    return {
      args: ['exec', ...reviewSandboxArguments(scratch), '--json', '--ephemeral', '--skip-git-repo-check', '--color', 'never',
        '--output-schema', schemaPath, '--output-last-message', outputPath, '-'],
      promptOverStdin: true,
      captureStdout: false,
    }
  }
  if (name === 'cursor') {
    return {
      // `--mode ask` is read-only by contract (no edits). `--sandbox enabled` and
      // `--trust` keep the run non-interactive without granting edit access, and
      // unlike --yolo/--force they do not auto-approve commands.
      args: ['-p', '--mode', 'ask', '--sandbox', 'enabled', '--trust', '--output-format', 'json', '--workspace', sourceRoot],
      promptOverStdin: false,
      captureStdout: true,
    }
  }
  return null
}

const parseJson = text => { try { return JSON.parse(String(text ?? '').trim()) } catch { return null } }
const isVerdict = value => ['PASS', 'ISSUES', 'BLOCKED'].includes(value)

/** A finding must be exactly the REVIEW_SCHEMA shape: title + evidence, nothing else. */
const isFinding = finding => finding !== null && typeof finding === 'object' && !Array.isArray(finding)
  && Object.keys(finding).length === 2 && typeof finding.title === 'string' && typeof finding.evidence === 'string'

/** Cursor has no --output-schema, so the REVIEW_SCHEMA shape is enforced here:
 * exactly verdict/summary/findings at the top level (additionalProperties:false),
 * and each finding is exactly title/evidence. */
export const isValidCursorReport = report => report !== null && typeof report === 'object' && !Array.isArray(report)
  && Object.keys(report).length === 3 && isVerdict(report.verdict) && typeof report.summary === 'string'
  && Array.isArray(report.findings) && report.findings.every(isFinding)

/** Codex enforces the schema on the CLI side; this mirrors the existing JS check. */
export const isValidCodexReport = report => report && isVerdict(report.verdict) && typeof report.summary === 'string'
  && Array.isArray(report.findings) && report.findings.every(finding => typeof finding.title === 'string' && typeof finding.evidence === 'string')

/**
 * Parse Cursor's single JSON envelope into the review report. Any envelope that is
 * not a successful result (wrong type/subtype, is_error, missing string result, or a
 * `.result` that is not valid REVIEW_SCHEMA JSON) yields `{ report: null, valid: false }`.
 */
export function parseCursorReport(stdout) {
  const envelope = parseJson(stdout)
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { report: null, valid: false }
  if (envelope.type !== 'result' || envelope.subtype !== 'success' || envelope.is_error !== false) return { report: null, valid: false }
  if (typeof envelope.result !== 'string') return { report: null, valid: false }
  const report = parseJson(envelope.result)
  return { report, valid: isValidCursorReport(report) }
}
