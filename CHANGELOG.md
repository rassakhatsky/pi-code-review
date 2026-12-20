# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

- Keep active `/code-review` state, `review_todo`/`review_diff` tools, and generated runtime subagents alive while Pi is busy during built-in auto-retry instead of tearing down after the ~5s settlement grace period, and let `/code-review --fix` reuse a published review report even when it was emitted after an incomplete checklist finalization.

- Match Pi's per-model thinking level support in `/code-review --config` (and first-run setup): only offer `xhigh` and `max` when the selected model explicitly supports them via `thinkingLevelMap`, instead of always showing all levels. Degraded catalogue entries with no usable thinking levels still warn and offer the full list, and `inherit` without a known session model offers the full list (or only `off` when the session is `off`).

- Support typing to filter models in the interactive `/code-review --config` (and first-run) model selector, matching case-insensitively across space-separated terms (similar to `/models`).

- Add **Edit one setting** to `/code-review --config` when a settings file already exists, allowing a single unpinned model tier or fix default to be updated without stepping through the entire configuration flow.

- Step down `thinking` by one level (`max`/`xhigh` → `high` → `medium` → `low`) when retrying timed-out reviewer lenses in `internal/code-review-workflow.js`, while skipping automatic retries for stopped, cancelled, or already-low-thinking timed-out lenses so completed lenses are preserved for partial report publication, `--fix`/`--reviewer`, or re-running just the missed lens via `--only`.
- Add `--base <ref>` so `/code-review` can compare the current branch against any local branch, tag, commit SHA, or `HEAD~N` instead of `main`. When `--base` is omitted, `/code-review` now auto-detects the local default branch (`main` → `master` → the local branch matching `origin/HEAD`) and fails with a clear hint when none exists. Remote-tracking refs are rejected; stale-baseline warnings, PR base mismatch checks, and `--fix`/`--reviewer` drift checks follow the resolved base; and `--base` is carried across `--loop` rounds (relative revs such as `HEAD~N` are pinned to their resolved commit so fix commits cannot shrink the reviewed scope) while remaining incompatible with `--fix` and `--config`.

## [0.3.1]

- Harden GitHub Actions CI and release workflows with SHA-pinned actions, least-privilege token permissions, `persist-credentials: false`, a gated `release` environment, `.github/CODEOWNERS`, and documented CI/CD security invariants in `SECURITY.md`.
- Update development and Pi host dependencies (`@earendil-works/pi-*` to `1.10.0`, `oxlint`, `@types/node`, `typebox`, and `actions/checkout` to `v7.0.1`).

## [0.3.0]

- Remove the 50-file branch cap so large PRs are never refused: all changed files remain in scope, diffs exceeding the inline limit are streamed directly to a temporary diff file (cleaned up on review end) for `read`/`grep` access alongside `review_diff`, and the prompt's inline file list and diff stat are bounded to keep context usage predictable.

- Make reviewer and validator subagents strictly static/read-only (removing `bash` from their generated tool allowlist) and centralize project verification checks (typecheck, lint, targeted tests) and bounded `git log main..HEAD` lookups in the main orchestrator's `checks` and validation steps.
- Hide routine `review_todo` tool calls in the TUI when collapsed (`renderShell: "self"`, 0 lines) while still showing errors and blocked diagnostics inline and the full checklist on `ctrl+o` expand; checklist tracking and LLM tool output are unchanged.
- Add opt-in `--comment` flag (used with `--pr <n>`) to post validated review findings as inline GitHub PR review comments with full-SHA blob permalinks, committable `suggestion` blocks, duplicate suppression, and interactive pre-post confirmation (auto-confirmed without a UI), plus a clean-review summary comment on full runs when no issues are found.
- Let `--only` select multiple lenses in one run, either comma-separated (`--only pr-test-analyzer,silent-failure-hunter`) or with repeated flags (`--only pr-test-analyzer --only silent-failure-hunter`). Selected lenses fan out in parallel, duplicates are removed in input order, and tab-completion continues the list after a trailing comma.
- Automatically skip specialized review lenses that cannot apply to the resolved diff (for example docs/config-only or test-only changes), report them as `skipped` with a reason, and keep the fan-out limited to applicable lenses. `code-reviewer` and `agents-compliance-reviewer` always run, uncertain heuristics stay applicable, and `--full` now also disables auto-skipping.
- Split `AGENTS.md` rule-compliance auditing into a dedicated `agents-compliance-reviewer` lens (also runnable standalone via `--only agents-compliance-reviewer`) and narrow `code-reviewer` to focus strictly on correctness, logic bugs, regressions, and security issues.
- Validate deduplicated candidate findings in a single fresh foreground validator subagent (falling back to manual validation in the main session if unavailable or failed) instead of spawning one subagent per finding.

## [0.2.3]

- Refuse to write `.pi/code-review-settings.json` through a symlinked `.pi` directory or file.
- Remove finished and stale fallback review-agent directories from the temporary staging root instead of leaving them behind.
- Parallelize git baseline checks when starting `--fix` runs.

## [0.2.1]

- Refuse to write `.pi/code-review-feedback.jsonl` through a symlinked `.pi` directory or file and point the feedback git-exclude warning at the feedback log instead of the settings file.
- Keep a truncated copy of the first finding when every `--fix` report entry exceeds the prompt cap instead of dispatching a prompt with zero findings.
- Report the exact omitted character count in bounded reviewer failure diagnostics, ignore array tier values in `.pi/code-review-settings.json`, and skip setup fix-config warnings when no UI is attached.

## [0.2.0]

- Focus `pr-test-analyzer`, finding validation, and `--fix` on cohesive user/business-flow test coverage rather than narrow branch/input permutations, flag newly added redundant permutation test bloat, and keep incremental re-reviews focused on newly changed files so repeated review cycles converge cleanly.
- Allow `/code-review --fix` to warn and proceed when `HEAD` or local `main` moved since the last review instead of refusing, instructing the fixer to verify each finding against the current working tree.
- Set `isError: true` on `review_todo` error returns, add `promptSnippet`, and switch `action` parameter to `StringEnum` from `@earendil-works/pi-ai` for cross-provider schema compatibility.
- Align `peerDependencies` and `devDependencies` with Pi 1.8.0 host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`).
- Add TUI tab-completion (`getArgumentCompletions`) for `/code-review` and `/code-review-feedback`.
- Include `CHANGELOG.md` in packaged files so Pi can display release notes under Extension Updates.

## [0.1.0]

- Initial public release of `pi-code-review` (`/code-review` command for Pi).
