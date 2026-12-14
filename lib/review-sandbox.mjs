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

export const reviewEnvironment = scratch => ({ ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch })
