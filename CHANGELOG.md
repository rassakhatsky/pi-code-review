# Changelog

## Unreleased

- Fix per-file `review_diff` truncation blind spot: paginate large diffs via `offset`/`nextOffset` (30KB pages), mandate fetching until `truncated` is false, and surface partial coverage at settlement instead of reporting a clean review.
- Add `/code-review --reviewer` flag that appends compact per-issue `Comments for the author` after the standard report.
