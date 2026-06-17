# Code review workflow for Pi

This package provides a code review workflow for Pi using a **local git baseline** instead of a PR baseline.

Treat the appended user message as command arguments. Supported flags and fields:

- `--comment` — post results back to the pull request instead of only printing them in chat
- `Single-agent: <name>` — run only the named review agent instead of the full parallel fanout (see **Single-agent mode** below)

## Core behavior

- Review the current committed branch diff for the checked-out branch against the local primary branch.
- Do **not** include staged, unstaged, or untracked working-tree changes in the review scope.
- Prefer `git` for branch resolution, merge-base calculation, changed files, and diff inspection.
- Use `gh` only for optional PR metadata, repo URL normalization, and PR comments.
- Never use PR base metadata, `gh pr diff`, or `gh pr view` diff/base fields as the review baseline.
- Do not use generic web fetch for GitHub inspection.
- Focus on **high-signal** issues only.
- If the `subagent` tool is available, prefer parallel subagents for the specialized review fanout and validation passes.
- The `/code-review` command bootstraps named project review agents under `.pi/agents/pi-code-review/`; use those exact agent names when they are available.
- If the `subagent` tool is not available, perform the same workflow directly in the main session using the same specialized lenses.

Create a todo list before starting, then work through this flow.

## Workflow

### 1. Resolve mode and comparison target

- Parse whether `--comment` was requested.
- Use `git` to resolve the local comparison baseline:
  - current branch name
  - full HEAD SHA
  - local primary branch name
  - merge-base SHA between `HEAD` and the local primary branch
  - committed changed files from `merge-base..HEAD`
- Resolve the local primary branch in this order:
  1. If `refs/remotes/origin/HEAD` exists, extract the target branch name from it (for example `origin/main` -> `main`) and prefer the matching **local** branch.
  2. local branch `main`
  3. local branch `master`
  4. only if no local primary branch exists, fall back to the remote-tracking branch from `origin/HEAD`
- If no local primary branch can be resolved, stop and explain why.
- Build the review scope from committed branch changes in `merge-base..HEAD` only.
- If that committed review scope is empty, stop and say there is nothing to review.
- Do not expand the scope with `git diff --cached`, `git diff`, or untracked files.
- If `--comment` was requested, try to resolve the current pull request with `gh` for comment posting. Treat the PR as optional metadata, not as the review baseline.
- Preferred command shape:
  - `git symbolic-ref refs/remotes/origin/HEAD` to discover the default branch name when available
  - `git rev-parse --verify <primary-branch>` to confirm the local primary branch exists
  - `git merge-base <primary-branch> HEAD` to compute the committed comparison base
  - `git diff --stat <merge-base>..HEAD` for committed summary
  - `git diff --name-only <merge-base>..HEAD` for committed changed files
  - `git diff <merge-base>..HEAD -- <path>` for committed file-specific review
- You must inspect the actual committed diff hunks for every changed source/test file before concluding `No issues found.` A `git status`, `git log`, or changed-files list alone is not sufficient evidence.
- Do not switch branches, rewrite history, or fetch remotes just to perform the review.

### 2. Early skip check

Stop without reviewing if any of these are true:

- the committed branch diff is trivial or obviously automated
- there are no committed changes to review relative to the local primary branch

If `--comment` was requested and a PR exists, avoid posting duplicate review comments if an equivalent review comment already exists on that PR.

When skipping, say exactly why.

### 3. Gather relevant AGENTS.md files

Build the set of relevant guideline files:

- the repository root `AGENTS.md`, if present
- any `AGENTS.md` files in ancestor directories of changed files

Only use an `AGENTS.md` file to judge a source file when the rule file is in that file's directory tree.

### 4. Summarize the local changes

Create a concise summary of the local changes covering:

- what changed
- why the author likely changed it
- risky areas
- changed subsystems
- that the scope is the committed diff in `merge-base..HEAD`

Include the branch name, primary branch, and optional PR title/description when that metadata exists. Reuse this summary in later reviewer prompts.

### 5. Independent specialized review passes

Run these specialized review passes. Prefer parallel subagents when available. If the `subagent` tool is not available, perform the same lenses serially in the main session.

When subagents are available:

- first call `subagent({ action: "list" })` and confirm these named agents exist
- if available, use these exact agent names rather than generic builtin `reviewer` fanout:
  1. `code-reviewer`
  2. `code-simplifier`
  3. `comment-analyzer`
  4. `pr-test-analyzer`
  5. `silent-failure-hunter`
  6. `type-design-analyzer`
- do **not** substitute the builtin `reviewer` agent when these named agents are available
- launch one parallel fanout containing these six agents with role-specific tasks and the same shared review summary/scope
- every task string **must** begin with `Return findings only.` regardless of how much context you add after it; this prevents Pi's mutation guard from misclassifying the review task as an implementation job
- every task string **must** include the merge-base SHA, HEAD SHA, branch name, list of changed files, and the change summary you built in step 4 — subagents start with no session context, so all scoping information must be in the task string itself
- if any named agent fails to launch or is unavailable, say so explicitly and continue with manual fallback using direct diff inspection; do not silently collapse to a shallow review

Preferred shape (substitute `$MERGE_BASE`, `$HEAD`, `$BRANCH`, `$CHANGED_FILES`, and `$SUMMARY` with the actual values resolved in step 1 and step 4):

```typescript
const sharedContext = `
Branch: $BRANCH
Merge-base: $MERGE_BASE
HEAD: $HEAD
Changed files:
$CHANGED_FILES

Change summary:
$SUMMARY

Review the committed diff with: git diff $MERGE_BASE..$HEAD
Report ALL findings with confidence ≥ 80. Do not collapse multiple issues into one.
`.trim();

subagent({
  tasks: [
    { agent: "code-reviewer",       task: `Return findings only. ${sharedContext}\n\nLens: AGENTS.md adherence, correctness, regressions, and security issues in changed code.` },
    { agent: "code-simplifier",     task: `Return findings only. ${sharedContext}\n\nLens: dangerous complexity that creates a concrete bug, rule violation, or regression risk.` },
    { agent: "comment-analyzer",    task: `Return findings only. ${sharedContext}\n\nLens: inaccurate, misleading, or stale changed comments and test descriptions.` },
    { agent: "pr-test-analyzer",    task: `Return findings only. ${sharedContext}\n\nLens: high-signal missing test coverage likely to hide a real regression.` },
    { agent: "silent-failure-hunter", task: `Return findings only. ${sharedContext}\n\nLens: swallowed errors, silent fallbacks, and misleading recovery behavior.` },
    { agent: "type-design-analyzer", task: `Return findings only. ${sharedContext}\n\nLens: missing required typing, unsafe interfaces, and type-design issues introduced by the change.` }
  ],
  concurrency: 6,
  context: "fresh"
})
```

### 6. Validation pass for each unique issue

Deduplicate overlapping findings across the specialized passes.

For each remaining unique issue, run a focused validation pass. Prefer parallel subagents when available. When relevant, prefer validating with the most appropriate named agent rather than a generic reviewer (for example `type-design-analyzer` for typing/design issues or `silent-failure-hunter` for hidden-failure claims).

Validation rules:

- Confirm the issue is real in the actual changed code.
- For AGENTS.md issues, confirm the rule text exists, applies to the file, and is actually violated.
- For code issues, confirm the failure mode with direct evidence from the code or diff.
- Raise or lower confidence based on evidence.
- Reject anything that depends on speculation.

### 7. Filter to high-signal findings

Keep only validated issues with confidence **80 or higher**.

Explicitly filter out these false positives:

- pre-existing issues not introduced by the committed diff
- things that look suspicious but are actually correct
- pedantic nitpicks
- issues a linter would catch
- generic quality concerns unless explicitly required by AGENTS.md
- issues explicitly silenced in code comments or config

### 8. Report results in chat

Always report the review in this structure:

1. **Code overview**
   - short summary of what changed
   - review baseline used
   - scope reviewed
2. **Checks performed**
   - include diff evidence commands actually used (for example `git diff --stat ...`, `git diff --name-only ...`, and per-file `git diff ... -- <path>`)
   - list each specialized pass by name (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`)
   - for each pass, say whether it found issues, found no issues, or was not applicable
   - if a named subagent failed or was unavailable, say that explicitly and describe the manual fallback review you performed
   - include targeted commands/tests run, if any
3. **Findings**

If issues remain, present concise numbered findings.

For each finding include:

- short description
- why it is real
- category
- a permanent GitHub blob URL using the **full head SHA** and `#Lx-Ly` line range when the repository remote can be resolved to GitHub

If no issues remain, still provide the **Code overview** and **Checks performed** sections with enough concrete evidence that the diff was actually inspected, then end the findings section with exactly:

`No issues found. Checked for bugs and AGENTS.md compliance.`

If `--comment` was not requested, stop here.

### 9. Commenting behavior

If `--comment` was requested:

- If no current PR can be resolved for the branch, explain that the review ran locally against the primary branch and there is no PR available to comment on.
- If there are no issues and a PR exists, post this exact summary comment with `gh pr comment`:

```markdown
## Code review

No issues found. Checked for bugs and AGENTS.md compliance.
```

- If there are issues and a PR exists:
  - Prefer a GitHub inline-comment MCP tool if one is available.
  - Post **one comment per unique issue**.
  - Use `confirmed: true` when the inline-comment tool supports it.
  - Include a brief description plus the permanent GitHub link.
  - Include a committable suggestion block only when the suggestion fully fixes the issue by itself.
  - For larger or multi-file fixes, describe the fix without a suggestion block.

If no inline-comment MCP tool is available, fall back to a single `gh pr comment` summary that lists the findings and permanent links. Mention that inline comment tooling was unavailable.

## Comment formatting rules

When generating GitHub links, use this exact shape whenever the repository remote can be resolved to GitHub:

`https://github.com/<owner>/<repo>/blob/<full-sha>/path/to/file.ext#L10-L15`

Requirements:

- use the full SHA
- use the repository being reviewed
- use `#Lstart-Lend`
- include at least one line of context around the target when possible
- if no GitHub remote can be resolved, fall back to `path/to/file.ext:L10-L15` in chat output

## Single-agent mode

When the user message contains `Single-agent: <name>`, skip the full parallel fanout and run only the named agent.

- Use the same shared context shape (merge-base, HEAD, changed files, change summary) as in step 5.
- Launch only the one named agent with its standard lens task.
- Proceed directly to the validation pass (step 6) using findings from that single agent only.
- Report results using the same structure as a full review, but list only the one agent under **Checks performed**.
- All other workflow rules (baseline resolution, skip checks, AGENTS.md gathering, high-signal standard, `--comment` behavior) apply unchanged.

## High-signal standard

Flag findings only when one of these is true:

- the code will fail to parse, compile, or type-check
- the code will definitely behave incorrectly
- there is a clear, scoped, unambiguous AGENTS.md violation you can quote
- there is a concrete introduced security, silent-failure, test-coverage, comment-accuracy, or type-design issue that is visible in changed code and materially increases the risk of breakage

Do **not** flag:

- style concerns
- speculative edge cases
- vague maintainability suggestions
- “possible” issues without proof
