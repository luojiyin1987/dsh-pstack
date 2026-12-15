---
name: arena
description: "Spawn N parallel candidates at the same task, pick a base, graft the strongest parts of the losers into it. Use for /arena, 'arena this', 'throw it in the arena', or when one attempt at a non-trivial artifact would lock in the wrong shape."
disable-model-invocation: true
---

# Arena

Open a todolist with `todo_write` with one entry per phase (Frame, Fan out, Cross-judge, Pick, Graft, Verify) before launching anything.

## Phase A: Frame

Every candidate gets the same prompt, so the prompt is the contract.

1. State the artifact each candidate is producing.
2. Derive the rubric, 3-6 concrete gradeable criteria for what success looks like on *this* task. It is the picker's tool in Phase D. Candidates only see the task.
3. Resolve candidate routes from the strong and medium pools (`[strong]` and `[medium]`) with the shared [routing policy](../../references/models.md), preferring different vendors. The configured discussion count is the default candidate count and the per-stage ceiling. Supply the pool binding and eligible route to the delegation tool. Separate briefs may reuse a model when distinct eligible routes are unavailable. A one-seat setting supports one candidate plus a later independent review, with the limited comparison stated.
4. Give each candidate its own output location (a git worktree where possible, otherwise `/tmp/arena-<slug>/candidate-<n>/`), per the **separate-before-serializing-shared-state** principle skill.

## Phase B: Fan out

When panels are available, open a candidate container with `phase: "work"` and `participants: N`. Spawn all N native subagents concurrently, each with the task, shared grounding path, private output path and instructions to report its artifact, rationale and evidence. After all candidates settle, close this candidate container with a factual summary of the alternatives; no winner is implied by this stage summary. Do not leave it open while starting the judge.

If a candidate produces no output, report the dropout and resolve it explicitly. Do not claim the configured participant count or a completed review was satisfied by a missing candidate.

## Phase C: Cross-judge

After Phase B's candidate container is finished, open a separate container with `phase: "review"` and `participants: 1` when panels are available. Resolve one readonly judge from the strong pool using the shared routing policy; prefer an eligible vendor different from the parent. The judge scores every candidate against the rubric and recommends a base. Finish the review container after that one result, then perform Phase D. Report an unavailable judge explicitly; do not count the judge as another candidate or exceed the configured per-stage ceiling.

## Phase D: Pick a base

Read every candidate end to end before picking. Score each against the rubric criterion by criterion, not on holistic feel, and compare with the cross-judge when Phase C ran one. Agreement on the base confirms the pick. Disagreement means one of you is biased or the rubric was ambiguous. Read both rationales before deciding.

Pick the base a future maintainer can extend most easily without breaking invariants. When two feel tied, prefer the cleaner boundary or smaller API, per the Laziness Protocol.

## Phase E: Graft

Walk each losing candidate once more for what is worth porting into the base, usually one or two things per candidate, not most of it. Fold each graft in by hand, per the **redesign-from-first-principles** principle skill, so the result stays coherent under one mental model. Don't paste mechanically.

If the candidates converge on one shape, that is strong agreement. Note it and ship the consensus shape. No graft is needed. If they wildly diverge, Phase A was under-specified. Reframe and re-run rather than averaging the divergence.

## Phase F: Verify

Verify the synthesized artifact like any other output, per the **prove-it-works** principle skill. If verification finds a problem the arena missed, either Phase A was wrong (re-frame and re-run) or a candidate caught it and you missed the graft (go back to Phase E). Don't paper over it.

## Outputs

One synthesized artifact, with a short synthesis note alongside naming the base and why, the cross-judge's verdict or that Phase C skipped the judge, each graft with its source candidate, what was rejected and why, any convergence or dropouts, and the verification result.

**Plan closeout (required):** Before `pstack_closeout`, `/pstack-off`, or the final report, use `todo_write` to reconcile the complete list. Mark only proven work `completed`, keep unfinished work `pending` with an explanation, and name cancellations before removing them. Leave no `in_progress` item after stopping; a plan is not a child-agent queue.
