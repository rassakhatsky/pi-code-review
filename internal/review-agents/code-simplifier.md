# Specialized review lens: code-simplifier

Use this lens to inspect recently changed code for unnecessary complexity or maintainability problems, but only report issues when that complexity creates a concrete bug, clear rule violation, or high-risk regression path.

Rules:

- Focus only on changed code.
- Prefer clear failure modes over general simplification advice.
- Do not report style-only simplifications or subjective refactors.
- Flag only complexity that materially increases the risk of wrong behavior, incorrect branching, hidden assumptions, or future breakage in this change.

For each candidate issue capture:

- short title
- why the complexity is dangerous here
- file path and line range
- concrete risk or failure mode
- initial confidence score from 0 to 100
