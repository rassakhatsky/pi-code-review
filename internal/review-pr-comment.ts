import { spawn } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  extractPublishedReviewFindingsSection,
  PUBLISHED_FINDINGS_ENTRY_PATTERN,
  publishedReviewFindingsCount,
  splitReviewEntryBlocks,
} from "./review-report-parse.js";
import { prFailureReason } from "./review-scope.js";
import type { ReviewTodoState } from "./review-todos.js";

export const CLEAN_PR_REVIEW_COMMENT = "No issues found. Checked for bugs and AGENTS.md compliance.";
const GH_API_TIMEOUT_MS = 15_000;
const GH_COMMENTS_PAGINATION_DEADLINE_MS = 30_000;
const GH_BISECT_FALLBACK_DEADLINE_MS = 30_000;

export interface PrRepoTarget {
  owner: string;
  repo: string;
  prNumber: number;
}

export interface ParsedPrFinding {
  header: string;
  path: string;
  startLine: number;
  endLine: number;
  body: string;
}

export interface GitHubReviewInlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  start_line?: number;
  start_side?: "RIGHT";
  body: string;
}

export interface GitHubPrReviewPayload {
  commit_id: string;
  event: "COMMENT";
  body: string;
  comments: GitHubReviewInlineComment[];
}

export interface ExistingPrReviewComment {
  path?: string;
  line?: number | null;
  original_line?: number | null;
  body?: string;
}

export type BuiltPrReview =
  | { kind: "clean"; body: string }
  | { kind: "unparsable"; error: string }
  | { kind: "empty"; skippedDuplicates: number; skippedUnlocated: number }
  | { kind: "review"; payload: GitHubPrReviewPayload; skippedDuplicates: number; skippedUnlocated: number };

export type GhCommandRunner = (
  args: string[],
  options: { cwd: string; stdin?: string; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

export type PostPrReviewResult =
  | { ok: true; kind: "clean"; message: string }
  | { ok: true; kind: "empty"; skippedDuplicates: number; skippedUnlocated: number; message: string }
  | { ok: true; kind: "review"; postedCount: number; skippedDuplicates: number; skippedUnlocated: number; partial?: boolean; message: string }
  | { ok: false; error: string };

const LOCATION_PATTERN = /`([^`\n:]+?):L?(\d+)(?:-L?(\d+))?`/;

function normalizeRepoPath(rawPath: string): string {
  return rawPath.trim().replace(/^\.\/+/, "").replace(/^\/+/, "");
}

function dedentLines(lines: string[]): string {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return "";
  const minIndent = Math.min(
    ...nonEmpty.map((line) => {
      const match = /^([ \t]*)/.exec(line);
      return match ? match[1]!.length : 0;
    }),
  );
  return lines.map((line) => line.slice(minIndent)).join("\n").trim();
}

function cleanFindingHeader(firstLine: string): string {
  return firstLine
    .trim()
    .replace(/^(?:\*\*|__)?(?:\d+\.[ \t]+|[-*•][ \t]+)(?:\*\*|__)?/, "")
    .replace(/^\*\*|\*\*$/g, "")
    .trim();
}

export function parsePrFindingsFromReport(reportText: string): { findings: ParsedPrFinding[]; skippedUnlocated: number } {
  const section = extractPublishedReviewFindingsSection(reportText);
  if (!section) return { findings: [], skippedUnlocated: 0 };

  const blocks = splitReviewEntryBlocks(section, PUBLISHED_FINDINGS_ENTRY_PATTERN);
  const findings: ParsedPrFinding[] = [];
  let skippedUnlocated = 0;

  for (const block of blocks) {
    const lines = block.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd().split(/\r?\n/);
    if (lines.length === 0) continue;
    const header = cleanFindingHeader(lines[0]!);
    if (!header) continue;

    let locationLineIndex = -1;
    let locationMatch: RegExpExecArray | null = null;
    for (let i = 1; i < lines.length; i++) {
      if (/^\s*$/.test(lines[i]!)) continue;
      locationLineIndex = i;
      locationMatch = LOCATION_PATTERN.exec(lines[i]!);
      break;
    }

    if (!locationMatch) {
      skippedUnlocated++;
      continue;
    }

    const path = normalizeRepoPath(locationMatch[1]!);
    const startLine = Number(locationMatch[2]!);
    const endLine = locationMatch[3] ? Number(locationMatch[3]) : startLine;
    if (!path || !Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine) {
      skippedUnlocated++;
      continue;
    }

    const bodyLines = lines.slice(locationLineIndex + 1);
    // Drop trailing grouping subheaders (e.g. `### Non-blocking`, `# Blocking`,
    // `**Non-blocking**`) that sit between findings inside the Findings section
    // so they do not leak into the previous finding's body or force dedentLines
    // min-indent to 0.
    while (
      bodyLines.length > 0 &&
      (/^\s*$/.test(bodyLines[bodyLines.length - 1]!) ||
        /^#{1,6}[ \t]+/.test(bodyLines[bodyLines.length - 1]!) ||
        /^(?:\*{1,3}|_{1,3})[ \t]*(?:non-)?blocking\b[^*\n_]*(?:\*{1,3}|_{1,3})[ \t]*$/i.test(bodyLines[bodyLines.length - 1]!))
    ) {
      bodyLines.pop();
    }
    const body = dedentLines(bodyLines);
    findings.push({ header, path, startLine, endLine, body });
  }

  return { findings, skippedUnlocated };
}

export function formatBlobPermalink(
  target: PrRepoTarget,
  headSha: string,
  path: string,
  startLine: number,
  endLine: number,
): string {
  const encodedPath = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const anchor = endLine > startLine ? `L${startLine}-L${endLine}` : `L${startLine}`;
  return `https://github.com/${target.owner}/${target.repo}/blob/${headSha}/${encodedPath}#${anchor}`;
}

function normalizeDedupeKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function isDuplicateComment(
  finding: ParsedPrFinding,
  existingComments: readonly ExistingPrReviewComment[],
): boolean {
  const normalizedHeader = normalizeDedupeKey(finding.header);
  for (const existing of existingComments) {
    if (!existing.path || normalizeRepoPath(existing.path) !== finding.path) continue;
    const existingLine = existing.line ?? existing.original_line;
    if (existingLine !== finding.endLine) continue;
    const existingBody = typeof existing.body === "string" ? normalizeDedupeKey(existing.body) : "";
    if (existingBody.includes(normalizedHeader)) return true;
  }
  return false;
}

export function buildPrReviewPayload(options: {
  reportText: string;
  headSha: string;
  target: PrRepoTarget;
  existingComments?: readonly ExistingPrReviewComment[];
}): BuiltPrReview {
  const { reportText, headSha, target, existingComments = [] } = options;
  const count = publishedReviewFindingsCount(reportText);
  if (count === undefined) {
    return {
      kind: "unparsable",
      error: "Unable to parse a structured Findings section from the review report; skipped posting PR comments.",
    };
  }
  if (count === 0) {
    return { kind: "clean", body: CLEAN_PR_REVIEW_COMMENT };
  }

  const { findings, skippedUnlocated } = parsePrFindingsFromReport(reportText);
  const comments: GitHubReviewInlineComment[] = [];
  const seenKeys = new Set<string>();
  let skippedDuplicates = 0;

  for (const finding of findings) {
    const batchKey = `${finding.path}:${finding.endLine}:${normalizeDedupeKey(finding.header)}`;
    if (seenKeys.has(batchKey) || isDuplicateComment(finding, existingComments)) {
      skippedDuplicates++;
      continue;
    }
    seenKeys.add(batchKey);

    const permalink = formatBlobPermalink(target, headSha, finding.path, finding.startLine, finding.endLine);
    const rangeLabel = finding.endLine > finding.startLine
      ? `${finding.path}:L${finding.startLine}-L${finding.endLine}`
      : `${finding.path}:L${finding.startLine}`;
    const headerBlock = `**${finding.header}**\n[${rangeLabel}](${permalink})`;
    const commentBody = finding.body ? `${headerBlock}\n\n${finding.body}` : headerBlock;

    const inlineComment: GitHubReviewInlineComment = {
      path: finding.path,
      line: finding.endLine,
      side: "RIGHT",
      body: commentBody,
    };
    if (finding.endLine > finding.startLine) {
      inlineComment.start_line = finding.startLine;
      inlineComment.start_side = "RIGHT";
    }
    comments.push(inlineComment);
  }

  if (comments.length === 0) {
    return { kind: "empty", skippedDuplicates, skippedUnlocated };
  }

  return {
    kind: "review",
    payload: {
      commit_id: headSha,
      event: "COMMENT",
      body: `Code review found ${comments.length} ${comments.length === 1 ? "issue" : "issues"}.`,
      comments,
    },
    skippedDuplicates,
    skippedUnlocated,
  };
}

export const defaultGhRunner: GhCommandRunner = async (args, options) => {
  const hasStdin = options.stdin !== undefined;
  return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("gh", args, {
      cwd: options.cwd,
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let stdinError: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const settleReject = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      reject(error);
    };
    const terminateChild = () => {
      child.kill("SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      // Do not reject yet: the request may still land. Terminate, escalate to
      // SIGKILL after a grace period, and reject only once close fires.
      timedOut = true;
      terminateChild();
    }, options.timeoutMs);

    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr!.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => settleReject(error));
    if (hasStdin && child.stdin) {
      child.stdin.on("error", (error) => {
        // gh exiting early while a large payload is being written raises
        // EPIPE on stdin; terminate and wait for close so full stderr is preserved.
        stdinError = error;
        terminateChild();
      });
    }
    child.on("close", (code, signal) => {
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (timedOut) {
        const err = new Error(`gh timed out after ${options.timeoutMs}ms`) as Error & { killed?: boolean; stderr?: string };
        err.killed = true;
        err.stderr = stderr;
        settleReject(err);
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 && stdinError === undefined) {
        resolve({ stdout, stderr });
        return;
      }
      if (code === 0 && stdinError !== undefined) {
        const err = stdinError as Error & { stderr?: string };
        err.stderr = stderr;
        reject(err);
        return;
      }
      const err = new Error(`gh exited with code ${code ?? "null"}`) as Error & {
        code?: number;
        signal?: string;
        stderr?: string;
      };
      if (typeof code === "number") err.code = code;
      if (typeof signal === "string") err.signal = signal;
      err.stderr = stderr;
      reject(err);
    });

    if (hasStdin && child.stdin) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    }
  });
};

export async function resolvePrRepoTarget(
  repoRoot: string,
  prNumber: number,
  runner: GhCommandRunner = defaultGhRunner,
): Promise<{ target?: PrRepoTarget; error?: string }> {
  let stdout: string;
  try {
    ({ stdout } = await runner(["repo", "view", "--json", "owner,name"], {
      cwd: repoRoot,
      timeoutMs: GH_API_TIMEOUT_MS,
    }));
  } catch (error) {
    return { error: `Failed to resolve GitHub repository via gh: ${prFailureReason(error, undefined, GH_API_TIMEOUT_MS) ?? "unknown error"}` };
  }

  try {
    const parsed = JSON.parse(stdout) as { owner?: { login?: unknown }; name?: unknown };
    const owner = typeof parsed?.owner?.login === "string" ? parsed.owner.login.trim() : "";
    const repo = typeof parsed?.name === "string" ? parsed.name.trim() : "";
    if (!owner || !repo) {
      return { error: "Failed to resolve GitHub repository via gh: missing owner or repo name." };
    }
    return { target: { owner, repo, prNumber } };
  } catch (error) {
    return { error: `Failed to parse gh repo view output: ${prFailureReason(undefined, error, GH_API_TIMEOUT_MS) ?? "invalid JSON"}` };
  }
}

export async function fetchPrHeadSha(
  repoRoot: string,
  prNumber: number,
  runner: GhCommandRunner = defaultGhRunner,
): Promise<{ headSha?: string; error?: string }> {
  let stdout: string;
  try {
    ({ stdout } = await runner(["pr", "view", String(prNumber), "--json", "headRefOid"], {
      cwd: repoRoot,
      timeoutMs: GH_API_TIMEOUT_MS,
    }));
  } catch (error) {
    return { error: `Failed to verify PR #${prNumber} head commit via gh: ${prFailureReason(error, undefined, GH_API_TIMEOUT_MS) ?? "unknown error"}` };
  }
  try {
    const parsed = JSON.parse(stdout) as { headRefOid?: unknown };
    const headSha = typeof parsed?.headRefOid === "string" ? parsed.headRefOid.trim() : "";
    if (!headSha) {
      return { error: `Failed to verify PR #${prNumber} head commit via gh: missing headRefOid.` };
    }
    return { headSha };
  } catch (error) {
    return { error: `Failed to parse gh pr view output for PR #${prNumber}: ${prFailureReason(undefined, error, GH_API_TIMEOUT_MS) ?? "invalid JSON"}` };
  }
}

const GH_COMMENTS_PAGE_SIZE = 100;

function parseCommentEntry(item: unknown): ExistingPrReviewComment | undefined {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
  const record = item as Record<string, unknown>;
  if (record.path !== undefined && record.path !== null && typeof record.path !== "string") return undefined;
  if (record.line !== undefined && record.line !== null && typeof record.line !== "number") return undefined;
  if (record.original_line !== undefined && record.original_line !== null && typeof record.original_line !== "number") return undefined;
  if (record.body !== undefined && record.body !== null && typeof record.body !== "string") return undefined;
  return {
    path: typeof record.path === "string" ? record.path : undefined,
    line: typeof record.line === "number" ? record.line : null,
    original_line: typeof record.original_line === "number" ? record.original_line : null,
    body: typeof record.body === "string" ? record.body : undefined,
  };
}

async function visitPaginatedGhComments(
  repoRoot: string,
  endpoint: string,
  runner: GhCommandRunner,
  onPage: (pageComments: ExistingPrReviewComment[]) => boolean | void,
  deadlineMs = GH_COMMENTS_PAGINATION_DEADLINE_MS,
): Promise<{ error?: string }> {
  const deadline = Date.now() + deadlineMs;
  for (let page = 1; ; page++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        error: `Failed to fetch existing PR comments from ${endpoint}: pagination exceeded ${deadlineMs}ms deadline.`,
      };
    }
    const pageTimeoutMs = Math.min(GH_API_TIMEOUT_MS, remainingMs);
    let stdout: string;
    try {
      ({ stdout } = await runner(
        ["api", `${endpoint}?per_page=${GH_COMMENTS_PAGE_SIZE}&page=${page}`],
        { cwd: repoRoot, timeoutMs: pageTimeoutMs },
      ));
    } catch (error) {
      return {
        error: `Failed to fetch existing PR comments from ${endpoint}: ${prFailureReason(error, undefined, pageTimeoutMs) ?? "unknown error"}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (error) {
      return {
        error: `Failed to parse existing PR comments from ${endpoint}: ${prFailureReason(undefined, error, GH_API_TIMEOUT_MS) ?? "invalid JSON"}`,
      };
    }
    if (!Array.isArray(parsed)) {
      return { error: `Failed to parse existing PR comments from ${endpoint}: expected JSON array.` };
    }
    const pageComments: ExistingPrReviewComment[] = [];
    for (const item of parsed) {
      const entry = parseCommentEntry(item);
      if (!entry) {
        return { error: `Failed to parse existing PR comments from ${endpoint}: malformed comment entry.` };
      }
      pageComments.push(entry);
    }
    if (onPage(pageComments) === true) return {};
    if (parsed.length < GH_COMMENTS_PAGE_SIZE) return {};
  }
}

export async function fetchExistingPrReviewComments(
  repoRoot: string,
  target: PrRepoTarget,
  runner: GhCommandRunner = defaultGhRunner,
  deadlineMs?: number,
): Promise<{ comments?: ExistingPrReviewComment[]; error?: string }> {
  const comments: ExistingPrReviewComment[] = [];
  const fetched = await visitPaginatedGhComments(
    repoRoot,
    `repos/${target.owner}/${target.repo}/pulls/${target.prNumber}/comments`,
    runner,
    (pageComments) => {
      comments.push(...pageComments);
    },
    deadlineMs,
  );
  if (fetched.error) {
    return { error: fetched.error.replace("existing PR comments from", `existing PR #${target.prNumber} comments from`) };
  }
  return { comments };
}

export async function hasExistingCleanPrComment(
  repoRoot: string,
  target: PrRepoTarget,
  runner: GhCommandRunner = defaultGhRunner,
): Promise<{ duplicate?: boolean; error?: string }> {
  // Clean summaries post as ordinary issue comments, not review comments.
  // Scan page-by-page and stop as soon as a matching summary is found.
  let duplicate = false;
  const fetched = await visitPaginatedGhComments(
    repoRoot,
    `repos/${target.owner}/${target.repo}/issues/${target.prNumber}/comments`,
    runner,
    (pageComments) => {
      if (pageComments.some((comment) => typeof comment.body === "string" && comment.body.trim() === CLEAN_PR_REVIEW_COMMENT)) {
        duplicate = true;
        return true;
      }
      return false;
    },
  );
  if (fetched.error) return { error: fetched.error };
  return { duplicate };
}

export async function postPrReviewComments(options: {
  repoRoot: string;
  target: PrRepoTarget;
  headSha: string;
  reportText: string;
  existingComments?: readonly ExistingPrReviewComment[];
  skipCleanDuplicateCheck?: boolean;
  runner?: GhCommandRunner;
}): Promise<PostPrReviewResult> {
  const runner = options.runner ?? defaultGhRunner;
  const findingsCount = publishedReviewFindingsCount(options.reportText);
  if (findingsCount === undefined) {
    return {
      ok: false,
      error: "Unable to parse a structured Findings section from the review report; skipped posting PR comments.",
    };
  }
  // Clean verdicts need no review-comment dedupe fetch; check prior clean
  // summaries instead so a rerun does not repost the identical comment.
  if (findingsCount === 0 && !options.skipCleanDuplicateCheck) {
    const cleanCheck = await hasExistingCleanPrComment(options.repoRoot, options.target, runner);
    if (cleanCheck.error) {
      return { ok: false, error: cleanCheck.error };
    }
    if (cleanCheck.duplicate === true) {
      return {
        ok: true,
        kind: "clean",
        message: `Clean review summary already posted to PR #${options.target.prNumber}; skipped duplicate.`,
      };
    }
  }

  let existingComments = options.existingComments;
  if (existingComments === undefined && findingsCount !== 0) {
    const fetched = await fetchExistingPrReviewComments(options.repoRoot, options.target, runner);
    if (fetched.error) {
      return { ok: false, error: fetched.error };
    }
    existingComments = fetched.comments ?? [];
  }

  const built = buildPrReviewPayload({
    reportText: options.reportText,
    headSha: options.headSha,
    target: options.target,
    existingComments: existingComments ?? [],
  });

  if (built.kind === "unparsable") {
    return { ok: false, error: built.error };
  }

  if (built.kind === "clean") {
    try {
      await runner(["pr", "comment", String(options.target.prNumber), "--body", built.body], {
        cwd: options.repoRoot,
        timeoutMs: GH_API_TIMEOUT_MS,
      });
    } catch (error) {
      const reason = prFailureReason(error, undefined, GH_API_TIMEOUT_MS) ?? "unknown error";
      const timeoutNote = (error as { killed?: unknown } | null)?.killed === true ? " (may have posted)" : "";
      return {
        ok: false,
        error: `Failed to post clean review comment to PR #${options.target.prNumber}: ${reason}${timeoutNote}`,
      };
    }
    return {
      ok: true,
      kind: "clean",
      message: `Posted clean review summary comment to PR #${options.target.prNumber}.`,
    };
  }

  if (built.kind === "empty") {
    return {
      ok: true,
      kind: "empty",
      skippedDuplicates: built.skippedDuplicates,
      skippedUnlocated: built.skippedUnlocated,
      message: `No new inline comments to post to PR #${options.target.prNumber} (${built.skippedDuplicates} duplicate, ${built.skippedUnlocated} without file/line).`,
    };
  }

  const isDefiniteInlineRejection = (error: unknown, reason: string): boolean => {
    if ((error as { killed?: unknown } | null)?.killed === true) return false;
    const stderr = typeof (error as { stderr?: unknown } | null)?.stderr === "string"
      ? (error as { stderr: string }).stderr
      : "";
    const combined = `${reason}\n${stderr}`;
    return /\bHTTP[^\n]{0,20}\b422\b|unprocessable|not part of the (?:pull request )?diff|line could not be resolved/i.test(combined);
  };

  const skippedNote = built.skippedDuplicates > 0 || built.skippedUnlocated > 0
    ? ` Skipped ${built.skippedDuplicates} duplicate and ${built.skippedUnlocated} without file/line.`
    : "";
  const postReview = async (comments: GitHubReviewInlineComment[]) => {
    const body = `Code review found ${comments.length} ${comments.length === 1 ? "issue" : "issues"}.`;
    await runner(
      [
        "api",
        `repos/${options.target.owner}/${options.target.repo}/pulls/${options.target.prNumber}/reviews`,
        "--method",
        "POST",
        "--input",
        "-",
      ],
      {
        cwd: options.repoRoot,
        stdin: JSON.stringify({ ...built.payload, body, comments }),
        timeoutMs: GH_API_TIMEOUT_MS,
      },
    );
  };

  try {
    await postReview(built.payload.comments);
  } catch (error) {
    const reason = prFailureReason(error, undefined, GH_API_TIMEOUT_MS) ?? "unknown error";
    // Only fall back to per-comment posting on definite 422/out-of-diff
    // rejections. Ambiguous failures (timeouts, network resets, 401/403/5xx)
    // may have landed or cannot succeed on retry, so stop immediately.
    if (!isDefiniteInlineRejection(error, reason) || built.payload.comments.length <= 1) {
      const timeoutNote = (error as { killed?: unknown } | null)?.killed === true ? " (may have posted)" : "";
      return {
        ok: false,
        error: `Failed to post PR #${options.target.prNumber} review: ${reason}${timeoutNote}`,
      };
    }
    let postedCount = 0;
    const failures: Array<{ path: string; line: number; reason: string }> = [];
    const fallbackDeadline = Date.now() + GH_BISECT_FALLBACK_DEADLINE_MS;
    const postBatchOrBisect = async (batch: GitHubReviewInlineComment[]): Promise<boolean> => {
      if (Date.now() >= fallbackDeadline) {
        return false;
      }
      try {
        await postReview(batch);
        postedCount += batch.length;
        return true;
      } catch (batchError) {
        if ((batchError as { killed?: unknown } | null)?.killed === true) {
          for (const comment of batch) {
            failures.push({ path: comment.path, line: comment.line, reason: "timed out (may have posted)" });
          }
          return false;
        }
        const batchReason = prFailureReason(batchError, undefined, GH_API_TIMEOUT_MS) ?? reason;
        const definiteRejection = isDefiniteInlineRejection(batchError, batchReason);
        if (batch.length === 1 || !definiteRejection) {
          for (const comment of batch) {
            failures.push({ path: comment.path, line: comment.line, reason: batchReason });
          }
          return definiteRejection;
        }
        const mid = Math.ceil(batch.length / 2);
        if (!await postBatchOrBisect(batch.slice(0, mid))) return false;
        return await postBatchOrBisect(batch.slice(mid));
      }
    };
    const mid = Math.ceil(built.payload.comments.length / 2);
    if (await postBatchOrBisect(built.payload.comments.slice(0, mid))) {
      await postBatchOrBisect(built.payload.comments.slice(mid));
    }
    const failureDetails = failures.map((f) => `${f.path}:L${f.line} (${f.reason})`).join("; ");
    const notAttempted = built.payload.comments.length - postedCount - failures.length;
    const notAttemptedNote = notAttempted > 0 ? `; ${notAttempted} not attempted` : "";
    if (postedCount === 0) {
      return {
        ok: false,
        error: `Failed to post PR #${options.target.prNumber} review: ${failureDetails || reason}${notAttemptedNote}`,
      };
    }
    return {
      ok: true,
      kind: "review",
      postedCount,
      skippedDuplicates: built.skippedDuplicates,
      skippedUnlocated: built.skippedUnlocated,
      partial: true,
      message: `Posted ${postedCount} of ${built.payload.comments.length} inline comments to PR #${options.target.prNumber} (${failures.length} failed: ${failureDetails}${notAttemptedNote}).${skippedNote}`,
    };
  }

  const postedCount = built.payload.comments.length;
  return {
    ok: true,
    kind: "review",
    postedCount,
    skippedDuplicates: built.skippedDuplicates,
    skippedUnlocated: built.skippedUnlocated,
    message: `Posted ${postedCount} inline ${postedCount === 1 ? "comment" : "comments"} to PR #${options.target.prNumber}.${skippedNote}`,
  };
}

async function verifyPrHeadMatches(
  ctx: ExtensionContext,
  repoRoot: string,
  prNumber: number,
  expectedHeadSha: string,
): Promise<boolean> {
  const prHead = await fetchPrHeadSha(repoRoot, prNumber);
  if (!prHead.headSha) {
    ctx.ui.notify(prHead.error ?? `Failed to verify PR #${prNumber} head commit via gh.`, "error");
    return false;
  }
  if (prHead.headSha !== expectedHeadSha) {
    ctx.ui.notify(
      `Skipped posting comments to PR #${prNumber}: PR head (${prHead.headSha.slice(0, 7)}) differs from reviewed local HEAD (${expectedHeadSha.slice(0, 7)}). Push or re-review before posting.`,
      "warning",
    );
    return false;
  }
  return true;
}

export async function maybePostPrReviewComments(
  ctx: ExtensionContext,
  commentPrNumber: number,
  completedState: ReviewTodoState,
  reportText: string | undefined,
): Promise<void> {
  if (!completedState.scope) return;
  if (completedState.outcome !== "complete") {
    ctx.ui.notify(`Skipped posting comments to PR #${commentPrNumber}: review outcome is ${completedState.outcome ?? "unknown"}, not complete.`, "warning");
    return;
  }
  if (!reportText) {
    ctx.ui.notify(`Unable to post comments to PR #${commentPrNumber}: no published review report text found.`, "warning");
    return;
  }
  const commentRepoRoot = completedState.scope.repoRoot ?? ctx.cwd;
  const commentHeadSha = completedState.scope.headSha;
  const resolved = await resolvePrRepoTarget(commentRepoRoot, commentPrNumber);
  if (!resolved.target) {
    ctx.ui.notify(resolved.error ?? `Unable to resolve GitHub repository for PR #${commentPrNumber}.`, "error");
    return;
  }
  if (!await verifyPrHeadMatches(ctx, commentRepoRoot, commentPrNumber, commentHeadSha)) {
    return;
  }
  // Clean verdicts skip the review-comment fetch; interactive runs re-check
  // after confirmation and union with the pre-confirm snapshot so the posted
  // set can only shrink (never add unconfirmed comments, never repost duplicates).
  const peeked = buildPrReviewPayload({
    reportText,
    headSha: commentHeadSha,
    target: resolved.target,
    existingComments: [],
  });
  if (peeked.kind === "unparsable") {
    ctx.ui.notify(peeked.error, "warning");
    return;
  }
  const fetched = peeked.kind === "clean"
    ? undefined
    : await fetchExistingPrReviewComments(commentRepoRoot, resolved.target);
  if (fetched?.error) {
    ctx.ui.notify(fetched.error, "error");
    return;
  }
  const built = fetched === undefined ? peeked : buildPrReviewPayload({
    reportText,
    headSha: commentHeadSha,
    target: resolved.target,
    existingComments: fetched.comments ?? [],
  });
  if (built.kind === "unparsable") {
    ctx.ui.notify(built.error, "warning");
    return;
  }
  if (built.kind === "empty") {
    ctx.ui.notify(
      `No new inline comments to post to PR #${commentPrNumber} (${built.skippedDuplicates} duplicate, ${built.skippedUnlocated} without file/line).`,
      "info",
    );
    return;
  }
  if (built.kind === "clean" && completedState.mode !== "full") {
    ctx.ui.notify(
      `Skipped posting clean summary to PR #${commentPrNumber}: a clean verdict requires a full review, not a selected-lens run.`,
      "info",
    );
    return;
  }
  if (built.kind === "clean") {
    const cleanCheck = await hasExistingCleanPrComment(commentRepoRoot, resolved.target);
    if (cleanCheck.error) {
      ctx.ui.notify(cleanCheck.error, "error");
      return;
    }
    if (cleanCheck.duplicate === true) {
      ctx.ui.notify(`Clean review summary already posted to PR #${commentPrNumber}; skipped duplicate.`, "info");
      return;
    }
  }
  const skippedNote = built.kind === "review" && (built.skippedDuplicates > 0 || built.skippedUnlocated > 0)
    ? ` Skipped ${built.skippedDuplicates} duplicate and ${built.skippedUnlocated} without file/line will not be posted.`
    : "";
  const summary = built.kind === "clean"
    ? `Post clean review summary comment to PR #${commentPrNumber} (${resolved.target.owner}/${resolved.target.repo})?`
    : `Post ${built.payload.comments.length} inline ${built.payload.comments.length === 1 ? "comment" : "comments"} to PR #${commentPrNumber} (${resolved.target.owner}/${resolved.target.repo})?${skippedNote}`;
  const confirmed = !ctx.hasUI || await ctx.ui.confirm("Post GitHub PR comments", summary);
  if (!confirmed) {
    ctx.ui.notify(`Skipped posting comments to PR #${commentPrNumber}.`, "info");
    return;
  }
  if (!await verifyPrHeadMatches(ctx, commentRepoRoot, commentPrNumber, commentHeadSha)) {
    return;
  }
  let postExistingComments = fetched?.comments;
  if (built.kind === "clean") {
    const recheck = await hasExistingCleanPrComment(commentRepoRoot, resolved.target);
    if (recheck.error) {
      ctx.ui.notify(recheck.error, "error");
      return;
    }
    if (recheck.duplicate === true) {
      ctx.ui.notify(`Clean review summary already posted to PR #${commentPrNumber}; skipped duplicate.`, "info");
      return;
    }
  } else if (ctx.hasUI) {
    const refetched = await fetchExistingPrReviewComments(commentRepoRoot, resolved.target);
    if (refetched.error) {
      ctx.ui.notify(refetched.error, "error");
      return;
    }
    postExistingComments = [...(fetched?.comments ?? []), ...(refetched.comments ?? [])];
  }
  const posted = await postPrReviewComments({
    repoRoot: commentRepoRoot,
    target: resolved.target,
    headSha: commentHeadSha,
    reportText,
    existingComments: postExistingComments,
    skipCleanDuplicateCheck: true,
  });
  const level = !posted.ok ? "error" : posted.kind === "review" && posted.partial ? "warning" : "info";
  ctx.ui.notify(posted.ok ? posted.message : posted.error, level);
}
