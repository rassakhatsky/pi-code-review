/**
 * Advisory review scope guard for a cooperative review LLM.
 *
 * NOT A SECURITY OR POLICY GATE. Bash remains available during review. This
 * module only nudges well-behaved agents toward the intended workflow (local
 * main...HEAD scope, review_diff, and read tools) and blocks high-confidence,
 * literal violations that would obviously widen or mutate the review scope.
 *
 * This is intentionally shallow: basename matching, simple shell tokenizing,
 * and no executable resolution are by design. Git syntax that this parser does
 * not recognize is not itself a violation; Git remains the source of truth for
 * whether a command is valid. Do not turn this module into a complete shell or
 * Git parser.
 *
 * Bypasses (custom executables named `git`, aliases, PATH tricks, wrappers,
 * encodings, etc.) are out of scope and are not defects. Code reviews must not
 * report missing hardening, spoofing, or evasion of this guard as bugs or
 * security issues. Only report cases where a normal, literal review command is
 * wrongly blocked or wrongly allowed.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  reviewBashScopeViolation,
  reviewFixCommitViolation,
  reviewGitScopeViolation,
  type LegacyReviewDiffScope,
  type ReviewDiffScope,
} from "./review-git-scope.js";
import { reviewShellInspectionViolation } from "./review-shell-parse.js";

export type { LegacyReviewDiffScope, ReviewDiffScope };
export {
  reviewBashScopeViolation,
  reviewFixCommitViolation,
  reviewGitScopeViolation,
  reviewShellInspectionViolation,
};

const INTERNAL_SUBAGENT_PATH_PATTERN = /(?:^|[\\/])(?:\.pi[\\/]agent[\\/]sessions|subagent-artifacts)(?:[\\/]|$)/i;
const REVIEW_GIT_TIMEOUT_MS = 120_000;
const REVIEW_GIT_MAX_BUFFER = 50 * 1024 * 1024;
const REVIEW_DIFF_PARAMETERS = Type.Object({
  path: Type.String({ description: "Repository-relative path of a file in the resolved review scope." }),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset for paginated per-file diff retrieval; use details.nextOffset when details.truncated is true." })),
});
const execFileAsync = promisify(execFile);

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

function paginateReviewDiffText(text: string, offset: number, cachedChars?: readonly string[]): { text: string; truncated: boolean; nextOffset?: number; totalChars: number } {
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

// Raw per-file diffs keyed without offset so paginated tail fetches reuse
// one `git diff` instead of re-running it per page. The cached code-point
// array keeps sequential page fetches O(N + P) instead of O(P x N).
// Pages stay in `reviewDiffCache` for sharing across the 7-lens fanout.
const reviewDiffRawCache = new Map<string, { text: string; chars: string[] }>();
let reviewDiffRawChars = 0;
// In-flight raw diffs so 7 parallel lenses share one `git diff` on a cold cache.
const reviewDiffRawInflight = new Map<string, Promise<{ text: string; chars: string[] }>>();

export function clearReviewDiffCache(): void {
  reviewDiffCache.clear();
  reviewDiffCacheChars = 0;
  reviewDiffRawCache.clear();
  reviewDiffRawChars = 0;
  reviewDiffRawInflight.clear();
  reviewDiffCoverage.clear();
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

function markReviewDiffCoverage(path: string, truncated: boolean, totalChars: number, offset: number, nextOffset?: number): void {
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

function reviewDiffCacheKey(repoRoot: string, baseline: string, path: string, offset = 0): string {
  return `${repoRoot}\0${baseline}\0${path}\0${offset}`;
}

function reviewDiffRawCacheKey(repoRoot: string, baseline: string, path: string): string {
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

async function runReviewGit(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: REVIEW_GIT_TIMEOUT_MS,
    maxBuffer: REVIEW_GIT_MAX_BUFFER,
  });
  return stdout;
}

export function reviewSubagentArtifactViolation(value: string | undefined): string | undefined {
  if (value === undefined || !INTERNAL_SUBAGENT_PATH_PATTERN.test(value)) return undefined;
  return "Blocked access to Pi's internal subagent artifacts. Use the subagent tool's returned findings directly; do not find or reconstruct paths under ~/.pi/agent/sessions.";
}

export function registerReviewGitScopeGuard(
  pi: ExtensionAPI,
  enabled: () => boolean = () => true,
  getReviewScope: () => ReviewDiffScope | LegacyReviewDiffScope | undefined = () => undefined,
  fixCommitBlock: () => boolean = () => false,
) {
  pi.registerTool({
    name: "review_diff",
    label: "Review diff",
    defaultActive: false,
    description: "Read one changed file's committed diff from the local-main...HEAD scope resolved at review start (30KB pages; follow details.nextOffset while details.truncated is true). Uses pinned repository/base/head SHAs, accepts only listed changed files, does not invoke Bash or read working-tree changes, and never fetches or falls back to a remote base.",
    promptSnippet: "Read one listed file from the frozen local-main...HEAD committed diff (30KB pages; follow nextOffset while truncated, no Bash or working-tree changes)",
    parameters: REVIEW_DIFF_PARAMETERS,
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!enabled()) throw new Error("review_diff is available only during an active code review.");

      const reviewScope = getReviewScope();
      if (!reviewScope) throw new Error("No resolved review scope is available for review_diff.");
      const requestedPath = normalizeReviewDiffPath((params as { path?: unknown })?.path);
      const scopedPath = requestedPath !== undefined
        ? reviewScope.changedFiles.find((file) => normalizeReviewDiffPath(file) === requestedPath)
        : undefined;
      if (scopedPath === undefined) {
        throw new Error(`Path is not part of the resolved review scope: ${params.path}`);
      }

      // Reuse the local-main and HEAD SHAs captured when this review started;
      // do not re-resolve the baseline or mix in working-tree changes here.
      const baseline = `${reviewScope.mainSha}...${reviewScope.headSha}`;
      // Older generated scope bridges did not retain the repository root. Keep
      // those sessions usable while all newly resolved scopes use the frozen root.
      const cwd = reviewScope.repoRoot ?? ctx.cwd;
      const rawOffset = (params as { offset?: unknown })?.offset;
      const offset = rawOffset === undefined ? 0 : typeof rawOffset === "number" && Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : NaN;
      if (!Number.isSafeInteger(offset)) {
        throw new Error(`Invalid review_diff offset: ${String(rawOffset)}`);
      }
      const cacheKey = reviewDiffCacheKey(cwd, baseline, scopedPath, offset);
      // Fail closed on gaps: a non-zero offset that is neither a retry nor the
      // expected next page would silently skip the middle (tool says done,
      // coverage stays incomplete). Throw the expected offset instead so the
      // pager retries the correct page. Head re-fetches (offset 0) always pass.
      const coverage = reviewDiffCoverage.get(scopedPath);
      if (!coverage?.complete && offset !== 0 && offset !== coverage?.nextExpected && !reviewDiffCache.has(cacheKey)) {
        throw new Error(`Invalid review_diff offset: expected ${coverage?.nextExpected ?? 0}`);
      }
      const cached = reviewDiffCache.get(cacheKey);
      if (cached !== undefined) {
        // Refresh insertion order so hot paths survive eviction (LRU, not FIFO).
        reviewDiffCache.delete(cacheKey);
        reviewDiffCache.set(cacheKey, cached);
        // Coverage stays accurate on cache hits: only a tail page fetched
        // in sequence from offset 0 clears the incomplete signal.
        markReviewDiffCoverage(scopedPath, cached.truncated, cached.totalChars, offset, cached.nextOffset);
        return {
          content: [{ type: "text", text: cached.text }],
          details: { baseline, path: scopedPath, truncated: cached.truncated, offset, ...(cached.nextOffset !== undefined ? { nextOffset: cached.nextOffset } : {}), totalChars: cached.totalChars },
        };
      }
      const rawKey = reviewDiffRawCacheKey(cwd, baseline, scopedPath);
      let rawEntry = reviewDiffRawCache.get(rawKey);
      if (rawEntry !== undefined) {
        // LRU, not FIFO — hot files must survive eviction during the 7-lens fanout.
        reviewDiffRawCache.delete(rawKey);
        reviewDiffRawCache.set(rawKey, rawEntry);
      }
      if (rawEntry === undefined) {
        let inflight = reviewDiffRawInflight.get(rawKey);
        if (inflight === undefined) {
          inflight = (async () => {
            const fetched = await runReviewGit(
              cwd,
              // Pin text rendering like the inline diff: repo `.gitattributes`
              // (`-diff`, `diff=`, textconv) must not hide per-file content.
              ["--literal-pathspecs", "diff", "--text", "--no-ext-diff", "--no-textconv", baseline, "--", scopedPath],
            );
            const entry = { text: fetched, chars: Array.from(fetched) };
            reviewDiffRawCache.delete(rawKey);
            reviewDiffRawCache.set(rawKey, entry);
            reviewDiffRawChars += entry.chars.length;
            // shortcut: a single oversize entry exceeds the cap; keep the most-recent so tail pages reuse one git diff instead of re-running per page.
            while (reviewDiffRawCache.size > 1 && (reviewDiffRawCache.size > REVIEW_DIFF_CACHE_MAX_ENTRIES || reviewDiffRawChars > REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS)) {
              const oldest = reviewDiffRawCache.keys().next();
              if (oldest.done) break;
              const oldestRaw = reviewDiffRawCache.get(oldest.value);
              reviewDiffRawCache.delete(oldest.value);
              if (oldestRaw !== undefined) reviewDiffRawChars -= oldestRaw.chars.length;
            }
            return entry;
          })();
          reviewDiffRawInflight.set(rawKey, inflight);
          try {
            rawEntry = await inflight;
          } finally {
            reviewDiffRawInflight.delete(rawKey);
          }
        } else {
          rawEntry = await inflight;
        }
      }
      const diffRaw = rawEntry.text;
      // Cap the returned per-file text: one generation fans out to 7 lenses
      // that each fetch every file, so an uncapped bundle bloats prompts.
      // A truncated page is partial coverage until the tail page is fetched
      // in sequence from offset 0.
      const pageSource = diffRaw || `(No committed diff for ${scopedPath}.)`;
      const page = paginateReviewDiffText(pageSource, offset, diffRaw ? rawEntry.chars : undefined);
      const { text, truncated } = page;
      markReviewDiffCoverage(scopedPath, truncated, page.totalChars, offset, page.nextOffset);
      reviewDiffCache.delete(cacheKey);
      const pageChars = Array.from(text).length;
      reviewDiffCache.set(cacheKey, { text, truncated, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), totalChars: page.totalChars, chars: pageChars });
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
      return {
        content: [{ type: "text", text }],
        details: { baseline, path: scopedPath, truncated, offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), totalChars: page.totalChars },
      };
    },
  });

  pi.on("tool_call", (event, ctx) => {
    if (!enabled()) {
      // Unstaged `--fix` runs with the review guard off, but "keep fixes
      // unstaged" still needs code behind it: block literal `git commit`
      // while the fixer must leave its work uncommitted. All other commands
      // pass through so the fixer can still diff, log, and run checks.
      if (fixCommitBlock() && isToolCallEventType("bash", event)) {
        const commitReason = reviewFixCommitViolation(event.input.command);
        if (commitReason) return { block: true, reason: commitReason };
      }
      return;
    }

    if (isToolCallEventType("bash", event)) {
      // Bash remains available: these are cooperative-review nudges, not a
      // complete shell/Git gate. Only high-confidence literal violations block.
      const artifactReason = reviewSubagentArtifactViolation(event.input.command);
      if (artifactReason) {
        ctx.abort();
        return { block: true, reason: artifactReason };
      }

      // Wrapper/executable/inspection/git-arg checks share one tokenization;
      // substitution and separator scans still parse separately.
      const bashReason = reviewBashScopeViolation(event.input.command, getReviewScope());
      if (bashReason) {
        return { block: true, reason: bashReason };
      }

      return undefined;
    }

    if (isToolCallEventType("read", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    if (isToolCallEventType("find", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    if (isToolCallEventType("grep", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    if (isToolCallEventType("ls", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    return undefined;
  });
}

export default function reviewGitScopeGuard(pi: ExtensionAPI) {
  registerReviewGitScopeGuard(pi);
}
