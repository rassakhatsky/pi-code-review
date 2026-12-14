---
id: ext-code-review
type: module-design
status: draft
title: code-review extension
parent: architecture
---

> Reverse-engineered from the code; unconfirmed until reviewed.

## Responsibility

Own the user-facing commands and the review lifecycle end to end: repository and scope resolution, generation identity, reviewer-agent bootstrap, prompt dispatch and correlation, tool activation, fan-out validation, bounded retry, and settlement of both the checklist and the turn.

## Boundary

- Imports `internal/review-scope.ts` for scope resolution, `mod-review-todos`, `mod-review-git-scope-guard`, and `mod-reviewer-agents`; reads the workflow prompt and workflow script paths.
- Does not implement review judgment, finding validation, or report phrasing — the workflow prompt owns those.
- Does not parse Git beyond resolving the pinned scope, and never widens or re-derives it later.
- Never inspects Pi session or subagent-artifact directories; the `subagent` tool result is the only evidence.
- Treats the Bash guard as advisory steering, never as a security boundary.

## Contracts

- `/code-review` accepts only `--quick`, `--only <agent[,agent...]>`, `--deep`, `--full`, `--nits`, `--reviewer`, `--pr <n>`, `--comment`, `--fix`, `--all`, `--commit`, `--leave-unstaged`, `--no-auto-fix`, `--loop`, `--config`, and `--help`; `--only` accepts one or more stable lens names as comma-separated values or repeated flags, deduplicated in order, `--all`, `--commit`, and `--leave-unstaged` apply to `--fix` runs, `--no-auto-fix` applies to normal review runs (ignored with `--fix`), and `--comment` requires `--pr <n>` (and conflicts with `--fix`, `--config`, and `--loop`). The command refuses to start a review while the agent is busy or a review is already active; `--help` only prints usage.
- Preparation refuses a detached HEAD, the `main` branch itself, and an empty committed diff, with a user-visible notification instead of a review. Large branches (any number of changed files or diff size) are never refused: all changed files stay in scope, and diffs larger than the inline limit are streamed to a temporary diff file (cleaned up when the review ends) alongside `review_diff`.
- The dispatched prompt is claimed only by an extension-sourced input carrying that generation's marker; a marker from another review cannot reclaim it.
- Pi 1.0.2 can discard the dispatch promise, so dispatch failure is bounded by a timeout rather than by observing that promise.
- A fan-out result is accepted only when it is a foreground workflow whose reviewers match this generation's runtime mapping; otherwise one retry is attempted, after which the affected checklist rows carry the diagnostic and the review is reported as partial.
- Terminal turn failures — no assistant message, unrecognized stop reason, truncation, abort, error — end the review with the checklist marked incomplete rather than finalized.
- A failed checklist append blocks session-tree navigation, and shutdown makes one last attempt to flush terminal state.
