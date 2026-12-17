# Coverage

What this bundle contains, and how faithfully each file behaves on DeepSeek Harness.

- **as-is** — no Cursor-specific primitive, ported unchanged.
- **rewritten** — instructions translated to DSH primitives by hand.
- **substitute** — the Cursor capability has no equivalent here; the file names the DSH path that replaces it.
- **preserved** — shipped as reference material, not reachable from any instruction surface.

## Root

| File | Status | Note |
|---|---|---|
| [`SKILL.md`](../SKILL.md) | rewritten | The mode body: non-negotiables, skill routing, playbook routing, autonomy, reply rules. |
| [`worker.md`](../worker.md) | rewritten | Standing orders every subagent reads first, ported from upstream. |

## Playbooks

| File | Status | Note |
|---|---|---|
| [`authoring-a-skill.md`](../playbooks/authoring-a-skill.md) | substitute | Cursor `/create-skill` becomes this repository plus the `authoring-a-skill` playbook itself. |
| [`autonomous-run.md`](../playbooks/autonomous-run.md) | rewritten | Rewritten for DSH: exit predicate, schedule_create heartbeat, decision log, no relaxed predicate. |
| [`autopilot-full.md`](../playbooks/autopilot-full.md) | substitute | Cursor cloud agents and an isolated verifier VM become `subagent` in a worktree; `/loop` becomes `schedule_create`. The one-owner-per-PR rule is kept. |
| [`autopilot-stack.md`](../playbooks/autopilot-stack.md) | as-is | Inherits only the no-merge rule, so it needs no Cursor primitive of its own. |
| [`babysit.md`](../playbooks/babysit.md) | substitute | `origin pr` becomes `gh pr` plus the forge check; the loop watcher is `schedule_create`. |
| [`bug-fix.md`](../playbooks/bug-fix.md) | rewritten | Steps rewritten for DSH: subagent briefs, runtime evidence, and the failing-repro-first commit order. |
| [`eval.md`](../playbooks/eval.md) | substitute | Blinding rules are kept. Cursor transcript paths become the session log under the DSH home; the cross-vendor judge becomes `subagent` with a different provider. |
| [`feature.md`](../playbooks/feature.md) | rewritten | Steps rewritten for DSH: shape first, then a four-item throughput checkpoint, then delegated implementation. |
| [`hillclimb.md`](../playbooks/hillclimb.md) | rewritten | Rewritten for DSH: frozen harness, one hypothesis per iteration, decision log rows via references/decision-log.md. |
| [`investigation.md`](../playbooks/investigation.md) | rewritten | Rewritten to require citations and a premise check; read-only by construction. |
| [`multi-phase-plan.md`](../playbooks/multi-phase-plan.md) | rewritten | Rewritten for DSH: phase list with a check per phase, harness before work, re-plan at each boundary. |
| [`opening-a-pr.md`](../playbooks/opening-a-pr.md) | rewritten | Rewritten for DSH: gh or origin, small landable commits, the six-heading body. |
| [`pause-safely.md`](../playbooks/pause-safely.md) | as-is | No Cursor-specific instruction. |
| [`perf-issue.md`](../playbooks/perf-issue.md) | rewritten | Rewritten for DSH: baseline, vet the number, the seven mantras in order, re-measure with the same harness. |
| [`prototype.md`](../playbooks/prototype.md) | rewritten | Rewritten for DSH: scratch directory, one switcher, observe with browser tools or a logged run. |
| [`refactoring.md`](../playbooks/refactoring.md) | rewritten | Steps rewritten for DSH: pin, name the shape, subtract, migrate callers, prove equivalence. |
| [`runtime-forensics.md`](../playbooks/runtime-forensics.md) | as-is | No Cursor-specific instruction. |
| [`session-pickup.md`](../playbooks/session-pickup.md) | substitute | Cursor transcript paths become the DSH session store; the resume note stays a file. |
| [`shipping.md`](../playbooks/shipping.md) | substitute | Cloud verifier lanes become `subagent` verifiers that never wrote the code. `git patch-id` verdict reuse is unchanged. |
| [`trace-forensics.md`](../playbooks/trace-forensics.md) | as-is | No Cursor-specific instruction. |
| [`visual-parity.md`](../playbooks/visual-parity.md) | substitute | `/loop` becomes `schedule_create`; `control-ui` becomes `browser_*`. The zero-pixel-diff bar is unchanged. |
| [`worktree-cleanup.md`](../playbooks/worktree-cleanup.md) | as-is | The safe-prune rules are git-only. Cursor chat references are dropped from the classification step. |

## Skills

| File | Status | Note |
|---|---|---|
| [`architect/SKILL.md`](../skills/architect/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`arena/SKILL.md`](../skills/arena/SKILL.md) | substitute | `Task tool` becomes `subagent`, `~/.cursor/rules` becomes `references/models.md`, and the runner list is whoever `list_subagent_models` reports. |
| [`automate-me/SKILL.md`](../skills/automate-me/SKILL.md) | substitute | Transcript mining reads the DSH session store instead of `~/.cursor`; the drafted `-mode` skill is written where the user stores skills. |
| [`benchmark-checklist/SKILL.md`](../skills/benchmark-checklist/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`blast-radius/SKILL.md`](../skills/blast-radius/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`bro/SKILL.md`](../skills/bro/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`correct/SKILL.md`](../skills/correct/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`create-formal-verification-skill/SKILL.md`](../skills/create-formal-verification-skill/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`create-verification-skill/SKILL.md`](../skills/create-verification-skill/SKILL.md) | rewritten | The generated skill lands in `.dsh/skills/`, and the driver is `browser_*` or `bash`. |
| [`create-verification-skill/references/feature-map-example/README.md`](../skills/create-verification-skill/references/feature-map-example/README.md) | as-is | No Cursor-specific instruction. |
| [`create-verification-skill/references/feature-map-example/create-note.md`](../skills/create-verification-skill/references/feature-map-example/create-note.md) | as-is | No Cursor-specific instruction. |
| [`create-verification-skill/references/feature-map-example/search.md`](../skills/create-verification-skill/references/feature-map-example/search.md) | as-is | No Cursor-specific instruction. |
| [`deslop/SKILL.md`](../skills/deslop/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`figure-it-out/SKILL.md`](../skills/figure-it-out/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`how/SKILL.md`](../skills/how/SKILL.md) | as-is | One `subagent_type` mention; the rest is reading instructions. |
| [`in-your-own-words/SKILL.md`](../skills/in-your-own-words/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`interrogate/SKILL.md`](../skills/interrogate/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`ketchup-video/SKILL.md`](../skills/ketchup-video/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`ketchup/SKILL.md`](../skills/ketchup/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`maintain-formal-verification-skill/SKILL.md`](../skills/maintain-formal-verification-skill/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`maintain-verification-skill/SKILL.md`](../skills/maintain-verification-skill/SKILL.md) | rewritten | Looks for the verification skill under `.dsh/skills/`. |
| [`make-bot-ui/SKILL.md`](../skills/make-bot-ui/SKILL.md) | as-is | Tailscale and the webhook handoff are generic. No Cursor primitive is involved. |
| [`no-comments/SKILL.md`](../skills/no-comments/SKILL.md) | as-is | One spawn mention naming Comment Sicko, which ships at `assets/agents/comment-sicko.md`. |
| [`no-prose/SKILL.md`](../skills/no-prose/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`pill/SKILL.md`](../skills/pill/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`poteto-help/SKILL.md`](../skills/poteto-help/SKILL.md) | substitute | The menu of playbooks and skills is rewritten to this bundle; Cursor-only entries (`/deslop`, `control-cli`) are removed rather than advertised. |
| [`poteto-help/references/prompting.md`](../skills/poteto-help/references/prompting.md) | as-is | No Cursor-specific instruction. |
| [`poteto-help/references/recipes.md`](../skills/poteto-help/references/recipes.md) | as-is | No Cursor-specific instruction. |
| [`pstack-off/SKILL.md`](../skills/pstack-off/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`recall/SKILL.md`](../skills/recall/SKILL.md) | substitute | Chat history and the shared record come from DSH sessions, not `agent-transcripts`. |
| [`reflect/SKILL.md`](../skills/reflect/SKILL.md) | substitute | The skill-edit destination is the user or project skill root, not `~/.cursor/skills`. |
| [`reframe/SKILL.md`](../skills/reframe/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`sharpen/SKILL.md`](../skills/sharpen/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`show-me-your-work/SKILL.md`](../skills/show-me-your-work/SKILL.md) | substitute | The transcript audit reads the DSH session store. Columns, the append-only rule, and the cross-vendor review are unchanged. |
| [`statechart/SKILL.md`](../skills/statechart/SKILL.md) | as-is | Drives TLA+ TLC and Lean 4 through `bash`. The checker scripts ship under `skills/statechart/scripts/`. |
| [`statechart/references/render.md`](../skills/statechart/references/render.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/Counter/report.md`](../skills/statechart/scripts/test/corpus/Counter/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterAction/report.md`](../skills/statechart/scripts/test/corpus/CounterAction/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterDeadlock/report.md`](../skills/statechart/scripts/test/corpus/CounterDeadlock/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterFan/report.md`](../skills/statechart/scripts/test/corpus/CounterFan/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterGuard/report.md`](../skills/statechart/scripts/test/corpus/CounterGuard/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterInitPast/report.md`](../skills/statechart/scripts/test/corpus/CounterInitPast/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterInitPastHolds/report.md`](../skills/statechart/scripts/test/corpus/CounterInitPastHolds/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterInstance/report.md`](../skills/statechart/scripts/test/corpus/CounterInstance/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterJump/report.md`](../skills/statechart/scripts/test/corpus/CounterJump/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterLoop/report.md`](../skills/statechart/scripts/test/corpus/CounterLoop/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterOrder/report.md`](../skills/statechart/scripts/test/corpus/CounterOrder/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterRules/report.md`](../skills/statechart/scripts/test/corpus/CounterRules/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterStart/report.md`](../skills/statechart/scripts/test/corpus/CounterStart/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterStop/report.md`](../skills/statechart/scripts/test/corpus/CounterStop/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterTie/report.md`](../skills/statechart/scripts/test/corpus/CounterTie/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterTieInGraph/report.md`](../skills/statechart/scripts/test/corpus/CounterTieInGraph/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/CounterView/report.md`](../skills/statechart/scripts/test/corpus/CounterView/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/DieHard/report.md`](../skills/statechart/scripts/test/corpus/DieHard/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/FirstRule/report.md`](../skills/statechart/scripts/test/corpus/FirstRule/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/HiddenClock/report.md`](../skills/statechart/scripts/test/corpus/HiddenClock/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/Login/report.md`](../skills/statechart/scripts/test/corpus/Login/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/LoginGuarded/report.md`](../skills/statechart/scripts/test/corpus/LoginGuarded/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/LoginParallel/report.md`](../skills/statechart/scripts/test/corpus/LoginParallel/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/MediaPlayer/report.md`](../skills/statechart/scripts/test/corpus/MediaPlayer/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/MediaPlayerFixed/report.md`](../skills/statechart/scripts/test/corpus/MediaPlayerFixed/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/MediaPlayerProps/report.md`](../skills/statechart/scripts/test/corpus/MediaPlayerProps/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/PickWorker/report.md`](../skills/statechart/scripts/test/corpus/PickWorker/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/Shadow/report.md`](../skills/statechart/scripts/test/corpus/Shadow/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/SpacedNames/report.md`](../skills/statechart/scripts/test/corpus/SpacedNames/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/TwoPhase/report.md`](../skills/statechart/scripts/test/corpus/TwoPhase/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/TwoPhaseFixed/report.md`](../skills/statechart/scripts/test/corpus/TwoPhaseFixed/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/TypeGuard/report.md`](../skills/statechart/scripts/test/corpus/TypeGuard/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/corpus/UserNoDeadlock/report.md`](../skills/statechart/scripts/test/corpus/UserNoDeadlock/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/BranchFold/report.md`](../skills/statechart/scripts/test/lean-corpus/BranchFold/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/Clean/report.md`](../skills/statechart/scripts/test/lean-corpus/Clean/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/CustomAxiom/report.md`](../skills/statechart/scripts/test/lean-corpus/CustomAxiom/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/EquationArms/report.md`](../skills/statechart/scripts/test/lean-corpus/EquationArms/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/ErrorTactic/report.md`](../skills/statechart/scripts/test/lean-corpus/ErrorTactic/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/InlineSubproof/report.md`](../skills/statechart/scripts/test/lean-corpus/InlineSubproof/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/Mutual/report.md`](../skills/statechart/scripts/test/lean-corpus/Mutual/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/NativeDecide/report.md`](../skills/statechart/scripts/test/lean-corpus/NativeDecide/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/TermMode/report.md`](../skills/statechart/scripts/test/lean-corpus/TermMode/report.md) | as-is | No Cursor-specific instruction. |
| [`statechart/scripts/test/lean-corpus/WithSorry/report.md`](../skills/statechart/scripts/test/lean-corpus/WithSorry/report.md) | as-is | No Cursor-specific instruction. |
| [`swarm/SKILL.md`](../skills/swarm/SKILL.md) | substitute | `subagent_type: generalPurpose` with `environment: cloud` becomes `subagent`, or `workflow` above three slices. |
| [`tdd/SKILL.md`](../skills/tdd/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`teach/SKILL.md`](../skills/teach/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`technical-writing/SKILL.md`](../skills/technical-writing/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`typescript-best-practices/SKILL.md`](../skills/typescript-best-practices/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`typescript-best-practices/references/patterns.md`](../skills/typescript-best-practices/references/patterns.md) | as-is | No Cursor-specific instruction. |
| [`unslop/SKILL.md`](../skills/unslop/SKILL.md) | as-is | No Cursor-specific instruction. |
| [`why/SKILL.md`](../skills/why/SKILL.md) | as-is | No Cursor-specific instruction. |

## Subagents

| File | Status | Note |
|---|---|---|
| [`comment-sicko.md`](../agents/comment-sicko.md) | as-is | No Cursor-specific instruction. |
| [`pstack-agent.md`](../agents/pstack-agent.md) | as-is | No Cursor-specific instruction. |

## Automations

| File | Status | Note |
|---|---|---|
| [`benny/FOR_AGENTS.md`](../automations/benny/FOR_AGENTS.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/README.md`](../automations/benny/README.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/reproduce-and-fix-issues/SKILL.md`](../automations/benny/skills/reproduce-and-fix-issues/SKILL.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/reproduce-and-fix-issues/references/control-adapter.md`](../automations/benny/skills/reproduce-and-fix-issues/references/control-adapter.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/reproduce-and-fix-issues/references/feature-map.example.md`](../automations/benny/skills/reproduce-and-fix-issues/references/feature-map.example.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/reproduce-and-fix-issues/references/verify-existing-fix.md`](../automations/benny/skills/reproduce-and-fix-issues/references/verify-existing-fix.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/setup-benny/SKILL.md`](../automations/benny/skills/setup-benny/SKILL.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/triage-issue-reports/SKILL.md`](../automations/benny/skills/triage-issue-reports/SKILL.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/skills/triage-issue-reports/references/routing.example.md`](../automations/benny/skills/triage-issue-reports/references/routing.example.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/templates/reproduce-automation-prompt.md`](../automations/benny/templates/reproduce-automation-prompt.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |
| [`benny/templates/triage-automation-prompt.md`](../automations/benny/templates/triage-automation-prompt.md) | preserved | Cursor automation pack, kept for reference and not wired to any DSH surface. |

## Guides

| File | Status | Note |
|---|---|---|
| [`01-setup.md`](../guides/01-setup.md) | as-is | No Cursor-specific instruction. |
| [`02-poteto-mode.md`](../guides/02-poteto-mode.md) | as-is | No Cursor-specific instruction. |
| [`03-understand.md`](../guides/03-understand.md) | as-is | No Cursor-specific instruction. |
| [`04-design.md`](../guides/04-design.md) | as-is | No Cursor-specific instruction. |
| [`05-build-and-clean.md`](../guides/05-build-and-clean.md) | as-is | No Cursor-specific instruction. |
| [`06-verify-and-ship.md`](../guides/06-verify-and-ship.md) | as-is | No Cursor-specific instruction. |
| [`07-overnight.md`](../guides/07-overnight.md) | as-is | No Cursor-specific instruction. |
| [`08-principles.md`](../guides/08-principles.md) | as-is | No Cursor-specific instruction. |
| [`09-make-it-yours.md`](../guides/09-make-it-yours.md) | as-is | No Cursor-specific instruction. |
| [`10-recipes-and-pitfalls.md`](../guides/10-recipes-and-pitfalls.md) | as-is | No Cursor-specific instruction. |
| [`README.md`](../guides/README.md) | as-is | No Cursor-specific instruction. |
| [`harness/claude-code.md`](../guides/harness/claude-code.md) | as-is | No Cursor-specific instruction. |

## Totals

- as-is: 97
- rewritten: 14
- substitute: 14
- preserved (not wired): 11

62 skills are registered from this tree (0 model-invocable).
