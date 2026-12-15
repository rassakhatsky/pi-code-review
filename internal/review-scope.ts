import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createWriteStream, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRecord, type ReviewTodoScope } from "./review-todos.js";
import { sanitizePromptMultiline, sanitizeReviewPathForPrompt, truncateTextByCodePoints } from "./review-text.js";

export const MAX_INLINE_PR_BODY_CHARS = 5_000;
// Cap how many changed files are listed inline in prompts so very large PRs
// stay within context bounds; all changed files remain in scope.
export const MAX_PROMPT_CHANGED_FILES = 100;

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
  // Bound the prompt listing so very large branches don't inline hundreds of bullets.
  // security: hostile names are display-sanitized; tool paths stay raw.
  const shown = files.slice(0, MAX_PROMPT_CHANGED_FILES).map((file) => sanitizeReviewPathForPrompt(file));
  const rest = count - shown.length;
  const bullets = shown.map((file) => `- ${file}`).join("\n");
  return rest > 0
    ? `these new-commit files:\n${bullets}\n- ... (+${rest} more)`
    : `these new-commit files:\n${bullets}`;
}

const execFileAsync = promisify(execFile);

// Canonical frozen scope lives in review-todos (ReviewTodoScope); the full
// resolved scope only adds run-specific details on top of it.
export type ReviewScope = Omit<ReviewTodoScope, "repoRoot" | "branch" | "mergeBase" | "changedFiles" | "baseRef"> & {
  repoRoot: string;
  branch: string;
  baseRef: string;
  baseBranch?: string;
  mainSha: string;
  headSha: string;
  mergeBase: string;
  diffStat: string;
  changedFiles: readonly string[];
  changedFilesTruncated?: number;
  committedDiff: string | undefined;
  committedDiffBytes: number;
  diffFilePath?: string;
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
  // Bound the re-review listing like the prompt changedFiles cap:
  // the prompt names the first files and counts the rest without materializing the tail.
  const files: string[] = [];
  let total = 0;
  let start = 0;
  while (start < raw.length) {
    const end = raw.indexOf("\0", start);
    const entry = end === -1 ? raw.slice(start) : raw.slice(start, end);
    start = end === -1 ? raw.length : end + 1;
    if (entry.length === 0) continue;
    total += 1;
    if (files.length < MAX_PROMPT_CHANGED_FILES) files.push(entry);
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

export function removeReviewDiffFile(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best-effort temp file cleanup.
  }
}

export async function writeReviewDiffFile(
  cwd: string,
  baseline: string,
  changedFiles: readonly string[],
  diffStat: string,
): Promise<string> {
  const filePath = join(tmpdir(), `pi-code-review-diff-${randomBytes(8).toString("hex")}.diff`);
  const out = createWriteStream(filePath, { mode: 0o600, flags: "wx" });
  const headerLines = [
    `# Changed files (${changedFiles.length}):`,
    ...changedFiles.map((file) => `# - ${sanitizeReviewPathForPrompt(file)}`),
    "",
    ...(diffStat ? ["# Diff stat:", diffStat, ""] : []),
    `# Full diff (${baseline}):`,
    "",
  ];

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        out.destroy();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      out.on("error", fail);
      out.write(headerLines.join("\n"));

      const child = spawn(
        "git",
        ["diff", "--text", "--no-ext-diff", "--no-textconv", baseline],
        { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
      );

      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString("utf8");
      });
      child.on("error", fail);
      child.stdout.pipe(out, { end: false });

      let childCode: number | null | undefined;
      let childSignal: NodeJS.Signals | null = null;
      let stdoutEnded = false;
      const maybeFinish = () => {
        if (settled || childCode === undefined || !stdoutEnded) return;
        if (childCode !== 0 || childSignal !== null) {
          const reason = stderr.trim()
            || (childSignal ? `git diff ${baseline} terminated by ${childSignal}` : `git diff ${baseline} exited with code ${childCode}`);
          fail(new Error(reason));
          return;
        }
        out.end(() => {
          if (settled) return;
          settled = true;
          resolve();
        });
      };

      child.stdout.on("end", () => {
        stdoutEnded = true;
        maybeFinish();
      });
      child.on("close", (code, signal) => {
        childCode = code;
        childSignal = signal;
        maybeFinish();
      });
    });
    return filePath;
  } catch (error) {
    removeReviewDiffFile(filePath);
    throw error;
  }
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
const LOCAL_BRANCH_PREFIX = "refs/heads/";
const REMOTE_REF_PREFIX = "refs/remotes/";

export type ResolvedBaseRef = {
  baseRef: string;
  baseSha: string;
  baseBranch?: string;
};

async function resolveCommitish(repoRoot: string, ref: string): Promise<string | undefined> {
  try {
    return await runGitScopeCommand(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    return undefined;
  }
}

async function resolveSymbolicFullName(repoRoot: string, ref: string): Promise<string | undefined> {
  try {
    const out = await runGitScopeCommand(repoRoot, ["rev-parse", "--symbolic-full-name", ref]);
    return out || undefined;
  } catch {
    return undefined;
  }
}

function remoteBaseRefError(ref: string): Error {
  return new Error(`Remote ref "${ref}" is not allowed for --base; use a local branch, tag, or commit instead.`);
}

export async function resolveBaseRef(repoRoot: string, requestedBase?: string): Promise<ResolvedBaseRef> {
  if (requestedBase !== undefined) {
    if (requestedBase.startsWith("-")) {
      throw new Error(`Invalid --base "${requestedBase}": base ref must not start with "-".`);
    }
    const symbolic = await resolveSymbolicFullName(repoRoot, requestedBase);
    const symbolicRefs = symbolic?.split("\n").filter((line) => line.length > 0) ?? [];
    if (symbolicRefs.some((ref) => ref.startsWith(REMOTE_REF_PREFIX))) {
      throw remoteBaseRefError(requestedBase);
    }
    const resolvedLocalRef = symbolicRefs.some((ref) => ref.startsWith(LOCAL_BRANCH_PREFIX) || ref.startsWith("refs/tags/"));
    if (!resolvedLocalRef && await resolveCommitish(repoRoot, `${REMOTE_REF_PREFIX}${requestedBase}`) !== undefined) {
      throw remoteBaseRefError(requestedBase);
    }
    const baseSha = await resolveCommitish(repoRoot, requestedBase);
    if (baseSha === undefined) {
      throw new Error(`Base ref "${requestedBase}" could not be resolved to a local commit; use a local branch, tag, or commit.`);
    }
    const branchRef = symbolicRefs.find((ref) => ref.startsWith(LOCAL_BRANCH_PREFIX));
    const baseBranch = branchRef?.slice(LOCAL_BRANCH_PREFIX.length);
    return { baseRef: requestedBase, baseSha, ...(baseBranch !== undefined ? { baseBranch } : {}) };
  }

  for (const candidate of ["main", "master"]) {
    const baseSha = await resolveCommitish(repoRoot, `${LOCAL_BRANCH_PREFIX}${candidate}`);
    if (baseSha !== undefined) return { baseRef: candidate, baseSha, baseBranch: candidate };
  }

  let originHead: string | undefined;
  try {
    originHead = await runGitScopeCommand(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  } catch {
    originHead = undefined;
  }
  const originPrefix = "refs/remotes/origin/";
  if (originHead?.startsWith(originPrefix)) {
    const candidate = originHead.slice(originPrefix.length);
    if (candidate.length > 0) {
      const baseSha = await resolveCommitish(repoRoot, `${LOCAL_BRANCH_PREFIX}${candidate}`);
      if (baseSha !== undefined) return { baseRef: candidate, baseSha, baseBranch: candidate };
    }
  }

  throw new Error("No local default branch found (tried main, master, and origin/HEAD); create a local default branch or pass --base <ref>.");
}

async function resolveStaleMainRef(repoRoot: string, baseBranch: string): Promise<string> {
  // Prefer the configured upstream of the local base branch so forks tracking
  // upstream/<base> (not origin/<base>) still get a stale-baseline warning.
  // Local git only; failures fall back to origin/<base>.
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--symbolic-full-name", `${baseBranch}@{upstream}`], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: STALE_MAIN_TIMEOUT_MS,
      maxBuffer: 50 * 1024 * 1024,
    });
    const ref = stdout.trim();
    if (ref.startsWith(REMOTE_REF_PREFIX)) return ref;
  } catch {
    // Fall through to the origin/<base> check.
  }
  return `origin/${baseBranch}`;
}

async function countStaleMainCommits(repoRoot: string, baseBranch: string, ref: string): Promise<{ count: number | undefined; reason?: string }> {
  // undefined count on git failure; otherwise the parsed count (0 when up to date).
  try {
    const { stdout } = await execFileAsync("git", ["rev-list", "--count", `${baseBranch}..${ref}`], {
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

async function resolveStaleMainStatus(repoRoot: string, baseBranch?: string): Promise<{
  staleMainCommits?: number;
  staleMainRef?: string;
  staleMainFailure?: string;
}> {
  if (baseBranch === undefined) return {};
  const fallbackRef = `origin/${baseBranch}`;
  const staleMainUpstream = await resolveStaleMainRef(repoRoot, baseBranch);
  let staleResult = await countStaleMainCommits(repoRoot, baseBranch, staleMainUpstream);
  let staleCount = staleResult.count;
  let staleFailureReason = staleResult.reason;
  let staleRef = staleMainUpstream;
  if (staleCount === undefined && staleMainUpstream !== fallbackRef) {
    // Configured upstream ref never fetched or pruned: fall back to the
    // origin/<base> check instead of silently losing the warning.
    staleResult = await countStaleMainCommits(repoRoot, baseBranch, fallbackRef);
    staleCount = staleResult.count;
    staleFailureReason = staleResult.reason;
    staleRef = fallbackRef;
  }
  if (staleCount === undefined) {
    return { staleMainFailure: staleFailureReason };
  }
  if (staleCount > 0) {
    return {
      staleMainCommits: staleCount,
      staleMainRef: staleRef.replace(/^refs\/remotes\//, ""),
    };
  }
  return {};
}

export async function resolveReviewScope(repoRoot: string, prNumber?: number, currentBranch?: string, requestedBase?: string): Promise<ReviewScope> {
  // Independent reads run together so one slow git call never stacks behind the rest.
  // Start optional PR fetch, HEAD, and branch reads immediately alongside base resolution.
  const prPromise = prNumber !== undefined ? collectPullRequestContext(repoRoot, prNumber) : undefined;
  const headPromise = runGitScopeCommand(repoRoot, ["rev-parse", "HEAD"]);
  const branchPromise = currentBranch !== undefined
    ? Promise.resolve(currentBranch)
    : runGitScopeCommand(repoRoot, ["branch", "--show-current"]);
  // Prevent unhandled rejections if base resolution fails before we await these.
  headPromise.catch(() => {});
  branchPromise.catch(() => {});

  // Base resolution is awaited alone first: only its failure may report a
  // missing local base, so a failing HEAD/branch read cannot be misattributed.
  const { baseRef, baseSha: mainSha, baseBranch } = await resolveBaseRef(repoRoot, requestedBase);
  const staleMainPromise = resolveStaleMainStatus(repoRoot, baseBranch);
  const [branch, headSha] = await Promise.all([branchPromise, headPromise]);
  const baseline = `${mainSha}...${headSha}`;
  const [mergeBase, changedRaw] = await Promise.all([
    runGitScopeCommand(repoRoot, ["merge-base", mainSha, headSha]),
    runGitScopeCommand(repoRoot, ["diff", "--name-only", "-z", baseline], false),
  ]);
  const changedFiles = changedRaw
    .split("\0")
    .filter((file) => file.length > 0);
  const [diffStat, { committedDiff, committedDiffBytes }] = await Promise.all([
    changedFiles.length > 0
      ? runGitScopeCommand(repoRoot, ["diff", "--text", "--no-ext-diff", "--no-textconv", "--stat", baseline])
      : Promise.resolve(""),
    changedFiles.length > 0
      // Fail fast past the inline limit instead of buffering megabytes only to discard them.
      ? collectCommittedDiff(repoRoot, ["diff", baseline], { maxBuffer: REVIEW_INLINE_DIFF_MAX_BUFFER })
      : Promise.resolve({ committedDiff: "", committedDiffBytes: 0 }),
  ]);

  let diffFilePath: string | undefined;
  if (committedDiff === undefined && changedFiles.length > 0) {
    diffFilePath = await writeReviewDiffFile(repoRoot, baseline, changedFiles, diffStat);
  }

  const [{ staleMainCommits, staleMainRef, staleMainFailure }, prResult] = await Promise.all([
    staleMainPromise,
    prPromise ?? Promise.resolve(undefined),
  ]);
  const prContext = prResult?.context;

  return {
    repoRoot,
    branch,
    baseRef,
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    mainSha,
    headSha,
    mergeBase,
    diffStat,
    changedFiles,
    committedDiff,
    committedDiffBytes,
    ...(diffFilePath !== undefined ? { diffFilePath } : {}),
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
