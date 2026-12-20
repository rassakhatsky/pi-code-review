# pi-code-review

A Pi package that reviews the committed diff of your current branch against a local base branch (auto-detected `main`, `master`, or `origin/HEAD`, overridable with `--base <ref>`), fanning out to eight specialized review agents in parallel — all through a single `/code-review` command.

Inspired by the excellent [Claude Code](https://claude.ai/code) `code-review` plugin — a huge fan of that workflow and wanted it in Pi.

## Included

### Extension commands

- `/code-review` — run the full review workflow (all eight lenses in parallel) against the current branch relative to the auto-detected local base branch (or `--base <ref>`)
- `/code-review --only <agent[,agent...]>` — run one or more named review lenses against the same local baseline
- `/code-review --base <ref>` — compare against any local branch, tag, commit SHA, or `HEAD~N` instead of the auto-detected default branch
- `/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` — record finding outcomes for per-lens accuracy tuning

`/code-review` tab-completes its flags and the `--only` lens names, including after a trailing comma; `/code-review-feedback` tab-completes lens names and feedback outcomes.


## Why this split exists

The Claude Code plugin expresses its review workflow as a slash-command in markdown. This package follows the same idea but is built natively for Pi:

- a **`/code-review` extension command**

Internally, the package keeps separate source files for the workflow and specialized review roles:

- `internal/code-review-workflow.md` — orchestration and reporting rules
- `internal/code-review-workflow.js` — file-backed reviewer fan-out script
- `internal/review-agents/agents-compliance-reviewer.md`
- `internal/review-agents/code-reviewer.md`
- `internal/review-agents/code-simplifier.md`
- `internal/review-agents/comment-analyzer.md`
- `internal/review-agents/pr-test-analyzer.md`
- `internal/review-agents/scale-lean-reviewer.md`
- `internal/review-agents/silent-failure-hunter.md`
- `internal/review-agents/type-design-analyzer.md`

At runtime, the extension bootstraps real project-scoped subagents under `.pi/agents/pi-code-review/` and tells the workflow to use those exact names. This keeps `/code-review` as the only user-facing command while making execution much closer to Claude's separate-agent model.

## Behavior

The review is intentionally local and compares the current branch with a local base branch (defaults to local `main`, then `master`, then the local branch matching `refs/remotes/origin/HEAD`; `--base <ref>` overrides it):

- resolve the local branch, base ref, `HEAD`, merge-base, diff stat, and changed files in TypeScript before starting the review
- render committed diffs with `git diff --text --no-ext-diff --no-textconv` so repo-controlled `.gitattributes` (`-diff`, `diff=`, textconv) cannot hide reviewed content
- inline smaller committed diffs in a fenced `diff` block bound to a per-review token (`BEGIN/END COMMITTED DIFF <token>`); only the matching END marker ends the block, while larger diffs are streamed to a temporary diff file (cleaned up when the review ends) for `read`/`grep` access alongside the permission-free `review_diff` tool (30KB pages; follow `offset`/`nextOffset` until `truncated` is false)
- display-sanitize hostile filenames in review and `--fix` prompts (newlines/controls shown as `�`); file tooling keeps raw paths
- block Bash `git status` and unscoped `git diff` calls during the matching active review turn
- block routine Bash inspection probes such as `printf`, `ls`, and `rg`; use direct file/review tools instead of entering the permission gate
- use `<base>...HEAD` as the committed review scope
- auto-detect the local default branch (`main` → `master` → local branch matching `origin/HEAD`), and fail with a clear hint to create one or pass `--base <ref>` when none exists locally
- accept any local commit-ish for `--base <ref>` (local branch, tag, commit SHA, `HEAD~N`); remote-tracking refs such as `origin/*` and `refs/remotes/*` are rejected
- apply a best-effort local-base scope nudge at the Pi Bash tool boundary, blocking high-confidence out-of-scope Git commands and selected opaque, unresolved, or multi-command shell forms (including unscoped history/diff commands, remote refs, and repository mutations); Bash remains available and this is not a security or policy gate
- consume reviewer findings from the `subagent` result; do not inspect or reconstruct Pi's internal session/artifact paths
- do not include staged, unstaged, or untracked working-tree changes
- gather relevant `AGENTS.md` files
- summarize the local diff
- run one file per specialized review agent, aligned with Claude's `pr-review-toolkit` (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`) plus `agents-compliance-reviewer` (dedicated `AGENTS.md` rule-compliance auditing) and `scale-lean-reviewer` (ponytail-inspired load, speed, and lean waste)
- load the review scope guard as a child-only extension so foreground reviewers retain ambient provider extensions and can resolve the configured model
- validate deduplicated candidate findings in a single fresh foreground validator subagent (reading each relevant file's diff once and returning one structured verdict per finding ID), falling back to manual validation in the main session if the validator fails or is unavailable
- keep only high-confidence issues (filtering out technical permutation, sub-branch, and trivial wiring test requests when the underlying user/business flow is already covered, while flagging redundant permutation test bloat)
- format review feedback using [Conventional Comments](https://conventionalcomments.org/), for example `issue (blocking): ...` or `nitpick (non-blocking): ...`
- wrap small self-contained fixes (at most 5 lines) in fenced `suggestion` blocks so they can be committed or copy-pasted directly; larger fixes stay as prose
- order blocking findings before non-blocking feedback so review intent is immediately clear
- drop `nitpick` feedback by default; `/code-review --nits` re-enables it
- expose a persistent review status in the TUI and keep it synchronized with the workflow
- keep active `/code-review` state, `review_todo`/`review_diff` tools, and generated runtime subagents alive while Pi is busy during built-in auto-retry instead of tearing down after the ~5s settlement grace period
- retry a transient failed reviewer pass once (stepping `thinking` down one level on timeout when above `low`, and skipping automatic retry on stopped, cancelled, or already-low-thinking timed-out lenses), retain successful passes, and record only the unavailable reviewer (or aggregate validation step) as incomplete
- record the exact foreground reviewer failure reason on blocked checklist items instead of showing only a generic failed state
- report a code overview, pass-by-pass checks performed, checklist completion, and findings summary in chat
- do not use GitHub, `gh`, web requests, or external services during the review itself (local-only by default)
- optionally enrich the review with PR title and body via `/code-review --pr <n>`, fetched with the `gh` CLI; a missing/failing `gh` warns and the review continues local-only, and the PR base is cross-checked against the resolved local base branch (skipped for non-branch bases)

## Tooling notes

- Uses local `git` for branch and committed diff inspection.
- Requires a local base branch (`main`, `master`, or the local branch matching `origin/HEAD`) or an explicit local `--base <ref>`.
- If Pi has the `subagent` tool available, the specialized review fanout runs in parallel using the bootstrapped named agents, followed by a single fresh foreground validator subagent for candidate findings.
- The extension bootstraps one project-scoped Markdown file per review agent under `.pi/agents/pi-code-review/` and tries to add that path to `.git/info/exclude` so generated agent files do not dirty the repository.

## Install

### Local repo checkout

From this repository root:

```bash
pi install .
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

Install a pinned release tag (recommended):

```bash
pi install git:github.com/rassakhatsky/pi-code-review@v0.3.1
```

See [releases](https://github.com/rassakhatsky/pi-code-review/tags) for available tags. Pinned git tags stay on that version across `pi update --extensions`; to upgrade, run `pi install` with the newer tag.

## Usage

### Review the current committed branch diff in chat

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
/code-review --help
```

`--help` prints all options, every lens and its focus, the review scope (committed `<base>...HEAD` only, no staged, unstaged, or untracked files), and examples. Unknown flags still error even with `--help`.

### Choosing a base branch (`--base`)

By default `/code-review` auto-detects a local default branch in this order: local `main`, local `master`, then the local branch matching `git symbolic-ref refs/remotes/origin/HEAD`. If none exists locally, it fails with a clear message suggesting either creating a local default branch or passing `--base <ref>`.

- `--base <ref>` accepts any local commit-ish: a local branch (`develop`), tag (`v1.2.3`), commit SHA, or revision expression such as `HEAD~2`.
- Remote-tracking refs (`origin/main`, `refs/remotes/...`, and any ref resolving under `refs/remotes/`) are rejected; the review stays local-only.
- When the resolved base is a local branch, the stale-baseline check compares it with its configured upstream (falling back to `origin/<base>`). Non-branch bases (tags, SHAs, `HEAD~N`) skip the stale-baseline check silently.
- `--base <ref>` is CLI-only (not persisted by `--config`), cannot be combined with `--fix` or `--config`, and is carried across `--loop` rounds. It works with `--pr <n>`, `--only`, `--quick`, `--deep`, `--full`, `--nits`, and `--reviewer`.
- With `--pr <n>`, the PR base ref is cross-checked against the resolved local base branch name and a mismatch is warned; the mismatch warning is skipped when the base is a non-branch ref.

### Selecting lenses and scope

- `--only <agent[,agent...]>` runs one or more named lenses, case-insensitive. Select them comma-separated (for example `--only pr-test-analyzer,silent-failure-hunter`) or with repeated flags (`--only pr-test-analyzer --only silent-failure-hunter`); duplicates are removed while order is preserved. Use `--pr` at most once per run.
- `--quick` is shorthand for `--only code-reviewer`.
- `--deep` runs every applicable lens and requires a bounded history lookup (such as `git log <base>..HEAD --oneline -S'<term>' -- <path>`) for each candidate finding to confirm the committed diff introduced it.
- `--full` forces a whole-diff re-review even when nothing changed since the last review, and disables automatic lens skipping so all eight lenses run.
- `--nits` re-enables `nitpick` comments, which are dropped by default because nitpicks on agent-authored commits mostly cost a round. `--full` and `--nits` can be combined in either order.
- Mutual exclusions: `--quick`, `--deep`, and `--only` cannot be combined; `--full` cannot be combined with `--quick` or `--only`.

Full reviews automatically skip lenses that clearly cannot apply to the resolved `<base>...HEAD` diff. `code-reviewer` and `agents-compliance-reviewer` always run. Docs- and config-only diffs skip the code-focused lenses (CI workflow YAML under `.github/workflows/` counts as code); test-only diffs skip type-design and silent-failure analysis unless changed (added or removed) lines include type definitions or error handling; `comment-analyzer` runs only when docs changed or changed lines include comments. Skipped lenses stay visible in the checklist as `skipped` with the reason and do not weaken review completion. When a file type is unknown, or when the diff is too large to inline (except filename-proven docs- or config-only diffs), the heuristic keeps the lens instead of dropping coverage. Pass `--full` to run every lens regardless.

`--pr <n>` fetches the pull request's title, body, and base ref via `gh pr view` and adds them as author-intent context (not ground truth). Titles and refs are collapsed to a single line and bodies have control characters stripped before reaching the model. If `gh` is missing, unauthenticated, or cannot find the PR, the command warns and continues with the local diff only. If the PR base ref differs from the resolved local base branch, the mismatch is flagged in the review scope; non-branch bases skip this check.

`--comment` (requires `--pr <n>`, cannot be combined with `--fix`, `--config`, or `--loop`) posts validated findings directly to the GitHub pull request after the review settles, using `gh api` from the extension (never giving the review model write access to `gh`). Findings are formatted as inline comments with full-SHA blob permalinks and committable `suggestion` blocks when present, deduplicated against existing PR review comments, and confirmed via a TUI prompt before posting (or posted directly in non-interactive mode). Clean reviews post a single summary comment via `gh pr comment` — in full mode only; a clean selected-lens run (`--only`/`--quick`) posts nothing, since one lens cannot certify a clean review.

Every validated comment — blocking `issue`/`todo` and non-blocking `issue`/`todo`/`suggestion`/`nitpick` — appears under a single `## Findings` section, with blocking comments first. A report with only non-blocking suggestions or nitpicks still counts as having findings for `--fix`, `--reviewer`, and `--loop`.

### Reviewer comments (`--reviewer`)

`--reviewer` appends a `## Comments for the author` section after the standard report. Each finding gets one compact comment: a `#### path/file.ext:Lstart` header, what is wrong, a `Check:` verification step, and a `Fix:` line only when the fix is self-contained and near-certain. It covers every entry under `Findings` and is omitted when there are none.

- Combinable with `--quick`, `--deep`, `--full`, `--nits`, `--pr`, `--base <ref>`, and `--only`; cannot be combined with `--fix`.
- Run bare `/code-review --reviewer` after a completed or non-truncation incomplete review to generate comments from the last report without re-running reviewers (requires unchanged `HEAD` and local base ref, non-empty `Findings`, and no existing comments section).
- If there are zero findings or comments already exist, it reports nothing to do. If the report is missing, `HEAD` or the local base moved, the count is unreadable, coverage was truncated, or the working tree is not a verifiable git repo, it falls back to a full review with comments enabled.

### Applying fixes (`--fix`)

`--fix` applies each validated finding from the last completed or incomplete review with a published report — blocking first, then non-blocking. When adding tests, it folds assertions into existing user/business-flow tests instead of appending standalone single-permutation micro-tests, then runs targeted checks (such as `bun run typecheck`) without `review_diff`.

- **Landing modes:** Unstaged runs block `git commit` for the fix turn so nothing commits unexpectedly. Per-fix-commit runs commit each finding as it is fixed (using the finding subject as the commit message, grouping shared hunks under the blocking finding's subject, leaving unrelated edits unstaged), re-run targeted checks after each commit, and report every SHA and message.
- **Eligibility and safety:** `--fix` cannot be combined with review flags (`--quick`, `--deep`, `--full`, `--nits`, `--reviewer`, `--config`, `--only`, `--pr`, `--base`), stops when the report has no findings, and refuses reviews that ended `incomplete` with truncated `review_diff` coverage. A review counts as complete when the model closes the `report` checklist row or publishes the structured report as its final message; `--fix` re-derives the findings count from the report text. If `HEAD` or the local base moved since the review, `--fix` warns and tells the fixer to verify each finding before editing.
- **Selection and saved defaults:** By default, manual `/code-review --fix` opens a multi-select checklist (all pre-checked: arrows to move, `Space` to toggle, `a` for all/none, `Enter` to apply, `Esc` to cancel) before asking how fixes should land (`Leave fixes unstaged` or `Commit each fix as you go`). `--loop` and `autoFix` always apply all findings without prompting.
- **Saving and overriding:** `/code-review --config` Update saves landing, auto-fix, and finding selection (`select` or `all`) to `.pi/code-review-settings.json`; missing keys default to unstaged, no auto-fix, and interactive selection. One-shot flags do not change the saved file: `--all` skips the selection menu (`--fix` only), `--commit` / `--leave-unstaged` pick a landing (`--fix` only, mutually exclusive), and `--no-auto-fix` skips auto-fix once on a normal review (ignored with `--fix`).

```text
/code-review --fix
/code-review --fix --all
/code-review --fix --commit
/code-review --fix --leave-unstaged
```

### Looping until clean (`--loop`)

`/code-review --loop` reviews, auto-fixes, and re-reviews in one process until clean (max 3 rounds). It forces auto-fix on with per-fix-commit landing for the loop duration without prompting (so headless runs behave the same), advancing `HEAD` each round so re-reviews stay incremental.

- Stops on zero findings, incomplete/truncated coverage, fixes that do not advance `HEAD`, or when the 3-round budget runs out.
- Incompatible with `--fix`, `--config`, `--no-auto-fix`, and bare `--reviewer`.
- Compatible with `--only`, `--quick`, `--deep`, `--nits`, `--pr`, and `--base <ref>` (`--full` applies to round 1 only; selected-lens loops re-run the same lenses fresh each round, and an explicit `--base` ref is reused across rounds).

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

When auto-fix is enabled (via `/code-review --config` Update or `export PI_REVIEW_FIX_AUTO="1"`), a completed review with actionable findings applies fixes automatically. Pass `--no-auto-fix` to skip it for a single run.

### Incremental re-reviews

Re-runs on an unchanged committed diff are skipped: if a completed full review already covers the same resolved base SHA, `HEAD`, and changed-file set, `/code-review` reports `No changes since last review at <headSha>; N findings stand.` instead of re-running. A selected-lens (`--only`) review never satisfies this skip. When only `HEAD` has advanced past the last reviewed commit, the review runs incrementally and prioritizes the new-commits diff. Pass `--full` to force a whole-diff re-review with every lens.

### Reviewer model and thinking level

First run asks once and remembers. If no `PI_REVIEW_*` variable covers a tier and no saved setting exists, `/code-review` (including `--only`, which prompts for the tiers its selected lenses use) prompts for that tier's model (from the `/models` catalogue) and thinking level, then saves both to `.pi/code-review-settings.json` (kept out of git via `.git/info/exclude`).

- Thinking choices are filtered by the chosen model; non-reasoning models offer `off` only.
- Cancelling the prompt runs on the session model and thinking level and asks again next time. Delete `.pi/code-review-settings.json` to trigger setup again.
- There is no per-run model override flag. `/code-review --config` prints the current model and fix settings and offers **Keep current**, **Edit one setting**, **Update values**, or **Reset to inherit (delete file)** without starting a review: **Edit one setting** lets you pick and update a single unpinned model tier or fix default while leaving the rest untouched; **Update values** re-prompts all unpinned tiers and unpinned fix settings; **Reset** deletes the file so models follow the session and fix settings fall back to safe defaults. In interactive TUI sessions, the model selector supports typing to filter available models (similar to `/models`).

Every run prints one line saying what the reviewers use and where it came from, for example `Review models (.pi/code-review-settings.json): reviewer inherit / xhigh, light inherit / low.`

The eight lenses are split into two tiers, so you can spend a strong model on bug-finding and a cheap one on guidance:

| Tier | Lenses | Model variable | Thinking variable |
|---|---|---|---|
| Shared default | all eight | `PI_REVIEW_MODEL` | `PI_REVIEW_THINKING` |
| Reviewer | `code-reviewer`, `silent-failure-hunter`, `type-design-analyzer`, `scale-lean-reviewer` | `PI_REVIEW_MODEL_REVIEWER` | `PI_REVIEW_THINKING_REVIEWER` |
| Light | `agents-compliance-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer` | `PI_REVIEW_MODEL_LIGHT` | `PI_REVIEW_THINKING_LIGHT` |

Suggested tier pairings:

| Provider | Reviewer tier | Light tier |
|---|---|---|
| OpenAI | GPT-6.2 Sol (`high` / `xhigh`) | GPT-6 Luna (`medium`) |
| Claude | Claude Opus 5.5 (`high` / `xhigh`) | Claude Sonnet 5.5 (`low` / `medium`) |
| Google | Gemini 4 Neon (`high` / `xhigh`) | Gemini 4 Neon (`low`) |
| OpenCode Go | `opencode-go/muse-ember-1.1-free` (`max`) | `opencode-go/deepseek-v4.1-flash` (`medium`) |
| GitHub Copilot (microservices) | GPT-6.2 Sol (`high`) | GPT-6 Luna (`medium`) |
| GitHub Copilot (monorepo) | Gemini 4 Neon (`high` / `xhigh`) | Gemini 4 Neon (`low`) |

For extra-complex or high-risk PRs, **Gemini 4 Carbon** (`high`) is a deeper (slightly pricier/slower) alternative for the reviewer tier.

Precedence per tier: tier variable, then `PI_REVIEW_MODEL` / `PI_REVIEW_THINKING`, then the repo file, then the current session's model or thinking level. Model defaults to `inherit` (the session model). The repo file is local-only: it is kept out of git, so never commit it — a tracked copy's saved model pin is ignored with a warning (only thinking still applies), but committing it still leaks thinking levels to anyone who reviews that branch. Environment variables must be in the environment of the process that started Pi, so export them in the shell you launch `pi` from; they always win over the saved file, which is how CI and headless runs pin models without any prompt.

Fix defaults use the same local-only file under a `fix` key (`landing`, `autoFix`, `selection`). Precedence is env, then the repo file, then safe defaults (unstaged, no auto-fix, interactive selection). A tracked copy's saved fix defaults are ignored with a warning, same as model pins — untrack the file to use local fix defaults. Headless runs never prompt and use env, then file, then safe defaults.

| Fix key | Env variable | Values |
|---|---|---|
| Landing | `PI_REVIEW_FIX_LANDING` | `unstaged` / `per-fix-commit` |
| Auto-fix | `PI_REVIEW_FIX_AUTO` | `0` / `1` |
| Selection | `PI_REVIEW_FIX_SELECTION` | `select` / `all` |

Invalid env values are ignored with a warning and fall through to the file, then defaults.

```bash
export PI_REVIEW_FIX_LANDING="per-fix-commit"
export PI_REVIEW_FIX_AUTO="1"
export PI_REVIEW_FIX_SELECTION="all"
```

```bash
# one model for every lens
export PI_REVIEW_MODEL="github-copilot/gpt-5.6-luna"
export PI_REVIEW_THINKING="xhigh"

# or split by tier (overrides the shared values above)
export PI_REVIEW_MODEL_REVIEWER="anthropic/claude-opus-4-6"
export PI_REVIEW_THINKING_REVIEWER="xhigh"
export PI_REVIEW_MODEL_LIGHT="github-copilot/gpt-5.1-mini"
export PI_REVIEW_THINKING_LIGHT="low"
```

Models take a bare id or `provider/model`, and the value must resolve in `/model` for the reviewer process. Setup offers the catalogue as `provider/model` ids plus `inherit`. Thinking accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; an unrecognized value is ignored and falls through to the next level. Interactive setup normally offers only the thinking levels supported by the chosen model (`xhigh` and `max` only when the model explicitly supports them, matching Pi's `/thinking` behavior); a model with no reasoning support only offers `off`. A degraded catalogue entry with no usable thinking levels warns and offers the full list, and `inherit` with no known session model offers the full list (or only `off` when the session thinking is `off`).

### Run selected review lenses

```text
/code-review --only code-reviewer
/code-review --only silent-failure-hunter
/code-review --only type-design-analyzer
/code-review --only pr-test-analyzer,silent-failure-hunter
/code-review --only pr-test-analyzer --only silent-failure-hunter
```

Available agents: `agents-compliance-reviewer`, `code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`, `scale-lean-reviewer`

### Record finding outcomes

```text
/code-review-feedback comment-analyzer fixed
/code-review-feedback 2 wrong
```

`/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` appends one JSON line to `.pi/code-review-feedback.jsonl` (kept out of git via `.git/info/exclude`). After 5 lens entries (`finding-N` entries are stored but excluded from the per-lens summary), `/code-review` prepends a per-lens accuracy summary (for example `comment-analyzer: 1/6 accepted`, where `fixed` and `intentional` count as accepted) so the orchestrator can down-weight consistently dismissed lenses. Unknown lens values are ignored on read, and the summary is treated as data only.

The active review checklist is also available through the model-facing `review_todo` tool. In the TUI, routine `review_todo` calls are hidden when collapsed (0 lines), while errors and blocked diagnostics are shown inline and the full checklist is available via `ctrl+o` expand. The terminal checklist is persisted with the session, but an active review is intentionally not resumed after restart or session-tree navigation; it is marked incomplete and should be rerun.

## Requirements

- `git` available in the repo
- review scope is the committed current-branch diff relative to the resolved local base ref (default `main`/`master`/`origin/HEAD`, or `--base <ref>`)
- optional: `pi-subagents` for parallel reviewer fanout

## Exposed commands

- `/code-review`
- `/code-review-feedback`

## Development

```bash
bun install
bun run test          # full timing-sensitive suite (~70s)
bun run test:fast     # same suite with scaled settlement timeouts
bun run typecheck
bun run pack-check
```

Manual review-quality evals (not CI — each case costs tokens): `test/fixtures/evals/` holds 3 recorded bug cases with the expected lens and finding; run `scripts/eval-review.sh <case-id>` for steps, then re-run `/code-review --only <lens>` in Pi after prompt edits.

## Security

See [SECURITY.md](SECURITY.md) for how to report vulnerabilities. Do not paste secrets or tokens into public issues.
