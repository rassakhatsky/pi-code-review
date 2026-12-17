import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_PROMPT_CHANGED_FILES } from "./review-scope.js";
import {
  collectInvalidReviewFixEnvWarnings,
  findInvalidReviewFields,
  getReviewSettingsTrackingAsync,
  readReviewSettingsFileWithStatus,
  resolveReviewFixDefaults,
  reviewTrackedFixWarning,
  REVIEW_SETTINGS_RELATIVE_PATH,
  type ReviewFixLanding,
  type ReviewFixSelection,
  type ReviewSettingsFile,
  type ReviewSettingsTracking,
} from "./review-agent-settings.js";
import { resolveRepoRootAsync } from "./review-git-exclude.js";
import { REVIEW_DIFF_TRUNCATED_SIGNAL } from "./review-git-scope-guard.js";
import { isRecord, REVIEW_TODO_ENTRY, type ReviewTodoState } from "./review-todos.js";
import { sanitizeReviewPathForPrompt, truncateTextByCodePoints } from "./review-text.js";
import {
  extractPublishedReviewFindingsSection,
  findPublishedReviewFindingsHeader,
  PUBLISHED_FINDINGS_ENTRY_PATTERN,
  publishedReviewFindingsCount,
  splitReviewEntryBlocks,
} from "./review-report-parse.js";
import { parseFixFindingEntries, promptReviewFixSelection } from "./review-fix-select.js";

const execFileAsync = promisify(execFile);

// Fix dispatch is fire-and-forget with no turn lease. The unstaged commit
// block clears on turn settlement, session events, or the next /code-review
// run (reset while idle before dispatching); a rejected dispatch releases
// it below. No timers here: a wall-clock bound cannot tell a slow fix turn
// from a dispatch that never started, and global timer mocks race under
// parallel test files.

// Fix mode embeds the last published report so a fresh or compacted session
// does not guess fixes from the checklist alone.
export const MAX_FIX_REPORT_CHARS = 8_000;
const MAX_FIX_OVERVIEW_CHARS = 2_000;

// Truncated review_diff coverage settles as `incomplete` with the partial
// coverage signal on the validate row. Those reviews stay unfixable even
// though other incomplete states are fixable: the tail was never reviewed,
// so applying fixes would mutate the tree from a partial report.
export function isTruncationIncompleteReview(state: ReviewTodoState): boolean {
  return state.items.some((item) => item.detail?.includes(REVIEW_DIFF_TRUNCATED_SIGNAL) ?? false);
}

export function extractFixReportOverview(report: string): string | undefined {
  // Fix mode keeps tail findings; prepend the short Code overview section so
  // the fixer still sees what changed without the full head cost. Accept the
  // numbered and suffixed headings reports actually use. Bold terminators
  // accept the same bounded Findings suffix as review-todos, so
  // "**Findings** (1 blocking)" still terminates without treating prose like
  // "**Findings** — the two blockers" as a header.
  const match = /^(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?|\d+\.[ \t]+)?(?:\*\*)?Code overview(?:[ \t]*[:\-(–—][^*\n]*)?(?:\*\*)?[ \t]*\n([\s\S]*?)^(?:#{1,6}[ \t]+|\d+\.[ \t]+\*\*[^*\n]+\*\*(?:[ \t]*[:\-(–—][ \t]*(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:issues?|comments?|findings?))?|issues?|comments?|findings?)?|none|no[ \t]+(?:issues?|findings?))?[ \t]*\)?)?[ \t]*$|\*\*[^*\n]+\*\*(?:[ \t]*[:\-(–—][ \t]*(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:issues?|comments?|findings?))?|issues?|comments?|findings?)?|none|no[ \t]+(?:issues?|findings?))?[ \t]*\)?)?[ \t]*$)/im.exec(report);
  const overview = match?.[1]?.trim();
  if (!overview) return undefined;
  return Array.from(overview).length > MAX_FIX_OVERVIEW_CHARS ? `${truncateTextByCodePoints(overview, MAX_FIX_OVERVIEW_CHARS)}\n…` : overview;
}

async function readGitRevision(repoRoot: string, args: readonly string[]): Promise<string | undefined> {
  try {
    // Async so slow local git never freezes the TUI event loop.
    const { stdout } = await execFileAsync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: 15_000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function readCurrentFixBaseline(repoRoot: string, baseRef?: string, baseBranch?: string): Promise<{ headSha?: string; mainSha?: string }> {
  // Resolve the base the same way review-time resolution did: branch bases
  // via refs/heads/<branch>, other bases (tag/SHA/relative) plainly, and
  // legacy scopes (no recorded base) via refs/heads/main. Branch-first for
  // every base would misread a tag that shares a branch's name.
  const baseRevision = baseBranch !== undefined ? `refs/heads/${baseBranch}` : baseRef ?? "refs/heads/main";
  // The two reads are independent, so run them concurrently; each failure
  // still maps to an absent SHA instead of failing the other read.
  const [headSha, mainSha] = await Promise.all([
    readGitRevision(repoRoot, ["rev-parse", "HEAD"]),
    readGitRevision(repoRoot, ["rev-parse", "--verify", `${baseRevision}^{commit}`]),
  ]);
  return { headSha, mainSha };
}

async function readWorkingTreeStatus(repoRoot: string, trackedOnly = false): Promise<string | undefined> {
  try {
    // Untracked files cannot mix into tracked hunks or `git diff`, so the
    // unstaged path ignores them; the per-fix-commit path keeps the full
    // status because a fixer running `git add .` could sweep them in.
    const args = trackedOnly ? ["status", "--porcelain", "--untracked-files=no"] : ["status", "--porcelain"];
    const { stdout } = await execFileAsync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: 15_000 });
    return stdout;
  } catch {
    return undefined;
  }
}

// Length-capped fix prompt that keeps whole finding entries instead of a
// halved middle; capped-out entries are counted so the fixer reports them as
// unapplied. When no entry fits, keep a truncated head of the first entry
// instead of dispatching a zero-finding prompt.
export function buildTruncatedFixReport(report: string, options?: { omittedTrailer?: string }): { text: string; keptEntries: number; omittedEntries: number; unparsed: boolean } {
  // Bound the overview scan: headings live at the head, so the first 64k
  // chars are plenty and the lazy regex never scans a huge tail.
  const overview = extractFixReportOverview(report.slice(0, 64 * 1024));
  const overviewText = overview ? `Code overview (from full report):\n${overview}\n\n` : "";
  const findings = extractPublishedReviewFindingsSection(report);
  const omittedTrailer = options?.omittedTrailer ?? "report each as left unapplied with its subject";
  const blocks = (findings === undefined ? [] : splitReviewEntryBlocks(findings, PUBLISHED_FINDINGS_ENTRY_PATTERN))
    .map((block) => block.trim()).filter((block) => block.length > 0);
  const totalChars = Array.from(report).length;
  if (blocks.length === 0) {
    const chars = Array.from(report);
    // Unparsed reports keep head plus tail against the remaining budget
    // after the overview, so the prompt stays near the cap instead of ~10KB over it.
    const remaining = Math.max(0, MAX_FIX_REPORT_CHARS - Array.from(overviewText).length);
    const half = Math.ceil(remaining / 2);
    return {
      text: `${overviewText}…(middle omitted, truncated from ${chars.length} chars)\n${chars.slice(0, half).join("")}…\n${chars.slice(chars.length - (remaining - half)).join("")}`,
      keptEntries: 0,
      omittedEntries: 0,
      unparsed: true,
    };
  }
  const kept: string[] = [];
  let omitted = 0;
  // Reserve room for the omission trailer so the prompt stays near the cap.
  let used = Array.from(overviewText).length + 100;
  for (const block of blocks) {
    const blockLength = Array.from(block).length + 2;
    if (used + blockLength <= MAX_FIX_REPORT_CHARS) {
      kept.push(block);
      used += blockLength;
    } else {
      omitted += 1;
    }
  }
  if (kept.length === 0) {
    // Never dispatch a 0-finding --fix prompt: keep a truncated head of the
    // first finding so the fix turn still sees the report's top entry.
    const firstChars = Array.from(blocks[0]!);
    const prefixLength = Math.max(0, MAX_FIX_REPORT_CHARS - used - 1);
    kept.push(`${firstChars.slice(0, prefixLength).join("")}…`);
    omitted = blocks.length - 1;
  }
  const omittedNote = omitted > 0 ? `\n\n…(${omitted} of ${blocks.length} entries omitted for length; ${omittedTrailer})` : "";
  return {
    text: `${overviewText}${kept.join("\n\n")}${omittedNote}\n\n(truncated from ${totalChars} chars)`,
    keptEntries: kept.length,
    omittedEntries: omitted,
    unparsed: false,
  };
}

export function assistantMessageText(message: Record<string, unknown> | undefined): string | undefined {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "")
    .join("\n");
}

/** Index of the newest persisted review checklist, or -1 when absent. */
export function findLatestReviewTodoIndex(entries: readonly unknown[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    // SAFETY: session entries are untyped at the boundary; narrow to custom type shape before use.
    const entry = entries[index] as { type?: string; customType?: string } | null | undefined;
    if (entry?.type === "custom" && entry.customType === REVIEW_TODO_ENTRY) return index;
  }
  return -1;
}

export function lastPublishedReviewReport(ctx: ExtensionContext): string | undefined {
  const entries = ctx.sessionManager.getBranch();
  const todoIndex = findLatestReviewTodoIndex(entries);
  if (todoIndex < 0) return undefined;

  const reportTextAt = (index: number): string | undefined => {
    // SAFETY: session entries are untyped at the boundary; narrow to message shape before use.
    const entry = entries[index] as unknown as { type?: string; message?: unknown } | null | undefined;
    if (entry?.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") return undefined;
    const text = assistantMessageText(entry.message);
    // Follow-up chat after the review must not pose as the report:
    // only return a message shaped like a published review report
    // (a Findings header), even when the findings count is not machine-readable.
    return text !== undefined && findPublishedReviewFindingsHeader(text) ? text : undefined;
  };

  // A report published after an early/incomplete checklist finalization is in
  // the same turn. Stop the post-todo scan at the next user message so later
  // follow-up chat cannot supersede the review report.
  let postTodoEnd = entries.length;
  for (let index = todoIndex + 1; index < entries.length; index += 1) {
    // SAFETY: session entries are untyped at the boundary; narrow to message shape before use.
    const entry = entries[index] as unknown as { type?: string; message?: unknown } | null | undefined;
    if (entry?.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
      postTodoEnd = index;
      break;
    }
  }
  for (let index = postTodoEnd - 1; index > todoIndex; index -= 1) {
    const report = reportTextAt(index);
    if (report !== undefined) return report;
  }
  for (let index = todoIndex - 1; index >= 0; index -= 1) {
    const report = reportTextAt(index);
    if (report !== undefined) return report;
  }
  return undefined;
}

export type ReusableReviewReportRefusals = {
  noReport: string;
  unparsableFindingsCount: string;
};

// Shared gate for --fix and --reviewer: both reuse the last published report
// and must agree on when it is unusable, so the checks cannot drift.
export function loadReusableReviewReport(
  ctx: ExtensionContext,
  completed: Pick<ReviewTodoState, "findingsCount">,
  refusals: ReusableReviewReportRefusals,
): { report: string; effectiveFindingsCount: number | undefined } | undefined {
  // A fresh or compacted session has no report in model context; refuse
  // rather than let the caller guess from the checklist alone.
  // security: never trust the persisted count alone — a lying `report`
  // detail could otherwise suppress real blockers with "no findings".
  const report = lastPublishedReviewReport(ctx);
  if (report === undefined) {
    ctx.ui.notify(refusals.noReport, "warning");
    return undefined;
  }
  // Single source of truth is the report text the caller sees. Re-derive
  // the count and refuse to let a mismatched checklist count drive branches.
  const textFindingsCount = publishedReviewFindingsCount(report);
  if (textFindingsCount === undefined && completed.findingsCount !== undefined && findPublishedReviewFindingsHeader(report) !== null) {
    // A Findings header with an unparsable count leaves a claimed checklist
    // count unconfirmed: it may be lying, so stop instead of trusting it.
    // A fully unknown count still proceeds for the caller to decide.
    ctx.ui.notify(refusals.unparsableFindingsCount, "warning");
    return undefined;
  }
  if (textFindingsCount !== undefined && textFindingsCount !== completed.findingsCount) {
    ctx.ui.notify(
      `Review findings count mismatch (checklist says ${completed.findingsCount ?? "unknown"}, report text has ${textFindingsCount}); using the report text.`,
      "warning",
    );
  }
  return { report, effectiveFindingsCount: textFindingsCount ?? completed.findingsCount };
}

export type ReviewFixCliOverrides = {
  landing?: ReviewFixLanding;
  selection?: ReviewFixSelection;
};

export type ReviewFixFileResolution =
  | { kind: "disk" }
  | { kind: "absent" }
  | { kind: "snapshot"; file: ReviewSettingsFile };

export type ReviewFixModeOverrides = {
  env?: Readonly<Record<string, string | undefined>>;
  // Undefined resolution reads from disk; absent skips disk I/O entirely.
  fileResolution?: ReviewFixFileResolution;
  tracking?: ReviewSettingsTracking;
  cli?: ReviewFixCliOverrides;
};

export function shouldAutoFixAfterReview(
  state: ReviewTodoState | undefined,
  defaults: { autoFix: boolean },
  noAutoFix?: boolean,
): boolean {
  if (noAutoFix) return false;
  if (!defaults.autoFix) return false;
  if (!state || state.active || state.outcome !== "complete" || !state.scope) return false;
  return true;
}

export async function runReviewFixMode(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: ReviewTodoState | undefined,
  onFixDispatch?: (unstaged: boolean) => void,
  fixOverrides?: ReviewFixModeOverrides,
): Promise<boolean> {
  const completed = state
    && !state.active
    && (state.outcome === "complete" || state.outcome === "incomplete")
    && state.scope
    ? state
    : undefined;
  if (!completed?.scope) {
    ctx.ui.notify("No completed review to fix; run /code-review first.", "warning");
    return false;
  }
  if (isTruncationIncompleteReview(completed)) {
    ctx.ui.notify("Last review has incomplete diff coverage (truncated review_diff tail was never fetched); rerun /code-review with full coverage before --fix.", "warning");
    return false;
  }
  if (completed.outcome !== "complete") {
    ctx.ui.notify("Last review ended incomplete; applying validated fixes from the published report.", "warning");
  }
  const fixScope = completed.scope;
  const fixBaseLabel = fixScope.baseRef ?? "main";
  // Warn when HEAD or the local base moved since the review, but proceed so local
  // workflows (such as committing unrelated WIP or manual fixes before --fix)
  // are not blocked. The warning is emitted after the remaining gates so it
  // cannot promise a dispatch that a later check refuses. The fix prompt
  // includes the current SHAs so the fixer verifies each finding against the
  // current working tree.
  let fixRepoRoot: string | undefined;
  try {
    fixRepoRoot = fixScope.repoRoot ?? await resolveRepoRootAsync(ctx.cwd);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    return false;
  }
  if (!fixRepoRoot) {
    ctx.ui.notify("Not a git repository; run /code-review inside a git working tree.", "warning");
    return false;
  }
  let fixBaseline = await readCurrentFixBaseline(fixRepoRoot, fixScope.baseRef, fixScope.baseBranch);
  if (fixBaseline.headSha === undefined || fixBaseline.mainSha === undefined) {
    ctx.ui.notify(`Could not verify HEAD and local ${fixBaseLabel}; rerun /code-review before --fix.`, "warning");
    return false;
  }
  const reusable = loadReusableReviewReport(ctx, completed, {
    noReport: "No published review report found in this session; rerun /code-review before --fix.",
    unparsableFindingsCount: "Review report Findings count could not be parsed; rerun /code-review before --fix.",
  });
  if (!reusable) return false;
  const lastReport = reusable.report;
  const effectiveFindingsCount = reusable.effectiveFindingsCount;
  // Effective landing is CLI once, then env, then repo file, then the
  // safe default (unstaged). Configured answers skip their prompts;
  // unconfigured paths keep the ask/stop behavior.
  const fixEnv = fixOverrides?.env ?? process.env;
  const fileResolution = fixOverrides?.fileResolution;
  let fixFile: ReviewSettingsFile | undefined;
  let fixRecord: Readonly<Record<string, unknown>> | undefined;
  if (fileResolution !== undefined && fileResolution.kind !== "disk") {
    if (fileResolution.kind === "snapshot") {
      // Trusted: the settlement snapshot comes from a normalized file read
      // whose raw disk problems were already warned at settlement, so
      // there is nothing snapshot-visible left to validate here.
      fixFile = fileResolution.file;
    }
    // Absent skips disk I/O entirely: nothing on disk to validate.
  } else {
    const fixStatus = readReviewSettingsFileWithStatus(fixRepoRoot);
    if (fixStatus.status === "unreadable") {
      ctx.ui.notify(`Review settings file ${REVIEW_SETTINGS_RELATIVE_PATH} is unreadable (corrupt or invalid); falling back to safe defaults until fixed.`, "warning");
    }
    fixFile = fixStatus.file;
    fixRecord = fixStatus.record;
  }
  const fixTracking = fixOverrides?.tracking ?? await getReviewSettingsTrackingAsync(fixRepoRoot);
  for (const warning of collectInvalidReviewFixEnvWarnings(fixEnv)) {
    ctx.ui.notify(warning, "warning");
  }
  if (fileResolution === undefined || fileResolution.kind === "disk") {
    const invalidFix = findInvalidReviewFields(fixRecord).fix;
    if (invalidFix.length > 0) {
      ctx.ui.notify(`Review settings file has unrecognized fix defaults for ${invalidFix.join(", ")}; falling back to safe defaults until fixed.`, "warning");
    }
  }
  const fixTrackingWarning = reviewTrackedFixWarning(fixTracking, fixFile);
  if (fixTrackingWarning) ctx.ui.notify(fixTrackingWarning, "warning");
  const fixDefaults = resolveReviewFixDefaults(fixEnv, fixFile, fixTracking);
  const fixCli = fixOverrides?.cli;
  const effectiveLanding = fixCli?.landing ?? fixDefaults.landing;
  const effectiveLandingConfigured = fixCli?.landing !== undefined || fixDefaults.landingConfigured;
  const effectiveSelection = fixCli?.selection ?? fixDefaults.selection;
  if (effectiveFindingsCount === 0) {
    ctx.ui.notify("Last review reported no findings to fix.", "info");
    return false;
  }
  let reportToFix = lastReport;
  let partialSelection = false;
  if (effectiveSelection === "select" && ctx.mode === "tui") {
    const entries = parseFixFindingEntries(lastReport);
    if (entries.length === 0) {
      ctx.ui.notify("Could not parse individual findings for selection; applying all findings from the report.", "warning");
    } else {
      const selectedEntries = await promptReviewFixSelection(ctx, entries);
      if (selectedEntries === undefined) return false;
      if (selectedEntries.length === 0) {
        ctx.ui.notify("No findings selected; nothing to fix.", "info");
        return false;
      }
      if (selectedEntries.length < entries.length) {
        partialSelection = true;
        const overview = extractFixReportOverview(lastReport.slice(0, 64 * 1024));
        const overviewSection = overview ? `## Code overview\n${overview}\n\n` : "";
        reportToFix = `${overviewSection}## Findings (${selectedEntries.length})\n\nSelected ${selectedEntries.length} of ${entries.length} report findings.\n\n${selectedEntries.map((entry) => entry.block).join("\n\n")}`;
      }
    }
  }
  // A long report is entry-capped, never middle-halved: capped-out entries
  // are counted so the fixer reports them as unapplied, not fixed.
  const fixReportTruncated = Array.from(reportToFix).length > MAX_FIX_REPORT_CHARS;
  let fixReport = reportToFix;
  let omittedFixEntries = 0;
  let fixReportUnparsed = false;
  if (fixReportTruncated) {
    const truncated = buildTruncatedFixReport(reportToFix);
    fixReport = truncated.text;
    omittedFixEntries = truncated.omittedEntries;
    fixReportUnparsed = truncated.unparsed;
    ctx.ui.notify(
      truncated.unparsed
        ? `Review report exceeds ${MAX_FIX_REPORT_CHARS} chars and its entries could not be parsed; the fix prompt keeps head plus tail with the Code overview excerpt when present.`
        : `Review report exceeds ${MAX_FIX_REPORT_CHARS} chars; the fix prompt keeps the Code overview plus ${truncated.keptEntries} of ${truncated.keptEntries + truncated.omittedEntries} finding entries.`,
      "warning",
    );
  }
  let fixCommitPerFinding = false;
  if (effectiveLandingConfigured) {
    fixCommitPerFinding = effectiveLanding === "per-fix-commit";
  } else if (ctx.hasUI) {
    const fixCommitChoice = await ctx.ui.select("How should review fixes land?", [
      "Leave fixes unstaged",
      "Commit each fix as you go (one commit per fix)",
    ]);
    if (fixCommitChoice === undefined) return false;
    fixCommitPerFinding = fixCommitChoice.startsWith("Commit each fix");
  }
  if (fixCommitPerFinding) {
    // Fixes are not applied yet, so any working-tree change now is
    // unrelated by definition and could be swept into fix commits.
    const treeStatus = await readWorkingTreeStatus(fixRepoRoot);
    if (treeStatus === undefined) {
      ctx.ui.notify("Could not verify working tree; stash or commit unrelated changes before --fix with per-fix commits, or leave fixes unstaged.", "warning");
      return false;
    }
    if (treeStatus.trim().length > 0) {
      ctx.ui.notify("Working tree has unrelated changes; stash or commit them before --fix with per-fix commits, or leave fixes unstaged.", "warning");
      return false;
    }
  } else {
    // Unstaged fixes land on top of the working tree, so unrelated WIP in
    // the same files could be mixed with fixes or rewritten by the fixer.
    // Untracked files cannot mix into tracked hunks or `git diff`, so only a
    // tracked change warns here; the per-fix-commit path above stays strict.
    const treeStatus = await readWorkingTreeStatus(fixRepoRoot, true);
    if (treeStatus === undefined) {
      ctx.ui.notify("Could not verify working tree; proceed with --fix, then review `git diff` carefully to separate fixes from WIP.", "warning");
    } else if (treeStatus.trim().length > 0) {
      ctx.ui.notify("Working tree has unrelated changes; stash or commit them before --fix, or review `git diff` carefully afterwards to separate fixes from WIP.", "warning");
    }
  }
  // Prompts above can take unbounded user time; re-read so the warnings
  // and prompt SHAs describe HEAD/main at dispatch, not at invocation.
  const refreshedBaseline = await readCurrentFixBaseline(fixRepoRoot, fixScope.baseRef, fixScope.baseBranch);
  if (refreshedBaseline.headSha === undefined || refreshedBaseline.mainSha === undefined) {
    ctx.ui.notify(`Could not verify HEAD and local ${fixBaseLabel}; rerun /code-review before --fix.`, "warning");
    return false;
  }
  fixBaseline = refreshedBaseline;
  const headMoved = fixBaseline.headSha !== fixScope.headSha;
  const mainMoved = fixBaseline.mainSha !== fixScope.mainSha;
  // Only now, after every refusal gate, is "proceeding" accurate.
  if (headMoved) {
    ctx.ui.notify(`HEAD moved since the last review (reviewed ${fixScope.headSha}, now ${fixBaseline.headSha}); proceeding with --fix against current HEAD.`, "warning");
  }
  if (mainMoved) {
    ctx.ui.notify(`Local ${fixBaseLabel} moved since the last review (reviewed ${fixScope.mainSha}, now ${fixBaseline.mainSha}); proceeding with --fix against current local ${fixBaseLabel}.`, "warning");
  }
  const fixCommitInstruction = fixCommitPerFinding
    ? "Commit each Finding as you fix it: immediately after a Finding's fix is in place, create one commit for it before starting the next one. Use the Finding's subject (text after the leading `<label> (<blocking|non-blocking>):` prefix, for `issue` and `todo` findings plus `suggestion` and `nitpick` entries alike, dropping any list marker or bold wrapping) as the commit message. Commit only that Finding's hunks when they are separable; when two Findings share one hunk, fix and commit them together under the blocking finding's subject and say so. Leave unrelated edits unstaged. Report each commit SHA and message, and every Finding left uncommitted with the reason; never fold or drop a Finding silently. Re-run the targeted checks after each per-Finding commit so every commit is verified on its own, not just the combined tree."
    : "Keep fixes unstaged; do not commit.";
  const movedCarveOut = headMoved || mainMoved
    ? "Except any finding you verified against the current working tree as already resolved or no longer applies; list each skipped finding with the verifying evidence. "
    : "";
  const fixMessage = [
    "[pi-code-review] Apply review fixes.",
    headMoved || mainMoved
      ? `Branch ${fixScope.branch || "(detached)"} reviewed at ${fixScope.headSha} (local ${fixBaseLabel} ${fixScope.mainSha}), now at ${fixBaseline.headSha} (local ${fixBaseLabel} ${fixBaseline.mainSha}).`
      : `Branch ${fixScope.branch || "(detached)"} at ${fixScope.headSha} (local ${fixBaseLabel} ${fixScope.mainSha}).`,
    ...(headMoved || mainMoved
      ? [`Note: HEAD or local ${fixBaseLabel} moved since the review; verify each finding against the current working tree before editing and skip any finding that is already resolved or no longer applies (report it as skipped with the reason).`]
      : []),
    // security: same display sanitizer as review prompts; fixer still edits raw paths.
    // Cap inline file listing so very large PRs do not bloat the fix prompt.
    `Changed files: ${fixScope.changedFiles.slice(0, MAX_PROMPT_CHANGED_FILES).map((file) => sanitizeReviewPathForPrompt(file)).join(", ")}${fixScope.changedFiles.length > MAX_PROMPT_CHANGED_FILES ? `, ... (+${fixScope.changedFiles.length - MAX_PROMPT_CHANGED_FILES} more)` : ""}${fixScope.changedFilesTruncated ? ` (+${fixScope.changedFilesTruncated} more files beyond the reviewed scope)` : ""}.`,
    "Last published review report (authoritative; apply only fixes validated here):",
    fixReport,
    ...(omittedFixEntries > 0 ? [`Note: ${omittedFixEntries} report entries were omitted for length; list each as left unapplied with its subject, never as fixed.`] : []),
    ...(fixReportUnparsed ? ["Note: the omitted middle could not be parsed into entries; do not claim fixes beyond the entries shown."] : []),
    partialSelection
      ? `Apply ONLY the selected validated findings listed above to the working tree (blocking issue/todo first, then non-blocking; skip any unselected findings from the original report). ${movedCarveOut}${fixCommitInstruction}`
      : `Apply each validated fix from the last completed review report (every entry under Findings: blocking issue/todo first, then non-blocking issue/todo/suggestion/nitpick) to the working tree. ${movedCarveOut}${fixCommitInstruction}`,
    "When adding or updating tests for a fix, fold assertions into an existing cohesive user/business-flow test where that flow already lives (and combine redundant single-permutation tests when flagged) instead of appending standalone single-permutation micro-tests with duplicated setup.",
    "Then verify without review_diff: run targeted checks (bun run typecheck when available) and report files changed plus verification run.",
    fixCommitPerFinding
      ? "Review the result with plain `git diff` (unstaged leftovers) and `git log` (fix commits) before finishing."
      : "Review the unstaged result with plain `git diff` before finishing.",
  ].join("\n");
  // True once pi.sendUserMessage returns without throwing or rejecting
  // immediately: Pi's ExtensionAPI wrapper returns void (undefined) on real
  // dispatches, so void must count as dispatched for --loop to proceed.
  let fixDispatched = false;
  try {
    // SAFETY: the cast only probes for a thenable (`typeof dispatch?.then`) and never assumes one; a void return stays undefined.
    const dispatch = pi.sendUserMessage(fixMessage) as unknown as Promise<void> | undefined;
    fixDispatched = true;
    if (typeof dispatch?.then === "function") {
      dispatch.catch((error) => {
        // A rejected dispatch starts no fix turn, so no settlement clears
        // the block; release it here instead of leaking it into later turns.
        fixDispatched = false;
        onFixDispatch?.(false);
        ctx.ui.notify(`Review fix dispatch failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      });
    }
    // Tell the caller whether this dispatch needs the unstaged commit block.
    // Per-fix-commit runs commit as their workflow; unstaged runs must not.
    // A dropped void dispatch starts no turn and never settles: its block
    // clears on turn settlement, session events, or the next /code-review run.
    onFixDispatch?.(!fixCommitPerFinding);
  } catch (error) {
    ctx.ui.notify(`Unable to start review fixes: ${error instanceof Error ? error.message : String(error)}`, "error");
    return false;
  }
  // Drain already-queued microtasks and one macrotask so an immediate or
  // timer-queued rejection lands in the catch above before the caller arms
  // the loop on the returned flag. A rejection racing in later still flips
  // only this dead local — but that means a turn genuinely started and then
  // failed, which the loud catch above reports and whose missing settlement
  // fails closed on the stuck-HEAD disarm instead of hanging.
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return fixDispatched;
}
