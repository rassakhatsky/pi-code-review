---
id: mod-code-review-workflow
type: module-design
status: draft
title: Review workflow prompt and fan-out script
parent: architecture
---

> Reverse-engineered from the code; unconfirmed until reviewed.

## Responsibility

Define what a review *does*. `code-review-workflow.md` is the rule set the extension injects into the system prompt: scope discipline, skip conditions, AGENTS.md gathering, the eight passes, single-subagent candidate validation, filtering, Conventional Comments vocabulary, report shape, single-agent mode, and the high-signal standard. `code-review-workflow.js` is the file-backed script that runs the reviewer fan-out: it validates its args, launches the mapped runtime agents in one parallel `runs.all`, retries each failed reviewer once, and returns results keyed by stable checklist ID with synthetic entries for passes that stay failed.

## Boundary

- No scope resolution, Git access, or checklist mutation: scope and the runtime mapping arrive as `args`, and progress is recorded by the model through `review_todo`.
- No file or network access of its own; it exists as a file only because a workflow file path is more reliable than a reply-block workflow.
- The prompt is injected by the extension, never invoked by a user.

## Invariants

- Every reviewer task begins with `Return findings only.` and carries merge-base, HEAD, branch, changed files, and the change summary — reviewer children start with no session context.
- Exactly one top-level `subagent` call for the reviewer fan-out, foreground (`async: false`) and in its own turn, where `code-review-workflow.js`'s `runs.all` is the only supported parallelism.
- After the reviewer fan-out settles, candidate validation runs in a single fresh foreground `subagent` call (`async: false`, `context: "fresh"`) carrying the shared scope and all deduplicated candidate findings; it returns one structured confirmed or rejected verdict block per finding ID.
- If the validation subagent fails, is detached, or omits verdicts for any candidates, the parent validates the affected findings manually in the main session; validation failures never block the review.
- Only generation-mapped runtime names are launched; a stable checklist ID is never passed as an agent name.
- Full mode uses the `"full"` sentinel pair, single-agent mode filters to exactly one mapping, and empty strings are never passed.
- A pass that still fails after its retry is returned as an explicit failure for its checklist row, not dropped.
- Findings survive only at confidence ≥ 80, deduplicated, with blocking comments ordered before at most three non-blocking comments under a single Findings section.
