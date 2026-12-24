# pi-code-review

A Pi package that reviews the committed diff of your current branch against a local base branch (auto-detected `main`, `master`, or `origin/HEAD`, overridable with `--base <ref>`), fanning out to eight specialized review agents in parallel — all through a single `/code-review` command.

Inspired by the excellent [Claude Code](https://claude.ai/code) `code-review` plugin — a huge fan of that workflow and wanted it in Pi.

## Install

### Git (recommended)

Install a pinned release tag:

```bash
pi install git:github.com/rassakhatsky/pi-code-review@v0.3.1
```

See [releases](https://github.com/rassakhatsky/pi-code-review/tags) for available tags. Pinned git tags stay on that version across `pi update --extensions`; to upgrade, run `pi install` with the newer tag.

### Local repo checkout

From this repository root:

```bash
pi install .
```

After installing, either restart Pi or run `/reload`.

## Quick Start

```text
/code-review                      # full review (auto-skips inapplicable lenses)
/code-review --quick              # code-reviewer lens only
/code-review --only <lens,...>    # run specific lens(es)
/code-review --deep               # full review + per-finding history lookups
/code-review --full               # force whole-diff re-review with all 8 lenses
/code-review --nits               # include nitpick (non-blocking) feedback
/code-review --base <ref>         # compare against a local branch, tag, SHA, or HEAD~N
/code-review --pr <n>             # enrich with PR title/body via gh
/code-review --pr <n> --comment   # post validated findings as inline PR comments
/code-review --reviewer           # append compact per-issue comments for the author
/code-review --fix                # apply validated findings from the last report
/code-review --loop               # review, auto-fix, and re-review until clean
/code-review --config             # inspect or update saved model and fix settings
/code-review --help               # print all options, lenses, and scope rules
```

Record finding outcomes for per-lens accuracy tuning:

```text
/code-review-feedback <lens|finding-number> <fixed|wrong|intentional|wontfix>
```

`/code-review` tab-completes its flags and `--only` lens names (including after a trailing comma); `/code-review-feedback` tab-completes lens names and feedback outcomes.

## Documentation

- [Usage](docs/usage.md) — CLI flags, `--base`, lens selection & auto-skip, `--pr`/`--comment`, `--reviewer`, incremental re-reviews, and `/code-review-feedback`.
- [Fixing & Looping](docs/fixing.md) — `--fix` landing modes and safety checks, interactive selection, `--loop` (in-process and cross-session), and auto-fix.
- [Configuration](docs/configuration.md) — Model & thinking tiers, suggested provider pairings, `.pi/code-review-settings.json`, `--config`, `PI_REVIEW_*` env vars, and precedence.
- [Architecture](docs/architecture.md) — Internal layout, subagent bootstrap, diff/scope handling & scope guard, validation, Conventional Comments, and TUI checklist (`review_todo`).

## Requirements

- `git` available in the repo
- A local base branch (`main`, `master`, or the local branch matching `origin/HEAD`) or an explicit local `--base <ref>`
- Optional: `pi-subagents` for parallel reviewer fanout

## Development

```bash
bun install
bun run test          # full timing-sensitive suite (~70s)
bun run test:fast     # same suite with scaled settlement timeouts
bun run typecheck
bun run lint
bun run pack-check
```

Manual review-quality evals (not CI — each case costs tokens): `test/fixtures/evals/` holds 3 recorded bug cases with the expected lens and finding; run `scripts/eval-review.sh <case-id>` for steps, then re-run `/code-review --only <lens>` in Pi after prompt edits.

## Security

See [SECURITY.md](SECURITY.md) for how to report vulnerabilities. Do not paste secrets or tokens into public issues.
