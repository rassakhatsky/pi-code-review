---
id: goal
type: goal-and-requirements
status: draft
title: "pi-code-review: local branch review for Pi"
---

> Reverse-engineered from the code, README, and AGENTS.md; unconfirmed until reviewed.

## Goal

Bring the structured multi-agent `code-review` workflow from Claude Code to Pi as a native package: `/code-review` reviews the checked-out topic branch against local `main` and reports Conventional Comments findings in chat.

## Problem

Claude Code expresses that workflow as a markdown slash command, so scope resolution, fan-out, and reporting are instructions the model may skip. A Pi package can compute the scope itself, pin it, launch named reviewers, and hold the run to a checklist — coverage and scope stop depending on model diligence. The review also happens before a pull request exists, so GitHub-centric tooling reads the wrong input.

## Audience

Pi users reviewing a local topic branch before pushing: they want the six Claude `pr-review-toolkit` lenses plus a ponytail-inspired scale/lean lens without leaving the terminal, and without a remote, PR, or external service. (unconfirmed)

## Capabilities

- `/code-review` — full review: seven specialized passes in parallel.
- `/code-review-one <agent>` — one named pass, same scope and report shape.
- Scope: the committed `main...HEAD` diff against the local `main` branch; refuses a detached HEAD, `main` itself, and an empty committed diff.
- Diff delivery: inlined when small, otherwise per-file through the `review_diff` tool.
- A persistent, session-stored checklist (model-facing `review_todo` tool plus a TUI status) that records real coverage, including blocked reviewers with their exact diagnostics.
- Bounded recovery: one retry of the foreground fan-out, one retry per failed reviewer, then partial coverage reported instead of an aborted review.
- Conventional Comments output with blocking findings separated from at most three optional comments, filtered to confidence ≥ 80.
- Reviewer model and thinking level configurable via `PI_REVIEW_MODEL` / `PI_REVIEW_THINKING`, defaulting to the session's.
- An advisory Bash boundary during the active review turn that keeps Git inspection inside the pinned scope.

## Non-goals

- GitHub, `gh`, pull-request metadata, web requests, external issue trackers.
- Reviewing staged, unstaged, or untracked working-tree changes.
- Discovering or substituting a remote baseline, or any baseline other than local `main`.
- Mutating the repository: branch switching, fetching, history rewriting.
- Resuming an interrupted review.
- A security or policy boundary in the Bash guard — it is best-effort steering for a cooperative model.
- Windows support.

## Principles

- **Scope is computed once, in TypeScript, and pinned.** The model never re-derives the baseline; the resolved `main...HEAD` scope and `review_diff` are authoritative.
- **The checklist is the user-visible truth.** A review may be reported as partial, never as clean over a blocked or pending required item.
- **The model owns judgment; the extension owns scope and plumbing.** Whether a finding is real and how it reads is the prompt's call (confirmed).
- **Exact diagnostics over guessed causes.** A failed pass records the reason it was given, or says explicitly that none was exposed.
