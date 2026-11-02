# Changelog

## Unreleased

- Fix P10-005 (High): pin committed and per-file diffs to `git diff --text --no-ext-diff --no-textconv` so repo-controlled `.gitattributes` (`-diff`, `diff=`, textconv) cannot hide reviewed content as `Binary files differ`.
- Fix P10-006 (Medium): allowlist feedback `lens` on read against known lenses/`finding-N` (case-normalized) and mark the summary data-only, so crafted `.pi/code-review-feedback.jsonl` cannot inject prompt lines.
- Fix P10-004 (Medium): never honor repo `.pi/code-review-settings.json` `model:` (untrusted routing); model resolves from `PI_REVIEW_*` env or session `inherit`, repo file supplies `thinking:` only.
- Fix P10-007 (Medium): `--fix` re-derives the findings count from the published report text and uses it over the persisted checklist count (warns on mismatch); refuses without report text even when the checklist claims zero.

## 0.1.0

Initial public release.

- `/code-review` full seven-lens review of the committed `main...HEAD` diff
- `--only`, `--quick`, `--deep`, `--nits`, `--fix`, and `--pr` modes
- Per-lens accuracy feedback via `/code-review-feedback`
- Reviewer/light model tiers via `PI_REVIEW_*` or saved repo settings
