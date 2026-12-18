# DSH pstack

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">中文</a>
</p>

<p align="center">
  <a href="docs/README.md"><img src="https://img.shields.io/badge/Documentation-1677BA?logo=googledocs&amp;logoColor=white" alt="Documentation"></a>
  <a href="docs/GUIDE.md"><img src="https://img.shields.io/badge/User%20Guide-536DFE?logo=readthedocs&amp;logoColor=white" alt="User Guide"></a>
  <a href="https://github.com/zzalancelot/dsh-pstack/issues"><img src="https://img.shields.io/badge/Issues-23845B?logo=github&amp;logoColor=white" alt="Issues"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ds-harness-pstack"><img src="https://img.shields.io/npm/v/ds-harness-pstack?logo=npm&amp;logoColor=white&amp;color=CB3837" alt="Latest npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-1677BA" alt="MIT license"></a>
  <a href="https://github.com/zzalancelot/dsh-pstack/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zzalancelot/dsh-pstack/ci.yml?branch=main&amp;label=CI&amp;logo=githubactions&amp;logoColor=white" alt="CI status"></a>
  <a href="https://www.npmjs.com/package/ds-harness-pstack"><img src="https://img.shields.io/npm/dm/ds-harness-pstack?color=20A77B&amp;label=Downloads/month" alt="Monthly npm downloads"></a>
</p>

DSH pstack brings [Lauren Tan’s pstack workflow](NOTICE) to DeepSeek Harness. Use `/pstack` to investigate a bug, compare proposals and review a fix in one conversation. For work across modules, dispatch tasks to separate sessions and keep taking requests in the parent conversation.

[Install](#install) · [Choose a mode](#choose-a-mode) · [Work across modules](#work-across-modules) · [Concurrency and approvals](#concurrency-and-approvals) · [Project actions](#project-actions)

## Install

In DeepSeek Harness, open **Plugins → Add plugin** and enter the npm package name and version.

```text
ds-harness-pstack@0.70.2
```

Enable the plugin and restart if prompted. Configure models and optional Codex or Cursor CLI review under **Plugins → DSH pstack**. See the [installation guide](docs/GUIDE.md#install) for CLI installation and updates.

## Choose a mode

| Mode | How to enter | What happens |
| --- | --- | --- |
| **Lite** | Leave pstack off or enter `/pstack-off` | Use the normal DSH conversation. A managed Lite worker handles its own assignment without delegating. |
| **Standard** | Enter `/pstack` with multi-session mode off | Run the workflow in this conversation. Agents can investigate, implement or review a change in stages. |
| **Full** | In the parent, enter `/pstack`, then enable **Multi-session task mode** (多会话任务模式) in the status menu beside the composer | The parent dispatches work to separate sessions in the same workspace. An independent session checks the combined result. |

### Start a task

```text
/pstack Reproduce the export bug, delegate the fix to the coding role and run the regression tests.
```

Assign models and reasoning effort to five roles, choose from strong, medium and weak model pools, or use `inherit` to follow the session model. Preflight checks route availability. Role settings guide delegation but do not start agents on their own. Research agents work read-only.

## Work across modules

Enable [Full mode](docs/GUIDE.md#multi-session-task-mode) before sending a request like this.

```text
Assign orders and inventory to separate sessions. Run each module’s unit tests.
Check that placing an order reduces stock exactly once and that a failed order
leaves it unchanged. Run the integration tests and report any gaps.
```

```mermaid
flowchart TD
    P["Parent dispatches tasks and saves the receipt"] --> N(["Parent ready for the next request"])
    P --> R["Workers register resources and queue on conflicts"]
    R --> A["Build and test orders"]
    R --> B1["Build and test inventory"]
    A --> V["Independent session tests both modules together"]
    B1 --> V
    V -->|Pass| D(["Verified"])
    V -->|Defect traced to a task| F["Targeted repair, up to two rounds"]
    F -->|Retest| V
    V -->|Missing evidence or unresolved issues| B["Blocked"]
```

Workers follow the parent’s assignments and register their interfaces before editing. The parent resolves incompatible plans. Workers acquire [exclusive resources](docs/GUIDE.md#exclusive-resources) only when needed.

After all required tasks pass, a separate Standard session checks the original request and any revisions. If the root `package.json` defines `test:integration` or `test:e2e`, each declared suite must pass.

**Is work still running?** The parent can be idle while workers are active. Open **Task and approval center** (任务与审批中心) in the same status menu. Expand a task to see its mode, write scope, blockers and test results. The DSH subagent count alone cannot tell you how many independent sessions are running.

## Concurrency and approvals

Under **Plugins → DSH pstack → 多 Agent 协作**, the two limits apply at different levels.

| Setting | What it controls | Default |
| --- | --- | --- |
| Parallel work sessions (并行工作会话上限) | Active work sessions per Full parent. Set `taskConcurrency` to 1–8 or 0 for no plugin cap. | Unlimited, subject to host capacity and resource conflicts |
| Participants per stage (每阶段人数上限) | Participants in one Standard collaboration stage. Set `discussionAgents` to 1–5. | 3 for work, 1 for review |

Upgrades preserve saved limits. With **3 sessions** and **2 participants**, a fourth session queues when all three slots are busy. Each Standard session can use up to two participants per stage. Lite workers cannot delegate.

- **Worker upgrades.** Development and repair workers start in Lite. Only you can approve a request to enable `/pstack` (Standard) on the native DSH card. A Standard worker can delegate one level. Workers cannot enter Full or create more sessions.
- **Questions and proposals.** Worker questions go to you by default. You can delegate one question or future questions for the same request to the parent. **选定方案后继续** separately pauses a discussion until you pick a proposal.
- **Workflow activation.** **启用方式** controls whether `/pstack` stays active after entry (default), applies to one task or starts automatically. The Full switch is separate.
- **Model authorization.** Automatic authorization is on by default. On supported hosts it enables child-model selection and adds validated native models to the DSH allowlist for all sessions. Turning it off leaves existing grants in place. [Authorization details](docs/GUIDE.md#entry-authorization)

## Project actions

Use `/pill workspace Tests Run the project unit tests` to create a shortcut above the composer. Use `global` instead of `workspace` to share it across projects.

<details>
<summary>Configure commands, prompts and remote builds in JSON</summary>

Create `pstack.actions.json` in the workspace root or use the fallback `.pstack/actions.json`. Each file holds up to 8 actions. Omit `confirm` in a hand-written entry to require confirmation. Shortcuts created by `/pill` default to one click.

```json
{
  "actions": [
    {
      "id": "build",
      "label": "Build",
      "description": "Build the project",
      "command": "npm run build",
      "confirm": false
    },
    {
      "id": "push",
      "label": "Push",
      "command": "git push",
      "confirm": true
    },
    {
      "id": "package",
      "label": "Package",
      "prompt": "Use the project's package skill and report the result.",
      "confirm": false
    }
  ]
}
```

Each action needs an `id` and a `label`. Optional fields include `description`, `cwd`, `timeoutMs` (1000–600000) and `confirm`.

- `command` runs a shell command in the session’s working directory under its sandbox policy. Results appear in the output panel.
- `prompt` sends a message to the current session through the composer. Choose either `command` or `prompt`.
- `remote-package` builds, downloads and deploys on the host through the DSH remote plugin. Results appear in the output panel. Supply `bundleCommand`, `bundleName` (supports `{sha8}`), `buildMessage`, `deployCommand` (supports `{localPath}`) and a `remote` object with `backend`, `hostId`, `workspaceId` and `sessionId`. Optional `waitMs` accepts 10000–1200000 and defaults to 600000.

Refresh after editing. Invalid entries are skipped. The row stays hidden when no actions are available.

**Project skills.** The plugin discovers user-invocable skills in `.dsh/skills` first, then `.agents/skills`. It supports `<name>/SKILL.md` and `<name>.md`. Buttons use the frontmatter `name` and `description` and the first level-one heading. Clicking a button submits `/<name>` through the composer.

**Shortcut scope.** `/pill [scope] <label> <intended effect>` defaults to the workspace (`workspace` or `工作区`). It prefers a local command that uses no model tokens and falls back to a prompt when no safe command fits. It updates the existing file or creates the root file if neither path exists.

Choose `global` or `全局` to save to `$DSH_HOME/pstack/actions.json`, which defaults to `~/.dsh/pstack/actions.json`. Global shortcuts are shown before workspace actions. A local action or discovered skill takes precedence over a global shortcut with the same ID, label, command or prompt.

</details>

## Documentation and development

- [User guide](docs/GUIDE.md) covers settings, collaboration and delivery. Missing or stale required review evidence yields `NOT_VERIFIED`.
- [Compatibility](docs/COMPATIBILITY.md) covers DSH 0.3 and historical 0.2 contracts.
- [Acceptance](docs/ACCEPTANCE.md) describes repeatable host and browser checks.
- [Development](docs/DEVELOPMENT.md) explains how to run `npm run check` and validate the installation archive with `npm run check:pack`.

## License

[MIT](LICENSE). Upstream pstack is copyright Lauren Tan. See [NOTICE](NOTICE) for attribution.
