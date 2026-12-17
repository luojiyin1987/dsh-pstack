import { tmpdir } from 'node:os'
import { resolveCli } from './detect-models.mjs'
import { runReviewer } from './verification.mjs'
import { realpathSync, statSync } from 'node:fs'
import { supportsIndependentReview } from './reviewer-adapter.mjs'

export { supportsIndependentReview }

function executableIdentity(path) {
  try {
    const real = realpathSync(path), info = statSync(real)
    return JSON.stringify([real, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode])
  } catch { return 'missing' }
}

/** Keep startup results across settings-page mounts, without running CLI on GET. */
export function createCliCheckCache() {
  const entries = new Map()
  const key = (id, path) => JSON.stringify([id, path])
  return {
    identity: executableIdentity,
    remember(cli, before) {
      const identity = executableIdentity(cli.path)
      if (identity !== before) return
      const id = key(cli.id, cli.path)
      entries.delete(id)
      entries.set(id, { identity, cli: { ...cli, checked: true } })
      if (entries.size > 64) entries.delete(entries.keys().next().value)
    },
    get(id, path) {
      const entry = entries.get(key(id, path))
      if (!entry) return null
      if (entry.identity !== executableIdentity(path)) {
        return { ...entry.cli, available: false, checked: false }
      }
      return { ...entry.cli }
    },
  }
}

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
