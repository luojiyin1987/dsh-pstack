import { delimiter, dirname } from 'node:path'

/** The source is outside the only writable workspace: a disposable directory.
 * Override legacy extra roots/temp grants without changing user model/auth config.
 */
export function reviewSandboxArguments(scratch) {
  return ['--sandbox', 'workspace-write',
    '-c', 'approval_policy="never"',
    '-c', 'sandbox_workspace_write.writable_roots=[]',
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-C', scratch]
}

/** The reviewer inherits the host PATH, which need not contain the runtime the host
 * itself runs on: an install started from a launcher can hide its own node. Then the
 * reviewer cannot run the repository's tests and can only answer INCONCLUSIVE.
 */
function withRuntimeOnPath(environment, key) {
  const current = environment[key] ?? ''
  const runtime = dirname(process.execPath)
  if (current.split(delimiter).includes(runtime)) return current
  return [runtime, current].filter(Boolean).join(delimiter)
}

export const reviewEnvironment = scratch => {
  const environment = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }
  const key = Object.keys(environment).find(name => name.toUpperCase() === 'PATH') ?? 'PATH'
  environment[key] = withRuntimeOnPath(environment, key)
  return environment
}
