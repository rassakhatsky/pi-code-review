# Changelog

## Unreleased

- Incremental re-review file counts stay exact past 51 files: the collector counts the full new-commits range while storing the first 50, so 60 files render `+10 more` instead of `+1 more`.
- Truncated single-lens runs render `(stat skipped: N files beyond first 50 out of scope)` instead of `(empty)` on the committed diff stat line.

- Truncated single-lens runs now report the skipped diff as `over 120000 bytes` instead of `0 bytes` in the per-file delivery line.
- `/code-review --only`/`--quick` single-lens runs no longer refuse branches past the 50-file scope cap; they review the first 50 files with a coverage notice. Full reviews still refuse rather than publish with a blind spot.
- Re-review skips on an unchanged diff now carry the stale-baseline warning when local main has moved on, instead of reporting a clean skip on a stale base.

- First-run setup prompts for the thinking level only: it no longer asks for a reviewer model and no longer saves `model:` to `.pi/code-review-settings.json` (the saved file holds `thinking:` only). The model always resolves from `PI_REVIEW_*` env or the session (`inherit`). Removes the dead prompt that saved a choice the resolver never honored.
- The `diff` checklist row no longer auto-completes at settlement: a review that never inspected the committed diff now ends with incomplete coverage instead of a clean complete.
- `/code-review --full` can no longer be combined with `--quick` or `--only`; the pairing now errors instead of silently dropping `--full`.
- Unstaged `--fix` blocks `git commit` for the fix turn (code enforcement, not just prompt text); per-fix-commit runs are unaffected.
- `review_diff` cache hits refresh insertion order, so hot paths survive eviction (LRU, not FIFO) across consecutive large reviews.

- Settlement corrects the report row from the published report text: a model-completed `"0"` detail no longer persists a false zero count (and drops the next skip message to "unknown"), matching the `--fix` text-first rule.

- `/code-review --only` matches lens names case-insensitively, consistent with `/code-review-feedback`.
- Zero-findings detection accepts `No blocking issues.`, `No issues.`, `No findings.`, and `None.` — not only sentences ending in `found`.
- `/code-review --pr` rejects numbers beyond the safe integer range instead of looking up the wrong PR.
- Optional-feedback parsing no longer truncates the section at a misplaced blocking entry.
- Reviewer workflow requires extension-resolved result states and fails fast when absent instead of silently using a stale hardcoded copy.

- `/code-review` arg strictness: repeat `--only`/`--pr` now errors, and unknown flags error even with `--help` instead of hiding typos.
- Fix P10-005 (High): pin committed and per-file diffs to `git diff --text --no-ext-diff --no-textconv` so repo-controlled `.gitattributes` (`-diff`, `diff=`, textconv) cannot hide reviewed content as `Binary files differ`.
- Fix P10-006 (Medium): allowlist feedback `lens` on read against known lenses/`finding-N` (case-normalized) and mark the summary data-only, so crafted `.pi/code-review-feedback.jsonl` cannot inject prompt lines.
- Fix P10-004 (Medium): never honor repo `.pi/code-review-settings.json` `model:` (untrusted routing); model resolves from `PI_REVIEW_*` env or session `inherit`, repo file supplies `thinking:` only.
- Fix P10-007 (Medium): `--fix` re-derives the findings count from the published report text and uses it over the persisted checklist count (warns on mismatch); refuses without report text even when the checklist claims zero.
- Fix P10-003 (Medium): sanitize attacker-controlled filenames for prompt display (`\n`/controls → `�`, 200-char cap) in review scope, incremental lists, and shared reviewer context; `review_diff` still uses raw paths.
- Fix P10-008 (Medium): apply the same filename display sanitizer to the `--fix` prompt (`Changed files:`), so a hostile name cannot forge fix directives next to per-fix commit instructions.
- Fix P10-002 (Medium): single-line PR titles/branch/base refs (newlines → spaces, controls → `�`) and control-stripped PR bodies, so `--pr` metadata cannot forge prompt structure; bodies stay truncated at 5k chars.
- Fix P10-001 (Medium): bind inline diff blocks to a per-review 64-bit token (`BEGIN/END COMMITTED DIFF <token>`, fenced ` ```diff`) so a pre-committed forgery without the token stays inert data; `review_diff` already isolates per-file content.
- Typecheck now covers `internal/` and `test/` (was `extensions/` only), with `bun-types` for Bun test globals; fixes the test type errors this exposed.
- `/code-review --pr` also rejects safe-range lookalikes that round-trip wrong (e.g. `9007199254740993` → `9007199254740992`).
- Single-lens runs (`--quick`/`--only`) write only the selected reviewer agent file instead of all seven.
- `review_diff` cache now caps total retained bytes (~5MB, oldest-first) in addition to the entry count.
- The routing notice prints only after the review scope prepares, so failed runs show just the error; scope resolution reuses the setup branch instead of spawning `git branch --show-current` twice.
- `review_diff` accepts single-dot path spellings (`a/./b` resolves to `a/b`); parent escapes still fail closed.
- A review agent that stays busy past the settlement grace period now fails closed with a terminal error instead of polling forever.

## 0.1.0

Initial public release.

- `/code-review` full seven-lens review of the committed `main...HEAD` diff
- `--only`, `--quick`, `--deep`, `--nits`, `--fix`, and `--pr` modes
- Per-lens accuracy feedback via `/code-review-feedback`
- Reviewer/light model tiers via `PI_REVIEW_*` or saved repo settings
