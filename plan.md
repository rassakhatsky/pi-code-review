# Plan: close the Claude Code review gaps

Based on `gap.md`. Phased by effort; each phase independently shippable.
Rule: every phase ends with `bun run typecheck && bun test` green + README updated.

---

## Phase 1 — cheap, high signal (target: one session each)

### 1.1 Stale-`main` baseline warning (gap #1, half of it) ✅
- Shipped: `resolveReviewScope` counts `main..origin/main` via `git rev-list --count`; count > 0 appends stale-baseline warning to scope block. Absent remote = skip. Test added.
- **Change:** in `resolveReviewScope` (extensions/code-review/index.ts), add `git rev-list --count main..origin/main` inside a try/catch (no fetch; absent remote = skip).
- If count > 0, append to the scope block: `WARNING: local main is N commits behind origin/main; baseline may be stale. Run git fetch && git rebase origin/main first.` with a note that `--pr` only adds intent context and does not refresh the baseline.
- **Files:** `extensions/code-review/index.ts` (`ReviewScope`, `formatReviewScope`), test in `test/code-review-extension.test.ts`.

### 1.2 Unchanged-diff skip + incremental re-review (gap #3 + B1, convergence) ✅
- Shipped: `/code-review` skips when a completed review covers the identical `mainSha`/`headSha`/`changedFiles` hash and reports `No changes since last review at <headSha>; N findings stand.` (N persisted via the report checklist row's detail as `findingsCount`). When only `HEAD` advanced (merge-base unchanged), scope gains `newCommitsOnly` + a `BEGIN NEW COMMITS DIFF` block; workflow prioritizes it. `--full` forces a whole-diff re-review.
- **Change:** review state already persists `mainSha`/`headSha`/`changedFiles`. On `/code-review`, hash them; if a *completed* review exists for the identical hash, print `No changes since last review at <headSha>; N findings stand.` and stop.
- If headSha moved but mergeBase unchanged: add scope field `newCommitsOnly: true` + `git diff <lastReviewedHead>...HEAD` as a second diff block; workflow prompt gets one new line: "Re-review: prioritize the new-commits diff; re-report earlier findings only if still present in changed files."
- `--full` flag forces whole-diff re-review (escape hatch).
- **Files:** `extensions/code-review/index.ts` (`prepareReview`, scope block), `internal/code-review-workflow.md` (one section), `internal/review-todos.ts` (state already has the fields — add `findingsCount`), tests.

### 1.3 Committable suggestion blocks in report (gap #5, format half) ✅
- Shipped: workflow report spec now wraps self-contained fixes of at most 5 lines in a fenced `suggestion` block (GitHub-compatible, copy-pasteable locally); larger fixes stay prose, and a suggestion block is only emitted when applying it fully fixes the issue. Fixture assertion added.
- **Change:** in `internal/code-review-workflow.md` report spec, add: for self-contained fixes ≤5 lines, wrap the suggested fix in a fenced ```suggestion block (GitHub-compatible, also copy-pasteable locally). Larger fixes stay prose. Never emit a suggestion block unless applying it fully fixes the issue.
- **Files:** `internal/code-review-workflow.md` only, plus a fixture assertion in `test/code-review-workflow.test.ts`.

### 1.4 Nitpicks opt-in (B5) ✅
- Shipped: default report drops the `nitpick` lane; `/code-review --nits` re-enables it via a `$NITS_MODE_DIRECTIVE` placeholder replaced in `reviewWorkflowPromptForState`. Flag parser accepts `--full` and `--nits` in any order; README and both test suites updated.
- **Change:** default report drops `nitpick` lane (blog: nit + agent author = wasted commit + round). `/code-review --nits` re-enables. Update "High-signal standard" section.
- **Files:** `internal/code-review-workflow.md`, flag parse in `index.ts`, README.

### 1.5 "Tools work" assumption line (gap #9) ✅
- Shipped: added "Assume all tools work…" line at top of `internal/code-review-workflow.md`. Prompt-only; no fixture assertion exists.
- **Change:** add to top of `internal/code-review-workflow.md`: "Assume all tools work. Do not test tools or make exploratory calls; every tool call needs a purpose. State this in every subagent task."
- One line; mirrors Claude's agent assumptions header.

### 1.6 Verification evidence in report (B4) ✅
- Shipped: expanded the `Checks performed` bullet to require listing targeted commands/tests actually run plus one sentence on what they would not catch; when none ran, state what would have been worth running.
- **Change:** `checks` section of the report must list (a) targeted checks actually run, (b) one sentence: what these checks would *not* catch. If none ran, say what would have been worth running.
- **Files:** `internal/code-review-workflow.md` report template only.

---

## Phase 2 — medium (one sitting each, independent)

### 2.1 Optional PR context `--pr <n>` (gap #1, intent half) ✅
- Shipped: `/code-review --pr <n>` fetches `gh pr view <n> --json title,body,baseRefName`; title+body land in the scope block and review message as author-intent context, base-ref mismatch vs local `main` warns in the scope block, and missing/failing `gh` warns and continues local-only. Tests + README updated.
- `gh pr view <n> --json title,body,baseRefName` in `prepareReview` (try/catch; missing gh → warn, continue local). Inject title+body into the change summary every reviewer gets. Cross-check baseRefName vs local main; mismatch → warn in scope block.
- Workflow prompt loses nothing (local-only stays default); gains: "PR intent provided by extension; treat as author intent, not ground truth."
- **Files:** `index.ts` (arg parse, scope block), `code-review-workflow.md` (2 lines), README.

### 2.2 Tiered models (gap #2) ✅
- Shipped: `resolveReviewAgentSettings` gained an optional `tier` (`"reviewer" | "light"`); `PI_REVIEW_MODEL_REVIEWER`/`PI_REVIEW_THINKING_REVIEWER` override the bug/validation lenses (`code-reviewer`, `silent-failure-hunter`, `type-design-analyzer`), `PI_REVIEW_MODEL_LIGHT`/`PI_REVIEW_THINKING_LIGHT` override the guidance lenses (`code-simplifier`, `comment-analyzer`, `pr-test-analyzer`), each falling back to the legacy `PI_REVIEW_MODEL`/`PI_REVIEW_THINKING` then session defaults. `REVIEW_AGENT_SPECS` carries a `tier`; `ensureProjectReviewAgents` resolves settings per tier. README + tests updated.
- Split `PI_REVIEW_MODEL` into `PI_REVIEW_MODEL_REVIEWER` (bug/validation lenses — strong) and `PI_REVIEW_MODEL_LIGHT` (summary, guidance gathering — cheap). Unset → current behavior. Same for `PI_REVIEW_THINKING_*`.
- **Files:** `internal/review-agent-settings.ts` (parse), `index.ts` (`resolveReviewAgentSettings` call sites), README. Tests exist in `test/review-agent-settings.test.ts` — extend.
- Shipped (ask-once setup): first run with no env coverage prompts once per missing tier (`ctx.ui.select`/`input`, `hasUI`-gated so headless falls back to session) and saves to `.pi/code-review-settings.json` (git-excluded via `ensureGitExclude`); precedence is tier env → shared env → repo file → session, env always wins. Cancel saves nothing and keeps session routing. Every run notifies one `Review models (<where>): …` line. Single-lens runs prompt only for their tier. Delete the file to re-prompt. README + both test suites updated.

### 2.3 Review levels `--quick` / `--deep` (gap #7) ✅
- Shipped: `/code-review --quick` maps to the `code-review-one code-reviewer` single-agent path; `/code-review --deep` runs the full six-lens set and injects a `$DEEP_MODE_DIRECTIVE` requiring a bounded `git log main..HEAD --oneline -S'<term>' -- <path>` lookup per candidate finding before reporting. Flags are mutually exclusive; README + both test suites updated.
- `--quick`: alias to existing `/code-review-one code-reviewer` path. `--deep`: current 6 + bounded-history lookup per finding (`git log main..HEAD -S`) enabled in workflow prompt.
- **Files:** `index.ts` (flag → mode mapping), `code-review-workflow.md`.

### 2.4 `/code-review --fix` (gap #5, application half) ✅
- Shipped: `/code-review --fix` asks upfront how fixes should land, then re-dispatches after a completed review with findings, applying each validated fix and verifying without `review_diff` (targeted checks such as `bun run typecheck`). Standalone flag; warns without a completed review or when combined. Dispatch message, README, and tests added; the instruction lives in the dispatch message because fix turns do not receive the review workflow prompt. When the commit option is picked the fixer commits each Finding as it fixes it (finding subject as message, shared hunk grouped under the blocking finding's subject, non-Finding edits left unstaged), re-runs targeted checks after each commit, and reports each SHA and message.
- After a completed review with blocking findings, `--fix` re-dispatches: apply each validated suggestion to the working tree, then run `review_diff`-independent verification (typecheck if available). The commit choice is made upfront via selector; on commit each fix is committed per finding as it lands, otherwise fixes stay unstaged for review with plain `git diff`.
- Depends on 1.3 (suggestion blocks give the fix content).
- **Files:** new small section in `index.ts` reusing dispatch machinery, `code-review-workflow.md` fix-mode paragraph, README.

---

## Phase 3 — investment (only after Phase 1 lands and feels right)

### 3.1 Finding outcome log (B2) ✅
- Shipped: `/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` appends to `.pi/code-review-feedback.jsonl` (git-excluded via `ensureGitExclude`); after 5 entries `/code-review` prepends a per-lens accuracy summary (`fixed`+`intentional` count as accepted) to the review prompt. New `internal/review-feedback.ts` + tests + README.
- `/code-review-feedback <n> <fixed|wrong|intentional|wontfix>` appends to `.pi/code-review-feedback.jsonl` (git-excluded via existing `ensureGitExclude` path pattern). After N entries, `/code-review` preambles a per-lens accuracy summary ("comment-analyzer: 1/6 accepted") so the orchestrator can down-weight noisy lenses.
- **Files:** new `internal/review-feedback.ts` (~80 LOC), `index.ts` command, README.

### 3.2 Review-quality eval set (B3) ✅
- Shipped: `test/fixtures/evals/` holds 3 recorded cases from this package's own fixed bugs (corrupt-checklist recovery → silent-failure-hunter, reviewer-dir cleanup → code-reviewer, stale reviewer settings → silent-failure-hunter), each with inject snippet + expected match strings; `scripts/eval-review.sh` is the manual runner (not CI), `test/eval-fixtures.test.ts` validates fixture schema only.
- `test/fixtures/evals/`: 3–5 recorded cases (branch + injected known bug + expected finding). Manual runner script (not CI — costs tokens) re-running `/code-review` after prompt edits in `internal/review-agents/`.
- Start with bugs this package itself shipped and later fixed — git history already has them.

### 3.3 Fresh-context validation fan-out (gap #4) ✅
- Shipped: documented serial-validation limit with a `shortcut:` note at the validation step; no behavior change pending Pi multi-dispatch support.
- Blocked on Pi: one top-level subagent call per parent turn. Today validation is serial in parent. Track pi-subagents releases; when a second workflow dispatch per turn works, move per-finding validation into a second `runs.all` workflow. No code now — add a `shortcut:` comment at the validation step referencing this plan.

---

## Explicitly not doing
- Hosted/GitHub-App features, org admin, cloud review (gap skip list).
- Re-review memory with finding-level line tracking (gap #6 full version) — 1.2's commit-level increment covers 80% of value at 10% of complexity.
- Merge queues, risk classifiers, human-approval tiers — process, not package.
- Windows portability (AGENTS.md).

## Order of attack
1.1 → 1.5 → 1.6 (prompt-only, no risk) → 1.2 → 1.4 → 1.3 → phase 2 by itch.
