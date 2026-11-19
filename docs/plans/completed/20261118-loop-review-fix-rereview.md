# In-process `--loop`: review → auto-fix → re-review until clean

## Overview

Add `/code-review --loop`: one process, one session. Review → auto-fix (per-fix commits) → incremental re-review, chained in `agent_settled` where auto-fix already hooks. Stops on zero findings, incomplete/truncated coverage, HEAD stuck (fixes not applied), or a fixed 3-round budget. Headless parity: no prompts.

## Context

Target repo `pi-code-review`, branch `persistent-local-fix-defaults-env-auto-fix` (in-run auto-fix just landed). Reuse existing machinery — no new scope logic:

- findings count: `reviewFindingsCount` (internal/review-todos.ts), stored on the finalized todo state.
- incremental re-review: `prepareReview` already collects the new-commits diff when `previousScope.headSha !== scope.headSha` with the same merge-base/main (extensions/code-review/index.ts).
- identical-diff skip: `prepareReview` returns `{ kind: "skip" }` when scope identity matches a completed full review.
- truncation refusal: `prepareReview` throws on `changedFilesTruncated` for non-single mode; `isTruncationIncompleteReview` refuses fix on partial coverage.
- auto-fix: the existing `agent_settled` block applies fixes once after a completed review via `runReviewFixMode`; landing/scope/auto-fix resolve env → repo file → safe defaults.

The current "loop until clean" story is a bash loop in README/help (`pi --print` per round, independent runs). `--loop` supersedes that for a single in-process run; the bash form stays for cross-session/persistent work.

Touch points: `internal/review-command-args.ts` (option table + parser), `internal/review-lifecycle-state.ts` (loop state), `extensions/code-review/index.ts` (command handler + `agent_settled` chain rule), `internal/review-fix-mode.ts` (landing/auto-fix override surface), `README.md` (docs), `test/review-command-args.test.ts`, `test/review-auto-fix-settlement.test.ts`, `test/code-review-extension-lifecycle.test.ts` (tests).

## Development Approach

No new scope logic. Add a `--loop` flag, a loop state in lifecycle, and a chain rule in `agent_settled` that reuses `prepareReview` + the existing auto-fix. Two settled-turn phases — review-settled (findings/truncation checks) and fix-settled (HEAD-advanced/stuck check) — discriminated by a phase marker on the loop state (the minimal `{remaining, maxRounds}` needs a phase to tell which branch applies). `--loop` forces auto-fix on and per-fix-commit landing for loop duration (notice, no prompt), so every round advances HEAD — the precondition for the free incremental re-review.

## Testing Strategy

Regular (not strict TDD). Extend existing suites: parser accept/reject matrix (`--loop` vs `--fix`/`--config`/`--no-auto-fix`/bare `--reviewer`), lifecycle loop-state set/clear, and the `agent_settled` chain rule (zero findings, incomplete, HEAD advanced, HEAD stuck, budget exhausted). Keep `bun run typecheck` and `bun run lint` green; per-task targeted tests pass before next task; final gate `make ci`.

## Technical Details

- Loop state: `reviewLoopState: { remaining: number; maxRounds: number; phase: "review" | "awaiting-fix" } | undefined` in `ReviewLifecycleState`. Set at command start (`remaining = maxRounds = 3`), cleared on terminal failure, interrupt, session shutdown, and disarm. In-memory only — same process, no persistence.
- Budget: fixed 3 rounds (documented). Decrement when a re-review is dispatched.
- Chain rule (evaluated in `agent_settled` while loop active):
  - review-settled: findings 0 → disarm, report stands. Incomplete/truncated → disarm + message. Otherwise run the existing auto-fix (forced autoFix + per-fix-commit) and flip phase to `awaiting-fix`.
  - fix-settled: HEAD advanced past last-reviewed head + budget left → fresh `prepareReview` (incremental is free) + dispatch; HEAD stuck → disarm + "fixes not applied" message.
- Commit landing: `--loop` forces per-fix-commit for loop duration with a one-time notice (headless parity: never prompts). Implies auto-fix on regardless of `PI_REVIEW_FIX_AUTO`/file; `--no-auto-fix` with `--loop` is an error. Unstaged landing never moves HEAD → instant "no changes" skip. Per-fix-commit already refuses dirty trees without dispatching, so a dirty tree surfaces as auto-fix-did-not-dispatch disarm.
- Compatibility: `--loop` incompatible with `--fix`, `--config`, `--no-auto-fix`, and bare `--reviewer` (the rerun path). Compatible with `--only`/`--quick`/`--deep`/`--nits`/`--pr`; `--full` allowed (round 1 only — re-reviews stay incremental).
- Re-review intent: `releaseReviewTodo` clears nits/deep/reviewer flags after each round, so the loop must capture the original intent (mode, agent, nits, deep, reviewer, pr) at command start and re-apply it before each `prepareReview`. Single-lens loops re-run the lens fresh each round (no incremental/skip optimization, which is full-mode-only).

## Implementation Steps

### Task 1: `--loop` parsing and option table

- [x] Add `--loop` to `REVIEW_COMMAND_OPTIONS` (help text) and parse it into a `loopReview` field on `ParsedReviewCommand`.
- [x] Reject `--loop` with `--fix`, `--config`, `--no-auto-fix`, and bare `--reviewer`; keep the single-option-source error strings.
- [x] Keep `--loop` compatible with `--only`/`--quick`/`--deep`/`--nits`/`--pr` (and allow `--full`).
- [x] Tests: parser accept/reject matrix in `test/review-command-args.test.ts`.
- [x] Run targeted parser tests green before next task.

### Task 2: Loop state in lifecycle

- [x] Add `reviewLoopState` to `ReviewLifecycleState` and `createReviewLifecycleState` (undefined).
- [x] Set `{ remaining: 3, maxRounds: 3, phase: "review" }` at `--loop` command start; clear on terminal failure, interrupt, session shutdown, and disarm.
- [x] Tests: state set/clear in `test/code-review-extension-lifecycle.test.ts`.
- [x] Run targeted lifecycle tests green before next task.

### Task 3: Chain rule in `agent_settled`

- [x] In `agent_settled`, after the existing completion + auto-fix block, evaluate the loop chain rule by phase:
  - review-settled: findings 0 → disarm; incomplete/truncated → disarm + message; else flip to `awaiting-fix`.
  - fix-settled: read current HEAD vs last-reviewed head; advanced + budget left → `prepareReview` (incremental free) + dispatch + decrement; stuck → disarm + "fixes not applied".
- [x] Preserve intent flags across rounds (capture at command start; re-apply before each `prepareReview`).
- [x] Tests: chain-rule matrix in `test/review-auto-fix-settlement.test.ts` (zero findings, incomplete, advanced, stuck, budget out).
- [x] Run targeted settlement tests green before next task.

### Task 4: Force auto-fix + per-fix-commit for loop duration

- [x] `--loop` forces `autoFix` on and `landing: per-fix-commit` for the loop's auto-fix dispatch regardless of env/file; emit a one-time notice.
- [x] Ensure the forced landing reaches `runReviewFixMode` without mutating the stored config.
- [x] Tests: forced landing/auto-fix resolution (extend `test/review-fix-mode-defaults.test.ts` or a new loop test file).
- [x] Run targeted fix-mode tests green before next task.

### Task 5: Docs

- [x] Update `README.md`: add `--loop` to the command list and prose (3-round budget, forced per-fix-commit + auto-fix, stop conditions, incompatible flags, headless parity).
- [x] Update `reviewHelpText` in the extension: add the `--loop` option line; update the "Loop until clean" example to name `--loop` as the in-process form.
- [x] Verify README examples run as written (flags match `review-command-args.ts`).
- [x] Run targeted arg/help tests green before next task.

### Task 6: Verify acceptance criteria

- [x] `bun run typecheck` clean.
- [x] `bun run lint` clean.
- [x] `bun test:fast` clean.
- [x] `make ci` clean.
- [x] Manual: `/code-review --loop` stops on zero findings, stops on incomplete/truncated, stops after 3 rounds, and disarms with "fixes not applied" when fixes don't land (skipped - not automatable in loop; covered by chain-rule matrix tests in Task 3).

## Post-Completion

- Run the printed ralphex launch command from the repo root (user runs it, detached).
- Review per-task commits and the final `make ci` log from the run output.
- Local verification: `/code-review --loop` on a branch with known findings; confirm per-fix commits land and the re-review runs incrementally; confirm a clean branch stops immediately.
