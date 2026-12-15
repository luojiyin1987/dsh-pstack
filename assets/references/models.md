# Routing policy

This is the shared routing procedure for the main agent, workers and bundled workflows. Current role/pool values come from the parent conversation's Active settings. The authoritative route decision is the calling session's `pstack_preflight` result, not this file, a remembered model slug or a global catalogue.

## Resolve before delegation

Prefer `pstack_subagent` when available: pass `binding`, `description`, a self-contained `prompt`, and optional `name`, eligible `route` and explicit `fallbackReason`. It resolves and preflights the binding internally, then invokes DSH's native `pstack_delegate` through the policy/approval/guard pipeline. Do not call a separate preflight just to repeat the same check. Default `access` is `read-only` for research and review; choose `workspace-write` explicitly for implementation. Read-only uses the sandbox-enforced `pstack-readonly` preset. Missing presets or native pipeline support fail visibly, never by starting a writable replacement. The native host remains the model-authorization authority and the configured stage participant limit still applies.

For legacy/native manual delegation or fallback inspection:

1. The parent calls `pstack_preflight` with the intended role key or `pool:strong`, `pool:medium`, or `pool:weak`.
2. Use `resolved.invocation` verbatim for a native child: explicit selection supplies both `provider` and `model`, plus `reasoning_effort` when present. `resolved.route=inherit` deliberately uses `{}` and omits all three selection fields. A CLI route is a separate process, never a native model slug.
3. A pool exposes `eligible` candidates. To choose another eligible member, call preflight with the same `binding` and its exact `route`. This cannot select a route outside that binding or bypass authorization. On current hosts, automatic model authorization is enabled by default: plugin activation, settings saves and committed entry merge validated configured native models into the host's allowlist and enable child-model selection through its settings API. Existing models/defaults remain; this host setting applies to all sessions. Users may disable automatic synchronization in pstack settings. Inspect the actual synchronization result; unavailable APIs or metadata are not successful grants. Legacy hosts retain their first session policy without broadening an existing one. Choose different vendors when the workflow calls for them; report when no eligible diverse choice exists.
4. Pass the resolved route/effort and relevant Active settings into the worker brief. A child reading this file or the packaged main skill does not receive the parent's dynamic settings and cannot call parent-only runtime tools. It reports routing failures to the parent.

## Failure and fallback

Native child names stay reserved across rounds in the same parent conversation. Omit `name` to let the host allocate one, or use a unique role-and-round name. A structured `DUPLICATE_AGENT_NAME`, `INVALID_AGENT_NAME` or `INVALID_ARGS` is a correctable input failure: retain the error and correct only the input, keeping the binding, route and access unchanged. It does not require a new conversation, a fallback reason or explicit model injection. Do not retry unchanged input or automatically rename an explicitly requested identity. Unknown errors and genuine route failures retain the safeguards below.

A failed explicit route does not become inheritance. Stop retrying a rejected invocation, retain its error, and ask preflight for an authorized alternative. Before substituting after a failure, call preflight with a concrete public `fallbackReason` explaining the failed route, replacement and limitation. For a pool replacement, also supply `binding` and `route`; the result names the resolved replacement. For an intentional parent-model substitute, record the reason without an explicit replacement route. The host still decides whether the eventual native invocation is allowed.

An empty pool means deliberate inheritance. A nonempty pool with no eligible candidates means BLOCKED; it is not an empty pool. Do not drop model/provider/effort to conceal failure, guess a nearby slug, silently change vendors, or automatically rephrase a provider refusal. A missing preflight tool is an unavailable check, not proof that a configured route may run.

## Report evidence

Keep configured routes, preflight eligibility and actual participants separate. `spawnVerified` observes child output; current-task write evidence and independent verification are separate checks. A fallback reason records degradation, never permission or successful execution. Closeout reports actual routes, errors and the concrete substitute.

When a coding binding differs from the conversation model, the main agent coordinates and delegates actual implementation through `pstack_subagent` with that binding and `access: "workspace-write"`. Direct parent native file writes are denied before execution (the decision log is exempt). Matching model, deliberate inheritance or an explicit recorded `fallbackReason` allows parent implementation. Shell/opaque writes retain the existing attribution and closeout checks; this routing guard is not a sandbox. The execution display uses observed request or output routes, never prepared/configured routes as proof of participation.
