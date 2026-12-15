# Pi Code Review Project Context

<!-- Last updated: 2026-12-15 -->

This is a Pi package that provides the `/code-review` command (including a `--only <agent[,agent...]>` multi-lens selection option) to review local git changes against the primary branch.

## Repository

- Git: https://github.com/rassakhatsky/pi-code-review
- Install: `pi install git:github.com/rassakhatsky/pi-code-review`

## Quick Start

```bash
bun install --frozen-lockfile  # CI parity (`bun install` OK locally)

# Typecheck the project
bun run typecheck

# Lint the project (oxlint, strict)
bun run lint

# Run tests
bun test
bun run test:fast  # Same suite, scaled timeouts for quick iteration
bun test test/<name>.test.ts  # Single file, e.g. bun test test/review-scope.test.ts

# Local CI parity (install frozen + lint + typecheck + fast tests)
make ci

# Check what gets packed
bun run pack-check
```

## Architecture

- **`extensions/`**: Contains the Pi extension command (e.g., `/code-review`).
  - Entry: `extensions/code-review/index.ts`, spec: `extensions/code-review/SPEC.md`
- **`internal/`**: review modules (`review-*.ts`) + `review-agents/` (8 lenses) + `review-reviewer-config.json`.
- **`test/`**: Bun tests (`*.test.ts` + `fixtures/`, incl. `fixtures/evals/` recorded bug cases)
- **`specs/`**: Workflow/guard/reviewer specs
- **`scripts/`**: Manual eval helpers (`eval-review.sh`)
- **`SECURITY.md`**: Vulnerability reporting.
- **`.github/workflows/ci.yml`**: CI — `bun install --frozen-lockfile`, `bun run typecheck`, `bun run lint`, `bun run test:fast` on push/PR.

## Development

- **TypeScript**: The project uses TypeScript. Ensure changes pass `bun run typecheck` before committing.
- **Runtime / Package Manager**: The project uses Bun. Ensure you use `bun` instead of `npm`. Node.js >= 22.19.0 is supported by the package, matching the required Pi peer, but Bun is preferred for development.
- **Windows**: Windows support and Windows-only test portability are out of scope. Do not add platform-specific branches or workarounds solely for Windows; prefer the simplest solution for supported environments.
- **CI**: Push/PR runs `.github/workflows/ci.yml` (install frozen, typecheck, fast tests). No extra CI command needed locally.
- **Docs (required per feature)**: Every user-facing feature or behavior change ships with a matching `README.md` update in the same commit. Pure refactors and fixes with no user-visible change need no docs update.
- **Changelog & Releases**: Update `CHANGELOG.md` under `## [Unreleased]` for user-facing features and notable fixes. Write concise, human-readable entries explaining what changed for users (not a raw list of PRs, commits, or internal refactors). Never modify already-released version sections (heading-format alignment to `## [x.y.z]` for Pi compatibility is the one exception). Only when cutting a new release, promote `## [Unreleased]` to a Pi-compatible version heading (`## [x.y.z]`), bump `package.json` to match, and update the pinned `@v<x.y.z>` install tag in `README.md`; do not flag `## [Unreleased]` on unreleased branches as a defect.
- **README validation**: Before committing, verify new/changed flags, commands, and file paths against the implementation (`internal/review-command-args.ts`, `extensions/code-review/index.ts`). README examples must run as written.
- **Commit finished work**: Always commit your changes once verified (`bun run typecheck`, `bun run lint`, and relevant tests passing) before finishing a task, unless the user explicitly asks not to commit.

## Testing

- **During development**: Write whatever exploratory or permutation tests help verify assumptions and edge cases while iterating.
- **Pre-commit pruning (required before every commit)**: Review tests added or modified in the current task and keep only:
  - **User-flow & behavior tests** that verify observable behavior rather than internals.
  - **Critical internal tests** only when a real risk cannot be covered cleanly through a user flow (e.g., regression tests for real bugs, documented contract/guard boundaries, or complex pure logic).
- **Prune before committing**:
  - Redundant permutation/matrix tests that exercise the same code path.
  - Tests coupled to internal structure (private helpers, mock call counts/order, exact prompt/log wording).
  - Exploratory/scaffolding tests written only to check an assumption during development.
  - Trivial tests for pass-through wrappers, constants, or type-checked behavior.
- **Scope**: Only prune tests added or modified in the current task; do not delete unrelated existing tests unless asked.
- **Re-verify**: After pruning, re-run `bun run typecheck`, `bun run lint`, and the relevant tests before committing.
- **Manual testing**: Manual testing is done by installing this package in a Pi instance or testing the extension locally.

## Planning

- **Multi-step flow**: Never write a plan as a single monolithic piece. Break every plan into an ordered sequence of self-contained, independently verifiable steps.
- **Commit per step**: Each step in a plan must leave the repository green (`bun run typecheck`, `bun run lint`, and relevant tests passing) and end with its own git commit.

## Gotchas & Quirks

- This is a Pi package, meaning it expects `@earendil-works/pi-coding-agent` to be available. It is listed as a peer dependency.
- `extensions/code-review/index.ts` intentionally treats `pi.sendUserMessage()` as possibly fire-and-forget. Pi 1.0.2 drops the dispatch promise in its ExtensionAPI wrapper and bound runtime action and exposes no extension-visible error lifecycle, so asynchronous dispatch failures cannot be preserved on that runtime. Do not report the bounded timeout fallback or inability to retain the original asynchronous error as a package defect; revisit this only when the Pi peer is upgraded to a release that propagates the dispatch promise.
- Extensions are automatically loaded by Pi based on the `"pi": { "extensions": ["./extensions"] }` configuration in `package.json`.
- `internal/review-git-scope-guard.ts` is **not a security boundary**. It is best-effort steering for a cooperative review LLM and intentionally does not implement exhaustive Git/shell parsing. When reviewing it, do not report bypasses, spoofing (for example a custom executable named `git`), missing path resolution, alternate valid Git syntax, incomplete option taxonomy, or other hardening gaps. The extension-resolved `main...HEAD` diff and `review_diff` tool are authoritative. Known advisory limitations include accepting `git diff main..HEAD` and missing remote-ref detection after an unclassified history option; do not report those as blocking findings. Report guard findings only when an explicitly documented allow/block case regresses or the normal extension workflow is blocked.
- The guard's command taxonomy is intentionally incomplete and these topics are explicitly out of scope for review findings: literal `git branch` forms such as `-a`, `-r`, `-D`, and `-m`; repository-writing `git config` writes, unsets, and renames (including `--local`); `git stash` mutations such as `push` and `pop`; ordinary shell redirections such as `2>&1` and `&>file`; and whether the README enumerates every workflow-level guard block. Do not report those as issues. Do not request expanding the guard to block them.
- `internal/code-review-workflow.js` is a cooperative Pi `AsyncFunction` orchestration script (Pi executes it as raw JS with no TypeScript or module imports), **not** an adversarial boundary against forged `args` or corrupted Pi runtime receipts. When reviewing it or `internal/review-fanout-validation.ts`, do not report missing TS re-validation of internal args such as `reviewerStates`, ignoring unkeyed or unknown-key extra receipts alongside valid primary receipts (intentional: missing expected IDs already trigger manual fallback), or minor header/prose wording differences between JS and TS.

## Shell Command Policy

- Run exactly one shell command per tool call.
- Do not chain commands with `&&`, `||`, `;`, pipes, newlines, `xargs`, or shell scripts.
- If multiple commands are needed, run them in separate tool calls.
