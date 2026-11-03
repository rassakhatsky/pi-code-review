import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isRecord, type ReviewTodoScope } from "./review-todos.js";
import { sanitizePromptMultiline, sanitizeReviewPathForPrompt, truncateTextByCodePoints } from "./review-text.js";

export const MAX_INLINE_PR_BODY_CHARS = 5_000;
// Single cap for in-scope files and prompt naming: one git spawn per file
// per lens stalls very large branches, so review first files and count rest.
export const MAX_REVIEW_CHANGED_FILES = 50;

export function truncatePrBodyForPrompt(body: string): string {
  // security: strip control smuggling before length-capping; newlines stay.
  const clean = sanitizePromptMultiline(body);
  const chars = Array.from(clean);
  if (chars.length <= MAX_INLINE_PR_BODY_CHARS) return clean;
  return `${truncateTextByCodePoints(clean, MAX_INLINE_PR_BODY_CHARS)}\n\u2026(truncated from ${chars.length} chars)`;
}

export function formatIncrementalFiles(list: { files: readonly string[]; total: number } | undefined): string {
  if (list === undefined) return "files changed by the new commits";
  const { files, total: count } = list;
  if (files.length === 0 && count === 0) return "files changed by the new commits (empty range)";
  // Bound the prompt like the 50-file changedFiles scope cap: one git spawn
  // per file per lens stalls very large branches, so name the first files
  // and count the rest instead of inlining hundreds of bullets.
  // security: hostile names are display-sanitized; tool paths stay raw.
  const shown = files.slice(0, MAX_REVIEW_CHANGED_FILES).map((file) => sanitizeReviewPathForPrompt(file));
  const rest = count - shown.length;
  const bullets = shown.map((file) => `- ${file}`).join("\n");
  return rest > 0
    ? `these new-commit files:\n${bullets}\n- ... (+${rest} more)`
    : `these new-commit files:\n${bullets}`;
}

const execFileAsync = promisify(execFile);

// Canonical frozen scope lives in review-todos (ReviewTodoScope); the full
// resolved scope only adds run-specific details on top of it.
export type ReviewScope = Omit<ReviewTodoScope, "repoRoot" | "branch" | "mergeBase" | "changedFiles"> & {
  repoRoot: string;
  branch: string;
  mainSha: string;
  headSha: string;
  mergeBase: string;
  diffStat: string;
  changedFiles: readonly string[];
  changedFilesTruncated?: number;
  committedDiff: string | undefined;
  committedDiffBytes: number;
  staleMainCommits?: number;
  staleMainRef?: string;
  staleMainFailureReason?: string;
  newCommitsOnly?: boolean;
  lastReviewedHead?: string;
  incrementalDiff?: string;
  incrementalDiffBytes?: number;
  incrementalFileList?: { files: readonly string[]; total: number };
  prNumber?: number;
  prTitle?: string;
  prBody?: string;
  prBaseRefName?: string;
  prContextAvailable?: boolean;
  prFailureReason?: string;
};

const MAX_INLINE_REVIEW_DIFF_BYTES = 120_000;
export const REVIEW_INLINE_DIFF_MAX_BUFFER = MAX_INLINE_REVIEW_DIFF_BYTES + 4096;
export const REVIEW_SCOPE_GIT_MAX_BUFFER = 50 * 1024 * 1024;
export const PR_CONTEXT_TIMEOUT_MS = 15_000;

async function runGitScopeCommand(cwd: string, args: string[], trimOutput = true) {
  // Async so slow local git never freezes the TUI event loop.
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: REVIEW_SCOPE_GIT_MAX_BUFFER,
  });
  return trimOutput ? stdout.trim() : stdout;
}

// File list for the new-commits range of a re-review, so the prompt can name
// the files the new commits touch instead of only saying "prioritize".
export async function collectChangedFileList(cwd: string, fromSha: string, toSha: string): Promise<{ files: readonly string[]; total: number }> {
  const raw = await runGitScopeCommand(cwd, ["diff", "--name-only", "-z", `${fromSha}..${toSha}`], false);
  // Bound the re-review listing like the 50-file changedFiles scope cap:
  // the prompt names 50 and counts the rest, so keep 50 and count the
  // total by scanning NUL separators without materializing the tail.
  const files: string[] = [];
  let total = 0;
  let start = 0;
  while (start < raw.length) {
    const end = raw.indexOf("\0", start);
    const entry = end === -1 ? raw.slice(start) : raw.slice(start, end);
    start = end === -1 ? raw.length : end + 1;
    if (entry.length === 0) continue;
    total += 1;
    if (files.length < MAX_REVIEW_CHANGED_FILES) files.push(entry);
  }
  return { files, total };
}

export async function collectCommittedDiff(cwd: string, args: string[], options?: { maxBuffer?: number }) {
  const maxBuffer = options?.maxBuffer ?? REVIEW_SCOPE_GIT_MAX_BUFFER;
  // Pin content rendering so repo-controlled `.gitattributes` cannot hide
  // reviewed content: `-diff` would render backdoored files as
  // "Binary files differ", while `diff=` / textconv drivers could run
  // attacker-chosen filters. `--text` forces text output, the `no-*`
  // flags ignore external drivers. `--name-only` listings stay unpinned.
  const pinnedArgs = args[0] === "diff" && !args.includes("--name-only")
    ? ["diff", ...["--text", "--no-ext-diff", "--no-textconv"].filter((flag) => !args.includes(flag)), ...args.slice(1)]
    : args;
  let output: Buffer;
  try {
    ({ stdout: output } = await execFileAsync("git", pinnedArgs, {
      cwd,
      timeout: 120_000,
      maxBuffer,
      encoding: "buffer",
    }));
  } catch (error) {
    // Huge diffs exceed the spawn buffer; degrade to per-file review_diff
    // instead of failing the whole review.
    if (error instanceof Error && (error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { committedDiff: undefined, committedDiffBytes: maxBuffer + 1 };
    }
    const stderrRaw = error instanceof Error && "stderr" in error
      ? (error as { stderr?: unknown }).stderr
      : undefined;
    const stderr = (typeof stderrRaw === "string"
      ? stderrRaw
      : stderrRaw instanceof Uint8Array ? Buffer.from(stderrRaw).toString("utf8") : "").trim();
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    throw new Error(detail || `git ${args.join(" ")} failed`, { cause: error });
  }
  const committedDiffBytes = output.byteLength;
  if (committedDiffBytes > MAX_INLINE_REVIEW_DIFF_BYTES) {
    return { committedDiff: undefined, committedDiffBytes };
  }
  return { committedDiff: output.toString("utf8"), committedDiffBytes };
}

export function formatReviewDiffSize(bytes: number): string {
  // Degraded fetches report a lower bound (the spawn buffer gave up), never an exact total.
  return bytes > MAX_INLINE_REVIEW_DIFF_BYTES ? `over ${MAX_INLINE_REVIEW_DIFF_BYTES} bytes` : `${bytes} bytes`;
}

export function reviewScopeIdentity(scope: Pick<ReviewScope, "mainSha" | "headSha"> & { changedFiles: readonly string[] }): string {
  return createHash("sha256")
    .update(scope.mainSha)
    .update("\0")
    .update(scope.headSha)
    .update("\0")
    .update(scope.changedFiles.join("\0"))
    .digest("hex");
}

type ReviewPrExecError = Error & { code?: unknown; signal?: unknown; stderr?: unknown; killed?: unknown };

export function prFailureReason(error: unknown, parseError?: unknown, timeoutMs = PR_CONTEXT_TIMEOUT_MS): string | undefined {
  if (error instanceof Error) {
    const execError = error as ReviewPrExecError;
    const stderr = typeof execError.stderr === "string" ? execError.stderr.trim() : "";
    // Code-point safe: a UTF-16 slice could halve a surrogate pair.
    if (stderr) return truncateTextByCodePoints(stderr, 200);
    // A killed child here is our own timeout; name it instead of reporting the
    // bare signal, which reads like a crash or an external kill.
    if (execError.killed) return `timed out after ${timeoutMs}ms`;
    if (typeof execError.signal === "string") return `signal ${execError.signal}`;
    if (typeof execError.code === "number" && execError.code !== 0) return `exit ${execError.code}`;
    return truncateTextByCodePoints(error.message, 200);
  }
  return parseError instanceof Error ? truncateTextByCodePoints(parseError.message, 200) : undefined;
}

async function collectPullRequestContext(repoRoot: string, prNumber: number): Promise<{ context?: { title?: string; body?: string; baseRefName?: string }; reason?: string }> {
  let stdout: string;
  try {
    // PR context is optional enrichment; await it without blocking the event loop so a hung network never freezes the TUI.
    ({ stdout } = await execFileAsync("gh", ["pr", "view", String(prNumber), "--json", "title,body,baseRefName"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: PR_CONTEXT_TIMEOUT_MS,
      maxBuffer: 50 * 1024 * 1024,
    }));
  } catch (error) {
    return { reason: prFailureReason(error) };
  }
  try {
    const parsed = JSON.parse(stdout);
    if (!isRecord(parsed)) return { reason: "unparseable response" };
    return {
      context: {
        title: typeof parsed.title === "string" ? parsed.title : undefined,
        body: typeof parsed.body === "string" ? parsed.body : undefined,
        baseRefName: typeof parsed.baseRefName === "string" ? parsed.baseRefName : undefined,
      },
    };
  } catch (error) {
    return { reason: prFailureReason(undefined, error) };
  }
}

const STALE_MAIN_TIMEOUT_MS = 15_000;

async function resolveStaleMainRef(repoRoot: string): Promise<string> {
  // Prefer the configured upstream of local main so forks tracking
  // upstream/main (not origin/main) still get a stale-baseline warning.
  // Local git only; failures fall back to the legacy origin/main check.
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--symbolic-full-name", "main@{upstream}"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: STALE_MAIN_TIMEOUT_MS,
      maxBuffer: 50 * 1024 * 1024,
    });
    const ref = stdout.trim();
    if (ref.startsWith("refs/remotes/")) return ref;
  } catch {
    // Fall through to the legacy origin/main check.
  }
  return "origin/main";
}

async function countStaleMainCommits(repoRoot: string, ref: string): Promise<{ count: number | undefined; reason?: string }> {
  // undefined count on git failure; otherwise the parsed count (0 when up to date).
  try {
    const { stdout } = await execFileAsync("git", ["rev-list", "--count", `main..${ref}`], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: STALE_MAIN_TIMEOUT_MS,
      maxBuffer: 50 * 1024 * 1024,
    });
    const count = Number(stdout.trim());
    if (!Number.isInteger(count) || count < 0) return { count: undefined, reason: "unparseable response" };
    return { count };
  } catch (error) {
    return { count: undefined, reason: staleMainFailureReason(error) };
  }
}

export function staleMainFailureReason(error: unknown): string | undefined {
  return prFailureReason(error, undefined, STALE_MAIN_TIMEOUT_MS);
}

export async function resolveReviewScope(repoRoot: string, prNumber?: number, currentBranch?: string): Promise<ReviewScope> {
  // Independent reads run together so one slow git call never stacks behind the rest.
  // Main is read alone: only its failure may report a missing local main, so a
  // failing HEAD/branch read can never be misattributed to refs/heads/main.
  let mainSha: string;
  try {
    mainSha = await runGitScopeCommand(repoRoot, ["rev-parse", "--verify", "refs/heads/main^{commit}"]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/refs\/heads\/main|unknown revision|bad revision|Needed a single revision/i.test(detail)) {
      throw new Error(`Local main branch is missing (refs/heads/main not found); create local main before running /code-review. (${detail})`, { cause: error });
    }
    throw error;
  }
  // The handler already resolved the branch for model setup; reuse it so the
  // hot path skips a duplicate `git branch --show-current` spawn. Undefined
  // (setup git failed) falls back to resolving here, as before.
  const [branch, headSha] = currentBranch !== undefined
    ? [currentBranch, await runGitScopeCommand(repoRoot, ["rev-parse", "HEAD"])]
    : await Promise.all([
      runGitScopeCommand(repoRoot, ["branch", "--show-current"]),
      runGitScopeCommand(repoRoot, ["rev-parse", "HEAD"]),
    ]);
  const baseline = `${mainSha}...${headSha}`;
  const [mergeBase, changedRaw] = await Promise.all([
    runGitScopeCommand(repoRoot, ["merge-base", mainSha, headSha]),
    runGitScopeCommand(repoRoot, ["diff", "--name-only", "-z", baseline], false),
  ]);
  const changedFiles = changedRaw
    .split("\0")
    .filter((file) => file.length > 0);
  // Bound per-file review_diff fan-out: one git spawn per file per lens would
  // stall very large branches, so review the first files and say so.
  const changedFilesTruncated = changedFiles.length > MAX_REVIEW_CHANGED_FILES
    ? changedFiles.length - MAX_REVIEW_CHANGED_FILES
    : 0;
  // Stat is only buffered for reviewable branches; a huge branch refuses
  // below, so never pay stat cost on the path that always throws.
  const diffStat = changedFilesTruncated > 0
    ? ""
    : await runGitScopeCommand(repoRoot, ["diff", "--text", "--no-ext-diff", "--no-textconv", "--stat", baseline]);
  const scopedChangedFiles = changedFilesTruncated > 0
    ? changedFiles.slice(0, MAX_REVIEW_CHANGED_FILES)
    : changedFiles;
  // Refusal is unconditional when truncated, so never buffer the
  // full diff first; a huge branch would waste memory or throw maxBuffer
  // instead of reaching the clean reviewer-coverage refusal.
  const { committedDiff, committedDiffBytes } = changedFilesTruncated > 0
    // Degraded lower bound like collectCommittedDiff: the diff was never
    // measured, so report over the inline limit instead of 0 bytes.
    ? { committedDiff: undefined, committedDiffBytes: MAX_INLINE_REVIEW_DIFF_BYTES + 1 }
    : scopedChangedFiles.length > 0
      // Fail fast past the inline limit instead of buffering megabytes only to discard them.
      ? await collectCommittedDiff(repoRoot, ["diff", baseline], { maxBuffer: REVIEW_INLINE_DIFF_MAX_BUFFER })
      : { committedDiff: "", committedDiffBytes: 0 };

  let staleMainCommits: number | undefined;
  let staleMainRef: string | undefined;
  // Start the optional PR fetch alongside the stale-main checks so a slow
  // network never waits on local git, and local git never blocks the loop.
  const prPromise = prNumber !== undefined ? collectPullRequestContext(repoRoot, prNumber) : undefined;
  const staleMainUpstream = await resolveStaleMainRef(repoRoot);
  let staleResult = await countStaleMainCommits(repoRoot, staleMainUpstream);
  let staleCount = staleResult.count;
  let staleFailureReason = staleResult.reason;
  let staleRef = staleMainUpstream;
  if (staleCount === undefined && staleMainUpstream !== "origin/main") {
    // Configured upstream ref never fetched or pruned: fall back to the
    // legacy origin/main check instead of silently losing the warning.
    staleResult = await countStaleMainCommits(repoRoot, "origin/main");
    staleCount = staleResult.count;
    staleFailureReason = staleResult.reason;
    staleRef = "origin/main";
  }
  let staleMainFailure: string | undefined;
  if (staleCount === undefined) {
    staleMainFailure = staleFailureReason;
  }
  if (staleCount !== undefined && staleCount > 0) {
    staleMainCommits = staleCount;
    staleMainRef = staleRef.replace(/^refs\/remotes\//, "");
  }

  const prResult = prPromise ? await prPromise : undefined;
  const prContext = prResult?.context;

  return {
    repoRoot,
    branch,
    mainSha,
    headSha,
    mergeBase,
    diffStat,
    changedFiles: scopedChangedFiles,
    ...(changedFilesTruncated > 0 ? { changedFilesTruncated } : {}),
    committedDiff,
    committedDiffBytes,
    staleMainCommits,
    staleMainRef,
    ...(staleMainFailure !== undefined ? { staleMainFailureReason: staleMainFailure } : {}),
    prNumber,
    prTitle: prContext?.title,
    prBody: prContext?.body,
    prBaseRefName: prContext?.baseRefName,
    prContextAvailable: prContext !== undefined,
    prFailureReason: prResult?.reason,
  };
}
