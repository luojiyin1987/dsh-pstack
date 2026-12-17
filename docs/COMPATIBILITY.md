# Host compatibility

[Documentation](README.md) · [Development](DEVELOPMENT.md)

## Compatibility at a glance

| Area | Documented baseline and boundary |
| --- | --- |
| Native integration | Current DSH 0.3.0-rc.1 pipeline tests; historical 0.2.2-rc.5 coverage below |
| Settings and mode mark | 0.61.0 real isolated Web settings acceptance plus existing browser fixtures; scope in the acceptance record |
| Discussion | Native conversation grouping contract; tool-panel fallback when the conversation service is absent |
| Exit compaction | Requires optional host services; exit still works when compaction is unavailable |
| Independent review | Codex and Cursor CLI adapters; other adapters report unsupported |
| Persistence | Panel and audit state clear on plugin reload; original assistant history remains |

The baseline below describes existing evidence, not a compatibility promise for every Harness release. Source version: [package.json](../package.json). Installation and user-facing behavior: [user guide](GUIDE.md).

Version 0.61.0 adds [repeatable real-host/browser acceptance](ACCEPTANCE.md) and a [dated result](acceptance/2026-12-14.md). The complete native bundle supplies pstack_delegate and a pstack-readonly preset. Unified delegation uses the native tool pipeline, not a direct startActivation call. A missing preset or native entry is a visible failure. Current support requires DSH 0.3; the old authorization description below is historical and does not grant permission on current hosts.

## Tested contract

Version 0.55.0 integration tests use the installed DSH **0.2.2-rc.5** modules. They exercise native SessionStore events, Tool registry, agent middleware, the installed child-model assertion and the installed model-policy definition through the native incremental projection registry. The same existing session changes from parent-only to an eligible configured route after committed entry, without a restart or second command.

These are offline host integration tests with deterministic catalogue/call-configuration responses. They do not claim a paid cross-provider model run, credential validity, or a newly reinstalled desktop UI check. The client fixture separately renders the unchanged browser module. Earlier installed-app checks established settings and mode-mark surfaces; they do not establish new authorization behavior in a live model run.

## Discussion rendering

Introduced in 0.56.0, independent discussion rows use `uiConversation.events.register`, exclusive Chat-target matches, the keyed `conversation.chat.node` slot and `groupTree=turn`. These contracts were checked with the installed 0.2.2-rc.5 assembler, tool projection and process-grouping sources. The test verifies that named streaming chunks and successful start/finish receipts do not create a duplicate tool panel, while ordinary tools keep their group. Fixtures supply observable plumbing. The rendered-component browser preview was clicked through expansion and collapse, confirming the summary stays visible; a restarted application window was not visually inspected. Hosts without the conversation service retain the existing tool-panel fallback.

The row anchor can be reconstructed from ordinary tool events, but the live participant content remains memory-only as documented below; this change does not introduce durable panel replay after host restart.

## Model authorization dependency

The remainder of this section documents the historical 0.2 contract. Current 0.3 uses live subagentModelSelection settings; see the 0.3 boundary below.

DSH records a log-only `subagent/model-selection-policy` event whose payload is **allowedModels**, an array of nonempty `{ provider, model }` pairs. It is a registered host event, unlike custom `pstack/*` types. The event does not enter model-facing history.

The `subagentModelSelectionPolicy` projection folds events incrementally and accepts the **first** policy it sees. It ignores subsequent policies. With no policy, explicit child selection permits only the current parent provider/model. Child sessions inherit parent policy and cannot widen it.

The host's normal settings path seeds a policy only at initial session creation. In this build that is a host write-path choice, not a projection restriction: a first policy appended after existing history still updates the live projection. Committed `/pstack` or alias entry is user consent to that first write. Validation is asynchronous, so the plugin awaits its pending job before this turn's preflight reads the policy. Existing policies are never replaced or broadened.

Future DSH releases may require the first policy before `firstLiveSeq`, change the event schema, stop incremental folding, or adopt last-policy-wins semantics. Re-run the native authorization integration test on upgrades. If the contract changes, update the integration rather than assuming a successful append grants permission. Preflight must continue reporting blocked/unknown routes and actual participants honestly. Backend model-selection support and credentials remain independent checks.

## Required and optional surfaces

Entry needs `skills.registerProvider` and committed `session/event` observations. Native authorization additionally needs catalogue resolution and the session snapshot/append API. The client uses `plugins.row.config`, `plugins.bundle.config`, composer slots and `tool.call.toolview`; API routes use authenticated `webServer.register`.

Runtime tools and panels need `tools` and `sessions`. Agent middleware reads `agent/pre-step`, `tools/pre-execute`, `tools/result`, `agent/turn-stopping`, child lifecycle and public stream events. Unsupported hosts keep attributed text and report unavailable runtime gates rather than inventing verification.

`/pstack-off` needs `commands`. When enabled, billion-context is preferred, detected from its `biliBasicCompactionPolicy` service or the current agent’s `acp_status`/`compress` tools. The command persists the compression rule for the next ordinary model turn; it never calls native compaction on that path, even if ACP tools are temporarily unavailable. Proxy compression does not replace the native session surface, so the native token meter is not evidence of ACP savings. Without billion-context, automatic native history compaction needs `compaction`, `tokenMeter` and `sessions`. In prior installed-profile checks on 0.2.2-rc.5, `compaction` and `tokenMeter` were not exposed to this plugin context: exit worked and reported that history was not compacted. Native deterministic compactor tests prove replacement and retained exit instructions when those services are available, not live summary quality.

Panels and runtime audit are memory-only and clear on plugin reload. Do not reintroduce durable custom events to gain replay: the host cannot safely read those unregistered log-only types.

## Native test command

For the macOS ASAR installation:

```sh
DSH_HOST_MODULE_ROOT='/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai' \
ELECTRON_RUN_AS_NODE=1 \
'/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' --test scripts/*.test.mjs
```

With an unpackaged installation, point `DSH_HOST_MODULE_ROOT` at its `node_modules/@deepseek-ai` and run `node --test scripts/*.test.mjs`. Without that variable, native tests explicitly skip. Resource, documentation-link, decision-log and client checks are separate commands in `npm run check`.

## Upgrade verification

Run automated checks first, reinstall the linked bundle, then restart DSH. Confirm entry and alias behavior in an existing session with no policy, preflight route eligibility, unchanged existing policies, exit and fallback reporting. Exercise settings, the mode mark and an actual collaboration round if client or host surfaces changed. A syntax check or rendered fixture alone does not establish installed-app behavior.

## DSH 0.3 boundary

The installed desktop was 0.3.0-rc.1 during the 0.60.0 fixes. SessionStore moved to dsh-session-store, and live subagentModelSelection settings replaced the old session-policy projection. Five old-host fixtures fail on the unmodified repository on this installation. They now explicitly skip when their removed 0.2 API is absent; assertions still run when that legacy contract exists. No old-host assertion was weakened. Do not use the old policy event to grant access on 0.3.

The new task-scope native test constructs an array-backed session through the actual 0.3 SessionData/SessionStore services and checks native exit writes, guard registration and bounded work/review stages. The current UI grouping integration remains a separate test. This is bounded compatibility evidence, not acceptance of every installed UI, provider or CLI path. No paid model was called by these checks.
