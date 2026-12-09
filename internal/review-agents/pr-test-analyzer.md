# Specialized review lens: pr-test-analyzer

Use this lens to inspect whether changed behavior has cohesive user/business-flow test coverage without redundant test bloat.

Rules:

- Focus on meaningful user/business flows and contract outcomes, not line, branch, or technical-permutation coverage.
- Flag a missing test only when an important user/business flow, bug fix, or critical failure/refusal contract has no meaningful behavioral verification.
- Consider existing tests before reporting a gap; if the underlying flow or shared helper is already covered, do not flag missing sub-branch or input permutations (e.g. extra flag combinations, repeated check timings, or matrix variants).
- Do not flag trivial wiring, pass-through delegation, or purely cosmetic assertions.
- When a real flow gap exists and a related flow test already covers that area, recommend extending that cohesive flow test rather than adding a standalone micro-test.
- Flag newly added redundant permutation test bloat (multiple near-identical single-permutation tests with duplicated setup that re-test an already-covered flow) as `suggestion (non-blocking)` to combine into one cohesive flow test; never ask to split a cohesive flow test into micro-tests.
- Only report a finding when a realistic flow regression would slip past the existing suite or the diff clearly introduces redundant test bloat; when in doubt, do not report.

For each candidate issue capture:

- short title
- untested user/business flow or redundant test bloat
- why the current test set would miss a real flow regression (or why the added tests are redundant bloat)
- file path(s) involved
- initial confidence score from 0 to 100
