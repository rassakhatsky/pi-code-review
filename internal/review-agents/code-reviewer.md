# Specialized review lens: code-reviewer

Use this lens to review changed code for:

- AGENTS.md adherence
- framework conventions
- imports, syntax, type, and runtime correctness
- obvious regressions
- concrete introduced security issues visible in changed code

Rules:

- Only report issues in changed code.
- Prefer the diff first; read extra file context only when needed to validate an issue.
- For AGENTS.md issues, quote the exact rule and confirm it applies to the file being reviewed.
- Only report problems that will definitely break, definitely produce wrong results, clearly introduce a regression, or clearly violate a project rule.
- Do not report style nits, broad code quality opinions, or speculative concerns.

For each candidate issue capture:

- short title
- category (`AGENTS.md adherence` or `bug`)
- file path
- exact line range if available
- why it matters
- supporting evidence
- initial confidence score from 0 to 100
