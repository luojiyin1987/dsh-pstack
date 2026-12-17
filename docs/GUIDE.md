# User guide

[中文](GUIDE.zh.md) · [Documentation](README.md) · [Project](../README.md)

DSH pstack is a task workflow and multi-model collaboration plugin for DeepSeek Harness. It adapts Lauren Tan's pstack methods into on-demand skills that help agents break down tasks, coordinate implementation and review, and check results and verification evidence before delivery.

Read in order: [install](#install) → [enter and exit](#entry-consent-and-exit) → [settings](#settings) → [discussion](#collaboration-and-delivery) → [verification](#delivery-and-verification).

## Install

### Install from GitHub

Open **Plugins → Add plugin** in Harness and enter:

```text
github:zzalancelot/dsh-pstack#main
```

Confirm installation, enable the plugin and restart if prompted. Configure models and workflow options on the **Plugins → DSH pstack** detail page. Installation does not configure model credentials.

The address above is the default project repository. The npm package named `dsh-pstack` points to another repository; use this GitHub source. CI produces `.tgz` artifacts without publishing to npm.

### CLI installation

Use the official `dsh` launcher supplied by the intended Desktop installation:

```sh
dsh plugin --profile desktop add -w github:zzalancelot/dsh-pstack#main
```

For a standalone Web Host, use its own `dsh`, `DSH_HOME` and profile, replacing `desktop` with the actual name (usually `web`). A separate global CLI cannot manage Desktop's reserved `desktop` profile in place of its launcher.

### Local development and updates

Install a local checkout using the same launcher:

```sh
dsh plugin --profile desktop add -w /absolute/path/to/dsh-pstack
```

You can also pass a built `.tgz` file. See [development](DEVELOPMENT.md#npm-packaging-and-ci) for building and validating archives.

To update a GitHub installation, rerun the GitHub installation command. After local edits, reinstall the local path and restart if prompted; refreshing the page alone may not load new code. Adding a plugin row by hand does not install the package.

## Entry, consent and exit

### Enter the workflow

Type `/pstack <task>` or a configured alias. Entry is confirmed by a committed skill-instruction message. Previews, skill discovery and restored history do not authorize models.

### Entry authorization

Since 0.62.0 automatic child-model authorization is enabled by default. Plugin activation, settings saves and committed entry use the host's settings API to enable selection and merge catalogue-validated native role/pool routes into its allowlist. Existing routes and the default child model remain intact. This host setting applies to all sessions; CLI routes are excluded. Disable automatic synchronization in pstack settings to stop future writes, without revoking existing grants. API, persistence or metadata failures remain visible rather than claiming authorization. With inherit-only settings and an empty host list, entry supplies the current parent route when available. Legacy hosts retain their first-policy protocol; new hosts never receive the removed legacy event.

The entry reply should state the actual outcome in one line, supplied by `entryAuthorization` in preflight. Existing legacy session policies are retained without expansion. CLI routes and unavailable models are excluded. Empty results and write failures remain visible while mode entry succeeds. Without authorization, explicit child selection remains limited to the parent route. Child sessions cannot broaden their permissions.

Authorization does not prove execution or adapter support for explicit model selection. Preflight still checks those capabilities; runtime events identify actual participants.

### Exit the workflow

`/pstack-off` is a native command without arguments. It waits for idle and records exit. With billion-context enabled, it saves a one-time rule for the current agent to run `acp_status`, compress eligible consumed ranges with `compress`, and confirm the result before answering the next request. No eligible range means skip; unavailable or failing tools mean report and continue with retained history. Native compaction is not stacked with ACP. The command starts no extra model turn and does not claim compression already happened. Without billion-context, it attempts one native compaction when history exceeds `exitCompactMinTokens` (8000 tokens by default); short histories skip compaction. Missing host services or failures are reported while exit still succeeds. Follow-up work uses the same agent. Exiting does not revoke the recorded model policy.

## Settings

The settings page retains roles, pools, collaboration and CLI fields. Unsaved edits are kept as a browser-local draft for reload/navigation recovery; browsers may warn on refresh/close. Saves carry a revision checked under the host's configuration locks. A stale page cannot overwrite a newer save. Reloading server values requires confirmation before discarding a dirty draft.

The page groups model roles, pools, collaboration and independent review. Local CLI paths are collapsed by default. Apply changes with “保存设置” (Save settings).

“推荐” (Recommend) asks the current default model to compare every configured native model route and local CLI, then fills model roles, reasoning levels, pools and the verification CLI into the unsaved draft. It spends model tokens and reports an error without changing the draft when the evaluation fails.

### Health checks

“健康度检查” probes the currently selected roles, extra bindings, pools and verification CLI without saving the form. It shows green “都可用” or a red list of unavailable routes/CLIs. Each unique model gets a small live test request; CLIs must successfully start with `--version`. Unselected CLIs and inherited session routes are skipped. Changing selections clears the old result. This checks neither per-session child authorization nor CLI login status.

### Five roles

- `feature-refactoring`: development and refactoring.
- `bug-fix`: reproduce, locate and fix defects.
- `perf-issue`: measure before optimizing.
- `hillclimb`: improve a metric iteratively.
- `judgment-and-prose`: review, decisions and writing.

### Model pools and local CLIs

Use `provider/model` for native routes and advertised reasoning levels. Pool entries may use `provider/model@high`. `inherit` deliberately follows the session model. Strong, medium and weak pools select the first eligible entry in order. Empty pools inherit; nonempty blocked pools report a restriction.

Pool rows show only the model name when unique, or the full `provider/model` when that model name occurs under different providers in the catalogue or configuration. Overflowing labels scroll back and forth and pause on hover; effort and delete controls remain fixed. The tooltip retains the full route, and stored values are unchanged.

Roles can also use `cli:<id>` with a discovered executable or explicit path override. A CLI runs separately and is not a native subagent model route. Catalogue visibility proves neither working credentials nor successful execution.

### Entry and verification options

`Aliases` is a comma-separated list; `Auto-invoke` defaults off. The `gated` collaboration setting applies after declaration, `per-task` limits the instructed discipline to the declared task, and `always` allows earlier collaboration. **Only an actual committed entry instruction triggers automatic authorization**, even with `always` enabled. Explicit exit ends the discipline until re-entry.

`Decision log` defaults to the append-only `decisions.tsv`; strict verification requires command output with completion claims.

## Unified delegation and research

Use `pstack_subagent` for read-only research and review. Its isolated preset refuses writes, escalation and further delegation. Use `pstack_implement` for coding under the inherited permissions. Both take `binding`, `description` and `prompt`, with optional `name`, `route` and `fallbackReason`. They check routes automatically and dispatch through DSH native approvals. Missing native support fails visibly.

## Multi-session task mode

Enter `/pstack` in the parent conversation and enable **Multi-session task mode** (多会话任务模式) in the status menu beside the message box. This switch is off by default. The root coordinator schedules separate `/pstack` sessions in one shared workspace. Each session can run its own multi-agent discussions and implementation. Only the root can schedule sessions. No worktree service or per-worker Git branch is required.

- Use `pstack_task_create` with a title, prompt and disjoint relative `writeScopes`. Overlapping modules and requests without scopes run serially. The coordinator owns integration and Git operations. Workers must not stage, commit, reset, switch branches or push. File tools enforce module paths. Shell commands share host permissions, so keep them scoped.
- When several tasks must edit the exact same file, list that path in `preemptiveFiles` (and in `writeScopes`) on every affected `pstack_task_create`. Each file gets an exclusive pool named `file:<path>`. Names longer than 128 characters use `file-sha256:<digest>`. Use the mapping in the worker prompt. Only exact shared files marked preemptive by both tasks may overlap; directory/prefix overlaps and shared exact files not marked by both still run serially. Workers acquire the mapped pool, re-read the file, edit the current version and release after all writes finish. An in-flight native edit blocks release.
- Use `pstack_implement` with an explicit coding binding for writes. Use `pstack_subagent` for research. A passive panel shows overlapping delegates. Open `pstack_collaboration` explicitly for stage limits, authored summaries and human selection.
- `pstack_task_status` returns a compact `tasks` array or one task when given `taskId`. It returns immediately by default. Set `timeoutSeconds` up to 120 to wait. Use `pstack_task_output` with `taskId`, `offset` and `limit` for public text pages. To stop work and retain existing edits use `pstack_task_control` with `taskId` and `action: "cancel"`.
- Read the scheduler's `pstack_task_status` with `resourceAudit: true` for timings and pool totals. Use `nextOffset` as `offset` for the next page. Never reconstruct queue times from chat timestamps. Each worker's review compares module files against its dispatch snapshot. Check the recorded write hashes before crediting an agent.
- Inspect a failed attempt via `pstack_task_status` and `pstack_task_output`. Address the cause before retrying. Allow at most two retries per chain. If the blocker persists, report it with evidence.
- Retry failures using `pstack_task_control` with `action: "retry"` and the failed `taskId`. This preserves history. Only a verified replacement clears that failure. Creating a task with the same title does not replace it.
- Workers keep separate logs under `.pstack/task-sessions/`. Finish tests and update todos before running `pstack_verify` when configured. Call `pstack_closeout` last and put `PASS`, `ISSUES` or `BLOCKED` alone on the first line of the final report. Only `VERIFIED` or `VERIFIED_WITH_DEGRADATION` followed by `PASS` counts as delivery. The coordinator verifies the integrated result after workers finish.
- Before final delivery, settle workers and test integration. On `ISSUES`, reproduce and fix confirmed defects with `pstack_implement`, retest, then rerun `pstack_verify`. On `BLOCKED`, resolve the blocker before rerunning. Limit recovery to two rounds. Update `todo_write` for proven work before `pstack_closeout` and leave unresolved work pending. Keep the final chat reply out of the plan.
- `taskConcurrency` sets the session limit from 1 to 8, default 4. Each session has a separate `discussionAgents` limit. A coordinator stores up to 32 attempts. Worker turn completion wakes the queue. Track outstanding work until settled.
- Each `pstack_task_create` returns the saved task ID with status `queued` or `starting`. Use `pstack_task_status` to get the session ID or a startup failure. Retry cancellation if `cancelling` reports an error. Tasks join the active intake batch across coordinator turns. Use `pstack_task_batch` with `action:"status"` for the aggregate (counts, tasks, per-preemptive-file owners, `reviewScope`) and `action:"close"` once every task is terminal. Each batch accepts up to 32 tasks, including retries. Closing a batch archives it and frees all slots for the next batch. Use the returned `reviewScope` for the coordinator's separate `pstack_verify` review.
- Use `pstack_task_batch` with `action:"history"` for closed IDs, newest first. Pass `nextOffset` as `offset` for another page. Use `action:"status"` with `batchId` to inspect a closed batch. `pstack_task_status` lists current tasks by default and accepts archived task IDs. A failed attempt can be retried in a later batch.
- Stop sends cancellation requests to child sessions and native descendants concurrently. A worker retains its lease until it is idle and writes have finished.

### Exclusive resources

The coordinator identifies operations that would interfere with each other or exceed a shared capacity. Prefer isolation for independent work. Declare required `resourcePools` on each affected `pstack_task_create`, for example `[{"name":"license","candidates":["license:1","license:2"]},{"name":"deploy","candidates":["env:staging"],"guardTools":["deploy_staging"]}]`. Use consistent non-secret IDs within the coordinator tree. Assume one shared unit if capacity is uncertain.

The worker calls `pstack_resource` with `{"action":"acquire","pools":["license"]}` just before use and `{"action":"release","leaseId":"returned-id"}` immediately afterwards. Request deployment separately, or request both names together for atomic allocation. Eligible requests run in arrival order. A `busy` timeout grants nothing and retrying requeues the request. Only confirmed termination frees an abandoned lease. Each declared pool needs a completed acquire/release cycle before closeout. Separate evidence is required for the work itself.

The panel shows occupancy, waiting sessions, peak usage and utilization. Utilization divides total lease time by pool capacity times the interval from the first request to the last recorded outcome, or the current instant for live work. Bundle waits count once per requested pool. A conflict counts a pool that blocked initial admission. A restart interrupts pending requests without estimating downtime. Worker review receipts link to `.pstack/verification/<id>.scope.json` with hashes and allocation evidence.

The parent can monitor resource state in the panel and `pstack_task_status`. Optional `guardTools` require the lease for exact dedicated tool names in that worker. Arbitrary shell commands, external processes and other coordinators remain outside this guarantee.

## Collaboration and delivery

### Participants and user confirmation

Configure a participant ceiling of 1–5 per stage (default 3). Work/proposal stages default to that count; review stages default to one. Set `phase=work|review` and optional `participants` within the configured ceiling. Finish a candidate container before opening a one-judge review container; the judge cannot be a fourth candidate. Partition wider work into bounded stages, with a smaller final stage if needed. Pending startups, nested delegation and completed participants occupy the stage's seats. Finish checks its exact expected count. Human confirmation remains optional: completed proposals get preference buttons, failed delivery retains the wait, and choosing a proposal does not satisfy code verification.

### Reading the discussion

The main agent frames work in ordinary text and opens `pstack_collaboration` before spawning real participants. An independent “多 Agent 讨论” title in the transcript folds the horizontal participant columns and defaults open; it sits outside the tool-call group. Columns show public progress, model identities, tool activity and conclusions, with bounded progress/conclusion areas. The main agent explains selection in text and supplies the summary below, which stays visible when discussion is folded. Narrow panels scroll horizontally; older hosts fall back to the tool panel and unsupported hosts use attributed text. Hidden reasoning, tool arguments and raw results are excluded. Panels and audit state are memory-only and do not replay after plugin reload.

## Delivery and verification

The model sees the review verdict, findings, timings and a count of diagnostic events in `diagnostics.eventsInEvidence` when a receipt is available. Open the JSON file at `evidence` to inspect the retained event sequence in `diagnostics.recentEvents`. The native tool value also keeps those events.

Independent CLI review defaults to a 600-second deadline, configurable from 30 to 1800 seconds. Evidence retains sanitized progress metadata and failure categories rather than raw CLI output. Timeouts remain unverified and do not trigger automatic paid retries. Codex gets a disposable writable scratch for test fixtures while the actual source remains read-only; tests that need source mutations may still be blocked. Cursor runs in read-only `--mode ask` with `--sandbox enabled` and a scratch `TMPDIR`, reading the source through `--workspace`; it has no Codex-style structured-output flag, so its single JSON envelope is parsed and the verdict schema is validated strictly in-process.

Parallel coders should prefer native file write/edit tools. Closeout writingEvidence binds changed files to observed actors/models and before/after hashes. Distinct-file writes can overlap; same-file conflicts, failed writes or concurrent opaque Shell writes remain unattributed.

Pass a role key or `pool:strong` as the binding. Failed explicit selection must not silently become inherited execution. A deliberate alternative needs a public `fallbackReason`.

The delegation tool passes the authorized route and configured effort to DSH. Role configuration does not automatically launch workers: delegate an implementation brief permitting scoped writes and review its diff. A read-only review does not fulfill a coding role. `spawnVerified` records observed child output in this session during the current plugin lifetime, with its first observation time; closeout separately requires current-task source-write evidence for the coding route or an explicit fallback. Conflicting same-file or unobservable writes cannot establish reliable attribution. Report provider refusals as failed branches without automatic rephrasing or retry.

With a verification CLI configured, `pstack_verify` runs independent review. The read-only adapters support Codex and Cursor; other CLI adapters report unsupported. Cursor results are accepted only from a successful JSON envelope whose `.result` text validates against the strict review schema; `is_error`, non-success envelopes, invalid JSON, nonzero exit, timeout, cancellation or a changed source fingerprint all remain BLOCKED. `pstack_closeout` checks reviewer identity, report, decision row and current source fingerprint. Missing, failed or stale evidence is `NOT_VERIFIED`, and degradation remains visible. Unchanged read-only tasks need no paid code review.

## Maintenance and limitations

Run `npm run check` before shipping. See [development](DEVELOPMENT.md) for commands and [compatibility](COMPATIBILITY.md) for tested host contracts. Preserved upstream resources do not imply every upstream automation works on DSH; see the [primitive mapping](../assets/references/dsh-mapping.md).

Task scope is enforced at runtime: `per-task` records an automatic native exit after the root task ends and retains pending workers or user confirmation. Subsequent ordinary requests receive no task preflight; `gated` persists after entry, while `always` permits pre-entry collaboration but explicit exit wins. Automatic task exit does not compact history. Use the shared [routing policy](../assets/references/models.md): choose eligible pool alternatives with `binding` and `route`, and record `fallbackReason` after a failed invocation.

Individual CLI checks only run a local `--version` startup probe, not model connectivity, login or quota checks. Results are reused across settings-page mounts and configuration reloads within the host process; reopening settings never starts a CLI probe. Changed executable identity or symlink target requires another check. The Check button always probes again; restarting the host resets the cache.

The pstack execution mark separates the coordinator from active workers and shows local model-family wordmarks (not official brand artwork) beside observed model names, including parallel workers and discussion columns. Pending workers remain unidentified until native request/output evidence arrives; completed workers disappear. Independent verification shows a CLI mark without guessing its internal model. A coding binding does not switch the parent model: use `pstack_implement` with the coding binding. When it differs from the parent, direct parent native file writes are denied, except decision-log writes. Matching/inherited models and recorded explicit fallbacks remain allowed. Shell/opaque changes still rely on attribution and closeout auditing; the routing check is not a sandbox.

While the pstack avatar is animated, hovering its small icon continuously for five seconds opens a floating preview of the full original GIF of up to 200px, using a separate uncropped source rather than upscaling the circular thumbnail. Leaving the icon closes it immediately; each re-entry starts a new five-second wait. Idle avatars do not open it. Task completion, mode exit, session changes and scrolling clear the preview.

The composer pstack status stays on one line. The avatar and execution state remain fixed while coordinator and worker details fill the remaining width and scroll only when they overflow. Hovering the text pauses scrolling. Only the plugin element is sized; surrounding controls are measured without changing host layout styles.

### Todo plans and execution status

The “待办计划” panel reads the host's `todo_write` projection; it is not a child-agent queue. When the agent is idle, it shows that the turn ended and how many plan items remain unfinished. Turn end, `pstack_closeout`, and `/pstack-off` return stale `in_progress` items to `pending`, preserving their content and completed items. The current host has no paused/cancelled todo enum.

Before delivery, reconcile the complete list with `todo_write`: mark only proven work completed, explain unfinished work, and disclose cancellations before removing them. An unfinished plan makes `pstack_closeout` return `NOT_VERIFIED`; updating the list and retrying clears that derived warning. The panel uses the public slot API without modifying the installed host.
