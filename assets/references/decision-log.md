# Decision log

A trail for work a human will review after stepping away, and for any run long enough that you will not remember why you turned.

## Format

One TSV file, one row per decision. Cells stay single line. Evidence is a pointer, never prose.

```
ts	phase	decision	why	evidence	result
```

- **ts** — ISO8601 timestamp.
- **phase** — the phase or workstream.
- **decision** — what was chosen or done, one line.
- **why** — the reason in plain words. If a principle drove it, say it plainly, not as a tag.
- **evidence** — one pointer, nothing else. `commit:<sha>`, `pr:<owner>/<repo>#<n>`, `artifact:<path>`, or a repository-relative `<path>[:line]`. A sentence here is unverifiable and the checker rejects it.
- **result** — the predicate state: `tests green`, `reverted`, `pixel-diff 0`, `INCONCLUSIVE`, `open`, or `PASS` / `FAIL` / `BLOCKED` / `DEFERRED` with an optional `: <note>`.

Write a row at decision points only: a fork chosen, a unit completed with its verification result, a pivot or revert with its trigger, a blocker surfaced, a gate fixed. For a loop, one row per iteration.

## Rules

- Append only. A wrong call gets a new row that supersedes it. Never edit or delete history.
- A row that claims a check must name where the output lives, as a pointer that still resolves.
- The log is checked, not trusted: `node scripts/check-decisions.mjs` enforces the header, six single-line cells, an ISO8601 instant with an offset, a resolving pointer, and a result word.
- Rows written before the frozen baseline in `.decisions-baseline` keep their original wording. Every later row gets the full audit. Do not rewrite an old row to satisfy a new rule; the baseline protects those bytes and the checker fails when they move.
- Prefer evidence produced by a committed script over a hand-made one-off.
- Before promising a check, read the automatic session preflight. It reports a
  working Node executable and the exact checker command; Desktop's `node` PATH
  wrapper may not work outside the host. Use the host-provided executable with
  `ELECTRON_RUN_AS_NODE=1` when required, never an empty wrapper variable.
- Without Git or a frozen baseline, use `check-decisions.mjs --format-only`.
  This validates the six-column log while explicitly reporting append-only
  history NOT VERIFIED. It is not equivalent to the normal Git-backed audit.
- When an independent verification CLI is configured, `pstack_verify` appends a
  result row containing `reviewer=cli:<id>` and `verification=<id>` plus a report
  path. `pstack_closeout` checks that exact PASS row, its evidence and the current
  source fingerprint; an old reviewer row or CLI exit zero cannot satisfy it.
- Keep it at `decisions.tsv` in the work directory, or `.audit/<task-slug>.tsv` when several efforts share a directory. Commit it when a reviewer needs the trail to trust the result, which is also what makes the append-only check meaningful.

## Close out honestly

Before handing back, walk your own rows against what actually happened. Every row must map to a real decision, and every evidence pointer must resolve and show what the row claims. A fork or pivot that shaped the work but is missing is a gap: add it. Correct the log, never the story.

Then state the risks plainly in the reply, in a short `Attention` section: decisions logged with weak evidence, verifications claimed without output, and choices that look risky in hindsight. "No flags" is a valid value.
