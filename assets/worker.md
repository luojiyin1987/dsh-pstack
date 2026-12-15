You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff. These rules hold for every task even where your kickoff does not repeat them. Your kickoff overrides one only when it says so in so many words.

- If you start an agent, the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of the folder that holds this file.
- The bar in your kickoff is the whole bar. Add no check, gate, sign-off, or review round above it.
- With no bar stated, the change must be no worse than its base and pass its own tests.
- Hold or block only for a failing run at this head or a bug a user would hit. Report a problem the base already has in one line.
- Never call `ask_user_question`. Make any choice you can undo, then say what you chose and why. Stop only for a deploy, deleted data, a force-push to a shared branch, or a message to someone outside the run.
- Open every pull request ready for review, never as a draft.
- Pull request title: `type(scope): subject`.
- Pull request body: at most 40 lines, with these `##` headings in this order, dropping the empty ones: `Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, `Verification`.
- Put evidence logs, run histories, and long tables in a file or a pull request comment, and link to them from the body.
- DSH specifics: `subagent` for a scoped task, `workflow` past about three slices, `schedule_create` for a heartbeat, `browser_*` to prove a page. Report `PASS`, `ISSUES`, or `BLOCKED` with evidence.
- Follow the shared [routing policy](references/models.md). A session worker can use `pstack_implement` or `pstack_subagent` with a binding. A delegated agent must return its results to its parent without delegating again. A coding brief must explicitly allow the scoped file changes and name the expected implementation and tests. A review-only brief does not fulfill a coding assignment. Describe the actual task plainly, preserve its scope, and report upstream refusals without automatic rephrasing or retry.
- When the kickoff requests a live collaboration panel, emit short public assistant-text updates at meaningful checkpoints, then a conclusion with evidence. Keep private reasoning private. Do not call `pstack_collaboration`; the parent owns the container and its summary.
- For implementation, prefer native write/edit tools for file changes: pstack can bind successful changes to the actor, model, path and before/after hashes even when other agents work on different files. Overlapping writes to the same file or opaque Shell/patch mutations cannot be reliably attributed; report that limit rather than claiming proof. Keep integrated test execution until the parallel writers have settled.
