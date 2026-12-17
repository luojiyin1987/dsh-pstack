# DSH pstack

**English** · [中文](README.zh.md) · [Documentation](docs/README.md)

DSH pstack brings Lauren Tan's pstack workflow to DeepSeek Harness. Use `/pstack` to investigate a bug, delegate implementation and review the result. For work across several modules, one coordinator can run multiple sessions in the same workspace.

- **Model routing.** Assign models and reasoning effort to five roles or choose from strong, medium and weak model pools. Preflight checks which routes are available.
- **Multi-agent discussion.** See each agent's progress and conclusions side by side. You can choose a proposal before work continues. The participant limit is 1–5 per stage, with a default of 3.
- **Multi-session work.** Run up to 8 worker sessions in parallel, with a default limit of 4. Each worker can run its own multi-agent discussion. Only the parent session schedules workers.
- **Verification.** Research agents run read-only. Optional Codex or Cursor CLI review checks the assigned module against its starting state. The parent verifies the integrated result.
- **Project actions.** Put build, test or push commands in a workspace-local `pstack.actions.json`; they appear as compact shortcuts above the composer, with confirmation and captured output.

## Install

In Harness, open **Plugins → Add plugin** and enter this GitHub source.

```text
github:zzalancelot/dsh-pstack#main
```

Confirm installation, enable the plugin and restart if prompted. Configure roles, local CLIs and independent review under **Plugins → DSH pstack**. See the [installation guide](docs/GUIDE.md#install) for CLI installation and updates.

**Model authorization is on by default.** On supported hosts, pstack tries to enable child-model selection and add validated native models to the host's allowlist. This affects all sessions. Turning off automatic authorization stops future updates and leaves existing grants in place. [Authorization details](docs/GUIDE.md#entry-authorization)

## Start a task

```text
/pstack Reproduce the export bug, delegate the fix to the coding role and run the regression tests.
```

A role setting guides delegation. It does not launch an agent on its own. Use `inherit` to follow the session model. Enter `/pstack-off` to exit the workflow and continue in the same conversation.

## Project actions

Add a `pstack.actions.json` file at the workspace root (or `.pstack/actions.json` as a fallback) to place quick-action pills above the composer. An action is either an explicit shell command, run in the session's working directory under the session's sandbox policy, or a prompt that is sent through the composer to the current session. A third kind, `remote-package`, runs a build → download → deploy pipeline directly on the host through the DSH remote plugin, without sending any message to the visible conversation. `confirm` defaults to `true`.

```json
{
  "actions": [
    {
      "id": "build",
      "label": "打包",
      "description": "Build the project",
      "command": "npm run build",
      "confirm": false
    },
    {
      "id": "push",
      "label": "推送",
      "command": "git push",
      "confirm": true
    },
    {
      "id": "package",
      "label": "打包",
      "prompt": "Use the project's package skill and report the result.",
      "confirm": false
    }
  ]
}
```

The file may contain up to 8 actions. Supported fields are `id`, `label`, `command` **or** `prompt`, optional `description`, `cwd`, `timeoutMs` (1000–600000) and `confirm`. A `remote-package` action instead takes `bundleCommand`, `bundleName` (a `{sha8}` template), `buildMessage`, `deployCommand` (a `{localPath}` template), a `remote` object with `backend`, `hostId`, `workspaceId` and `sessionId`, plus optional `waitMs` (10000–1200000, default 600000). Command and `remote-package` results are shown in an output panel; prompt actions use the normal conversation send path. Invalid entries are skipped silently. A missing file, an empty action list, or a file with no valid actions shows no row. Refresh the page after editing the file to read it again.

Project skills appear as pills automatically. A user-invocable skill under the workspace's `.dsh/skills` (or, at lower priority, `.agents/skills`) — either a `<name>/SKILL.md` bundle or a flat `<name>.md` file — surfaces with its frontmatter `name` and `description` and its first `#` heading as the label. Clicking a skill pill writes `/<name>` into the composer and submits it, so the skill runs through the normal DSH command path rather than the host route.

You can create a pill from the composer with the `/pill` skill: `/pill [<scope>] <label> <expected usage or effect>`, where `<scope>` is `全局`/`global` or `工作区`/`workspace` (default `工作区`). The skill inspects the workspace and saves a reusable action, preferring a local command that consumes no model tokens and using a prompt only when no safe command can perform the intent. A workspace pill saves to the existing `pstack.actions.json`, or `.pstack/actions.json` when only that file exists, or creates the root file otherwise. A `全局` pill saves to the shared global store (`$DSH_HOME/pstack/actions.json`, falling back to `~/.dsh/pstack/actions.json`) and appears in every workspace unless a local pill or discovered skill with the same id, the same label, or the same command/prompt overrides it there. New pills are one-click (`confirm` is `false`); edit the JSON later to change them.

## Work across modules

[Multi-session task mode](docs/GUIDE.md#multi-session-task-mode) is off by default. Enter `/pstack` in the parent conversation, open the status menu beside the message box and enable **Multi-session task mode** (多会话任务模式). Then try this request.

```text
Assign orders and inventory to separate sessions. Run their unit tests in parallel.
Both need the same staging database. Let one session at a time run integration tests,
then verify both modules together and report any unresolved issues.
```

Workers with overlapping or unspecified write scopes run in sequence. The coordinator can schedule [exclusive resources](docs/GUIDE.md#exclusive-resources) such as databases, license seats or devices for just the steps that need them. The panel shows occupancy, queue length, peak usage and utilization. Scheduling applies within one coordinator's task tree. External processes and arbitrary shell commands can bypass it.

Task intake is non-blocking: submit several requests in a row and each spawns its own session without waiting. Tasks that edit the exact same file mark it in `preemptiveFiles` so the edit step alone is serialized by a file lease. Use `pstack_task_batch` to read the aggregate and close the batch; the normal `pstack_verify` remains the CR.

## Documentation and development

- [User guide](docs/GUIDE.md) covers settings, collaboration and delivery. Missing or stale required review evidence yields `NOT_VERIFIED`.
- [Compatibility](docs/COMPATIBILITY.md) covers DSH 0.3 and historical 0.2 contracts.
- [Acceptance](docs/ACCEPTANCE.md) describes repeatable host and browser checks.
- [Development](docs/DEVELOPMENT.md) explains how to run `npm run check` and validate the installation archive with `npm run check:pack`.

## License

[MIT](LICENSE). Upstream pstack is copyright Lauren Tan. See [NOTICE](NOTICE) for attribution.
