# Specialized review lens: code-reviewer

Use this lens to review changed code for:

- correctness and logic bugs
- imports, syntax, type, and runtime correctness
- obvious regressions
- concrete introduced security issues visible in changed code

Rules:

- Only report issues in changed code.
- Prefer the diff first; read extra file context only when needed to validate an issue.
- Only report problems that will definitely break, definitely produce wrong results, clearly introduce a regression, or introduce a concrete security issue.
- Do not duplicate `AGENTS.md` rule-compliance auditing (covered by `agents-compliance-reviewer`).
- Do not report style nits, broad code quality opinions, or speculative concerns.

For each candidate issue capture:

- short title
- category (`bug` or `security`)
- file path
- exact line range if available
- why it matters
- supporting evidence
- initial confidence score from 0 to 100
