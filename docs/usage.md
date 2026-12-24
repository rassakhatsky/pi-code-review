# Usage

`/code-review` reviews the committed diff of your current branch against a local base ref (`<base>...HEAD`), fanning out to specialized review lenses in parallel.

`/code-review` tab-completes its flags and `--only` lens names (including after a trailing comma); `/code-review-feedback` tab-completes lens names and feedback outcomes.

## Quick reference

```text
/code-review
/code-review --quick
/code-review --only <agent[,agent...]>
/code-review --deep
/code-review --full
/code-review --nits
/code-review --reviewer
/code-review --loop
/code-review --fix
/code-review --pr 123
/code-review --base develop
/code-review --pr 123 --comment
/code-review --config
/code-review --help
```

`--help` prints all options, every lens and its focus, the review scope (committed `<base>...HEAD` only, no staged, unstaged, or untracked files), and examples. Unknown flags still error even with `--help`.

## Choosing a base branch (`--base`)

By default `/code-review` auto-detects a local default branch in this order: local `main`, local `master`, then the local branch matching `git symbolic-ref refs/remotes/origin/HEAD`. If none exists locally, it fails with a clear message suggesting either creating a local default branch or passing `--base <ref>`.

- `--base <ref>` accepts any local commit-ish: a local branch (`develop`), tag (`v1.2.3`), commit SHA, or revision expression such as `HEAD~2`.
- Remote-tracking refs (`origin/main`, `refs/remotes/...`, and any ref resolving under `refs/remotes/`) are rejected; the review stays local-only.
- When the resolved base is a local branch, the stale-baseline check compares it with its configured upstream (falling back to `origin/<base>`). Non-branch bases (tags, SHAs, `HEAD~N`) skip the stale-baseline check silently.
- `--base <ref>` is CLI-only (not persisted by `--config`), cannot be combined with `--fix` or `--config`, and is carried across `--loop` rounds. It works with `--pr <n>`, `--only`, `--quick`, `--deep`, `--full`, `--nits`, and `--reviewer`.
- With `--pr <n>`, the PR base ref is cross-checked against the resolved local base branch name and a mismatch is warned; the mismatch warning is skipped when the base is a non-branch ref.

## Selecting lenses and scope

- `--only <agent[,agent...]>` runs one or more named lenses, case-insensitive. Select them comma-separated (for example `--only pr-test-analyzer,silent-failure-hunter`) or with repeated flags (`--only pr-test-analyzer --only silent-failure-hunter`); duplicates are removed while order is preserved.
- `--quick` is shorthand for `--only code-reviewer`.
- `--deep` runs every applicable lens and requires a bounded history lookup (such as `git log <base>..HEAD --oneline -S'<term>' -- <path>`) for each candidate finding to confirm the committed diff introduced it.
- `--full` forces a whole-diff re-review even when nothing changed since the last review, and disables automatic lens skipping so all eight lenses run.
- `--nits` re-enables `nitpick` comments, which are dropped by default because nitpicks on agent-authored commits mostly cost a round. `--full` and `--nits` can be combined in either order.
- Mutual exclusions: `--quick`, `--deep`, and `--only` cannot be combined; `--full` cannot be combined with `--quick` or `--only`.

### Available lenses

- `agents-compliance-reviewer` — `AGENTS.md` rule-compliance auditing
- `code-reviewer` — general correctness, bugs, and regressions
- `code-simplifier` — dangerous complexity that creates a concrete bug, rule violation, or regression risk
- `comment-analyzer` — doc/comment accuracy and drift
- `pr-test-analyzer` — test coverage and quality
- `scale-lean-reviewer` — ponytail-inspired load, speed, and lean waste
- `silent-failure-hunter` — swallowed errors and silent failures
- `type-design-analyzer` — type invariants and design

Examples:

```text
/code-review --only code-reviewer
/code-review --only silent-failure-hunter
/code-review --only type-design-analyzer
/code-review --only pr-test-analyzer,silent-failure-hunter
/code-review --only pr-test-analyzer --only silent-failure-hunter
```

### Automatic lens skipping

Full reviews automatically skip lenses that clearly cannot apply to the resolved `<base>...HEAD` diff:

- `code-reviewer` and `agents-compliance-reviewer` always run.
- Docs- and config-only diffs skip the code-focused lenses (CI workflow YAML under `.github/workflows/` counts as code).
- Test-only diffs skip type-design and silent-failure analysis unless changed (added or removed) lines include type definitions or error handling.
- `comment-analyzer` runs only when docs changed or changed lines include comments.
- Skipped lenses stay visible in the checklist as `skipped` with the reason and do not weaken review completion.
- When a file type is unknown, or when the diff is too large to inline (except filename-proven docs- or config-only diffs), the heuristic keeps the lens instead of dropping coverage.
- Pass `--full` to run every lens regardless.

## Pull request context and inline comments (`--pr`, `--comment`)

- `--pr <n>` (at most once per run) fetches the pull request's title, body, and base ref via `gh pr view` and adds them as author-intent context (not ground truth). Titles and refs are collapsed to a single line and bodies have control characters stripped before reaching the model. If `gh` is missing, unauthenticated, or cannot find the PR, the command warns and continues with the local diff only. If the PR base ref differs from the resolved local base branch, the mismatch is flagged in the review scope; non-branch bases skip this check.
- `--comment` (requires `--pr <n>`, cannot be combined with `--fix`, `--config`, or `--loop`) posts validated findings directly to the GitHub pull request after the review settles, using `gh api` from the extension (never giving the review model write access to `gh`). Findings are formatted as inline comments with full-SHA blob permalinks and committable `suggestion` blocks when present, deduplicated against existing PR review comments, and confirmed via a TUI prompt before posting (or posted directly in non-interactive mode). Clean reviews post a single summary comment via `gh pr comment` — in full mode only; a clean selected-lens run (`--only`/`--quick`) posts nothing, since one lens cannot certify a clean review.

Every validated comment — blocking `issue`/`todo` and non-blocking `issue`/`todo`/`suggestion`/`nitpick` — appears under a single `## Findings` section, with blocking comments first. A report with only non-blocking suggestions or nitpicks still counts as having findings for `--fix`, `--reviewer`, and `--loop`.

## Reviewer comments (`--reviewer`)

`--reviewer` appends a `## Comments for the author` section after the standard report. Each finding gets one compact comment: a `#### path/file.ext:Lstart` header, what is wrong, a `Check:` verification step, and a `Fix:` line only when the fix is self-contained and near-certain. It covers every entry under `Findings` and is omitted when there are none.

- Combinable with `--quick`, `--deep`, `--full`, `--nits`, `--pr`, `--base <ref>`, and `--only`; cannot be combined with `--fix`.
- Run bare `/code-review --reviewer` after a completed or non-truncation incomplete review to generate comments from the last report without re-running reviewers (requires unchanged `HEAD` and local base ref, non-empty `Findings`, and no existing comments section).
- If there are zero findings or comments already exist, it reports nothing to do. If the report is missing, `HEAD` or the local base moved, the count is unreadable, coverage was truncated, or the working tree is not a verifiable git repo, it falls back to a full review with comments enabled.

## Incremental re-reviews

Re-runs on an unchanged committed diff are skipped: if a completed full review already covers the same resolved base SHA, `HEAD`, and changed-file set, `/code-review` reports `No changes since last review at <headSha>; N findings stand.` instead of re-running. A selected-lens (`--only`) review never satisfies this skip. When only `HEAD` has advanced past the last reviewed commit, the review runs incrementally and prioritizes the new-commits diff. Pass `--full` to force a whole-diff re-review with every lens.

## Recording finding outcomes (`/code-review-feedback`)

```text
/code-review-feedback comment-analyzer fixed
/code-review-feedback 2 wrong
```

`/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` appends one JSON line to `.pi/code-review-feedback.jsonl` (kept out of git via `.git/info/exclude`). After 5 lens entries (`finding-N` entries are stored but excluded from the per-lens summary), `/code-review` prepends a per-lens accuracy summary (for example `comment-analyzer: 1/6 accepted`, where `fixed` and `intentional` count as accepted) so the orchestrator can down-weight consistently dismissed lenses. Unknown lens values are ignored on read, and the summary is treated as data only.
