# Opening a pull request

Runs at the end of every code change.

Preconditions: the workspace is a Git repository, a base branch is known, a
remote forge is configured, and an authenticated forge CLI can resolve it.
Probe these conditions; do not invent a remote or create a repository as a side
effect of this playbook. With no Git repository, deliver the verified files and
local evidence, with commits and PRs marked not applicable. With Git but no
remote or forge CLI, keep the verified local changes/commits and state what is
missing; do not loop on a failing PR command. A local delivery does not claim a
PR was opened. User authorization controls pushing and publishing.

Work from a branch or worktree off the base branch, keeping unrelated work out of it. Rebase into small, landable commits.

Title: `type(scope): subject`, naming a real symbol when one carries the change. Body: at most 40 lines with these `##` headings in order, dropping the empty ones: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs` (only rejected alternatives a reviewer would otherwise ask about), `## Blast Radius`, `## Verification`. Evidence logs and long tables go in a file or a pull request comment, linked from the body.

Stack follow-ups by base branch rather than opening one large pull request. Open it ready for review, not as a draft. Use `gh pr create` after confirming which forge resolves. Opening a pull request does not start a watch.

**Plan closeout (required):** Before `pstack_closeout`, `/pstack-off`, or the final reply, call `todo_write` with the complete current list. Only verified finished work is `completed`; unfinished or blocked work stays `pending` with an explanation. Explicitly name cancelled work before removing it. Leave no `in_progress` item when stopping, and never clear the panel by inventing completion.
