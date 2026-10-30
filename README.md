# pi-code-review

A Pi package that brings structured, multi-agent code review to your local Git workflow.

Inspired by the excellent [Claude Code](https://claude.ai/code) `code-review` plugin — a huge fan of that workflow and wanted it in Pi.

## Included

### Extension commands

- `/code-review` — run the full review workflow (all 6 agents in parallel) against the current branch relative to local `main`
- `/code-review-one <agent>` — run a single named review agent against the same local baseline


## Why this split exists

The Claude Code plugin expresses its review workflow as a slash-command in markdown. This package follows the same idea but is built natively for Pi:

- a **`/code-review` extension command**

Internally, the package keeps separate source files for the workflow and specialized review roles:

- `internal/code-review-workflow.md` — orchestration and reporting rules
- `internal/code-review-workflow.js` — file-backed reviewer fan-out script
- `internal/review-agents/code-reviewer.md`
- `internal/review-agents/code-simplifier.md`
- `internal/review-agents/comment-analyzer.md`
- `internal/review-agents/pr-test-analyzer.md`
- `internal/review-agents/silent-failure-hunter.md`
- `internal/review-agents/type-design-analyzer.md`

At runtime, the extension bootstraps real project-scoped subagents under `.pi/agents/pi-code-review/` and tells the workflow to use those exact names. This keeps `/code-review` as the only user-facing command while making execution much closer to Claude's separate-agent model.

## Behavior

The review is intentionally local and compares the current branch with local `main`:

- resolve the local branch, `main`, `HEAD`, merge-base, diff stat, and changed files in TypeScript before starting the review
- deliver smaller committed diffs inline and retrieve larger diffs per file through the permission-free `review_diff` tool
- block Bash `git status` and unscoped `git diff` calls during the matching active review turn
- block routine Bash inspection probes such as `printf`, `ls`, and `rg`; use direct file/review tools instead of entering the permission gate
- use `main...HEAD` as the committed review scope
- require a local `main` branch
- apply a best-effort local-main scope nudge at the Pi Bash tool boundary, blocking high-confidence out-of-scope Git commands and selected opaque, unresolved, or multi-command shell forms (including unscoped history/diff commands, remote refs, and repository mutations); Bash remains available and this is not a security or policy gate
- consume reviewer findings from the `subagent` result; do not inspect or reconstruct Pi's internal session/artifact paths
- do not include staged, unstaged, or untracked working-tree changes
- gather relevant `AGENTS.md` files
- summarize the local diff
- run one file per specialized review agent, aligned with Claude's `pr-review-toolkit` (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`)
- load the review scope guard as a child-only extension so foreground reviewers retain ambient provider extensions and can resolve the configured model
- validate findings and keep only high-confidence issues
- format review feedback using [Conventional Comments](https://conventionalcomments.org/), for example `issue (blocking): ...` or `nitpick (non-blocking): ...`
- wrap small self-contained fixes (at most 5 lines) in fenced `suggestion` blocks so they can be committed or copy-pasted directly; larger fixes stay as prose
- separate blocking findings from optional non-blocking feedback so review intent is immediately clear
- drop `nitpick` feedback by default; `/code-review --nits` re-enables it
- expose a persistent review status in the TUI and keep it synchronized with the workflow
- retry a failed reviewer pass once, retain successful passes, and record only the unavailable reviewer (or aggregate validation step) as incomplete
- record the exact foreground reviewer failure reason on blocked checklist items instead of showing only a generic failed state
- report a code overview, pass-by-pass checks performed, checklist completion, and findings summary in chat
- do not use GitHub, `gh`, web requests, or external services during the review itself (local-only by default)
- optionally enrich the review with PR title and body via `/code-review --pr <n>`, fetched with the `gh` CLI; a missing/failing `gh` warns and the review continues local-only, and the PR base is cross-checked against local `main`

## Tooling notes

- Uses local `git` for branch and committed diff inspection.
- Requires the checked-out repository to have a local `main` branch.
- If Pi has the `subagent` tool available, the specialized review fanout can run in parallel using the bootstrapped named agents.
- The extension bootstraps one project-scoped Markdown file per review agent under `.pi/agents/pi-code-review/` and tries to add that path to `.git/info/exclude` so generated agent files do not dirty the repository.

## Install

### Local repo checkout

From the repository root containing the `pi-code-review/` directory:

```bash
pi install ./pi-code-review
```

After installing, either restart Pi or run:

```text
/reload
```

Then use the command directly in Pi:

```text
/code-review
```

### Git

```bash
pi install https://github.com/<you>/pi-code-review
```

### npm

```bash
pi install npm:pi-code-review
```

## Usage

### Review the current committed branch diff in chat

```text
/code-review
/code-review --quick
/code-review --deep
/code-review --full
/code-review --nits
/code-review --fix
/code-review --pr 123
```

`--quick` runs only the `code-reviewer` lens (the same path as `/code-review-one code-reviewer`). `--deep` runs the full six-lens set and, for each candidate finding, requires a bounded history lookup such as `git log main..HEAD --oneline -S'<term>' -- <path>` to confirm the issue was introduced by the committed diff before reporting it. `--quick` and `--deep` are mutually exclusive.

`--pr <n>` fetches the pull request's title, body, and base ref with `gh pr view` and injects them as author-intent context (not ground truth). If `gh` is missing, unauthenticated, or the PR is not found, the command warns and continues with the local diff only. The PR base ref is cross-checked against local `main`, and a mismatch is flagged in the review scope.

`--nits` re-enables the `nitpick` feedback lane, which is dropped from reports by default (nitpicks on an agent-authored commit mostly cost the author a round). `--full` and `--nits` can be combined in either order.

`--fix` applies each validated fix from the last completed review (suggestion blocks plus the concrete fix directions under Findings) to the working tree, unstaged and uncommitted, then verifies without `review_diff` (targeted checks such as `bun run typecheck` when available). It runs alone after a completed review whose Findings were non-empty and cannot be combined with other flags; a report with only Optional-feedback suggestions must be applied manually.

Re-runs on an unchanged committed diff are skipped: if a completed full review already covers the same `main`/`HEAD`/changed-file set, the command reports `No changes since last review at <headSha>; N findings stand.` instead of re-running; a completed single-lens review never satisfies the skip. When only `HEAD` has advanced past the last reviewed commit, the review runs incrementally and prioritizes the new-commits diff. Pass `--full` to force a whole-diff re-review.

Reviewer model routing can be configured before starting Pi:

```bash
export PI_REVIEW_MODEL="github-copilot/gpt-5.6-luna"
export PI_REVIEW_THINKING="xhigh"
```

Two optional tier overrides split the six lenses by role: `PI_REVIEW_MODEL_REVIEWER` / `PI_REVIEW_THINKING_REVIEWER` for the bug/validation lenses (`code-reviewer`, `silent-failure-hunter`, `type-design-analyzer`), and `PI_REVIEW_MODEL_LIGHT` / `PI_REVIEW_THINKING_LIGHT` for the guidance lenses (`code-simplifier`, `comment-analyzer`, `pr-test-analyzer`). Tier-specific values win; when unset they fall back to `PI_REVIEW_MODEL` / `PI_REVIEW_THINKING`, then to the current session's model or thinking level. The values are read when `/code-review` or `/code-review-one` starts.

### Run a single review agent

```text
/code-review-one code-reviewer
/code-review-one silent-failure-hunter
/code-review-one type-design-analyzer
```

Available agents: `code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`

### Record finding outcomes

```text
/code-review-feedback comment-analyzer fixed
/code-review-feedback 2 wrong
```

`/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` appends one JSON line to `.pi/code-review-feedback.jsonl` (kept out of git via `.git/info/exclude`). After 5 entries, `/code-review` prepends a per-lens accuracy summary (for example `comment-analyzer: 1/6 accepted`, where `fixed` and `intentional` count as accepted) so the orchestrator can down-weight consistently dismissed lenses.

The active review checklist is also available through the model-facing `review_todo` tool. The terminal checklist is persisted with the session, but an active review is intentionally not resumed after restart or session-tree navigation; it is marked incomplete and should be rerun.

## Requirements

- `git` available in the repo
- review scope is the committed current-branch diff relative to local `main`
- optional: `pi-subagents` for parallel reviewer fanout

## Exposed commands

- `/code-review`
- `/code-review-one`
- `/code-review-feedback`

## Development

```bash
cd pi-code-review
bun install
bun run test
bun run typecheck
bun run pack-check
```

Manual review-quality evals (not CI — each case costs tokens): `test/fixtures/evals/` holds 3 recorded bug cases with the expected lens and finding; run `scripts/eval-review.sh <case-id>` for steps, then re-run `/code-review-one <lens>` in Pi after prompt edits.
