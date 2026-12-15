# Feature

**You own the design. Plan, review, verify.** Delegate implementation. Stay in the lead.

1. **Trace the affected subsystem** before deciding anything. Read the callers, the types, and the tests that already touch this area.
2. **Settle the shape first** with the `architect` skill. Sketch two different shapes for the change (types, signatures, module boundaries) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. If the shape is contested or the surface is large, run both candidates as throwaway prototypes and compare, instead of arguing from inspection.
3. **Write the throughput checkpoint** as four planning notes, not pending todo items. Keep `todo_write` for executable actions with a done predicate. A dimension that does not apply is recorded as `n/a: <reason>`:
   - **Blocking first steps.** Gates that must pass before any fan-out.
   - **Independent workstreams.** Disjoint files, services, or layers parallelize. Shared writes serialize.
   - **Shared mutable state.** Default to splitting the target instead of serializing. Serialize only for a real invariant.
   - **Smallest safe decomposition.** If one worker is best, name why.
4. **Delegate with a specific scope**: file paths, the named data shape and the structure organizing it (a state machine over scattered booleans, a table over branching, a typed model over repeated shape assumptions), and success criteria. When the implementation admits several valid shapes, delegate through the `arena` skill instead: the runners surface the alternatives and the cross-judge guards the pick, and the stronger parts of the losers get grafted into the base rather than averaged in.
5. **Verify on the matching surface.** Drive the feature as a user would. Inconclusive or a wrong surface is not a pass: flag it.
6. **Rebase into small ordered commits**, each verified before the next. Stack follow-ups rather than piling them into one commit.
7. **Interrogate a contested design** before shipping: the `interrogate` skill keeps only findings a run proves.
8. **Run `opening-a-pr.md`.**

Code-coupled work (one feature, one migration) goes to a single owner with the checkpoint inline. That owner fans out internally after the blocking phase. Parent-level fan-out is for slices producing independent artifacts: audits, cross-subsystem investigations, competing experiments.

**Reply:** what you built, the shape you chose and why, the throughput checkpoint, and any open decisions. Alternatives go in a table.

**Plan closeout (required):** Before `pstack_closeout`, `/pstack-off`, or the final reply, call `todo_write` with the complete current list. Only verified finished work is `completed`; unfinished or blocked work stays `pending` with an explanation. Explicitly name cancelled work before removing it. Leave no `in_progress` item when stopping, and never clear the panel by inventing completion.
