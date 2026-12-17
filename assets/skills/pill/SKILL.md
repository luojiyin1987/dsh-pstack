---
name: pill
description: Create a reusable pill from a label and intended usage/effect, optionally scoped 全局/工作区 (default 工作区). Prefer a local command that needs no model tokens; use a prompt only when no safe local command exists.
disable-model-invocation: true
---

# Create a pill

The user invoked `/pill [<scope>] <label> <expected usage or effect>`.

## Parse scope first

Read the first whitespace-delimited token after `/pill`:

- If it is `全局` or `global`, the scope is **global**; the label is the next token.
- If it is `工作区` or `workspace`, the scope is **workspace**; the label is the next token.
- Otherwise the scope is **workspace** (the default); the first token is the label.

Everything after the label is the intended usage or effect; do not treat the examples in this file as literal input.

## Choose the cheapest execution

Inspect the current workspace before choosing:

- `package.json` scripts
- the existing `pstack.actions.json`
- project skills under `.dsh/skills` or `.agents/skills`
- any command that already implements the requested behavior

Prefer a **local command** (`kind: "command"`) whenever it can perform the intent directly. This is the non-token-consuming option: clicking the pill runs in the host and does not start a model turn. Use a **prompt** (`kind: "prompt"`) only when no safe, reproducible local command can perform the intent. Do not create a prompt pill merely because a prompt would be easier to describe.

If several implementations are possible, choose the one that does not consume model tokens. Use a command for tests, builds, checks, scripts, git operations and other deterministic operations; use a prompt only for judgment or explanation that requires the model.

## Workspace scope (default)

Call the `pstack_pill` tool exactly once with `scope: "workspace"` (or omit `scope`) plus:

- `label`: a short label, at most 24 characters
- `kind`: `command` or `prompt`
- `command`: when `kind` is `command`
- `prompt`: when `kind` is `prompt`
- `confirm`: `true` for destructive or irreversible operations, otherwise `false`

The tool saves the action in the current workspace's `pstack.actions.json` (or the existing `.pstack/actions.json` fallback). Do not create duplicate labels; update an existing action instead when the user is changing it. Preserve unrelated actions.

## Global scope

When the scope is **global**, first inspect the current workspace's pills (its `pstack.actions.json`, `.pstack/actions.json`, and discovered project skills) for an existing pill that implements the same function — the same label, the same command/prompt, or the same intent.

If such a workspace pill exists, compare it with the new candidate and keep the one that is more **globally suitable**:

- Prefer a **deterministic, portable command** over a prompt.
- Prefer a command with **no workspace-specific paths, no `cwd` or directory assumptions, and no secrets** (tokens, keys, machine-local absolute paths).
- A portable command (for example `npm run build`, `npm test`) is more globally suitable than a prompt or a command that only works in this workspace.

Persist the chosen definition once with the `pstack_pill` tool, `scope: "global"`, using the same `label`/`kind`/`command`/`prompt`/`confirm` fields. Do not write to the workspace file for a global pill.

Global pills appear before workspace pills in every workspace through the normal action list, unless a workspace pill (or a discovered workspace skill) with the **same id**, the **same label**, or the **same command/prompt/skill signature** overrides it locally. A local pill is never silently overwritten by a global one: the local definition always wins in its own workspace.

## Report

Report the scope, label, kind, saved file and the command or prompt summary. If a prompt was necessary, say that clicking it will consume model tokens. For a global pill, note that it is shared across workspaces and that any workspace with a conflicting local pill will show its local definition instead.
