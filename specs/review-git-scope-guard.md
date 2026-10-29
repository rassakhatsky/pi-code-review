---
id: mod-review-git-scope-guard
type: module-design
status: draft
title: review_diff tool and advisory scope guard
parent: architecture
---

> Reverse-engineered from the code; unconfirmed until reviewed.

## Responsibility

Two jobs during a review turn: the `review_diff` tool, which returns one listed file's committed `main...HEAD` diff at the SHAs pinned when the review started, and an advisory `tool_call` boundary that blocks high-confidence out-of-scope Git commands, routine shell inspection probes, and attempts to read Pi session or subagent-artifact paths. The module also registers itself as a standalone extension, which is how a generated reviewer child loads the same guard.

## Boundary

- Best-effort steering for a cooperative model, explicitly not a security or policy boundary; Bash stays available.
- Its command taxonomy is intentionally incomplete: valid unclassified Git syntax stays usable, and the documented allow cases — literal `git branch` flags, `git config` writes, `git stash` mutations, ordinary shell redirections — are not blocked.
- No network, no remote refs, no working-tree reads, no repository mutation.
- `review_diff` never re-resolves the baseline and rejects paths outside the resolved changed-file list.

## Invariants

- Only high-confidence literal violations are blocked; an unparsed or ambiguous form is allowed rather than guessed at.
- The extension-resolved diff and `review_diff` are authoritative — the guard keeps the model inside them, it does not replace them.
- Reading Pi session or subagent-artifact paths is blocked and aborts the turn, because the `subagent` result is the only supported handoff.
