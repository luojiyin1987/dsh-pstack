# DSH primitive mapping

pstack was written for Cursor. This is the translation index: every Cursor primitive, what it becomes here, and what was dropped instead of faked.

## Corrected fact about the catalog

An earlier version of this file said registering sixty skills would put sixty descriptions in every session. That was wrong. In `@deepseek-ai/dsh-tool-skill`:

- line 229 filters the catalog by `isModelInvocable`, so a `modelInvocable: false` skill costs nothing in the model catalog;
- lines 142 and 149 make the `skill` tool reject such a skill with `not available for model invocation`;
- line 199 collects the human command surface by `isUserInvocable`;
- line 28 caps a catalog description at 500 characters.

Upstream already marks 34 of its 35 capability skills `disable-model-invocation: true`. Mirroring that frontmatter therefore gives a full port at almost zero catalog cost, which is why all sixty are registered.

## Translation table

| Cursor | DSH | Required |
|---|---|---|
| `Task(subagent_type: …, model: …)` | `subagent(prompt, provider?, model?, reasoning_effort?)`; explicit provider/model are supplied together | yes |
| `Task` child that needs this conversation | `subagent_fork` | yes |
| `environment: "cloud"` | local subagent in a git worktree | yes |
| Spawn N workers in one message | `workflow` above ~3 slices | yes |
| `/loop` | `schedule_create` with `this_session` | yes |
| `control-ui` | `browser_snapshot` / `browser_click` / `browser_screenshot` | yes |
| `control-cli` | `bash` driving the CLI, or a project verify skill | yes |
| `AskQuestion` | `ask_user_question` | yes |
| todolist tool | `todo_write` | yes |
| `~/.cursor/rules/pstackls.mdc` | `references/models.md`, confirmed with `list_subagent_models` | yes |
| `~/.cursor/skills/…` | the project or user skill root, or this bundle's `assets/skills/` | yes |
| Cursor `agent-transcripts/` | the DSH session store, read through `cordis_inspect_*` or the session log | yes |
| `/create-skill` | write a `SKILL.md` and regenerate `assets/registry.json` | yes |
| `/deslop` | the `deslop` skill, which cleans code; `unslop` only cleans prose | yes |
| `origin pr …` | `gh pr …`, after checking which forge resolves | yes |
| `git patch-id` verdict reuse | unchanged | no |
| gate criteria, principle names, step numbering, verification sentences | unchanged | no |

## Deliberately not ported

| Item | Why | What to use instead |
|---|---|---|
| `ketchup-video` | No video synthesis primitive here | `ketchup` plus `present` |
| `make-bot-ui` wake path | No bot runtime or routine trigger to wake | Build the page; point its buttons at a webhook you own |
| `eval`'s cross-vendor judge | Available vendors depend on the calling session | Upstream now runs deterministic checks before any judge, so a single-provider install still executes the load-bearing half. The judge stage degrades to a same-vendor read and the playbook says so |
| Cursor cloud verifier lanes (`shipping`, `autopilot-full`) | No isolated verifier VM | `subagent` verifiers that never wrote the code, in worktrees |
| `setup-pstack` writing Cursor rules | Wrong host | Use the plugin settings card; `references/models.md` describes routing and is not a writable configuration table |

## Coverage

`references/coverage.md` is generated from the tree and states, per file, whether it was ported as-is, rewritten, or substituted. Regenerate it with `node scripts/build-coverage.mjs` after adding or rewriting a file.
