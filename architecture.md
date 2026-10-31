---
id: architecture
type: architecture-design
status: draft
title: Extension topology and review lifecycle
parent: goal
---

> Reverse-engineered from the code; unconfirmed until reviewed. Rationales marked **confirmed** were given by the author.

## Topology

One Pi package. `package.json` (`pi.extensions`) loads a single extension, `extensions/code-review/index.ts`, which owns the two commands and the whole review lifecycle. It delegates to four internal modules and two kinds of prompt assets:

| Part | Owns | Spec |
|---|---|---|
| `extensions/code-review` | commands, scope resolution, agent bootstrap, dispatch, fan-out validation, settlement | `ext-code-review` |
| `internal/review-todos.ts` | checklist state machine, TUI status, session persistence | `mod-review-todos` |
| `internal/review-git-scope-guard.ts` | `review_diff` tool, advisory Bash boundary, child-extension bridge | `mod-review-git-scope-guard` |
| `internal/code-review-workflow.{md,js}` | review rules prompt, file-backed fan-out script | `mod-code-review-workflow` |
| `internal/review-agents/*.md`, `internal/review-agent-settings.ts` | the seven lenses, rendered into per-generation Pi agents | `mod-reviewer-agents` |

The extension imports the three internal TypeScript modules and reads the workflow and lens assets from disk. No internal module imports the extension, and the guard module imports nothing else from the package, so it can also load standalone in a reviewer child. Tests under `test/` mirror the modules one-to-one and are the only consumers of their exported surfaces.

## Review lifecycle

1. **Prepare** (command handler): resolve repo root and scope, build the checklist state, derive a per-run generation identity, write generation-specific reviewer agents, and dispatch a user message carrying dispatch and correlation markers.
2. **Claim**: `before_agent_start` accepts the prompt only when it carries this generation's marker and the review is still active; it then appends the workflow prompt to the system prompt, enables the guard, and activates `review_todo` / `review_diff` while remembering the previous tool set.
3. **Run**: the model follows the workflow prompt; the fan-out is one foreground `subagent` call running the package-owned workflow script, and progress is recorded through `review_todo`.
4. **Validate**: `tool_result` on `subagent` checks that the result is a foreground workflow covering the reviewers mapped for this generation.
5. **Settle**: `agent_end` / `agent_settled` decide the outcome — retry the fan-out once when it was not recognized, otherwise finalize the checklist, marking coverage failures on their own rows rather than failing the turn.

## Invariants

- The review scope is resolved once and frozen (repository root, `main`/`HEAD`/merge-base SHAs, changed-file list). `review_diff` serves only listed files at those pinned SHAs and never re-resolves.
- Reviewer fan-out is foreground-only, with exactly one top-level `subagent` call per turn; detached or async reviewer runs are unsupported.
- Reviewer agents are generated per review under `.pi/agents/pi-code-review/` with generation-specific runtime names, and that directory is added to `.git/info/exclude`.
- Generation-specific runtime names exist for both collision and stale-run safety: a unique name per run cannot shadow a user's own agents that carry the stable lens names, and cannot reuse a previous run's generated definition (**confirmed**).
- An active review is never resumed; it is invalidated on restart and session-tree navigation because the pinned scope goes stale — a restored checklist would report on a baseline that may no longer match (**confirmed**).
- `review_todo` and `review_diff` are active only during the review turn, and the previous tool set is restored when it ends.
- Reviewer findings come only from the `subagent` result; the extension never reads Pi session or subagent-artifact paths.
- The Bash guard is advisory: Bash stays available, only high-confidence literal out-of-scope forms are blocked, and it is explicitly not a security boundary.

## Cross-cutting decisions

- **Workflow rules live in the prompt, not in the handler.** The extension guarantees scope, checklist truth, and failure diagnostics; deciding which findings are real and how they read stays with the model (**confirmed**).
- **Diff delivery is size-based.** A committed diff under roughly 120 KB travels inline in the prompt; a larger one is fetched per file through `review_diff`, so a big change neither floods the context nor invites a Bash `git diff`.
- **Checklist state is a session entry.** It survives the session, but restoration deliberately invalidates an active review instead of pretending coverage still exists.
- **Reviewer settings are read when a review starts** from the environment, falling back to the session's model and thinking level.
