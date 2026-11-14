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
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  clearReviewDiffCache,
  clearReviewDiffCoverage,
  deleteReviewDiffRawInflight,
  formatReviewDiffTruncatedDiagnostic,
  getReviewDiffCachePage,
  getReviewDiffCoverage,
  getReviewDiffIncompleteFiles,
  getReviewDiffRawEntry,
  getReviewDiffRawInflight,
  hasReviewDiffCachePage,
  markReviewDiffCoverage,
  normalizeReviewDiffPath,
  paginateReviewDiffText,
  REVIEW_DIFF_RETURN_MAX_CHARS,
  REVIEW_DIFF_TRUNCATED_SIGNAL,
  reviewDiffCacheKey,
  reviewDiffCacheStats,
  reviewDiffRawCacheKey,
  runReviewGit,
  setReviewDiffCachePage,
  setReviewDiffRawEntry,
  setReviewDiffRawInflight,
} from "./review-diff-cache.js";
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
  clearReviewDiffCache,
  clearReviewDiffCoverage,
  formatReviewDiffTruncatedDiagnostic,
  getReviewDiffIncompleteFiles,
  normalizeReviewDiffPath,
  REVIEW_DIFF_RETURN_MAX_CHARS,
  REVIEW_DIFF_TRUNCATED_SIGNAL,
  reviewBashScopeViolation,
  reviewDiffCacheStats,
  reviewFixCommitViolation,
  reviewGitScopeViolation,
  reviewShellInspectionViolation,
};

const INTERNAL_SUBAGENT_PATH_PATTERN = /(?:^|[\\/])(?:\.pi[\\/]agent[\\/]sessions|subagent-artifacts)(?:[\\/]|$)/i;
const REVIEW_DIFF_PARAMETERS = Type.Object({
  path: Type.String({ description: "Repository-relative path of a file in the resolved review scope." }),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset for paginated per-file diff retrieval; use details.nextOffset when details.truncated is true." })),
});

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
      const coverage = getReviewDiffCoverage(scopedPath);
      if (!coverage?.complete && offset !== 0 && offset !== coverage?.nextExpected && !hasReviewDiffCachePage(cacheKey)) {
        throw new Error(`Invalid review_diff offset: expected ${coverage?.nextExpected ?? 0}`);
      }
      const cached = getReviewDiffCachePage(cacheKey);
      if (cached !== undefined) {
        // Coverage stays accurate on cache hits: only a tail page fetched
        // in sequence from offset 0 clears the incomplete signal.
        markReviewDiffCoverage(scopedPath, cached.truncated, cached.totalChars, offset, cached.nextOffset);
        return {
          content: [{ type: "text", text: cached.text }],
          details: { baseline, path: scopedPath, truncated: cached.truncated, offset, ...(cached.nextOffset !== undefined ? { nextOffset: cached.nextOffset } : {}), totalChars: cached.totalChars },
        };
      }
      const rawKey = reviewDiffRawCacheKey(cwd, baseline, scopedPath);
      let rawEntry = getReviewDiffRawEntry(rawKey);
      if (rawEntry === undefined) {
        let inflight = getReviewDiffRawInflight(rawKey);
        if (inflight === undefined) {
          inflight = (async () => {
            const fetched = await runReviewGit(
              cwd,
              // Pin text rendering like the inline diff: repo `.gitattributes`
              // (`-diff`, `diff=`, textconv) must not hide per-file content.
              ["--literal-pathspecs", "diff", "--text", "--no-ext-diff", "--no-textconv", baseline, "--", scopedPath],
            );
            return setReviewDiffRawEntry(rawKey, fetched);
          })();
          setReviewDiffRawInflight(rawKey, inflight);
          try {
            rawEntry = await inflight;
          } finally {
            deleteReviewDiffRawInflight(rawKey);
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
      setReviewDiffCachePage(cacheKey, { text, truncated, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), totalChars: page.totalChars });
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
