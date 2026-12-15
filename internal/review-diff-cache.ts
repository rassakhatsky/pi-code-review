/**
 * Paged `review_diff` cache and coverage accounting.
 *
 * Moved out of `review-git-scope-guard.ts` so the guard entry keeps only the
 * `registerReviewGitScopeGuard` bridge. No behavior change.
 */
import { execFile } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const REVIEW_GIT_TIMEOUT_MS = 120_000;
const REVIEW_GIT_MAX_BUFFER = 50 * 1024 * 1024;

// review_diff cache: one generation fans out to 7 lenses that each fetch
// every changed file, so repeated git spawns for identical content stall
// large reviews. Cache is keyed by repo+baseline+path and bounded; only
// modest diffs are kept so a huge file cannot bloat memory.
const REVIEW_DIFF_CACHE_MAX_ENTRIES = 200;
const REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS = 5_000_000;
// One generation fans out to 7 lenses that each fetch every changed file,
// so an uncapped per-file bundle multiplies in every lens prompt. Return
// at most ~30KB per page with a total-size note, like the inline cap.
// Pages are fetched with `offset`; `details.truncated` plus `nextOffset`
// let a lens retrieve the tail instead of silently missing it.
export const REVIEW_DIFF_RETURN_MAX_CHARS = 30_000;

export function paginateReviewDiffText(text: string, offset: number, cachedChars?: readonly string[]): { text: string; truncated: boolean; nextOffset?: number; totalChars: number } {
  const chars = cachedChars ?? Array.from(text);
  const totalChars = chars.length;
  if (offset !== 0 && offset >= totalChars) {
    throw new Error(`Invalid review_diff offset: out of range (total ${totalChars})`);
  }
  const start = Math.max(0, offset);
  // Fast path: remaining slice fits in one page.
  if (totalChars - start <= REVIEW_DIFF_RETURN_MAX_CHARS) {
    const prefix = start > 0 ? `…continued from char ${start} of ${totalChars} — ` : "";
    return { text: `${prefix}${chars.slice(start).join("")}`, truncated: false, totalChars };
  }
  const page = chars.slice(start, start + REVIEW_DIFF_RETURN_MAX_CHARS).join("");
  const nextOffset = start + REVIEW_DIFF_RETURN_MAX_CHARS;
  const prefix = start > 0 ? `…continued from char ${start} of ${totalChars} — ` : "";
  return { text: `${prefix}${page}\n…truncated, ${Buffer.byteLength(text, "utf8")} bytes total — partial coverage: fetch next page with offset ${nextOffset}`, truncated: true, nextOffset, totalChars };
}

const reviewDiffCache = new Map<string, { text: string; truncated: boolean; nextOffset?: number; totalChars: number; chars: number }>();
let reviewDiffCacheChars = 0;
// Coverage signal consumed at settlement: files that returned truncated:true
// without a later truncated:false page are partial coverage, not full review.
const reviewDiffCoverage = new Map<string, { complete: boolean; totalChars: number; nextExpected?: number }>();

export type ReviewDiffRawEntry =
  | { kind: "memory"; text: string; chars: string[] }
  | { kind: "disk"; filePath: string; totalChars: number; totalBytes: number; pageByteOffsets: number[] };

// Raw per-file diffs keyed without offset so paginated tail fetches reuse
// one `git diff` instead of re-running it per page. Modest diffs keep a
// cached code-point array in memory; oversize diffs spill to a temp file
// on disk so a single huge diff never bloats memory.
const reviewDiffRawCache = new Map<string, ReviewDiffRawEntry>();
let reviewDiffRawChars = 0;
let reviewDiffSpillDir: string | undefined;
let reviewDiffSpillSeq = 0;
// In-flight raw diffs so 7 parallel lenses share one `git diff` on a cold cache.
const reviewDiffRawInflight = new Map<string, Promise<ReviewDiffRawEntry>>();

function cleanupRawEntry(entry: ReviewDiffRawEntry | undefined): void {
  if (!entry) return;
  if (entry.kind === "memory") {
    reviewDiffRawChars -= entry.chars.length;
  } else {
    try {
      rmSync(entry.filePath, { force: true });
    } catch {
      // Best-effort cleanup of temp spill file.
    }
  }
}

function spillReviewDiffToDisk(text: string): ReviewDiffRawEntry {
  if (!reviewDiffSpillDir) {
    reviewDiffSpillDir = mkdtempSync(join(tmpdir(), "pi-review-diff-cache-"));
  }
  const filePath = join(reviewDiffSpillDir, `diff-${++reviewDiffSpillSeq}.patch`);
  writeFileSync(filePath, text, "utf8");
  const pageByteOffsets: number[] = [0];
  let totalChars = 0;
  let byteOffset = 0;
  for (const ch of text) {
    byteOffset += Buffer.byteLength(ch, "utf8");
    totalChars += 1;
    if (totalChars % REVIEW_DIFF_RETURN_MAX_CHARS === 0) {
      pageByteOffsets.push(byteOffset);
    }
  }
  return {
    kind: "disk",
    filePath,
    totalChars,
    totalBytes: byteOffset,
    pageByteOffsets,
  };
}

function readDiskSlice(filePath: string, byteStart: number, byteEnd: number): string {
  const length = Math.max(0, byteEnd - byteStart);
  if (length === 0) return "";
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(filePath, "r");
  try {
    let bytesRead = 0;
    while (bytesRead < length) {
      const n = readSync(fd, buf, bytesRead, length - bytesRead, byteStart + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function paginateReviewDiffRawEntry(
  entry: ReviewDiffRawEntry,
  offset: number,
  emptyFallback: string,
): { text: string; truncated: boolean; nextOffset?: number; totalChars: number } {
  if (entry.kind === "memory") {
    const pageSource = entry.text || emptyFallback;
    return paginateReviewDiffText(pageSource, offset, entry.text ? entry.chars : undefined);
  }
  const totalChars = entry.totalChars;
  if (offset !== 0 && offset >= totalChars) {
    throw new Error(`Invalid review_diff offset: out of range (total ${totalChars})`);
  }
  if (totalChars === 0) {
    return paginateReviewDiffText(emptyFallback, offset);
  }
  const start = Math.max(0, offset);
  const end = Math.min(totalChars, start + REVIEW_DIFF_RETURN_MAX_CHARS);
  const startPage = Math.floor(start / REVIEW_DIFF_RETURN_MAX_CHARS);
  const byteStart = entry.pageByteOffsets[startPage] ?? 0;
  let page: string;
  if (start % REVIEW_DIFF_RETURN_MAX_CHARS === 0) {
    const byteEnd = end >= totalChars
      ? entry.totalBytes
      : (entry.pageByteOffsets[startPage + 1] ?? entry.totalBytes);
    page = readDiskSlice(entry.filePath, byteStart, byteEnd);
  } else {
    const endPage = Math.ceil(end / REVIEW_DIFF_RETURN_MAX_CHARS);
    const byteEnd = endPage < entry.pageByteOffsets.length
      ? entry.pageByteOffsets[endPage]!
      : entry.totalBytes;
    const chunk = readDiskSlice(entry.filePath, byteStart, byteEnd);
    const relStart = start - startPage * REVIEW_DIFF_RETURN_MAX_CHARS;
    const relEnd = end - startPage * REVIEW_DIFF_RETURN_MAX_CHARS;
    page = Array.from(chunk).slice(relStart, relEnd).join("");
  }
  const prefix = start > 0 ? `…continued from char ${start} of ${totalChars} — ` : "";
  if (end >= totalChars) {
    return { text: `${prefix}${page}`, truncated: false, totalChars };
  }
  return {
    text: `${prefix}${page}\n…truncated, ${entry.totalBytes} bytes total — partial coverage: fetch next page with offset ${end}`,
    truncated: true,
    nextOffset: end,
    totalChars,
  };
}

export function clearReviewDiffCache(): void {
  reviewDiffCache.clear();
  reviewDiffCacheChars = 0;
  reviewDiffRawCache.clear();
  reviewDiffRawChars = 0;
  reviewDiffRawInflight.clear();
  reviewDiffCoverage.clear();
  if (reviewDiffSpillDir) {
    try {
      rmSync(reviewDiffSpillDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp spill directory.
    }
    reviewDiffSpillDir = undefined;
  }
}

export function clearReviewDiffCoverage(): void {
  reviewDiffCoverage.clear();
}

export function getReviewDiffIncompleteFiles(): string[] {
  return [...reviewDiffCoverage.entries()].filter(([, v]) => !v.complete).map(([k]) => k);
}

export const REVIEW_DIFF_TRUNCATED_SIGNAL = "Partial review_diff coverage";

export function formatReviewDiffTruncatedDiagnostic(incomplete: string[]): string | undefined {
  if (incomplete.length === 0) return undefined;
  return `${REVIEW_DIFF_TRUNCATED_SIGNAL}: ${incomplete.length} file(s) truncated before the tail was fetched (${incomplete.slice(0, 5).join(", ")}${incomplete.length > 5 ? ", …" : ""}); fetch remaining pages via offset/nextOffset until truncated is false`;
}

export function markReviewDiffCoverage(path: string, truncated: boolean, totalChars: number, offset: number, nextOffset?: number): void {
  const prev = reviewDiffCoverage.get(path);
  // Already fully reviewed under the pinned baseline; keep complete.
  if (prev?.complete) return;
  if (truncated) {
    if (offset === 0) {
      // Parallel lenses re-fetch the head while another lens is mid-chain:
      // never regress a larger nextExpected back to the first page.
      const prevExpected = prev?.nextExpected;
      const mergedNext = nextOffset === undefined
        ? prevExpected
        : prevExpected === undefined || !prev || prev.totalChars !== totalChars
          ? nextOffset
          : Math.max(prevExpected, nextOffset);
      if (!prev || prev.totalChars !== totalChars || prevExpected === undefined || (nextOffset !== undefined && mergedNext !== prevExpected)) {
        reviewDiffCoverage.set(path, { complete: false, totalChars, ...(mergedNext !== undefined ? { nextExpected: mergedNext } : {}) });
      }
      // Else head re-fetch behind an in-flight chain: keep waiting.
    } else if (prev && prev.nextExpected !== undefined && offset === prev.nextExpected) {
      reviewDiffCoverage.set(path, { complete: false, totalChars, ...(nextOffset !== undefined ? { nextExpected: nextOffset } : {}) });
    } else if (!prev) {
      // Tail fetched before the head: head is still missing.
      reviewDiffCoverage.set(path, { complete: false, totalChars });
    }
    // Else out-of-order: keep waiting for the expected offset.
  } else if (offset === 0) {
    reviewDiffCoverage.set(path, { complete: true, totalChars });
  } else if (prev && prev.nextExpected !== undefined && offset === prev.nextExpected) {
    reviewDiffCoverage.set(path, { complete: true, totalChars });
  } else if (!prev) {
    // Tail-only or overshoot with no head chain: not complete.
    reviewDiffCoverage.set(path, { complete: false, totalChars });
  }
  // Else out-of-order tail: keep previous incomplete state.
}

export function reviewDiffCacheStats(): { entries: number; chars: number; rawEntries: number; rawChars: number } {
  return { entries: reviewDiffCache.size, chars: reviewDiffCacheChars, rawEntries: reviewDiffRawCache.size, rawChars: reviewDiffRawChars };
}

export function reviewDiffCacheKey(repoRoot: string, baseline: string, path: string, offset = 0): string {
  return `${repoRoot}\0${baseline}\0${path}\0${offset}`;
}

export function reviewDiffRawCacheKey(repoRoot: string, baseline: string, path: string): string {
  return `${repoRoot}\0${baseline}\0${path}`;
}

// Model-spelled paths vary ("./a.ts", "a.ts", "a//b.ts"); the scope list
// holds canonical git-relative names. Normalize spelling before the
// allowlist check so valid files are not rejected, while absolute paths
// and parent escapes still fail closed.
export function normalizeReviewDiffPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const path = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/");
  if (path.length === 0 || path.startsWith("/")) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "..")) return undefined;
  // Single-dot segments are valid git spelling, not escapes: resolve them.
  const resolved = segments.filter((segment) => segment !== ".");
  if (resolved.length === 0) return undefined;
  return resolved.join("/");
}

const execFileAsync = promisify(execFile);

export async function runReviewGit(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: REVIEW_GIT_TIMEOUT_MS,
    maxBuffer: REVIEW_GIT_MAX_BUFFER,
  });
  return stdout;
}

export function getReviewDiffCachePage(cacheKey: string) {
  const cached = reviewDiffCache.get(cacheKey);
  if (cached === undefined) return undefined;
  // Refresh insertion order so hot paths survive eviction (LRU, not FIFO).
  reviewDiffCache.delete(cacheKey);
  reviewDiffCache.set(cacheKey, cached);
  return cached;
}

export function hasReviewDiffCachePage(cacheKey: string): boolean {
  return reviewDiffCache.has(cacheKey);
}

export function setReviewDiffCachePage(cacheKey: string, page: { text: string; truncated: boolean; nextOffset?: number; totalChars: number }): void {
  const prev = reviewDiffCache.get(cacheKey);
  if (prev !== undefined) reviewDiffCacheChars -= prev.chars;
  reviewDiffCache.delete(cacheKey);
  const pageChars = Array.from(page.text).length;
  reviewDiffCache.set(cacheKey, { ...page, chars: pageChars });
  reviewDiffCacheChars += pageChars;
  // Bound total retained bytes, not just entries: 200 truncated
  // entries would otherwise hold ~6MB across consecutive reviews.
  while (reviewDiffCache.size > REVIEW_DIFF_CACHE_MAX_ENTRIES || reviewDiffCacheChars > REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS) {
    const oldest = reviewDiffCache.keys().next();
    if (oldest.done) break;
    const oldestEntry = reviewDiffCache.get(oldest.value);
    reviewDiffCache.delete(oldest.value);
    if (oldestEntry !== undefined) reviewDiffCacheChars -= oldestEntry.chars;
  }
}

export function getReviewDiffRawEntry(rawKey: string) {
  const rawEntry = reviewDiffRawCache.get(rawKey);
  if (rawEntry === undefined) return undefined;
  // LRU, not FIFO — hot files must survive eviction during the 7-lens fanout.
  reviewDiffRawCache.delete(rawKey);
  reviewDiffRawCache.set(rawKey, rawEntry);
  return rawEntry;
}

export function getReviewDiffRawInflight(rawKey: string) {
  return reviewDiffRawInflight.get(rawKey);
}

export function setReviewDiffRawInflight(rawKey: string, inflight: Promise<ReviewDiffRawEntry>): void {
  reviewDiffRawInflight.set(rawKey, inflight);
}

export function deleteReviewDiffRawInflight(rawKey: string): void {
  reviewDiffRawInflight.delete(rawKey);
}

export function setReviewDiffRawEntry(
  rawKey: string,
  text: string,
  maxMemoryChars = REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS,
): ReviewDiffRawEntry {
  const prev = reviewDiffRawCache.get(rawKey);
  cleanupRawEntry(prev);
  reviewDiffRawCache.delete(rawKey);

  let entry: ReviewDiffRawEntry;
  if (text.length > maxMemoryChars) {
    entry = spillReviewDiffToDisk(text);
  } else {
    const chars = Array.from(text);
    if (chars.length > maxMemoryChars) {
      entry = spillReviewDiffToDisk(text);
    } else {
      entry = { kind: "memory", text, chars };
      reviewDiffRawChars += chars.length;
    }
  }
  reviewDiffRawCache.set(rawKey, entry);

  while (reviewDiffRawCache.size > REVIEW_DIFF_CACHE_MAX_ENTRIES || reviewDiffRawChars > REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS) {
    const oldest = reviewDiffRawCache.keys().next();
    if (oldest.done) break;
    const oldestRaw = reviewDiffRawCache.get(oldest.value);
    reviewDiffRawCache.delete(oldest.value);
    cleanupRawEntry(oldestRaw);
  }
  return entry;
}

export function getReviewDiffCoverage(path: string) {
  return reviewDiffCoverage.get(path);
}
