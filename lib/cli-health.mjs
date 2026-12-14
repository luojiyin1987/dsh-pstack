import { tmpdir } from 'node:os'
import { resolveCli } from './detect-models.mjs'
import { runReviewer } from './verification.mjs'

export const supportsIndependentReview = id => id === 'codex'

/** Local startup probe only: no model, authentication request or settings save. */
export async function checkCli(settings, id, { signal = new AbortController().signal, timeoutMs = 5000 } = {}) {
  const cli = resolveCli(settings, id)
  let available = false
  if (cli.available) {
    try {
      const run = await runReviewer(cli.path, ['--version'], '', tmpdir(), signal, timeoutMs)
      available = run.code === 0 && !run.cancelled && !run.timedOut
    } catch { /* Do not expose CLI output or environment details. */ }
  }
  return { id, path: cli.path, available, reviewSupported: supportsIndependentReview(id) }
}
