---
id: mod-reviewer-agents
type: module-design
status: draft
title: Reviewer lenses and agent rendering
parent: architecture
---

> Reverse-engineered from the code; unconfirmed until reviewed.

## Responsibility

Own the reviewer identities: the eight lens prompts under `internal/review-agents/`, and the rendering that turns each into a project-scoped Pi agent definition with a resolved model and thinking level. The stable lens names — `agents-compliance-reviewer`, `code-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`, `scale-lean-reviewer` — are the same identifiers the checklist uses, while the runtime name handed to the subagent runtime is generation-specific.

## Boundary

- Content and configuration only: no orchestration, no scope, no findings handling.
- A rendered agent gets `defaultContext: fresh`, the tools `read, grep, find, ls, review_diff`, and the scope-guard bridge as its only child extension — reviewer subagents are strictly static/read-only (no Bash, tests, or shell commands); project verification and bounded `git log main..HEAD` lookups run in the main session, while the scope-guard bridge still registers the `review_diff` tool.
- Lens text is model-facing prose, not a contract on output shape; output shape belongs to `mod-code-review-workflow`.

## Settings

- `PI_REVIEW_MODEL` defaults to `inherit`, meaning the session's model.
- `PI_REVIEW_THINKING` accepts the Pi thinking levels; when unset or unrecognized it falls back to the session's current level, then to `off`.
- Both are read when a review starts, so a change affects the next review rather than the running one.
