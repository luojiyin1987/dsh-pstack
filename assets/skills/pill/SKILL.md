---
name: pill
description: Create a reusable workspace pill from a label and intended usage/effect. Prefer a local command that needs no model tokens; use a prompt only when no safe local command exists.
disable-model-invocation: true
---

# Create a workspace pill

The user invoked `/pill <label> <expected usage or effect>`.

Treat the first whitespace-delimited token after `/pill` as the label. Everything after it is the intended usage or effect; do not treat the examples in this file as literal input.

## Choose the cheapest execution

Inspect the current workspace before choosing:

- `package.json` scripts
- the existing `pstack.actions.json`
- project skills under `.dsh/skills` or `.agents/skills`
- any command that already implements the requested behavior

Prefer a **local command** (`kind: "command"`) whenever it can perform the intent directly. This is the non-token-consuming option: clicking the pill runs in the host and does not start a model turn. Use a **prompt** (`kind: "prompt"`) only when no safe, reproducible local command can perform the intent. Do not create a prompt pill merely because a prompt would be easier to describe.

If several implementations are possible, choose the one that does not consume model tokens. Use a command for tests, builds, checks, scripts, git operations and other deterministic operations; use a prompt only for judgment or explanation that requires the model.

## Persist the pill

Call the `pstack_pill` tool exactly once with:

- `label`: a short label, at most 24 characters
- `kind`: `command` or `prompt`
- `command`: when `kind` is `command`
- `prompt`: when `kind` is `prompt`
- `confirm`: `true` for destructive or irreversible operations, otherwise `false`

The tool saves the action in the current workspace's `pstack.actions.json` (or the existing `.pstack/actions.json` fallback). Do not create duplicate labels; update an existing action instead when the user is changing it. Preserve unrelated actions.

Report the label, kind, saved file and the command or prompt summary. If a prompt was necessary, say that clicking it will consume model tokens.
