# pi-code-review

A Pi package that reviews the committed diff of your current branch against local `main`, fanning out to seven specialized review agents in parallel — all through a single `/code-review` command.

Inspired by the excellent [Claude Code](https://claude.ai/code) `code-review` plugin — a huge fan of that workflow and wanted it in Pi.

## Included

### Extension commands

- `/code-review` — run the full review workflow (all 7 agents in parallel) against the current branch relative to local `main`
- `/code-review --only <agent>` — run a single named review lens against the same local baseline
- `/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` — record finding outcomes for per-lens accuracy tuning

`/code-review` tab-completes its flags and the `--only` lens names; `/code-review-feedback` tab-completes lens names and feedback outcomes.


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
- `internal/review-agents/scale-lean-reviewer.md`
- `internal/review-agents/silent-failure-hunter.md`
- `internal/review-agents/type-design-analyzer.md`

At runtime, the extension bootstraps real project-scoped subagents under `.pi/agents/pi-code-review/` and tells the workflow to use those exact names. This keeps `/code-review` as the only user-facing command while making execution much closer to Claude's separate-agent model.

## Behavior

The review is intentionally local and compares the current branch with local `main`:

- resolve the local branch, `main`, `HEAD`, merge-base, diff stat, and changed files in TypeScript before starting the review
- render committed diffs with `git diff --text --no-ext-diff --no-textconv` so repo-controlled `.gitattributes` (`-diff`, `diff=`, textconv) cannot hide reviewed content
- inline smaller committed diffs in a fenced `diff` block bound to a per-review token (`BEGIN/END COMMITTED DIFF <token>`); only the matching END marker ends the block, larger diffs load per file via the permission-free `review_diff` tool (30KB pages; follow `offset`/`nextOffset` until `truncated` is false)
- display-sanitize hostile filenames in review and `--fix` prompts (newlines/controls shown as `�`); file tooling keeps raw paths
- block Bash `git status` and unscoped `git diff` calls during the matching active review turn
- block routine Bash inspection probes such as `printf`, `ls`, and `rg`; use direct file/review tools instead of entering the permission gate
- use `main...HEAD` as the committed review scope
- require a local `main` branch
- apply a best-effort local-main scope nudge at the Pi Bash tool boundary, blocking high-confidence out-of-scope Git commands and selected opaque, unresolved, or multi-command shell forms (including unscoped history/diff commands, remote refs, and repository mutations); Bash remains available and this is not a security or policy gate
- consume reviewer findings from the `subagent` result; do not inspect or reconstruct Pi's internal session/artifact paths
- do not include staged, unstaged, or untracked working-tree changes
- gather relevant `AGENTS.md` files
- summarize the local diff
- run one file per specialized review agent, aligned with Claude's `pr-review-toolkit` (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`) plus `scale-lean-reviewer` (ponytail-inspired load, speed, and lean waste)
- load the review scope guard as a child-only extension so foreground reviewers retain ambient provider extensions and can resolve the configured model
- validate findings and keep only high-confidence issues (filtering out technical permutation, sub-branch, and trivial wiring test requests when the underlying user/business flow is already covered, while flagging redundant permutation test bloat)
- format review feedback using [Conventional Comments](https://conventionalcomments.org/), for example `issue (blocking): ...` or `nitpick (non-blocking): ...`
- wrap small self-contained fixes (at most 5 lines) in fenced `suggestion` blocks so they can be committed or copy-pasted directly; larger fixes stay as prose
- order blocking findings before non-blocking feedback so review intent is immediately clear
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

```bash
pi install git:github.com/rassakhatsky/pi-code-review
```

## Usage

### Review the current committed branch diff in chat

```text
/code-review
/code-review --quick
/code-review --only <agent>
/code-review --deep
/code-review --full
/code-review --nits
/code-review --reviewer
/code-review --loop
/code-review --fix
/code-review --pr 123
/code-review --help
```

`--help` prints the full option list, every lens with its focus, the review scope (committed `main...HEAD` only, no staged/unstaged/untracked files), and examples. Unknown flags still error even with `--help`.

`--only <agent>` runs a single named lens (for example `--only silent-failure-hunter`, case-insensitive) instead of the full set. Use `--only` and `--pr` at most once per run. `--quick` is shorthand for `--only code-reviewer`. `--deep` runs the full seven-lens set and, for each candidate finding, requires a bounded history lookup such as `git log main..HEAD --oneline -S'<term>' -- <path>` to confirm the issue was introduced by the committed diff before reporting it. `--quick`, `--deep`, and `--only` are mutually exclusive; `--full` cannot be combined with `--quick` or `--only`.

`--pr <n>` fetches the pull request's title, body, and base ref with `gh pr view` and injects them as author-intent context (not ground truth). Titles/refs are single-lined and bodies control-stripped for prompt display (raw `gh` output never reaches the model). If `gh` is missing, unauthenticated, or the PR is not found, the command warns and continues with the local diff only. The PR base ref is cross-checked against local `main`, and a mismatch is flagged in the review scope.

`--nits` re-enables the `nitpick` feedback lane, which is dropped from reports by default (nitpicks on an agent-authored commit mostly cost the author a round). `--full` and `--nits` can be combined in either order.

Every validated comment — blocking `issue`/`todo` and non-blocking `issue`/`todo`/`suggestion`/`nitpick` — appears under a single `## Findings` section, with blocking comments first. A report with only non-blocking suggestions or nitpicks is still a non-zero Findings report for `--fix`, `--reviewer`, and `--loop`.

`--reviewer` appends a `## Comments for the author` section after the standard report: one compact per-issue comment (`#### path/file.ext:Lstart` header, what is wrong, a `Check:` verification step, and a `Fix:` line only when the fix is self-contained and near-certain). Applies to every entry under `Findings` (blocking and non-blocking `issue`, `todo`, `suggestion`, and `nitpick`); omitted when there are no findings. Combinable with `--quick`, `--deep`, `--full`, `--nits`, `--pr`, and `--only`; cannot be combined with `--fix`. Run bare `/code-review --reviewer` after a completed or non-truncation incomplete review with a published report to generate that section from the last report without re-running the reviewers (HEAD and local main must be unchanged, Findings non-empty, no existing Comments section); zero Findings or an existing Comments section reports nothing to do, while a missing report, moved HEAD/main, unusable count, truncation-incomplete coverage, non-git working tree, or unverifiable HEAD/main runs a full review with comments enabled.

`--fix` applies each validated fix from the last completed or incomplete review with a published report (every entry under `Findings` — blocking first, then non-blocking, plus the concrete fix directions, folding test additions into existing cohesive user/business-flow tests instead of appending standalone single-permutation micro-tests) to the working tree and verifies without `review_diff` (targeted checks such as `bun run typecheck` when available). When committing, it commits each Finding as it fixes it (finding subject as message, a shared hunk grouped under the blocking finding's subject, unrelated edits left unstaged), re-runs targeted checks after each per-Finding commit so every commit is green on its own, and reports each SHA and message. It runs alone after a completed or incomplete review and cannot be combined with review flags (`--quick`, `--deep`, `--full`, `--nits`, `--reviewer`, `--config`, `--only`, `--pr`), and stops with a no-findings message when the report lists none. A review counts as complete for `--fix` when the model closes the `report` checklist row or when its final message is the structured report, so a missed checklist update does not block `--fix`. `--fix` re-derives the findings count from that report text and ignores a mismatched checklist count. Reviews that ended `incomplete` with truncated `review_diff` coverage are refused; rerun `/code-review` with full coverage first. If `HEAD` or local `main` moved since the last review, `--fix` warns and proceeds against the current tree (telling the fixer to verify each finding before editing). Unstaged fixes run with `git commit` blocked for the fix turn, so the fixer cannot commit unexpectedly; per-fix-commit runs allow commits.

Fix answers are remembered per repo so repeat runs stop asking. By default, manual `/code-review --fix` opens an interactive multi-select checklist (all findings pre-checked: arrows to move, `Space` to toggle, `a` for all/none, `Enter` to apply, `Esc` to cancel) before asking how fixes should land (`Leave fixes unstaged` or `Commit each fix as you go`); `--loop` and `autoFix` always apply all findings without prompting. `/code-review --config` Update saves landing, auto-fix, and finding selection (`select` or `all`) to `.pi/code-review-settings.json` so you can opt into always applying all findings. Missing keys follow safe defaults: unstaged, no auto-fix, interactive selection. One-shot overrides do not change the saved file: `--all` skips the selection menu once (only with `--fix`), `--commit` / `--leave-unstaged` pick a landing once (only with `--fix`, mutually exclusive), and `--no-auto-fix` skips auto-fix once on a normal review run (ignored with `--fix`).

```text
/code-review --fix
/code-review --fix --all
/code-review --fix --commit
/code-review --fix --leave-unstaged
```

Loop until clean in-process with `/code-review --loop`: one process reviews, auto-fixes, and re-reviews until clean (max 3 rounds). It forces auto-fix on with per-fix-commit landing for the loop duration (one notice, never prompts, so headless runs behave the same), advancing HEAD each round so re-reviews run incrementally. It stops on zero findings, on incomplete/truncated coverage, when fixes do not advance HEAD, or when the 3-round budget is exhausted. Incompatible with `--fix`, `--config`, `--no-auto-fix`, and bare `--reviewer`; compatible with `--only`/`--quick`/`--deep`/`--nits`/`--pr` (`--full` applies to round 1 only, re-reviews stay incremental). Single-lens loops re-run the lens fresh each round.

Loop until clean from bash for cross-session work. Each run is independent (no `--session-id` needed): with auto-fix on, one `/code-review` reviews and commits fixes in the same session, and the next run sees the new `HEAD`. Start with a clean tree; `--commit` refuses on dirty trees.

```bash
export PI_REVIEW_FIX_AUTO="1" PI_REVIEW_FIX_LANDING="per-fix-commit"
for i in 1 2 3 4 5; do
  pi --print "/code-review" > /tmp/review.txt
  grep -q "No issues found" /tmp/review.txt && break
  grep -qi "incomplete\\|truncated" /tmp/review.txt && break
done
```

Stop on clean, on incomplete/truncated coverage, or after 5 rounds. (`--fix` alone still needs the same session as its review; the loop above avoids that by fixing inside each run.)

When auto-fix is on, a completed review with actionable findings applies fixes without a second `--fix` invocation. Enable it via `/code-review --config` Update, or `export PI_REVIEW_FIX_AUTO="1"`; pass `--no-auto-fix` once to skip it for a single run.

Re-runs on an unchanged committed diff are skipped: if a completed full review already covers the same `main`/`HEAD`/changed-file set, the command reports `No changes since last review at <headSha>; N findings stand.` instead of re-running; a completed single-lens review never satisfies the skip. When only `HEAD` has advanced past the last reviewed commit, the review runs incrementally and prioritizes the new-commits diff. Pass `--full` to force a whole-diff re-review.

### Reviewer model and thinking level

First run asks once and remembers. If no `PI_REVIEW_*` variable covers a tier and no saved setting exists, `/code-review` (including `--only`) prompts for that tier's model (from the same catalogue `/models` shows) and thinking level, saves both to `.pi/code-review-settings.json` (kept out of git via `.git/info/exclude`, same as the feedback log), and never asks again. The thinking choices are filtered by the chosen model: each model supports different levels, and non-reasoning models offer `off` only. Delete that file to get prompted again. Cancelling the prompt runs the review on the session model and thinking level instead and asks again next time. There is no per-run model override flag; `/code-review --config` prints the current model and fix configuration and offers Keep / Update / Reset-to-inherit (deleting the file so model keys follow the session and fix keys fall back to safe defaults) without starting a review. Update re-prompts unpinned tiers plus unpinned fix landing, auto-fix, and finding selection; pinned keys are skipped and the untouched section is preserved; Reset deletes the file so models follow the session again and fix answers fall back to safe defaults.

Every run prints one line saying what the reviewers use and where it came from, for example `Review models (.pi/code-review-settings.json): reviewer inherit / xhigh, light inherit / low.`

The seven lenses are split into two tiers, so you can spend a strong model on bug-finding and a cheap one on guidance:

| Tier | Lenses | Model variable | Thinking variable |
|---|---|---|---|
| Shared default | all seven | `PI_REVIEW_MODEL` | `PI_REVIEW_THINKING` |
| Reviewer | `code-reviewer`, `silent-failure-hunter`, `type-design-analyzer`, `scale-lean-reviewer` | `PI_REVIEW_MODEL_REVIEWER` | `PI_REVIEW_THINKING_REVIEWER` |
| Light | `code-simplifier`, `comment-analyzer`, `pr-test-analyzer` | `PI_REVIEW_MODEL_LIGHT` | `PI_REVIEW_THINKING_LIGHT` |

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

Models take a bare id or `provider/model`, and the value must resolve in `/model` for the reviewer process. Setup offers the catalogue as `provider/model` ids plus `inherit`. Thinking accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; an unrecognized value is ignored and falls through to the next level. A model with no reasoning support only offers `off`.

### Run a single review lens

```text
/code-review --only code-reviewer
/code-review --only silent-failure-hunter
/code-review --only type-design-analyzer
```

Available agents: `code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`, `scale-lean-reviewer`

### Record finding outcomes

```text
/code-review-feedback comment-analyzer fixed
/code-review-feedback 2 wrong
```

`/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>` appends one JSON line to `.pi/code-review-feedback.jsonl` (kept out of git via `.git/info/exclude`). After 5 lens entries (`finding-N` entries are stored but excluded from the per-lens summary), `/code-review` prepends a per-lens accuracy summary (for example `comment-analyzer: 1/6 accepted`, where `fixed` and `intentional` count as accepted) so the orchestrator can down-weight consistently dismissed lenses. Unknown lens values are ignored on read, and the summary is treated as data only.

The active review checklist is also available through the model-facing `review_todo` tool. The terminal checklist is persisted with the session, but an active review is intentionally not resumed after restart or session-tree navigation; it is marked incomplete and should be rerun.

## Requirements

- `git` available in the repo
- review scope is the committed current-branch diff relative to local `main`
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
