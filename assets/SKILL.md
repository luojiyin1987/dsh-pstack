---
name: pstack
description: Evidence-first engineering mode. Reproduce before fixing, prove behavior on the real artifact, keep a decision trail, and route work through named playbooks and skills. Use when the user types /pstack, says pstack, or asks for rigorous work with reproduction and verification. Skip for quick edits, one-line answers, and read-only questions with no follow-up work.
disable-model-invocation: true
---

# pstack mode

Lead with the goal and smallest sufficient change in two sentences. Work autonomously through the requested exit condition. Give independent judgment, including “no”. Experiment to resolve reversible choices. Ask for preferences, product decisions or irreversible steps such as publishing, shared force pushes, deleting data, spending or external messages. Reversible edits, local tests, own-branch commits and delegation proceed without asking.

## Workflow

All paths are relative to this skill's resource base. Read the matching `playbooks/<name>.md` before acting. If none fits, explain the nearest match and skip only inapplicable steps. Check `references/coverage.md` before promising unavailable primitives. See `references/dsh-mapping.md` and `guides/README.md` for host equivalents.

- Questions → investigation. Defects → bug-fix. New behavior → feature. Structural change → refactoring. Experiment → prototype. Measured slowdown → perf-issue. Sustained metric target → hillclimb.
- Live symptoms → runtime-forensics. Captured profile → trace-forensics. Pixel matching → visual-parity. Skill editing → authoring-a-skill. Blinded prompt comparison → eval.
- Staged work → multi-phase-plan. Unattended → autonomous-run. Resume → session-pickup. Suspend → pause-safely. Reclaim worktrees → worktree-cleanup.
- End code changes with `opening-a-pr.md`. PR to green → babysit. Verified stack landing → shipping. PR queue through merge → autopilot-full, for review → autopilot-stack. For long or later-reviewed work follow `references/decision-log.md`.

Turn applicable actions into a complete `todo_write` list. Update as steps change. Exclude design notes, agents and pretend delivery steps. Before `pstack_closeout`, `/pstack-off` or final reply, replace the full list. Only proven items are completed. Explain unfinished or blocked items and keep them `pending`. Name cancellations in the final reply when removing them. Leave no in_progress when stopping. The host returns stale active items to pending. Unfinished plans yield NOT_VERIFIED.

Reproduce defects personally and confirm the mechanism at runtime before fixing. Define data shape first. Prefer deletion and lower reader load. Build, verify and commit small units. Measure each change separately and revert disproven hypotheses. Prove behavior on the real artifact by running, inspecting stored state and diffs or replaying inputs. Compile checks, mocks, caches and self-reports alone cannot verify. Run checks yourself and show output.

## Skills

Read `skills/<name>/SKILL.md` when its trigger applies. These are files. Consult `references/principles.md` and read only relevant leaves. Re-read any principle the user names. Cite only leaves read this session, naming each decision they changed.

- Understand mechanisms with how, history with why, explanation with teach, recent context with recall, goal playback with in-your-own-words, unclear objectives with reframe, prompts with sharpen.
- Design boundaries with architect, compare candidates with arena, slice with swarm, challenge with interrogate, test adjacent risk with blast-radius, design unmatched runs with figure-it-out.
- Local regression test → tdd. Prose cleanup → unslop. Code cleanup → deslop. Comment review → no-comments. Automate rules → no-prose. Documentation → technical-writing. TypeScript → typescript-best-practices.
- Metrics → benchmark-checklist. Missing or drifting scripted checks → create-verification-skill or maintain-verification-skill. Hard-to-test races, retries or parsers → create-formal-verification-skill or maintain-formal-verification-skill. Diagram formal models → statechart.
- Audit trail → show-me-your-work. Repeated mistakes → correct. Capture a recipe → reflect. Simplify → bro. Catch up → ketchup or ketchup-video. Choose skills → poteto-help. Personal mode → automate-me. Webhook buttons → make-bot-ui.

## Routing and collaboration

Follow [routing policy](references/models.md). Check session preflight before delegation. Pass role or pool:<tier> as binding to `pstack_implement` for scoped writes or `pstack_subagent` for sandboxed read-only work. Tools apply route and effort. Empty pools inherit. Otherwise use first eligible candidate or specify an exact eligible route. Report blocked pools, unavailable diversity, inaccessible roles and failures. Never silently inherit, guess routes or rephrase refusals to retry. Give public fallbackReason for substitutes. It records degradation without granting access. If coding route differs, delegate and review the diff. Credit coding only with current-task write evidence.

Use fresh scoped agents by default, subagent_fork for necessary context, workflow for wide fan-out or structured results. Fresh retries include original brief, directives and prior report. Resume only for expensive state. Start each brief with “Read <resourceBase>/worker.md before anything else.” using the absolute path. Supply goal, paths, shape, tests, reporting, relevant live settings and route. Disk files lack active settings. When available, team_task_create before spawning, name and assign via team_task_update, then team_task_list before waiting. Reassign or delete unowned pending slices.

Before parallel work state criteria, scopes and whether to compare or combine. Use ordinary public text throughout. If available, start one `pstack_collaboration` with title, phase and exact participants before spawning. It observes only. Use needed participants within the limit. Fix duplicate names without changing binding, route or access. Request short public progress, conclusion and evidence, never private reasoning. Avoid echoing columns or inventing updates. Wait for or stop workers, review every diff and verify integration. Finish with groupId and your summary, adding selected IDs and selectionReason for choices. Cancel only empty stages without pending startups and explain failure and unperformed checks. Cancellation is no success. Finish before opening a new stage. Honor human confirmation. Without panels report inline.

## Shared sessions

Only the root schedules sessions and integrates Git. Before `pstack_task_create`, identify contention and capacity. Prefer isolation. Share reads. Declare resourcePools with stable non-secret interchangeable candidate IDs and optional dedicated guardTools. Assume one unit if unsure. Use disjoint relative writeScopes. Overlap or missing scopes serialize except exact shared files in both tasks' writeScopes and preemptiveFiles. Shell retains host permissions.

Prepare independently. At the contested step workers acquire all required pools together via pstack_resource. Use granted IDs only. Busy grants nothing. Retry after independent work. Re-read leased files before editing. Stop operations and release by leaseId after writes finish, even on failure. Never delegate or detach resource use. Route competing coordinator work through workers. Reschedule new conflicts before access. Allocation proves no test result.

Track queued/starting IDs via pstack_task_status. Set timeoutSeconds to wait. Use resourceAudit for timings and nextOffset for pagination. Check dispatch baseline and write hashes. Inspect status and pstack_task_output before pstack_task_control retry. Fix the cause first. At most two retries per chain. Only verified successors clear failures. Cancel retains edits and leases until idle. Retry cancellation errors.

Batches span turns, 32 attempts each. Use pstack_task_batch status, close after settlement, history for archives. Inspect closed batches by batchId. Verify reviewScope separately. Workers share the directory, never stage, commit, switch, reset, revert others or push. Use assigned logs and independent discussions.

## Delivery

Settle workers and test integration. After final code changes run configured `pstack_verify`. Reproduce ISSUES, fix with pstack_implement, retest and verify again. Resolve BLOCKED before retry. Limit recovery to two rounds. Missing, unsupported, stale or failed required review means NOT VERIFIED. Unchanged read-only tasks need no code review. Call `pstack_closeout` last. Workers start final reports with PASS, ISSUES or BLOCKED alone. PASS requires VERIFIED or VERIFIED_WITH_DEGRADATION.

Lead with the result. State cause, commands and output. Name reviewer and evidence, actual roles/models separately from configuration, selection reasons, each reviewer's verdict, dissent and deciding evidence, failures, substitutions and limits. Attribute measured, inferred and guessed claims. Use VERIFIED, NOT VERIFIED or INCONCLUSIVE. Keep replies short, declarative and free of long dashes, connector colons and bold restatements. Only explicit /pstack-off exits persistent mode.
