# Fixing & Looping

## Applying fixes (`--fix`)

`--fix` applies each validated finding from the last completed or incomplete review with a published report — blocking first, then non-blocking. When adding tests, it folds assertions into existing user/business-flow tests instead of appending standalone single-permutation micro-tests, then runs targeted checks (such as `bun run typecheck`) without `review_diff`.

```text
/code-review --fix
/code-review --fix --all
/code-review --fix --commit
/code-review --fix --leave-unstaged
```

### Landing modes

- **Unstaged (`unstaged`)**: Leaves fixes unstaged and blocks `git commit` for the fix turn so nothing commits unexpectedly.
- **Per-fix-commit (`per-fix-commit`)**: Commits each finding as it is fixed (using the finding subject as the commit message, grouping shared hunks under the blocking finding's subject, leaving unrelated edits unstaged), re-runs targeted checks after each commit, and reports every SHA and message.

### Eligibility and safety

- `--fix` cannot be combined with review flags (`--quick`, `--deep`, `--full`, `--nits`, `--reviewer`, `--config`, `--only`, `--pr`, `--base`, `--comment`).
- Stops when the report has no findings, and refuses reviews that ended `incomplete` with truncated `review_diff` coverage.
- A review counts as complete when the model closes the `report` checklist row or publishes the structured report as its final message; `--fix` re-derives the findings count from the report text.
- If `HEAD` or the local base moved since the review, `--fix` warns and tells the fixer to verify each finding before editing.

### Interactive selection and saved defaults

- By default, manual `/code-review --fix` opens a multi-select checklist (all pre-checked: arrows to move, `Space` to toggle, `a` for all/none, `Enter` to apply, `Esc` to cancel) before asking how fixes should land (`Leave fixes unstaged` or `Commit each fix as you go`).
- `--loop` and `autoFix` always apply all findings without prompting.
- `/code-review --config` Update saves landing, auto-fix, and finding selection (`select` or `all`) to `.pi/code-review-settings.json`; missing keys default to unstaged, no auto-fix, and interactive selection. See [Configuration](configuration.md) for environment variables and precedence.

### One-shot overrides

One-shot flags do not change `.pi/code-review-settings.json`:

- `--all` — skips the selection menu (`--fix` only)
- `--commit` / `--leave-unstaged` — picks a landing mode (`--fix` only, mutually exclusive)
- `--no-auto-fix` — skips auto-fix once on a normal review (ignored with `--fix`)

## Auto-fix

When auto-fix is enabled (via `/code-review --config` Update or `export PI_REVIEW_FIX_AUTO="1"`), a completed review with actionable findings applies fixes automatically. Pass `--no-auto-fix` to skip it for a single run.

## Looping until clean (`--loop`)

`/code-review --loop` reviews, auto-fixes, and re-reviews in one process until clean (max 3 rounds). It forces auto-fix on with per-fix-commit landing for the loop duration without prompting (so headless runs behave the same), advancing `HEAD` each round so re-reviews stay incremental.

- Stops on zero findings, incomplete/truncated coverage, fixes that do not advance `HEAD`, or when the 3-round budget runs out.
- Incompatible with `--fix`, `--config`, `--comment`, `--no-auto-fix`, and bare `--reviewer`.
- Compatible with `--only`, `--quick`, `--deep`, `--nits`, `--pr`, and `--base <ref>` (`--full` applies to round 1 only; selected-lens loops re-run the same lenses fresh each round, and an explicit `--base` ref is reused across rounds).

### Cross-session bash loop

For cross-session loops from bash, each run is independent (no `--session-id` needed): with auto-fix on, `/code-review` reviews and commits fixes in the same session, and the next run sees the new `HEAD`. Start with a clean tree; `--commit` refuses dirty trees.

```bash
export PI_REVIEW_FIX_AUTO="1" PI_REVIEW_FIX_LANDING="per-fix-commit"
for i in 1 2 3 4 5; do
  pi --print "/code-review" > /tmp/review.txt
  grep -q "No issues found" /tmp/review.txt && break
  grep -qi "incomplete\\|truncated" /tmp/review.txt && break
done
```

Stop on clean, on incomplete/truncated coverage, or after 5 rounds. (`--fix` alone still needs the same session as its review; the loop above avoids that by fixing inside each run.)
