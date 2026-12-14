---
name: pstack-off
description: Leave pstack mode and continue with the current agent. Prefer billion-context compression when enabled; otherwise the native command compacts long history once.
disable-model-invocation: true
---

# Leaving pstack mode

The native `/pstack-off` command closes the mode without a model turn. It waits
for the current agent to become idle and records an exit instruction.

When billion-context is enabled, prefer its `acp_status` and `compress` tools in
the current agent. Before answering the next request after exit, inspect
`acp_status`, compress eligible consumed history using the tool's live schema,
then check `acp_status` again to confirm the result. Use only real message ranges
and preserve user constraints, permissions, corrections, files, verified state,
pending work and the off-mode instruction. Skip if there is no eligible range.
If the plugin is unavailable or fails, report that briefly and continue with the
retained history; do not fall back to native compaction while billion-context
owns compression. Never run both compressors, fabricate a summary or tool
confirmation, or delegate compression to a child. This is a one-time request
after exit, not a repeated compression requirement for every follow-up.

The native command saves this rule without starting another model turn; it does
not claim billion-context has already compressed history. The next ordinary
request supplies the model turn needed to invoke those tools. Automatic
per-task exit still performs no compression.

Without billion-context, the command uses DSH's native compaction service once
when history reaches the configured
`exitCompactMinTokens` threshold (default 8000, excluding system messages).
Short conversations skip summarization. Successful compaction replaces older
model-facing history with a checkpoint; the original session log remains intact.
The host's summarizer preserves user constraints, files, verified state, pending
work and corrections. Its own shrink and tool-pairing checks decide what can be
safely replaced.

After exiting, handle requests normally in this same agent. Do not apply pstack
playbooks, verification gates, decision logging, model-pool routing or routine
subagent delegation. Keep user instructions, permissions, verified facts and
pending work. `/pstack` re-enters the mode.

This command takes no arguments. Send the next request after it finishes. A busy
agent is allowed to finish its current work; exiting does not cancel that work.
Compaction errors are reported separately from exiting: a failed summary never
means history was compressed, and the exit instruction is still saved when the
host's session storage is available.

If this body arrives through a skill-only host without native command support,
acknowledge the exit once and continue normally. If billion-context tools are
available, apply the rule above in this turn. Otherwise explain that automatic
native compaction is unavailable there; do not claim a written summary cleared
the context. Do not spawn a classifier or an execution child to simulate compaction.
