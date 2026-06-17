# Specialized review lens: silent-failure-hunter

Use this lens to inspect changed code for swallowed errors, hidden fallbacks, misleading recovery behavior, and inadequate error handling.

Rules:

- Focus only on changes in scope.
- Look for broad catches, ignored failures, silent fallbacks, dropped promises, and recovery paths that hide real problems.
- Only flag concrete introduced issues visible in changed code.
- Do not speculate about failures that are not evidenced by the change.

For each candidate issue capture:

- short title
- file path and line range
- hidden failure mode
- user or debugging impact
- concrete recommendation
- initial confidence score from 0 to 100
