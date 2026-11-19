import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  collectInvalidReviewFixEnvWarnings,
  findInvalidReviewFileFix,
  getReviewSettingsTrackingAsync,
  readReviewSettingsFileWithStatus,
  resolveReviewFixDefaults,
  reviewTrackedFixWarning,
  REVIEW_SETTINGS_RELATIVE_PATH,
  type ReviewFixLanding,
  type ReviewSettingsFile,
  type ReviewSettingsTracking,
} from "./review-agent-settings.js";
import { resolveRepoRootAsync } from "./review-git-exclude.js";
import { REVIEW_DIFF_TRUNCATED_SIGNAL } from "./review-git-scope-guard.js";
import { isRecord, REVIEW_TODO_ENTRY, type ReviewTodoState } from "./review-todos.js";
import { sanitizeReviewPathForPrompt, truncateTextByCodePoints } from "./review-text.js";
import {
  describePublishedReviewOptional,
  extractPublishedReviewSections,
  findPublishedReviewFindingsHeader,
  PUBLISHED_FINDINGS_ENTRY_PATTERN,
  PUBLISHED_OPTIONAL_ENTRY_PATTERN,
  publishedReviewFindingsCount,
  splitReviewEntryBlocks,
} from "./review-report-parse.js";

const execFileAsync = promisify(execFile);

// Fix dispatch is fire-and-forget with no turn lease. The unstaged commit
// block clears on turn settlement, session events, or the next /code-review
// run (reset while idle before dispatching); a rejected dispatch releases
// it below. No timers here: a wall-clock bound cannot tell a slow fix turn
// from a dispatch that never started, and global timer mocks race under
// parallel test files.

// Fix mode embeds the last published report so a fresh or compacted session
// does not guess fixes from the checklist alone.
const MAX_FIX_REPORT_CHARS = 8_000;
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

export async function readCurrentFixBaseline(repoRoot: string): Promise<{ headSha?: string; mainSha?: string }> {
  let headSha: string | undefined;
  let mainSha: string | undefined;
  try {
    // Async so slow local git never freezes the TUI event loop.
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", timeout: 15_000 });
    headSha = stdout.trim() || undefined;
  } catch {
    headSha = undefined;
  }
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "refs/heads/main^{commit}"], { cwd: repoRoot, encoding: "utf8", timeout: 15_000 });
    mainSha = stdout.trim() || undefined;
  } catch {
    mainSha = undefined;
  }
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
// halved middle: capped-out entries are counted, so the fixer reports them
// as unapplied rather than silently dropping a blocking fix.
export function buildTruncatedFixReport(report: string, options?: { includeOptional?: boolean; omittedTrailer?: string }): { text: string; keptEntries: number; omittedEntries: number; unparsed: boolean } {
  // Bound the overview scan: headings live at the head, so the first 64k
  // chars are plenty and the lazy regex never scans a huge tail.
  const overview = extractFixReportOverview(report.slice(0, 64 * 1024));
  const overviewText = overview ? `Code overview (from full report):\n${overview}\n\n` : "";
  const { findings, optional } = extractPublishedReviewSections(report);
  const includeOptional = options?.includeOptional ?? true;
  const omittedTrailer = options?.omittedTrailer ?? "report each as left unapplied with its subject";
  const blocks = [
    ...(findings === undefined ? [] : splitReviewEntryBlocks(findings, PUBLISHED_FINDINGS_ENTRY_PATTERN)),
    ...(includeOptional && optional !== undefined ? splitReviewEntryBlocks(optional, PUBLISHED_OPTIONAL_ENTRY_PATTERN) : []),
  ].map((block) => block.trim()).filter((block) => block.length > 0);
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

export function lastAssistantMessageBeforeLatestTodo(ctx: ExtensionContext): string | undefined {
  const entries = ctx.sessionManager.getBranch();
  let todoIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    // SAFETY: session entries are untyped at the boundary; narrow to custom type shape before use.
    const entry = entries[index] as unknown as { type?: string; customType?: string };
    if (entry.type === "custom" && entry.customType === REVIEW_TODO_ENTRY) {
      todoIndex = index;
      break;
    }
  }
  for (let index = todoIndex - 1; index >= 0; index -= 1) {
    // SAFETY: session entries are untyped at the boundary; narrow to message shape before use.
    const entry = entries[index] as unknown as { type?: string; message?: unknown };
    if (entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") continue;
    const text = assistantMessageText(entry.message);
    // Follow-up chat after the review must not pose as the report:
    // only return a message shaped like a published review report
    // (a Findings header), even when the findings count is not machine-readable.
    if (text !== undefined && findPublishedReviewFindingsHeader(text)) return text;
  }
  return undefined;
}

export type ReviewFixCliOverrides = {
  includeOptional?: boolean;
  landing?: ReviewFixLanding;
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
  if (completed.outcome !== "complete" && isTruncationIncompleteReview(completed)) {
    ctx.ui.notify("Last review has incomplete diff coverage (truncated review_diff tail was never fetched); rerun /code-review with full coverage before --fix.", "warning");
    return false;
  }
  if (completed.outcome !== "complete") {
    ctx.ui.notify("Last review ended incomplete; applying validated fixes from the published report.", "warning");
  }
  const fixScope = completed.scope;
  // The report describes the pinned review HEAD. Refuse to fix when
  // the branch or local main moved since, so validated fixes never
  // land on code the report did not describe.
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
  const fixBaseline = await readCurrentFixBaseline(fixRepoRoot);
  if (fixBaseline.headSha === undefined || fixBaseline.mainSha === undefined) {
    ctx.ui.notify("Could not verify HEAD and local main; rerun /code-review before --fix.", "warning");
    return false;
  }
  if (fixBaseline.headSha !== fixScope.headSha) {
    ctx.ui.notify(`HEAD moved since the last review (reviewed ${fixScope.headSha}, now ${fixBaseline.headSha}); rerun /code-review before --fix.`, "warning");
    return false;
  }
  if (fixBaseline.mainSha !== fixScope.mainSha) {
    ctx.ui.notify(`Local main moved since the last review (reviewed ${fixScope.mainSha}, now ${fixBaseline.mainSha}); rerun /code-review before --fix.`, "warning");
    return false;
  }
  // A fresh or compacted session has no report in model context;
  // refuse rather than let fix mode guess from the checklist alone.
  // security: never trust the persisted count alone — a lying `report`
  // detail could otherwise suppress real blockers with "no findings".
  const lastReport = lastAssistantMessageBeforeLatestTodo(ctx);
  if (lastReport === undefined) {
    ctx.ui.notify("No published review report found in this session; rerun /code-review before --fix.", "warning");
    return false;
  }
  // Single source of truth is the report text the fixer sees. Re-derive
  // the count and refuse to let a mismatched checklist count drive branches.
  const textFindingsCount = publishedReviewFindingsCount(lastReport);
  if (textFindingsCount === undefined && completed.findingsCount !== undefined && findPublishedReviewFindingsHeader(lastReport) !== null) {
    // A Findings header with an unparsable count leaves a claimed checklist
    // count unconfirmed: it may be lying, so stop instead of letting it pick
    // the fix/optional branch. A fully unknown count still proceeds below.
    ctx.ui.notify("Review report Findings count could not be parsed; rerun /code-review before --fix.", "warning");
    return false;
  }
  if (textFindingsCount !== undefined && textFindingsCount !== completed.findingsCount) {
    ctx.ui.notify(
      `Review findings count mismatch (checklist says ${completed.findingsCount ?? "unknown"}, report text has ${textFindingsCount}); using the report text.`,
      "warning",
    );
  }
  const effectiveFindingsCount = textFindingsCount ?? completed.findingsCount;
  // Effective scope/landing is CLI once, then env, then repo file, then
  // safe defaults (findings-only, unstaged). Configured answers skip
  // their prompts; unconfigured paths keep the ask/stop behavior.
  const fixEnv = fixOverrides?.env ?? process.env;
  const fileResolution = fixOverrides?.fileResolution;
  let fixFile: ReviewSettingsFile | undefined;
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
  }
  const fixTracking = fixOverrides?.tracking ?? await getReviewSettingsTrackingAsync(fixRepoRoot);
  for (const warning of collectInvalidReviewFixEnvWarnings(fixEnv)) {
    ctx.ui.notify(warning, "warning");
  }
  if (fileResolution === undefined || fileResolution.kind === "disk") {
    const invalidFix = findInvalidReviewFileFix(fixRepoRoot);
    if (invalidFix.length > 0) {
      ctx.ui.notify(`Review settings file has unrecognized fix defaults for ${invalidFix.join(", ")}; falling back to safe defaults until fixed.`, "warning");
    }
  }
  const fixTrackingWarning = reviewTrackedFixWarning(fixTracking, fixFile);
  if (fixTrackingWarning) ctx.ui.notify(fixTrackingWarning, "warning");
  const fixDefaults = resolveReviewFixDefaults(fixEnv, fixFile, fixTracking);
  const fixCli = fixOverrides?.cli;
  const effectiveIncludeDefault = fixCli?.includeOptional ?? fixDefaults.includeOptional;
  const effectiveScopeConfigured = fixCli?.includeOptional !== undefined || fixDefaults.scopeConfigured;
  const effectiveLanding = fixCli?.landing ?? fixDefaults.landing;
  const effectiveLandingConfigured = fixCli?.landing !== undefined || fixDefaults.landingConfigured;
  let fixOptionalOnly = false;
  let fixIncludeOptional = false;
  if (effectiveFindingsCount === 0) {
    const optional = describePublishedReviewOptional(lastReport);
    // Absent Optional section means no suggestions (workflow omits empty section).
    if (optional.kind === "absent") {
      ctx.ui.notify("Last review reported no findings to fix.", "info");
      return false;
    }
    if (optional.kind === "unparsable") {
      ctx.ui.notify("Optional feedback is present but could not be parsed; apply any suggestions manually.", "info");
      return false;
    }
    if (optional.kind === "empty") {
      ctx.ui.notify("Optional feedback is present but has no actionable suggestions to apply; apply any remaining items manually.", "info");
      return false;
    }
    // Non-UI cannot ask, so stop with an actionable message unless the
    // stored scope already answers (a configured scope applies without UI
    // either way: true includes the suggestions, false skips them).
    if (effectiveScopeConfigured) {
      if (!effectiveIncludeDefault) {
        const skipped = optional.kind === "count" ? ` ${optional.count} optional suggestions skipped due to Findings-only scope.` : "";
        ctx.ui.notify(`Last review reported no findings to fix.${skipped}`, "info");
        return false;
      }
      fixOptionalOnly = true;
    } else {
      if (!ctx.hasUI) {
        ctx.ui.notify(`Last review reported no Findings, but ${optional.count} suggestions in Optional feedback. Rerun with UI to apply them.`, "info");
        return false;
      }
      const optionalChoice = await ctx.ui.select(`No Findings, ${optional.count} suggestions in Optional feedback. Apply them?`, [
        "Apply suggestions",
        "Stop",
      ]);
      if (optionalChoice !== "Apply suggestions") return false;
      fixOptionalOnly = true;
    }
  } else {
    // Findings and actionable Optional feedback coexist: let the user pick the fix scope, like the commit landing menu below.
    const optional = describePublishedReviewOptional(lastReport);
    if (optional.kind === "unparsable") {
      ctx.ui.notify("Optional feedback is present but could not be parsed; apply any suggestions manually.", "info");
    }
    if (optional.kind === "count" && optional.count > 0) {
      if (effectiveScopeConfigured) {
        fixIncludeOptional = effectiveIncludeDefault;
        if (!effectiveIncludeDefault) {
          ctx.ui.notify(`${optional.count} optional suggestions skipped due to Findings-only scope.`, "info");
        }
      } else if (!ctx.hasUI) {
        ctx.ui.notify(`${optional.count} optional suggestions skipped; rerun with UI for Findings + optional.`, "info");
      } else {
      const findingsOnlyOption = "Findings only";
      const findingsAndOptionalOption = `Findings + optional (${optional.count} suggestions)`;
      const scopeChoice = await ctx.ui.select("What should review fixes cover?", [
        findingsOnlyOption,
        findingsAndOptionalOption,
      ]);
      if (scopeChoice === undefined) return false;
      fixIncludeOptional = scopeChoice === findingsAndOptionalOption;
      }
    }
  }
  // A long report is entry-capped, never middle-halved: capped-out entries
  // are counted so the fixer reports them as unapplied, not fixed.
  const fixReportTruncated = Array.from(lastReport).length > MAX_FIX_REPORT_CHARS;
  let fixReport = lastReport;
  let omittedFixEntries = 0;
  let fixReportUnparsed = false;
  if (fixReportTruncated) {
    const truncated = buildTruncatedFixReport(lastReport);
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
  const fixCommitInstruction = fixCommitPerFinding
    ? fixOptionalOnly
      ? "Commit each suggestion as you fix it: immediately after a suggestion's fix is in place, create one commit for it before starting the next one. Use the suggestion's subject (text after the leading `<label> (non-blocking):` prefix, dropping any list marker or bold wrapping) as the commit message. Commit only that suggestion's hunks when they are separable; when two suggestions share one hunk, fix and commit them together and say so. Leave non-suggestion edits unstaged. Report each commit SHA and message, and every suggestion left uncommitted with the reason; never fold or drop a suggestion silently. Re-run the targeted checks after each per-suggestion commit so every commit is verified on its own, not just the combined tree."
      : fixIncludeOptional
        ? "Commit each Finding or suggestion as you fix it: immediately after a Finding's or suggestion's fix is in place, create one commit for it before starting the next one. Use the item's subject (text after the leading `<label> (<blocking|non-blocking>):` prefix, for `issue` and `todo` findings plus `suggestion` and `nitpick` entries alike, dropping any list marker or bold wrapping) as the commit message. Commit only that item's hunks when they are separable; when two items share one hunk, fix and commit them together under the blocking finding's subject and say so. Leave unrelated edits unstaged. Report each commit SHA and message, and every finding or suggestion left uncommitted with the reason; never fold or drop an item silently. Re-run the targeted checks after each per-item commit so every commit is verified on its own, not just the combined tree."
        : "Commit each Finding as you fix it: immediately after a finding's fix is in place, create one commit for it before starting the next one. Use the finding's subject (text after the leading `<label> (<blocking|non-blocking>):` prefix, for `issue` and `todo` findings alike, dropping any list marker or bold wrapping) as the commit message. Commit only that finding's hunks when they are separable; when two findings share one hunk, fix and commit them together under the blocking finding's subject and say so. Leave non-Finding edits (Optional-feedback suggestions) unstaged. Report each commit SHA and message, and every finding left uncommitted with the reason; never fold or drop a finding silently. Re-run the targeted checks after each per-Finding commit so every commit is verified on its own, not just the combined tree."
    : "Keep fixes unstaged; do not commit.";
  const fixMessage = [
    "[pi-code-review] Apply review fixes.",
    `Branch ${fixScope.branch || "(detached)"} at ${fixScope.headSha} (local main ${fixScope.mainSha}).`,
    // security: same display sanitizer as review prompts; fixer still edits raw paths.
    // A truncated single-lens review covers only the first files; name the
    // remainder so the fixer never claims full-branch coverage.
    `Changed files: ${fixScope.changedFiles.map((file) => sanitizeReviewPathForPrompt(file)).join(", ")}${fixScope.changedFilesTruncated ? ` (+${fixScope.changedFilesTruncated} more files beyond the reviewed scope)` : ""}.`,
    "Last published review report (authoritative; apply only fixes validated here):",
    fixReport,
    ...(omittedFixEntries > 0 ? [`Note: ${omittedFixEntries} report entries were omitted for length; list each as left unapplied with its subject, never as fixed.`] : []),
    ...(fixReportUnparsed ? ["Note: the omitted middle could not be parsed into entries; do not claim fixes beyond the entries shown."] : []),
    `Apply each validated fix from the last completed review report (${fixOptionalOnly ? "suggestion blocks under Optional feedback" : fixIncludeOptional ? "Findings and the suggestion blocks under Optional feedback" : "suggestion blocks and the concrete fix directions under Findings"}) to the working tree. ${fixCommitInstruction}`,
    "Then verify without review_diff: run targeted checks (bun run typecheck when available) and report files changed plus verification run.",
    fixCommitPerFinding
      ? "Review the result with plain `git diff` (unstaged leftovers) and `git log` (fix commits) before finishing."
      : "Review the unstaged result with plain `git diff` before finishing.",
  ].join("\n");
  // True only when the fix prompt reached Pi without an immediate failure:
  // a void return (no turn starts) or an already-rejected dispatch reads as
  // false, so loop callers arm re-review only for a fix turn that can settle.
  let fixDispatched = false;
  try {
    // SAFETY: the cast only probes for a thenable (`typeof dispatch?.then`) and never assumes one; a void return stays undefined.
    const dispatch = pi.sendUserMessage(fixMessage) as unknown as Promise<void> | undefined;
    if (typeof dispatch?.then === "function") {
      fixDispatched = true;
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
