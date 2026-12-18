# Maintaining DSH pstack

[Documentation](README.md) · [Host compatibility](COMPATIBILITY.md)

## Development setup

Use Node.js 20 or newer, as declared in [package.json](../package.json). Run the commands below from the repository root. The plugin ships plain ES modules; asset generation is separate from host installation.

For local installation and reload steps, see the [user guide](GUIDE.md#install). Host-native tests require the actual Harness modules and runtime described in [compatibility](COMPATIBILITY.md#native-test-command).

## Checks

```sh
npm run check
node scripts/test-check-decisions.mjs
```

Without npm, run the individual commands in `package.json`: assets, links, decision log, client rendering, then `node --test scripts/*.test.mjs`. Link checks cover project documentation, assets, locale detail paths and literal package inclusions. Historical decision rows are append-only even when their referenced drafts are removed; old evidence remains available through Git history.

Native integration tests require `DSH_HOST_MODULE_ROOT`; the [compatibility guide](COMPATIBILITY.md) gives the ASAR command. They use deterministic metadata, reviewers and summaries without paid model calls. Client rendering fixtures check component paths, not live application appearance. Reinstall and restart for an installed-app check after integration changes.

After changing asset frontmatter or topology, regenerate `assets/registry.json` and coverage with `npm run build`. To compare an upstream checkout, generate a disposable report instead of committing a stale machine snapshot:

```sh
node scripts/report-fidelity.mjs /path/to/pstack > /tmp/pstack-fidelity.md
```

Keep current documentation organized through [the documentation index](README.md). Keep the English and Chinese READMEs and guides aligned; historical defect reports are context, not current contracts. Update existing guides after implementing a request; use Git history for completed requests, handoffs and review transcripts. Retain upstream licensing and assets when removing obsolete project docs.

## Measuring prompt size

Run `node scripts/measure-prompts.mjs` for UTF-8 byte counts. The offline fixture exercises the skill provider, session preflight, tool registration, worker launch and verification renderer. It uses mock model metadata, an empty temporary workspace and synthetic reviewer events. No model runs.

Use `--samples` with a local tokenizer to count tokens. For example, with Python, tiktoken and the GPT-2 vocabulary cached locally, run

```sh
node scripts/measure-prompts.mjs --samples | python3 -c '
import json, sys, tiktoken
encoder = tiktoken.get_encoding("gpt2")
print({k: len(encoder.encode_ordinary(v)) for k, v in json.load(sys.stdin).items()})'
```

Compare revisions on the same host and path. Samples can include absolute paths. For one entry, add Entry, Preflight and Tools for the same profile. Entry already contains the workflow. Task mode replaces the ordinary tool list. The Lite kickoff is measured as workerKickoff. Standard additionally loads workerRules and workflow. The two receipts represent separate runs with 20 or 5,000 events.

These counts measure plugin text before host formatting, truncation and caching. Actual usage also depends on the provider tokenizer, conversation, extra checks, tool traffic, reasoning and generated answers. Evaluate latency and task quality with the same model and tasks before drawing conclusions about them.

## npm packaging and CI

Install the root package reproducibly with `npm ci --ignore-scripts`. The root has no third-party runtime dependencies; optional tools inside bundled skill directories have their own manifests and are not installed by this command.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run test:decisions
npm run check:pack
```

`check:package` requires `package.json`, `dsh-plugin.json` and `package-lock.json` to agree on the package version. Update the plugin manifest when bumping the npm version, and refresh the lockfile with `npm install --package-lock-only --ignore-scripts`. On a tag build, the tag must be exactly `v<version>`.

`npm pack` runs `prepack`: regenerate the skill registry and coverage, then check metadata, assets and documentation links. `npm run check:pack` runs that hook explicitly and packs once without repeating it, installs the resulting archive into a temporary project offline, checks the installed assets, links and browser render fixture, and loads every registered skill through the installed package's public entry point. It also checks the client, icon and bundle-patch exports. The installed archive also runs the Full workflow regression tests. When the local `npm` command proxies pnpm, the verifier uses pnpm's JSON report and an isolated offline store. The DSH Web acceptance runner exercises the host separately.

The verified archive and its file/integrity report are written to `artifacts/` (Git-ignored). To make an archive without the installation smoke check, use `npm pack`; that writes the archive to the current directory.

GitHub Actions CI (`.github/workflows/ci.yml` in the source checkout) runs on pushes, pull requests and manual dispatch:

1. Node 20, 22 and 24 jobs install from the lockfile, regenerate resources, reject uncommitted generated changes, and run the full checks plus decision-audit regression tests. Full Git history is fetched for the append-only baseline check.
2. After every check job succeeds, a Node 24 job validates the real npm archive and uploads `artifacts/*.tgz` and `package-report.json` as a downloadable artifact for 14 days.

Review-evidence test repositories disable inherited system/global Git configuration inside their isolated test worker. Hosted runners can define Git LFS filters globally; those filters intentionally make production evidence collection withhold host-side diffs. Separate regressions keep both local and inherited filter protection enforced. CI records check logs outside the repository, preserves the failing exit code with `pipefail`, and publishes bounded failure-stack annotations plus seven-day log artifacts.

CI does not publish to npm and needs no npm token. Native-host integration tests remain explicitly skipped without `DSH_HOST_MODULE_ROOT`; use the separate [native test procedure](COMPATIBILITY.md#native-test-command) for that evidence. A passing CI run does not establish desktop or mobile acceptance.

### Release Pill

Commit reviewed changes to local `main` first. The workspace **发版** button runs `node scripts/release.mjs` after confirmation. It requires a clean checkout with full history and push access to `origin`. Preview with `node scripts/release.mjs --dry-run`. A successful push means the request was submitted. Check the [Publish workflow](https://github.com/zzalancelot/dsh-pstack/actions/workflows/publish.yml) for the final outcome.

1. With a new commit and a completed prior Release, the Pill increments the patch version, updates both manifests, the lockfile and the four install guides, prepends commit summaries, then pushes main and the new tag atomically. Configure npm trusted publishing for `zzalancelot/dsh-pstack`, workflow `publish.yml`. GitHub Actions needs permission to write repository contents for Releases.
2. Actions tests and installs the packed archive, publishes those bytes to npm with provenance and verifies their integrity. The Release job attaches that original archive. A separate job repacks a copy for GitHub Packages and runs offline installation, settings and workflow tests. A mirror failure leaves the npm publication and GitHub Release intact.
3. Only the mirror job requests `packages: write`. It authenticates with the workflow's `GITHUB_TOKEN`. The scoped package links to this repository through its repository URL. After the first upload, check **Package settings → Change visibility** and select **Public** if the mirror should be visible to everyone. See [GitHub's package visibility guide](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).

Manual runs verify the build by default. To mirror the existing **0.70.2** release, choose **Actions → Publish → Run workflow** on `main` and check `backfill_packages`. This uses the SHA-512 pinned archive from npm. It leaves the existing tag, Release and npm package unchanged. A newer GitHub Packages `latest` tag stays in place. Ordinary main pushes never publish.

For a local check, run `npm run check:pack` followed by `node scripts/check-pack.mjs --github "$(node -p "require('./package.json').version")"`. The scoped archive and `github-package-report.json` appear in `artifacts/`. Neither command publishes.

After a failed atomic push, resolve connectivity and retry the Pill before adding commits. For a failed workflow, rerun the failed jobs from Actions. Publishing skips an existing version only if the bytes match. Never move a public tag or overwrite a published package.

Command semantics follow the [npm pack documentation](https://docs.npmjs.com/cli/v11/commands/npm-pack/) and [GitHub's Node.js CI guide](https://docs.github.com/en/actions/tutorials/build-and-test-code/nodejs).

## Implementation boundaries

`index.js` loads the host schema, registers providers and connects services. The host half uses plain ES modules; `client.js` remains self-contained because the desktop loader differs from a normal web server.

- `lib/settings.mjs`: roles, pools, defaults, legacy migration and Active settings.
- `lib/settings-route.mjs`: authenticated settings, catalogue, mode, audit and panel endpoints.
- `lib/recommend-config.mjs`: one-shot model-backed settings recommendation from the live catalogue and local CLIs; validates every route, effort and reviewer before returning it.
- `lib/model-catalog.mjs`: catalogue discovery, reasoning levels, route collection and effective session authorization.
- `lib/detect-models.mjs`: configuration and local CLI discovery; credential values are not returned.
- `lib/mode-state.mjs`: exact-session mode tracking from committed skill instructions; restoration never grants permission.
- `lib/entry-authorization.mjs`: one pending validation job per session; entry consent writes only the first host policy, catches failures and exposes the result to preflight.
- `lib/mode-command.mjs` and `lib/exit-mode.mjs`: native exit lifecycle, cancellation, idle waiting and optional compaction. Explicit exit prefers enabled billion-context (`biliBasicCompactionPolicy.owner` or agent-visible `acp_status`/`compress`): persist a one-time instruction for the next ordinary model turn, without native compaction or an extra model turn. A prior automatic/legacy exit gets this instruction once when explicitly requested. This adapter follows the installed billion-context 0.1.219 native tool and gate contract; it imports no proxy internals and does not modify proxy configuration. Native registry tests validate selection, persistence and idempotency, not live compression quality.
- `lib/session-runtime.mjs`: route preflight, delegation guards, actual model participation, explicit fallback and closeout.
- `lib/project-checks.mjs` and `lib/verification.mjs`: prerequisites, fingerprints, decision checks and independent CLI review.
- `lib/collaboration.mjs`: optional panel tool and public child lifecycle/stream capture; execution still belongs to normal subagent tools.
- `client.js`: settings, mode mark, live parallel columns and audit presentation.
- `assets/`: skill bodies and on-demand playbooks, principles and guides.

The settings page uses host theme tokens and a container-width breakpoint at 600px. Roles come first; CLI paths live in a native details disclosure, and pool additions use an inline picker. Saving includes collapsed fields. Health checks retain their token-use notice and status feedback.

The browser ModuleLoader id must equal package.json's installed name. Settings slots use that same package name for the bundle key and `<package>#skill-pstack` for the row key. The former unscoped slot keys remain aliases. Package and rendered-client checks verify the scoped identity so renaming the npm package cannot silently hide the settings page.

The mode mark subscribes to session/input Hooks before deciding visibility; busy/idle must not change Hook order. The native session-status hook returns a Map keyed by session id. Agent progress and conclusions use bounded scroll areas (220px and 280px); tool activity is collapsed by default to keep parallel columns compact. Verification results stay in tool results and final delivery text; no persistent composer verification card is mounted.

## Entry authorization

Since 0.62.0 `autoAuthorizeModels` defaults to true on current hosts. `lib/host-authorization.mjs` uses the real SettingsForms namespace `subagent-model-selection-settings`, reads its revision, unions catalogue-validated role/pool routes with existing allowedModels, and atomically mutates only allowedModels and enabled. The default child model and unrelated host settings stay intact. The live subagentModelSelection service is checked after the write and before claiming an existing grant. Plugin service readiness, committed root entry and successful settings saves trigger synchronization; previews and history replay do not. Concurrent writers are retained through bounded revision-conflict retries. Unload cancels writes still awaiting metadata. Missing APIs, invalid descriptors, persistence failures and ineffective writes produce explicit issues. All-inherit configuration with an empty list defers until entry can supply the parent route; it never enables an invalid empty list. CLI routes are excluded. This is a persistent host setting for every session. Opting out stops subsequent synchronization and does not revoke previously saved authorization.

The remaining event protocol below is for legacy hosts only. Current hosts never receive the removed policy event.

The live `session/event` observer accepts only `user/message` with `source.kind=skill-invocation`, `form=instructions`, and the primary entry name or a configured alias. Mode restoration observes history but does not authorize; previews, exit and subagent-origin sessions never authorize.

The authorizer collects every configured native route, strips effort suffixes and verifies metadata with `routeEfforts`. Empty results and excluded models produce visible issues. It checks for an existing policy both before and after asynchronous catalogue lookup, then synchronously appends the registered `subagent/model-selection-policy` event with `{ allowedModels: [{ provider, model }] }`. There is no client change or additional command/tool for consent.

A post-commit observer is not awaited by the host. `agent/pre-step` and delegation therefore await the shared job before reading authorization. Disposed sessions and plugin unload prevent late writes. Existing policies remain unchanged; the runtime never interprets a second write as a successful expansion. Authorization is separate from backend support, credentials and observed execution.

Preflight exposes `entryAuthorization`, repeats exclusion/failure issues in closeout and asks the main agent to state the factual entry outcome publicly. Provider discovery has no session identity and must not claim a session grant. Reloading the plugin does not retroactively authorize historical entries.

## Collaboration and audit

### Admission and user confirmation

Discussion capacity is reserved synchronously in the native tool registry's monotonic guard, before child creation. `tools/execute` repeats admission for older hosts, and final tool results release reservations when later policy/approval stops dispatch. Published catalog entries convert matching reservations to real participants without double counting. Native `subagent` and `subagent_fork`, including nested tool delegation inside the active round, share its participant budget. Finish waits for startup reservations; completed participants retain their seats. No display rows are truncated to conceal existing excess work. Direct host service calls that bypass the tool pipeline are outside this tool guard.

`discussionAgents` is an integer from 1 through 5, default 3; `humanConfirmation` defaults false. Both pass through schema, normalization, settings POST validation and the Active settings body. Each round snapshots these settings. Finish checks observed distinct participants. With confirmation enabled and viable proposals, it retains the active round as `awaiting-user`, clears automatic selections and denies subsequent parent tool calls until selection or explicit exit.

The authenticated POST `/api/dsh-pstack/collaboration/select` validates exact session/group/child membership and completed nonempty results. Selection reserves the round synchronously, uses native `agents.get(sessionId).send(message, 'next-step', true)` to submit an identified user preference, and rolls back on send failure. Native input wakes an idle agent or steers its next step when still active. The clicked preference is normal user input; panel state remains memory-only. Duplicate, cross-session and stale selections are rejected. Missing input support fails visibly without claiming confirmation. Existing review gates remain independent of the user choice.

The main agent explains assignments in ordinary text, opens a panel before spawning, and supplies its selection and summary after workers settle. One active round per parent session keeps membership unambiguous. Child streams include public assistant text and tool names/status, excluding hidden reasoning, arguments and raw result bodies. Text and tool activity are bounded.

### Rendering and replay

When `uiConversation` is available, the client registers a `pstack-collaboration` Chat definition and keyed `conversation.chat.node` renderer. It projects the existing collaboration tool lifecycle into a row with `groupTree=turn`, outside both step/tool grouping and whole-turn process folding. Exclusive Chat matches consume named preparation chunks, calls and tagged successful results, so the native tool renderer does not duplicate the panel. `output.presentationMeta` adds the `pstackCollaboration` marker to normal tool results; no custom event or extra model-facing message is written. Finish receipts produce no second panel, and failed/unrecognized calls retain visible errors.

The independent “多 Agent 讨论” title folds the participant columns and defaults open. Bounded progress/conclusion areas and collapsed tool activity keep the columns compact; the main-agent summary remains below and outside this disclosure. Hosts without the conversation registry keep the tool-panel fallback. Native grouping tests use the installed assembler, tool projection and grouping sources to verify streaming, completion and replay; observable plumbing is supplied by the test fixture.

Panel and audit state are **memory-only**. Never append unknown custom `pstack/*` events: this host cannot mark those log-only events ignorable, and an unknown type can make the entire session unreadable. The registered native authorization event is the sole new durable write in entry authorization. A plugin reload clears panels; original assistant messages remain in normal host history.

## Routing and participation evidence

Internal `runtime.prepare` resolves role/extra bindings and `pool:<tier>`, differentiating empty pools from nonempty blocked pools. Delegation guards refuse unauthorized explicit routes and concealed inherited retries. A public `fallbackReason` records deliberate degradation. Actual identities come from assistant message sources in the current task and registered child runs.

The installed host requires `provider` and `model` together (and both for `reasoning_effort`). It freezes tool arguments before policy hooks; those hooks cannot fill a missing provider. Partial/empty selections are `usage` errors with a complete-invocation hint, including in the final result observer. Only complete routes undergo allowlist checks. Never synthesize `/model` and report it as an unauthorized route.

`spawnVerified` means that a registered child emitted an assistant message identifying that route in this session during the current plugin lifetime. `spawnObservation` includes the first observation time, child id and run id. Parent output, child creation alone, catalogue success and preflight success cannot set it. Observations survive task resets but not disposal/reload; task-local `actualRoutes` and `writingRoutes` reset independently, and late previous-task child output cannot prove new-task participation.

Role settings guide native delegation; the plugin does not automatically dispatch workers. Coding briefs must permit scoped implementation. Closeout requires write evidence for the selected coding role (or the default feature role), rather than merely a read-only reviewer using the same model. `tools/execute` compares workspace source fingerprints around successful file/shell tools, using the caller's observed message route. Writes outside that workspace, unchanged/read-only commands, failed commands and overlapping observed mutators do not establish attributed coding evidence. This adds source comparisons to mutating-capable tools; when comparison fails or concurrent attribution is ambiguous, use explicit fallback instead of claiming participation. Unknown tool names are not attributed. Participation failures are recomputed at closeout, so a later real implementation can satisfy them. Selecting a review role/pool does not replace the coding obligation. Provider policy refusals reported by child `turn/end` are branch failures; do not automatically rewrite or retry them.

## Independent verification and closeout

`pstack_verify` supports the Codex and Cursor CLI adapters with structured verdicts, without shell interpolation. Codex runs `exec --sandbox workspace-write --ephemeral --skip-git-repo-check` rooted at a disposable scratch outside the source, with extra write roots removed, and writes its verdict to an `--output-schema`-guarded file; source access remains read-only. Cursor runs `-p --mode ask --sandbox enabled --trust --output-format json --workspace <source>` with the prompt as a positional argument and a scratch `TMPDIR`; its single JSON envelope is parsed in-process and the `.result` text is validated strictly against the review schema (no Codex-style `--output-schema`/`--output-last-message`). Reports live in `.pstack/verification/<id>.json`. Exit zero alone is insufficient; findings mean ISSUES. Unsupported adapters return BLOCKED. Cancellation, timeout and unload drain the process.

`pstack_closeout` checks reviewer identity, the exact evidence row, report and source fingerprint. Stale/missing review or unresolved routing failure means NOT_VERIFIED. Automatic turn stopping and panel finish recheck without another model turn. Unchanged read-only work needs no paid reviewer or invented log.

Since 0.63.0 native write/edit Session call/result events and tool hooks feed one file-attribution tracker. Canonical in-project paths receive before/after byte+mode hashes, actor, native call/run id and the observed route in writingEvidence. Distinct-file writers may overlap; duplicate observation by hooks and Session events is credited once. Same-file overlap, failed/unchanged writes, ignored/outside paths and concurrent opaque Shell/patch calls receive no file credit. Unknown call ids still block overlapping proofs. The existing whole-project lifecycle fallback remains conservative where file events are unavailable. Source bytes and observed tool success are required; neither model prose nor a list of filenames counts as evidence.

CLI verification timeout is configurable as verificationTimeoutSeconds, integer 30–1800, default 600. Codex runs with a disposable scratch as its writable workspace and TMPDIR, while the actual source root is supplied by absolute path outside that workspace. Explicit legacy sandbox overrides clear extra writable roots, exclude global temp grants and disable command network/escalation; they preserve the user's global model/auth configuration. Cursor starts in the scratch and receives the source only through `--workspace` in read-only `--mode ask`, with `--sandbox enabled` and no `--yolo`/`--force`; unlike Codex it cannot take a structured-output schema, so invalid envelopes or a malformed `.result` are rejected by the in-process validator. Tests may create scratch fixtures but source writes remain denied; tests requiring source mutation remain BLOCKED. Source fingerprints before/after still invalidate a changed-source review. Temporary control/schema/result files live outside scratch and all temporary files are removed afterward. A scratch overlapping source is rejected. Changing the working root means project-local Codex configuration is not used as the review workspace configuration.

The CLI uses JSON progress events. Evidence diagnostics retain duration/deadline, last activity, exit/signal/spawn code, output byte counts, allowlisted event/item types and coarse error-category hints. Raw model text, commands, tool output, headers and credentials are never retained in diagnostics. Categories are hints, not proof of a network/credential cause. Timeout/cancellation/nonzero exit/malformed report/source change still blocks verification, with no automatic paid retry. The offline native sandbox probe explicitly uses the installed sandbox subcommand's required built-in profile, while exec uses its workspace-write compatibility selector; the tests record that distinction rather than claiming a live model run.

0.63.1 fixes the native tool output boundary: missing diagnostic terminal fields and a root writer's missing child runId are explicit null values. JSON.stringify silently omitted undefined in stored evidence, while the native lossless-JSON validator rejected the original in-memory tool result. Regression checks therefore compare actual values against their JSON round trips and disk diagnostics, and dispatch successful/failed pstack_verify and a root-write pstack_closeout through the installed ToolsService validator. The fixture reproduces INVALID_TOOL_OUTPUT before the fix without a paid model request.


## Settings health endpoint

Settings health uses authenticated POST `/api/dsh-pstack/health` and the current unsaved form values. `lib/settings-health.mjs` deduplicates selected routes, validates configured efforts and requires a successful native LLM stream finish (`stop` or `max-tokens`), rather than trusting catalogue metadata. Each model probe has a 15-second deadline and a 128-token output cap. Selected CLIs use executable resolution and a bounded `--version` process check. Only names and availability return to the client; raw errors, output and credentials are excluded. UI results are scoped to the form fingerprint so edits cannot retain stale green status. This is connectivity/startup health, separate from session authorization and independent review.

Since 0.61.3 the local CLI add row follows every detected/custom entry. Adding/updating a custom id runs authenticated POST `/api/dsh-pstack/cli-check` against that unsaved absolute path: executable file checks and a bounded local `--version`, with no model request or settings write. Pending/failed entries cannot be selected as reviewers; successful Codex or Cursor entries immediately use their read-only review adapter. Executable availability and adapter support stay separate, so other CLIs without an adapter are labelled and disabled for review. Checks can be repeated per row; replacement/removal/unmount abort stale client requests, and results are keyed by exact id/path. Config GET discovers CLIs from the current effective configuration rather than the handler's original settings snapshot. The add/probe path never overwrites unrelated edits or automatically selects a reviewer. See the [browser acceptance](acceptance/2026-12-14-cli-settings.md).

In 0.61.4 POST validates CLI identities from the same live entry as GET, merged with the submitted cliPaths/extraClis after validating their shape. configuredCliIds records registered identities independently of current filesystem health. This also admits CLI role/pool bindings configured in the same request. A temporarily missing executable does not make a registered id unknown or block unrelated settings saves; health probes and actual review execution retain their own executable/startup checks. Unknown ids still fail, removal of the only registration takes effect immediately, and the revision check remains inside ConfigEditor.edit. Partial saves no longer fall back to the handler's startup CLI snapshot. See the [save regression](acceptance/2026-12-14-reviewer-save.md).

## Stage limits and task scope (0.60.0)

The configured discussion count is the per-stage ceiling. Collaboration start accepts phase=work|review and optional integer participants within that ceiling. Work defaults to the configured count; review defaults to one. Capacity reservations and exact finish counts are stage-local. Finish before opening a new stage. Human confirmation retains the active scope until delivery of a choice succeeds.

registerModeTracking supplies shared isActive, retain and release methods to runtime and collaboration. A root turn end closes per-task with an ordinary native user/message skill-invocation for pstack-off, deferred until current observers finish. It does not compact or invoke a model. Workflow holds and live children preserve pending work; cancellation releases non-human workflow scope. A queued completion cannot close a newer entry or write after disposal/unload. Reload honors saved exits and expires ended legacy per-task histories. A mid-turn closeout alone does not end a task. Runtime tool bodies also check activity on hosts that no longer support registration-time activation options.

assets/references/models.md is the shared delegation procedure. Preflight is the route authority. The route argument requires binding and selects only a candidate in that binding, preserving authorization and effort checks. Fallback receipts name the resolved replacement. Current hosts expose live subagentModelSelection.allowedRoutes settings; sessionData hosts without them skip unsupported legacy authorization writes. Legacy hosts retain the first-session-policy protocol.

The task-scope test covers task end, ordinary follow-ups, alias re-entry, pending choice, failed delivery, child lifetimes, reload and disposal. With DSH_HOST_MODULE_ROOT it also supports the split 0.3 SessionStore/SessionData API and checks native exit writes and guard admission for work/review stages without paid models.

## Unified delegation and settings protection (0.61.0)

`lib/delegation.mjs` exposes `pstack_subagent` for research and `pstack_implement` for coding. Each calls `runtime.prepare` internally, then calls `ToolsService.execute` for the bundled native `pstack_delegate` instance. No direct subagent-service start or writable fallback bypasses host authorization, approvals, native argument checks, cancellation or participant guards. It forwards native deferred context and retains actual errors. Only the inner native call consumes a discussion seat. Briefs include the packaged worker path and resolved binding without copying the entire parent history.

Default research uses the independently composed `pstack-readonly` preset, a native tool registry, read-only file tools and the host sandbox/mode event. `lib/research-policy.mjs` refuses file mutations, wider sandbox requests and nested delegation. Research fails if sandbox policy is missing. Implementation access retains the parent's normal native preset/permissions; the option grants no extra permission. On registries that do not expose the native delegate as a directly callable entry, the wrapper reports unavailable rather than bypassing registry restrictions.

`lib/settings-persistence.mjs` hashes the effective raw entry, including unknown/legacy values. GET returns its revision. POST requires a revision (428 without one) and compares it in ConfigEditor.edit's callback under DSH's profile/home file locks; mismatches return 409. Native locking, atomic persistence, validation and rollback remain owned by ConfigEditor. Unchanged fields are retained. No second SQLite configuration store is introduced.

The client keeps a baseline, persists dirty drafts, warns on beforeunload, requires confirmation to discard and prevents duplicate saves. A pending save updates only its submitted baseline, so edits made while waiting remain dirty. Failed/conflicting saves keep the draft; reloading a stale draft preserves its original revision rather than silently blessing it against new server values. Existing scoped/legacy settings slots remain registered.

In 0.61.1 the preset, collaboration admission and runtime audit share readonlyDenial. Read-only permission rejects precede capacity checks and return a model-visible PSTACK_READONLY marker. Audit classifies only a structured code matching the actual readonly caller/predicate as a policy observation, retaining code/tool/actor. These observations never become sticky routing failures; native route/provider failures still do. Collaboration automatic closeout uses the recorded scope or observed write state, with runtime fingerprint checks retaining code-work escalation. The GUARD-2-SLOTS-V2 native regression exercises both read-only entry paths, the next inherited sibling, full-stage precedence, readonly closeout and subsequent genuine authorization revocation.

In 0.61.2 only the native structured input codes DUPLICATE_AGENT_NAME, INVALID_AGENT_NAME and INVALID_ARGS classify as usage. The original error, code, tool and actor remain visible; correcting a name can retry the same inherited binding within one parent conversation. Unknown errors and genuine route/provider/authorization failures remain sticky routing failures. The wrapper retains native codes in its error text even when the outer tool pipeline wraps a plain Error. Names can be omitted for host allocation; explicit names are never automatically replaced.

Collaboration cancel requires the current exact group, no participants, no startup reservations and a public failure summary. It marks cancelled and releases the workflow hold; it cannot claim completion, bypass the exact finish count or dismiss human choice. The original panel renders the cancellation reason and stops polling without displaying an older stage's closeout as its outcome. See the [same-conversation regression](acceptance/2026-12-14-name-retry.md) for the native deterministic sequence and remaining live-model scope.

Run [user-path acceptance](ACCEPTANCE.md) separately from ordinary checks. It creates a disposable real DSH profile and browser context, verifies settings/ConfigEditor/sandbox behavior and runs installed-host pipeline tests with deterministic child results. The authenticated test probe is only mounted in that isolated profile, never the product patch. A green fixture or script syntax check alone is not live UI acceptance.

The original hover GIF is bundled into `client.js` as a data URI by `npm run build:avatar` (also part of build/prepack). Browser image loads cannot rely on the host fetch adapter’s routing or authentication, so the preview issues no image API request. Its decoded bytes must exactly match `assets/avatar/lauren-tan-original.gif`; both CI and publishing reject uncommitted generated client changes.

## Todo lifecycle

`lib/todo-lifecycle.mjs` replays the host's `todos` projection rules (`todo/write` replacement and `turn/start` reset). Managed turn endings and off-mode instructions schedule reconciliation after event publication; newer snapshots/turns and plugin disposal win. `pstack_closeout` and the native exit command also reconcile directly. Residual active items become pending, never completed; unfinished-plan closeout issues are recomputed on every attempt. The Client shadows only the public `conversation.input.dock` todo entry at priority -1 with an accurately labelled plan panel. It does not mutate host DOM or install files.

Run `node --test scripts/todo-lifecycle.test.mjs` for lifecycle, closeout, exit, client and instruction regressions. Set `DSH_HOST_MODULE_ROOT` and use the installed compatible Node/Electron to include the native tool/projection case. `npm run test:acceptance` additionally checks the real Web panel and records `todo-paused.png` and `todo-completed.png`, using the isolated offline probe in `scripts/todo-acceptance-probe.mjs`.

## Context regression checks

The prompt fixture also measures a repeated entry body and the notice on a follow-up with unchanged preflight. Count these as incremental additions. The original instructions remain in history. A host summary, intervening exit or changed settings force a full entry. Run `node --test scripts/model-context.test.mjs scripts/history.test.mjs` with the installed modules to exercise the actual DSH token meter, replacement, restore and tool renderer. The fixture with one oversized read tests a narrow case. It cannot establish an end-to-end reduction.

For an offline estimate, pipe one decompressed DSH v4 session log into `scripts/measure-history.mjs` under the [native test environment](COMPATIBILITY.md#native-test-command). For example, on macOS with zstd and the packaged host use

```sh
zstd -dc "$SESSION_LOG" | DSH_HOST_MODULE_ROOT='/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai' ELECTRON_RUN_AS_NODE=1 '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' scripts/measure-history.mjs
```

The reader prints aggregate numbers only. Each snapshot starts independently at a recorded turn with a pstack audit notice. It estimates eligible replacements against the original surface before that turn. It does not simulate the subsequent conversation, plugin availability, host projections, tool schemas, cache pricing or recall calls. Use run-ledger comparisons on matched tasks to assess provider usage. Compare actual results and review verdicts alongside the input, output and cache buckets.

## Run ledger

Each coordinator task started by the session runtime gets one v1 JSON file under `$DSH_HOME/pstack/runs/<sha256(canonical workspace)>/<taskId>.json` (default home `~/.dsh`). Set `PSTACK_RUNS_ROOT` to replace the runs directory for both plugin and CLI, `PSTACK_RUNS_KEEP` to change the 30 most recently updated files per workspace, or `PSTACK_RUNS=0` to disable recording. Node tests require an explicit temporary root to record.

The plugin settings expose this as a developer option (`runLedger`, default on). Turning it off stops new ledger writes; `PSTACK_RUNS=0` remains an environment-level override.

From this checkout use `npm run runs -- list`, `show ID`, `diff OLD NEW` or `export ID` with the same prefix. For other workspaces run `node /path/to/dsh-pstack/scripts/pstack-runs.mjs list` from the workspace root. Only export writes a copy to `.pstack/runs/ID.json`. Review session and model identifiers before sharing.

The file contains taskId, rootSession, started/updated (epoch ms), complete, issues, tokens, catalog, workers and sessions. Worker rows link scheduler tasks, batches, retries and status. Session rows contain parentSession, role, preset, taskId, lifecycle, model calls, tools, structural skills, retries and verdicts. Calls use the session usage replacement rules. Input excludes cache reads and writes. Total adds input, output and both cache buckets. Missing samples yield null or an incomplete subtotal. Route hints are flagged. Unknown effort or skill identity stays unknown. Prompts, arguments, results and command text are excluded.

Diff aligns sessions by role, preset and occurrence. Tool totals count the issuing model step once, grouping parallel tools. DSH does not meter individual tools or isolate prompt costs. Check paths before attributing savings. Writes are best effort and coalesced. Reload leaves interrupted runs incomplete and starts recording again at the next task boundary. No audit events are appended to DSH logs.
