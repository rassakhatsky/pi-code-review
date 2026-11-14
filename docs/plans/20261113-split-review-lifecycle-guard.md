# Split review lifecycle and scope guard

## Overview

`extensions/code-review/index.ts` (1754 lines) and `internal/review-git-scope-guard.ts` (1285 lines) each mix several jobs. Split both into one-job modules behind thin wiring. No behavior change, public exports stable.

## Context

`index.ts` holds review lifecycle state, prompt dispatch with timers, settlement, session events, and two command handlers (`code-review`, `code-review-feedback`). Event wiring: `session_start`, `session_before_tree`, `session_tree`, `input`, `before_agent_start`, `tool_result`, `agent_end`, `agent_settled`, `session_shutdown`.

`review-git-scope-guard.ts` holds shell tokenizer and parser (~600 lines), git scope taxonomy, `reviewGitScopeViolation` plus `reviewBashScopeViolation`, fix-commit block, `review_diff` tool with paged cache, and coverage accounting.

Config exists at `.pi/ralphex.json` (opencode-go, xhigh across plan/task/review). No active plans under `docs/plans/`.

## Development Approach

Recommended: split by job, keep thin entry files. `index.ts` keeps registration and wiring only; state machine, dispatch timers, and settlement move out. Guard splits into shell-parse module, git-taxonomy module, and diff-cache module; `registerReviewGitScopeGuard` stays as bridge.

Rejected: single mega-split in one task — too large to verify green between moves. Rejected: new abstractions or shared framework — deletion and moves only, no new layers.

## Testing Strategy

Regular, existing tests only. After each task: `bun run typecheck` plus `bun run test:fast` green before next task. Final task runs full suite plus linter.

## Progress Tracking

Ralphex owns the worktree and commits per task. Track via task checkboxes below plus `.ralphex/progress` during run.

## Technical Details

Keep these exports stable: `review_todo` tool name, `review_diff` tool name and paging (`offset`/`nextOffset`, `truncated`), `registerReviewGitScopeGuard`, `reviewBashScopeViolation`, `reviewFixCommitViolation`, `normalizeReviewDiffPath`, coverage helpers. Move code, never duplicate logic. No new dependencies.

## Implementation Steps

### Task 1: Extract review lifecycle state from index.ts

- [x] Create lifecycle module holding turn, session, and dispatch-pending state
- [x] Move state transitions out of entry, keep registration in `index.ts`
- [x] Update imports so entry stays thin wiring only
- [x] Run `bun run typecheck`
- [x] Run `bun run test:fast` green before Task 2

### Task 2: Extract prompt dispatch and settlement timers

- [ ] Move dispatch timeout and settlement polling into own module
- [ ] Keep `before_agent_start` and `agent_settled` handlers calling into it
- [ ] Preserve bounded retry and fail-closed settlement behavior
- [ ] Run `bun run typecheck`
- [ ] Run `bun run test:fast` green before Task 3

### Task 3: Split guard shell parser from git taxonomy

- [ ] Move shell tokenizer and parser (`shellWords`, `shellSegments`, wrapper and executable checks) into shell-parse module
- [ ] Move git taxonomy and scope violation checks into git-scope module
- [ ] Keep `reviewGitScopeViolation` and `reviewBashScopeViolation` signatures stable
- [ ] Run `bun run typecheck`
- [ ] Run `bun run test:fast` green before Task 4

### Task 4: Split review_diff cache and rewire guard bridge

- [ ] Move paged `review_diff` cache and coverage accounting into diff-cache module
- [ ] Keep `registerReviewGitScopeGuard` as thin bridge with same tool behavior
- [ ] Rewire `index.ts` scope-guard bridge to new modules
- [ ] Run `bun run typecheck`
- [ ] Run `bun run test:fast` green before Task 5

### Task 5: Verify acceptance criteria

- [ ] Run `bun run typecheck`
- [ ] Run `bun run lint`
- [ ] Run `bun test` full suite green
- [ ] Confirm public exports and tool behaviors unchanged
- [ ] Confirm no new dependencies and no behavior change

## Post-Completion

- Manual spot check: run `/code-review --help` in Pi after install
- External: none
