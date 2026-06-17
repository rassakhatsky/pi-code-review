# Specialized review lens: type-design-analyzer

Use this lens to inspect newly introduced or materially changed types, component signatures, public interfaces, and data-shape contracts.

Rules:

- Focus on changed code only.
- Flag missing typing required by project rules, broken invariants, unsafe API design, or interfaces that make invalid states too easy to express.
- For JavaScript or template-heavy changes, also consider missing type signatures or missing component argument typing when project rules require it.
- Do not report generic architecture opinions.

For each candidate issue capture:

- short title
- file path and line range
- the type/interface/design problem
- why it increases the risk of invalid or broken behavior
- initial confidence score from 0 to 100
