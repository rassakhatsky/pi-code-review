# Changelog

## Unreleased

- Fix per-file `review_diff` truncation blind spot: paginate large diffs via `offset`/`nextOffset` (30KB pages), mandate fetching until `truncated` is false, and surface partial coverage at settlement instead of reporting a clean review.
- Add `/code-review --reviewer` flag that appends compact per-issue `Comments for the author` after the standard report.
- Fix `/code-review --fix` refusing terminal incomplete reviews: apply validated fixes from the published report instead of requiring a `complete` checklist outcome.
- Fix `/code-review --fix` refusing truncation-incomplete reviews: when the last review ended `incomplete` with truncated `review_diff` coverage, refuse and ask to rerun `/code-review` with full coverage instead of mutating the tree from a partial report.
