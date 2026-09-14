# Local code review workflow for Pi

Review the checked-out branch against the local `main` branch. Everything is local: use only the repository, local Git history, and available local Pi tools. Do not use GitHub, `gh`, pull-request metadata, web requests, or external issue trackers.

The appended user message may contain `Single-agent: <name>`. In that mode, run only the named reviewer. Otherwise, run the full reviewer set. The `/code-review` command bootstraps one local file per named review agent under `.pi/agents/pi-code-review/`; use those exact agent names when available.

## Core behavior

- Review only the committed branch diff from `main...HEAD`.
- Do not include staged, unstaged, or untracked working-tree changes.
- Require the local `main` branch; do not discover or substitute another baseline.
- Do not switch branches, rewrite history, fetch, or modify the repository.
- Focus on high-signal issues. Include non-blocking feedback only when it is concrete, local, and useful enough to justify the author's attention.
- Format all end-user feedback using [Conventional Comments](https://conventionalcomments.org/): `<label> (decoration): <subject>`, followed by the location and a short discussion.
- If subagents are unavailable, perform the same specialized lenses directly in the main session.

Create a todo list before starting, then work through this flow.

## Workflow

### 1. Resolve the local comparison

Use `git` to record:

- current branch name
- full `HEAD` SHA
- local `main` SHA
- merge-base SHA between `main` and `HEAD`
- committed changed files from `main...HEAD`

Preferred commands:

```bash
git branch --show-current
git rev-parse --verify main^{commit}
git rev-parse HEAD
git merge-base main HEAD
git diff --stat main...HEAD
git diff --name-only main...HEAD
git diff main...HEAD -- <path>
```

If the local `main` branch does not exist, stop and explain that it is required. If the current branch is `main` or the committed diff is empty, stop and say there is nothing to review. Inspect the actual diff hunks for every changed source and test file before concluding `No issues found.` A status, log, or changed-file list alone is not sufficient evidence.

Do not expand the scope with `git diff`, `git diff --cached`, or untracked files. Do not switch branches, rewrite history, fetch, or modify the repository.

### 2. Early skip check

Stop without reviewing when:

- the current branch is `main`
- there are no committed changes in `main...HEAD`
- the committed diff is trivial or obviously automated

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
- that the scope is the committed `main...HEAD` diff

Include the current branch, local `main`, merge-base, and `HEAD` SHA. Reuse this summary in later reviewer prompts.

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
For each candidate, recommend a Conventional Comments label and whether it is blocking or non-blocking. Use issue for a defect, suggestion for an improvement, nitpick for a trivial preference, todo for a small required change, and note for context that needs no action. Nitpicks and notes are always non-blocking. Never soften a real defect into a nitpick.
You may also return at most one unusually useful, concrete non-blocking suggestion or nitpick about changed code; omit routine style preferences.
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
- Confirm or correct the proposed Conventional Comments label and decoration based on impact, not tone.

### 7. Filter and classify feedback

Keep only validated issues with confidence **80 or higher**. Optional non-blocking feedback must also be accurate, introduced by the committed diff, concrete, and actionable. Limit optional feedback to three comments so it cannot bury real issues.

Use this focused Conventional Comments vocabulary:

- `issue (blocking)`: a validated correctness, security, regression, or applicable-rule problem that should be resolved before acceptance.
- `issue (non-blocking)`: a validated problem that is safe to defer. State why deferral is safe.
- `suggestion (non-blocking)`: a concrete improvement with a clear benefit, but no current defect.
- `nitpick (non-blocking)`: a trivial preference-based request. Never use `blocking` with `nitpick`.
- `todo (blocking)`: a small, necessary change required before acceptance.
- `note (non-blocking)`: useful context that requires no action.

Use one label and one decoration per comment. Do not use a softer label to make a blocking issue sound friendlier. The subject should state the actionable point, while the discussion explains evidence, impact, and next steps.

Explicitly filter out these false positives:

- pre-existing issues not introduced by the committed diff
- things that look suspicious but are actually correct
- routine or low-value style nitpicks
- issues a linter would catch
- generic quality concerns unless explicitly required by AGENTS.md
- issues explicitly silenced in code comments or config

### 8. Report results in chat

Always report the review in this structure:

1. **Code overview**
   - short summary of what changed
   - `main...HEAD` review baseline
   - scope reviewed
2. **Checks performed**
   - Git diff evidence commands actually used, including `git diff --stat main...HEAD`, `git diff --name-only main...HEAD`, and per-file `git diff main...HEAD -- <path>`
   - each specialized pass by name (`code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`)
   - whether each pass found issues, found no issues, or was not applicable
   - any unavailable or failed reviewer and the manual fallback used
   - targeted commands or tests run, if any
3. **Findings**
4. **Optional feedback** — include only when validated non-blocking comments remain

Put blocking comments before non-blocking comments. Present each comment in this shape:

```text
1. issue (blocking): Rejecting an empty value breaks valid configuration
   `path/to/file.ext:Lstart-Lend` · bug · confidence 96

   The changed branch treats an empty-but-valid value as missing, so ...
   Suggested fix: ...
```

The first line must be exactly `<label> (<blocking|non-blocking>): <subject>`. Keep the subject concise and actionable. Put the local location, category, and confidence on the next line. Use the discussion for the concrete evidence, impact or reproduction, and fix direction. Do not repeat the label in the discussion.

Place all `issue` and `todo` comments under **Findings**, with blocking comments first. Place `suggestion (non-blocking)`, `nitpick (non-blocking)`, and `note (non-blocking)` comments under **Optional feedback**. If there are no optional comments, omit that section.

If no `issue` or `todo` comments remain, still provide the **Code overview** and **Checks performed** sections with enough concrete evidence that the diff was inspected, then put exactly this sentence in **Findings**:

`No issues found. Checked for bugs and AGENTS.md compliance.`

Suggestions, nitpicks, or notes may follow in **Optional feedback**; they do not invalidate the no-issues result.

## Single-agent mode

When the user message contains `Single-agent: <name>`, skip the full parallel fanout and run only the named agent.

- Use the same shared context shape (merge-base, HEAD, changed files, change summary) as in step 5.
- Launch only the one named agent with its standard lens task.
- Proceed directly to the validation pass (step 6) using findings from that single agent only.
- Report results using the same structure as a full review, but list only the one agent under **Checks performed**.
- All other workflow rules (local baseline resolution, skip checks, AGENTS.md gathering, and high-signal standard) apply unchanged.

## High-signal standard

Flag findings only when one of these is true:

- the code will fail to parse, compile, or type-check
- the code will definitely behave incorrectly
- there is a clear, scoped, unambiguous AGENTS.md violation you can quote
- there is a concrete introduced security, silent-failure, test-coverage, comment-accuracy, or type-design issue that is visible in changed code and materially increases the risk of breakage

Do **not** flag as issues:

- style concerns
- speculative edge cases
- vague maintainability suggestions
- “possible” issues without proof

A style preference may appear only as `nitpick (non-blocking)` when it is unusually useful, precise, local to changed code, and not something automated tooling already enforces. Never manufacture a nitpick to fill the optional section.
