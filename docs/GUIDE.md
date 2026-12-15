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

Prefer `pstack_subagent(binding, description, prompt)` with an optional name, eligible route and explicit fallback reason. It prepares the binding internally and dispatches through the native DSH policy/approval/guard pipeline. Default `access=read-only` selects an isolated research preset that refuses writes, escalation and further delegation. Implementation must explicitly choose `access=workspace-write`, retaining the parent's native preset and permissions without widening them. Missing native support fails visibly. The manual preflight procedure below remains available for diagnosis and legacy callers.

## Multi-session task mode

In an active root `/pstack` session, open the composer pstack status menu and enable multi-session task mode. The switch is off by default and saved per coordinator session. Install and enable the DSH worktree bundle (`@deepseek-ai/dsh-experimental-tool-worktree`), then restart DSH before enabling it. A local Git workspace and the DSH session controller are also required.

Each task runs in an independent Session with its own Git worktree and branch. Only the coordinator manages tasks; workers can delegate through `pstack_subagent` but cannot create more tasks. Workers commit their implementation, leave branches and worktrees for review, and never push or auto-merge.

1. Split independent changes into scoped briefs and call `pstack_task_create` with a title, prompt, optional relative `writeScopes` and local Git `base` revision (default `HEAD`).
2. Use `pstack_task_list` and `pstack_task_get` to inspect status, branch metadata and errors; `pstack_task_wait` observes progress with a timeout of at most 120 seconds.
3. Use `pstack_task_cancel` to cancel queued or active work. Review task commits, run integrated checks and explicitly integrate the chosen branches.

List and wait without `taskId` return an object with a `tasks` array. A targeted wait returns one task. Workers must run `pstack_closeout` in the current turn and put `PASS`, `ISSUES` or `BLOCKED` on the first line of their final report. Delivery requires `VERIFIED` or `VERIFIED_WITH_DEGRADATION` followed by `PASS`. Queued, starting, running or waiting work and failures in the current assignment block coordinator closeout.

`taskConcurrency` allows 1–8 simultaneous tasks (default 4); excess work queues, and each coordinator tree supports at most 32 tasks. List/get/wait calls refresh status and admit queued tasks as slots free up. Cancellation retains branch metadata. Task execution errors are stored on the task; enabling the mode returns HTTP 503 with a concise reason when a prerequisite is missing. A missing worktree service names the bundle and requests installation/enabling plus a DSH restart. Inactive coordinators, task workers and subagents receive the task-tool guard error. Registered tools still enforce these checks when executed.

## Collaboration and delivery

### Participants and user confirmation

Configure a participant ceiling of 1–5 per stage (default 3). Work/proposal stages default to that count; review stages default to one. Set `phase=work|review` and optional `participants` within the configured ceiling. Finish a candidate container before opening a one-judge review container; the judge cannot be a fourth candidate. Partition wider work into bounded stages, with a smaller final stage if needed. Pending startups, nested delegation and completed participants occupy the stage's seats. Finish checks its exact expected count. Human confirmation remains optional: completed proposals get preference buttons, failed delivery retains the wait, and choosing a proposal does not satisfy code verification.

### Reading the discussion

The main agent frames work in ordinary text and opens `pstack_collaboration` before spawning real participants. An independent “多 Agent 讨论” title in the transcript folds the horizontal participant columns and defaults open; it sits outside the tool-call group. Columns show public progress, model identities, tool activity and conclusions, with bounded progress/conclusion areas. The main agent explains selection in text and supplies the summary below, which stays visible when discussion is folded. Narrow panels scroll horizontally; older hosts fall back to the tool panel and unsupported hosts use attributed text. Hidden reasoning, tool arguments and raw results are excluded. Panels and audit state are memory-only and do not replay after plugin reload.

## Delivery and verification

Independent CLI review defaults to a 600-second deadline, configurable from 30 to 1800 seconds. Evidence retains sanitized progress metadata and failure categories rather than raw CLI output. Timeouts remain unverified and do not trigger automatic paid retries. Codex gets a disposable writable scratch for test fixtures while the actual source remains read-only; tests that need source mutations may still be blocked.

Parallel coders should prefer native file write/edit tools. Closeout writingEvidence binds changed files to observed actors/models and before/after hashes. Distinct-file writes can overlap; same-file conflicts, failed writes or concurrent opaque Shell writes remain unattributed.

Call `pstack_preflight` with a role key or `pool:strong` before delegation. Failed explicit selection must not silently become inherited execution. A deliberate alternative needs a public `fallbackReason`.

Pass the returned `resolved.invocation` verbatim to native `subagent`: explicit selection requires `provider` and `model` together, plus `reasoning_effort` when specified. Incomplete selections are usage errors, not authorization failures. Role configuration does not automatically launch workers: delegate an implementation brief permitting scoped writes and review its diff. A read-only review does not fulfill a coding role. `spawnVerified` records observed child output in this session during the current plugin lifetime, with its first observation time; closeout separately requires current-task source-write evidence for the coding route or an explicit fallback. Conflicting same-file or unobservable writes cannot establish reliable attribution. Report provider refusals as failed branches without automatic rephrasing or retry.

With a verification CLI configured, `pstack_verify` runs independent review. The current read-only adapter supports Codex; other CLI adapters report unsupported. `pstack_closeout` checks reviewer identity, report, decision row and current source fingerprint. Missing, failed or stale evidence is `NOT_VERIFIED`, and degradation remains visible. Unchanged read-only tasks need no paid code review.

## Maintenance and limitations

Run `npm run check` before shipping. See [development](DEVELOPMENT.md) for commands and [compatibility](COMPATIBILITY.md) for tested host contracts. Preserved upstream resources do not imply every upstream automation works on DSH; see the [primitive mapping](../assets/references/dsh-mapping.md).

Task scope is enforced at runtime: `per-task` records an automatic native exit after the root task ends and retains pending workers or user confirmation. Subsequent ordinary requests receive no task preflight; `gated` persists after entry, while `always` permits pre-entry collaboration but explicit exit wins. Automatic task exit does not compact history. Use the shared [routing policy](../assets/references/models.md): choose eligible pool alternatives with `binding` and `route`, and record `fallbackReason` after a failed invocation.

Individual CLI checks only run a local `--version` startup probe, not model connectivity, login or quota checks. Results are reused across settings-page mounts and configuration reloads within the host process; reopening settings never starts a CLI probe. Changed executable identity or symlink target requires another check. The Check button always probes again; restarting the host resets the cache.

The pstack execution mark separates the coordinator from active workers and shows local model-family wordmarks (not official brand artwork) beside observed model names, including parallel workers and discussion columns. Pending workers remain unidentified until native request/output evidence arrives; completed workers disappear. Independent verification shows a CLI mark without guessing its internal model. A coding binding does not switch the parent model: use `pstack_subagent` with the coding binding and `access=workspace-write`. When it differs from the parent, direct parent native file writes are denied, except decision-log writes. Matching/inherited models and recorded explicit fallbacks remain allowed. Shell/opaque changes still rely on attribution and closeout auditing; the routing check is not a sandbox.

While the pstack avatar is animated, hovering its small icon continuously for five seconds opens a floating preview of the full original GIF of up to 200px, using a separate uncropped source rather than upscaling the circular thumbnail. Leaving the icon closes it immediately; each re-entry starts a new five-second wait. Idle avatars do not open it. Task completion, mode exit, session changes and scrolling clear the preview.

The composer pstack status stays on one line. The avatar and execution state remain fixed while coordinator and worker details fill the remaining width and scroll only when they overflow. Hovering the text pauses scrolling. Only the plugin element is sized; surrounding controls are measured without changing host layout styles.

### Todo plans and execution status

The “待办计划” panel reads the host's `todo_write` projection; it is not a child-agent queue. When the agent is idle, it shows that the turn ended and how many plan items remain unfinished. Turn end, `pstack_closeout`, and `/pstack-off` return stale `in_progress` items to `pending`, preserving their content and completed items. The current host has no paused/cancelled todo enum.

Before delivery, reconcile the complete list with `todo_write`: mark only proven work completed, explain unfinished work, and disclose cancellations before removing them. An unfinished plan makes `pstack_closeout` return `NOT_VERIFIED`; updating the list and retrying clears that derived warning. The panel uses the public slot API without modifying the installed host.
