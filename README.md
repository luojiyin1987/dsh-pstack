# DSH pstack

**English** · [中文](README.zh.md) · [Documentation](docs/README.md)

DSH pstack is a task workflow and multi-model collaboration plugin for DeepSeek Harness. It adapts Lauren Tan's pstack methods into on-demand skills that help agents break down tasks, coordinate implementation and review, and check results and verification evidence before delivery.

- Five task roles and strong, medium and weak model pools, with reasoning-effort and local CLI configuration.
- 1–5 agents per discussion, public progress and conclusions, and optional user selection before continuing.
- Session route preflight and independent Codex CLI review; missing or stale evidence is marked `NOT_VERIFIED`.
- One-call native delegation, sandbox-enforced read-only research, and settings conflict/draft protection.

## Install

Open **Plugins → Add plugin** in Harness and enter this GitHub source:

```text
github:zzalancelot/dsh-pstack#main
```

Confirm installation, enable the plugin and restart if prompted. Configure it on the **Plugins → DSH pstack** detail page.

See [installation](docs/GUIDE.md#install) for CLI, local installation and updates.

## Use

```text
/pstack Fix this project's export bug. Reproduce it, implement the fix and verify it.
```

Configure roles and pools as needed; `inherit` follows the session model. Role settings guide delegation and do not automatically launch workers.

Current DSH hosts own child-model authorization; pstack reads and respects it. Legacy hosts retain the first-policy entry-consent protocol. Enter `/pstack-off` to exit and continue in the same conversation.

## Documentation and development

- [User guide](docs/GUIDE.md): settings, authorization, discussion and verification.
- [Compatibility](docs/COMPATIBILITY.md): current DSH 0.3 evidence and historical 0.2 contracts.
- [Acceptance](docs/ACCEPTANCE.md): repeatable real-host/browser paths and published scope of verification.
- [Development](docs/DEVELOPMENT.md): `npm run check` runs checks; `npm run check:pack` validates an archive in `artifacts/`. CI checks and tag publishing use separate workflows.

## License

[MIT](LICENSE). Upstream pstack is copyright Lauren Tan; see [NOTICE](NOTICE) for attribution.
