# Fix review_diff cache recency and accounting

## Overview

Make the `review_diff` cache LRU on raw-diff hits and fix its size accounting to count code points consistently. No behavior change, no new flags, no docs change. Cuts redundant `git diff` spawns during large 7-lens reviews and keeps memory caps honest.

## Context

`internal/review-git-scope-guard.ts` serves per-file committed diffs to the seven review lenses. It has two caches:

- raw cache (`reviewDiffRawCache`): full per-file `git diff` output, keyed without offset, so all pages of one file reuse one spawn
- page cache (`reviewDiffCache`): paginated 30KB slices, keyed with offset

Two defects found in audit:

1. Page-cache hits refresh insertion order (LRU), but raw-cache hits do not (`get` without delete/set, guard line ~1152). The raw cache is therefore FIFO. Under eviction pressure mid-fanout the shared raw diff for a hot file gets evicted and every remaining lens re-runs `git diff` for that file.
2. Size accounting mixes units. `reviewDiffRawChars += fetched.length` counts UTF-16 code units, while the cap `REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS` (5M) and page-side math intend code points. Emoji-heavy diffs mis-account and evict early or late. The comment on the cap says chars; the code counts units.

## Development Approach

Two small fixes, mirroring existing patterns:

1. Raw-cache hit: `delete(rawKey)` + `set(rawKey, entry)` before returning, exactly like the page-cache hit path. Makes both caches LRU.
2. Accounting: store per-entry code-point count once (`Array.from(...).length` — the raw entry already materializes the chars array) and add/subtract that stored value instead of `text.length`.

Alternative considered: drop the raw cache and rely on the page cache. Rejected — an evicted page forces a fresh `git diff` per page instead of per file, strictly worse for spawn count.

## Testing Strategy

Regular: implement, then focused tests in `test/review-git-scope-guard.test.ts` (existing cache tests live there):

- hit on raw cache refreshes recency: hot entry survives eviction pressure it would otherwise lose
- accounting uses code points: content with multi-byte/astral chars, assert `reviewDiffCacheStats()` totals match code-point lengths and eviction restores the bookkeeping to zero
- existing cache/coverage tests keep passing untouched

## Progress Tracking

Commit per task on `main` per repo convention. Each task's tests must pass before starting the next. No manual checkboxes outside Task sections.

## Implementation Steps

- raw hit refresh: `internal/review-git-scope-guard.ts`, execute path (~line 1152)
- accounting: same file, `reviewDiffRawCache` insert/evict (~1158-1164) and `reviewDiffCache` insert/evict (~1190-1198)
- tests: `test/review-git-scope-guard.test.ts`

### Task 1: Raw-cache hit refreshes recency (LRU)

- [x] In the raw-cache hit path, `reviewDiffRawCache.delete(rawKey)` then `set(rawKey, entry)` before `rawEntry = entry` (mirror page-cache hit at ~1135)
- [x] Add a one-line comment: LRU, not FIFO — hot files must survive eviction during the 7-lens fanout
- [x] Typecheck: `bun run typecheck`
- [x] Lint: `bun run lint`

### Task 2: Count code points, not code units

- [ ] Raw insert: `reviewDiffRawChars += entry.chars.length` instead of `fetched.length`
- [ ] Raw evict: subtract `oldestRaw.chars.length` instead of `oldestRaw.text.length`
- [ ] Page insert: add per-entry code-point count (`Array.from(text).length` or reuse slice length) instead of `text.length`
- [ ] Page evict: subtract the stored count
- [ ] Typecheck: `bun run typecheck`
- [ ] Lint: `bun run lint`

### Task 3: Focused cache tests

- [ ] Add test: raw-cache hit refreshes recency — fill raw cache past the entry cap with one hot key re-hit, assert the hot entry survives
- [ ] Add test: accounting counts code points — content with astral-plane characters, assert `reviewDiffCacheStats()` chars equal code-point total and drop to 0 after eviction/clear
- [ ] Run `bun test test/review-git-scope-guard.test.ts`
- [ ] Run `bun run test:fast`

### Task 4: Verify acceptance criteria

- [ ] `bun run typecheck` passes
- [ ] `bun run lint` passes
- [ ] `bun test` passes (full suite)
- [ ] `make ci` passes
- [ ] README validation: no flag, command, or path changed — no docs update needed; confirm nothing user-visible in this diff

## Post-Completion

- Manual check: run a real `/code-review` on a branch with several changed files and confirm `review_diff` responses are unchanged and no new `git diff` spawns appear mid-fanout
- Optional: record spawn count before/after in a session note for the next audit
