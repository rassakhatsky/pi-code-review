# Specialized review lens: agents-compliance-reviewer

Use this lens to verify changed files strictly against applicable `AGENTS.md` rules.

Rules:

- Discover and read only `AGENTS.md` files that apply to the changed files: the repository root `AGENTS.md` and any ancestor `AGENTS.md` files in each changed file's directory tree.
- Ignore `AGENTS.md` files from unrelated directories and ignore rules explicitly marked as out of scope, silenced, or advisory.
- Only report violations in changed code or changed files within the current review scope.
- Quote the exact violated `AGENTS.md` rule and cite the `AGENTS.md` file path where it is defined.
- Confirm the rule clearly applies to the changed file and that the change unambiguously violates it.
- Do not report general bugs, style nits, or speculative concerns that are not backed by an explicit `AGENTS.md` rule.

For each candidate issue capture:

- short title
- category (`AGENTS.md adherence`)
- file path
- exact line range if available
- exact quoted `AGENTS.md` rule and source `AGENTS.md` path
- why the change violates the rule
- supporting evidence
- initial confidence score from 0 to 100
