# Changelog

## Unreleased

- Fix report parsing and `--fix`: keep `### Blocking` / `### Non-blocking` grouping subheaders inside Findings instead of treating them as section terminators, so a report with blocking-first grouping counts correctly instead of blocking with "Report Findings count could not be parsed" and refusing `--fix`.

- Fix reviewer scope check: tolerate model transcription typos in `head`/`mergeBase` SHAs (short hashes and single-digit duplications with a long common prefix) when branch and changed files match, so a 41-char `head` typo no longer marks the review incomplete; real baseline drift still fails closed.

- Fix reviewer fan-out: allow duplicate runtime agent names in the file-backed workflow instead of failing the whole fan-out with `runtime agent names must be unique`; the parent extension still validates the mapping against the active generation and retries on mismatch.

- Fix P10-005 (High): pin committed and per-file diffs to `git diff --text --no-ext-diff --no-textconv` so repo-controlled `.gitattributes` (`-diff`, `diff=`, textconv) cannot hide reviewed content as `Binary files differ`.
- Fix P10-006 (Medium): allowlist feedback `lens` on read against known lenses/`finding-N` (case-normalized) and mark the summary data-only, so crafted `.pi/code-review-feedback.jsonl` cannot inject prompt lines.
- Fix P10-004 (Medium): never honor repo `.pi/code-review-settings.json` `model:` (untrusted routing); model resolves from `PI_REVIEW_*` env or session `inherit`, repo file supplies `thinking:` only.
- Fix P10-007 (Medium): `--fix` re-derives the findings count from the published report text and uses it over the persisted checklist count (warns on mismatch); refuses without report text even when the checklist claims zero.
- Fix P10-003 (Medium): sanitize attacker-controlled filenames for prompt display (`\n`/controls → `�`, 200-char cap) in review scope, incremental lists, and shared reviewer context; `review_diff` still uses raw paths.
- Fix P10-008 (Medium): apply the same filename display sanitizer to the `--fix` prompt (`Changed files:`), so a hostile name cannot forge fix directives next to per-fix commit instructions.
- Fix P10-002 (Medium): single-line PR titles/branch/base refs (newlines → spaces, controls → `�`) and control-stripped PR bodies, so `--pr` metadata cannot forge prompt structure; bodies stay truncated at 5k chars.
- Fix P10-001 (Medium): bind inline diff blocks to a per-review 64-bit token (`BEGIN/END COMMITTED DIFF <token>`, fenced ` ```diff`) so a pre-committed forgery without the token stays inert data; `review_diff` already isolates per-file content.
- `--fix`: drop the 30s stale-block reaper timer; a dropped fix dispatch's unstaged commit block now clears on turn settlement, session navigation/shutdown, or the next `/code-review` run instead of a wall-clock bound.

## 0.1.0

Initial public release.

- `/code-review` full seven-lens review of the committed `main...HEAD` diff
- `--only`, `--quick`, `--deep`, `--nits`, `--fix`, and `--pr` modes
- Per-lens accuracy feedback via `/code-review-feedback`
- Reviewer/light model tiers via `PI_REVIEW_*` or saved repo settings
