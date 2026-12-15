# Routing policy

This is the shared routing procedure for the main agent, workers and bundled workflows. Current role/pool values come from the parent conversation's Active settings. The authoritative route decision is the calling session's automatic preflight result, not this file, a remembered model slug or a global catalogue.

## Resolve before delegation

Use `pstack_subagent` for read-only research and review or `pstack_implement` for scoped coding. Pass `binding`, `description`, a self-contained `prompt` and optionally `name`, `route` and `fallbackReason`. The tools check the binding and dispatch through DSH native approvals and stage guards. Read-only work requires the sandboxed `pstack-readonly` preset. If the preset is unavailable, report the failure.

1. Choose a role key or `pool:strong`, `pool:medium` or `pool:weak` as the binding.
2. Let the tool apply provider, model and effort. Deliberate inheritance omits all three. A CLI route runs in a separate process.
3. For another eligible pool member, use the same `binding` and its exact `route`. This cannot select a route outside that binding or bypass authorization. On current hosts, automatic model authorization is enabled by default: plugin activation, settings saves and committed entry merge validated configured native models into the host's allowlist and enable child-model selection through its settings API. Existing models/defaults remain; this host setting applies to all sessions. Users may disable automatic synchronization in pstack settings. Inspect the actual synchronization result; unavailable APIs or metadata are not successful grants. Legacy hosts retain their first session policy without broadening an existing one. Choose different vendors when the workflow calls for them; report when no eligible diverse choice exists.
4. Pass the resolved route/effort and relevant Active settings into the worker brief. A child reading this file or the packaged main skill does not receive the parent's dynamic settings and cannot call parent-only runtime tools. It reports routing failures to the parent.

## Failure and fallback

Native child names stay reserved across rounds in the same parent conversation. Omit `name` to let the host allocate one, or use a unique role-and-round name. A structured `DUPLICATE_AGENT_NAME`, `INVALID_AGENT_NAME` or `INVALID_ARGS` is a correctable input failure: retain the error and correct only the input, keeping the binding, route and access unchanged. It does not require a new conversation, a fallback reason or explicit model injection. Do not retry unchanged input or automatically rename an explicitly requested identity. Unknown errors and genuine route failures retain the safeguards below.

A failed explicit route does not become inheritance. Retain the error and report the failed route. When delegating an alternative, supply a concrete public `fallbackReason` naming the replacement and limitation. For a pool replacement, specify the binding and exact eligible route. The host still checks authorization.

An empty pool means deliberate inheritance. A nonempty pool with no eligible candidates means BLOCKED; it is not an empty pool. Do not drop model/provider/effort to conceal failure, guess a nearby slug, silently change vendors, or automatically rephrase a provider refusal. If the session cannot establish eligibility, report it as unverified.

## Report evidence

Keep configured routes, preflight eligibility and actual participants separate. `spawnVerified` observes child output; current-task write evidence and independent verification are separate checks. A fallback reason records degradation, never permission or successful execution. Closeout reports actual routes, errors and the concrete substitute.

When a coding binding differs from the conversation model, the main agent coordinates and delegates actual implementation through `pstack_implement` with that binding. Direct parent native file writes are denied before execution (the decision log is exempt). Matching model, deliberate inheritance or an explicit recorded `fallbackReason` allows parent implementation. Shell/opaque writes retain the existing attribution and closeout checks; this routing guard is not a sandbox. The execution display uses observed request or output routes, never prepared/configured routes as proof of participation.
