# Specialized review lens: pr-test-analyzer

Use this lens to inspect whether changed behavior has adequate test coverage.

Rules:

- Focus on behavioral coverage, not line coverage.
- Flag only missing tests that are high-signal and likely to hide real breakage.
- Prefer critical branches, negative cases, regressions, and changed business logic.
- Consider existing tests before reporting a gap.
- Do not demand exhaustive or purely cosmetic test additions.

For each candidate issue capture:

- short title
- missing scenario or branch
- why the current test set would miss a real regression
- file path(s) involved
- initial confidence score from 0 to 100
