# DSH pstack

**English** · [中文](README.zh.md) · [Documentation](docs/README.md)

DSH pstack brings Lauren Tan's pstack workflow to DeepSeek Harness. Use `/pstack` to investigate a bug, delegate implementation and review the result. For work across several modules, one coordinator can run multiple sessions in the same workspace.

- **Model routing.** Assign models and reasoning effort to five roles or choose from strong, medium and weak model pools. Preflight checks which routes are available.
- **Multi-agent discussion.** See each agent's progress and conclusions side by side. You can choose a proposal before work continues. The participant limit is 1–5 per stage, with a default of 3.
- **Multi-session work.** Run up to 8 worker sessions in parallel, with a default limit of 4. Each worker can run its own multi-agent discussion. Only the parent session schedules workers.
- **Verification.** Research agents run read-only. Optional Codex CLI review checks the assigned module against its starting state. The parent verifies the integrated result.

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

## Work across modules

[Multi-session task mode](docs/GUIDE.md#multi-session-task-mode) is off by default. Enter `/pstack` in the parent conversation, open the status menu beside the message box and enable **Multi-session task mode** (多会话任务模式). Then try this request.

```text
Assign orders and inventory to separate sessions. Run their unit tests in parallel.
Both need the same staging database. Let one session at a time run integration tests,
then verify both modules together and report any unresolved issues.
```

Workers with overlapping or unspecified write scopes run in sequence. The coordinator can schedule [exclusive resources](docs/GUIDE.md#exclusive-resources) such as databases, license seats or devices for just the steps that need them. The panel shows occupancy, queue length, peak usage and utilization. Scheduling applies within one coordinator's task tree. External processes and arbitrary shell commands can bypass it.

## Documentation and development

- [User guide](docs/GUIDE.md) covers settings, collaboration and delivery. Missing or stale required review evidence yields `NOT_VERIFIED`.
- [Compatibility](docs/COMPATIBILITY.md) covers DSH 0.3 and historical 0.2 contracts.
- [Acceptance](docs/ACCEPTANCE.md) describes repeatable host and browser checks.
- [Development](docs/DEVELOPMENT.md) explains how to run `npm run check` and validate the installation archive with `npm run check:pack`.

## License

[MIT](LICENSE). Upstream pstack is copyright Lauren Tan. See [NOTICE](NOTICE) for attribution.
