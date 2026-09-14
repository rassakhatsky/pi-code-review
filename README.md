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

Internally, the package keeps separate markdown source files for the workflow and specialized review roles:

- `internal/code-review-workflow.md` — orchestration and reporting rules
- `internal/review-agents/code-reviewer.md`
- `internal/review-agents/code-simplifier.md`
- `internal/review-agents/comment-analyzer.md`
- `internal/review-agents/pr-test-analyzer.md`
- `internal/review-agents/silent-failure-hunter.md`
- `internal/review-agents/type-design-analyzer.md`

At runtime, the extension bootstraps real project-scoped subagents under `.pi/agents/pi-code-review/` and tells the workflow to use those exact names. This keeps `/code-review` as the only user-facing command while making execution much closer to Claude's separate-agent model.

## Behavior

The review is intentionally local and compares the current branch with local `main`:

- use `main...HEAD` as the committed review scope
- require a local `main` branch
- do not include staged, unstaged, or untracked working-tree changes
- gather relevant `AGENTS.md` files
- summarize the local diff
- run one file per specialized review agent, aligned with Claude's `pr-review-toolkit` (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`)
- validate findings and keep only high-confidence issues
- format review feedback using [Conventional Comments](https://conventionalcomments.org/), for example `issue (blocking): ...` or `nitpick (non-blocking): ...`
- separate blocking findings from optional non-blocking feedback so review intent is immediately clear
- report a code overview, pass-by-pass checks performed, and findings summary in chat
- do not use GitHub, `gh`, web requests, PR metadata, or external services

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
```

### Run a single review agent

```text
/code-review-one code-reviewer
/code-review-one silent-failure-hunter
/code-review-one type-design-analyzer
```

Available agents: `code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`

## Requirements

- `git` available in the repo
- review scope is the committed current-branch diff relative to local `main`
- optional: `pi-subagents` for parallel reviewer fanout

## Exposed commands

- `/code-review`
- `/code-review-one`

## Development

```bash
cd pi-code-review
bun install
bun run typecheck
bun run pack-check
```
