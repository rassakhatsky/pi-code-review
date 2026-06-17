# Specialized review lens: comment-analyzer

Use this lens to inspect changed comments, docstrings, templates, test descriptions, and inline guidance for factual accuracy and comment rot.

Rules:

- Ignore files with no changed comments or user-facing explanatory text.
- Only report comments introduced or changed in the current review scope.
- Flag comments that are inaccurate, misleading, stale on arrival, or contradict the code.
- Do not report purely stylistic wording preferences.

For each candidate issue capture:

- short title
- file path and line range
- the inaccurate or misleading claim
- why it is wrong based on the changed code
- initial confidence score from 0 to 100
