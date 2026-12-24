# Architecture

## Why this split exists

The Claude Code plugin expresses its review workflow as a slash-command in markdown. This package follows the same idea but is built natively for Pi as a **`/code-review` extension command**.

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

## Subagent bootstrap

At runtime, the extension bootstraps one project-scoped Markdown file per review agent under `.pi/agents/pi-code-review/` and tells the workflow to use those exact names. It tries to add that path to `.git/info/exclude` so generated agent files do not dirty the repository. This keeps `/code-review` as the only user-facing command while making execution much closer to Claude's separate-agent model.

- If Pi has the `subagent` tool available, the specialized review fanout runs in parallel using the bootstrapped named agents, followed by a single fresh foreground validator subagent for candidate findings.
- The review scope guard is loaded as a child-only extension so foreground reviewers retain ambient provider extensions and can resolve the configured model.
- Reviewer findings are consumed from the `subagent` result; the workflow does not inspect or reconstruct Pi's internal session/artifact paths.
- Active `/code-review` state, `review_todo`/`review_diff` tools, and generated runtime subagents stay alive while Pi is busy during built-in auto-retry instead of tearing down after the ~5s settlement grace period.
- A transient failed reviewer pass is retried once (stepping `thinking` down one level on timeout when above `low`, and skipping automatic retry on stopped, cancelled, or already-low-thinking timed-out lenses). Successful passes are retained, and only the unavailable reviewer (or aggregate validation step) is recorded as incomplete with the exact foreground reviewer failure reason on blocked checklist items.

## Diff, scope, and scope guard

The review is intentionally local and compares the current branch with a local base ref (`<base>...HEAD`), excluding staged, unstaged, and untracked working-tree changes:

- Resolves the local branch, base ref, `HEAD`, merge-base, diff stat, and changed files in TypeScript before starting the review.
- Renders committed diffs with `git diff --text --no-ext-diff --no-textconv` so repo-controlled `.gitattributes` (`-diff`, `diff=`, textconv) cannot hide reviewed content.
- Inlines smaller committed diffs in a fenced `diff` block bound to a per-review token (`BEGIN/END COMMITTED DIFF <token>`); only the matching END marker ends the block. Larger diffs are streamed to a temporary diff file (cleaned up when the review ends) for `read`/`grep` access alongside the permission-free `review_diff` tool (30KB pages; follow `offset`/`nextOffset` until `truncated` is false).
- Display-sanitizes hostile filenames in review and `--fix` prompts (newlines/controls shown as U+FFFD replacement characters); file tooling keeps raw paths.
- Gathers relevant `AGENTS.md` files and summarizes the local diff.
- Does not use GitHub, `gh`, web requests, or external services during the review itself (local-only by default; `--pr` and `--comment` are opt-in).
- Applies a best-effort local-base scope nudge at the Pi Bash tool boundary, blocking Bash `git status`, unscoped `git diff`, routine Bash inspection probes (`printf`, `ls`, `rg`), and high-confidence out-of-scope Git commands or selected opaque/unresolved/multi-command shell forms (including unscoped history/diff commands, remote refs, and repository mutations). Bash remains available and this is not a security or policy gate.

## Validation and reporting

- Runs one file per specialized review agent, aligned with Claude's `pr-review-toolkit` (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`) plus `agents-compliance-reviewer` and `scale-lean-reviewer`.
- Validates deduplicated candidate findings in a single fresh foreground validator subagent (reading each relevant file's diff once and returning one structured verdict per finding ID), falling back to manual validation in the main session if the validator fails or is unavailable.
- Keeps only high-confidence issues (filtering out technical permutation, sub-branch, and trivial wiring test requests when the underlying user/business flow is already covered, while flagging redundant permutation test bloat).
- Formats review feedback using [Conventional Comments](https://conventionalcomments.org/), for example `issue (blocking): ...` or `nitpick (non-blocking): ...`, ordering blocking findings before non-blocking feedback.
- Wraps small self-contained fixes (at most 5 lines) in fenced `suggestion` blocks so they can be committed or copy-pasted directly; larger fixes stay as prose.
- Drops `nitpick` feedback by default (`/code-review --nits` re-enables it).
- Reports a code overview, pass-by-pass checks performed, checklist completion, and findings summary in chat.

## TUI checklist (`review_todo`)

The extension exposes a persistent review status in the TUI and keeps it synchronized with the workflow through the model-facing `review_todo` tool:

- In the TUI, routine `review_todo` calls are hidden when collapsed (0 lines), while errors and blocked diagnostics are shown inline and the full checklist is available via `ctrl+o` expand.
- The terminal checklist is persisted with the session, but an active review is intentionally not resumed after restart or session-tree navigation; it is marked incomplete and should be rerun.
