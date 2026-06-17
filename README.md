# pi-code-review

A Pi package that brings structured, multi-agent code review to your local git workflow.

Inspired by the excellent [Claude Code](https://claude.ai/code) `code-review` plugin — a huge fan of that workflow and wanted it in Pi.

## Included

### Extension commands

- `/code-review` — run the full review workflow (all 6 agents in parallel) against the committed branch diff relative to the local primary branch
- `/code-review-one <agent>` — run a single named review agent against the same baseline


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

The port preserves the original plugin's main review flow, but uses a local git baseline:

- compare the committed branch diff against the local primary branch
- use `merge-base(primary-branch, HEAD)..HEAD` as the review scope
- do not include staged, unstaged, or untracked working-tree changes
- gather relevant `CLAUDE.md` files
- summarize the local diff
- run specialized review passes aligned with Claude's `pr-review-toolkit` (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`)
- validate findings and keep only high-confidence issues
- report a code overview, pass-by-pass checks performed, and findings summary in chat
- optionally post review comments back to GitHub with `--comment` when the branch has an associated PR

## Tooling notes

- Uses `git` for local branch and committed diff inspection.
- Uses `gh` CLI only for optional GitHub metadata and PR comments.
- Does not use PR base metadata as the review baseline.
- If Pi has the `subagent` tool available, the specialized review fanout can run in parallel using the bootstrapped named agents.
- The extension bootstraps project-scoped review agents under `.pi/agents/pi-code-review/` and tries to add that path to `.git/info/exclude` so generated agent files do not dirty the repository.
- If Pi has a GitHub inline-comment MCP tool available, `--comment` can post inline findings.
- If inline-comment tooling is unavailable, the workflow falls back to a summary PR comment.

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
/code-review --comment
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

### Post comments back to the PR

```text
/code-review --comment
```

## Requirements

- `git` available in the repo
- review scope is the committed branch diff relative to the local primary branch
- optional: `gh` installed and authenticated for GitHub links and PR comments
- optional: current branch associated with a GitHub pull request when using `--comment`
- optional: a GitHub inline-comment MCP tool for inline PR comments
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
