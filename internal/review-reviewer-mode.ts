import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveRepoRootAsync } from "./review-git-exclude.js";
import { sanitizeReviewPathForPrompt } from "./review-text.js";
import {
  buildTruncatedFixReport,
  lastAssistantMessageBeforeLatestTodo,
} from "./review-fix-mode.js";
import {
  findPublishedReviewFindingsHeader,
  publishedReviewFindingsCount,
} from "./review-report-parse.js";
import type { ReviewTodoState } from "./review-todos.js";

const execFileAsync = promisify(execFile);

// Post-hoc reviewer comments reuse the last published report so a bare
// `/code-review --reviewer` after a run does not re-run the reviewer fan-out.
// Same fire-and-forget dispatch shape as --fix: no turn lease, no timers.
const MAX_REVIEWER_REPORT_CHARS = 8_000;

async function readCurrentReviewerBaseline(repoRoot: string): Promise<{ headSha?: string; mainSha?: string }> {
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

export async function runReviewReviewerMode(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: ReviewTodoState | undefined,
): Promise<boolean> {
  // True means the bare --reviewer rerun was handled (dispatched or
  // terminally answered); false means the caller should fall through to a
  // fresh review with comments enabled (no reusable report or moved baseline).
  const completed = state
    && !state.active
    && (state.outcome === "complete" || state.outcome === "incomplete")
    && state.scope
    ? state
    : undefined;
  if (!completed?.scope) {
    ctx.ui.notify("No completed review to comment on; run /code-review first.", "warning");
    return false;
  }
  if (completed.outcome !== "complete") {
    ctx.ui.notify("Last review ended incomplete; generating comments from the published report.", "warning");
  }
  const reviewerScope = completed.scope;
  // The report describes the pinned review HEAD. Refuse when the branch or
  // local main moved since, so comments never describe code they did not review.
  let reviewerRepoRoot: string | undefined;
  try {
    reviewerRepoRoot = reviewerScope.repoRoot ?? await resolveRepoRootAsync(ctx.cwd);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    return false;
  }
  if (!reviewerRepoRoot) {
    ctx.ui.notify("Not a git repository; run /code-review inside a git working tree.", "warning");
    return false;
  }
  const baseline = await readCurrentReviewerBaseline(reviewerRepoRoot);
  if (baseline.headSha === undefined || baseline.mainSha === undefined) {
    ctx.ui.notify("Could not verify HEAD and local main; running a fresh review with comments instead.", "warning");
    return false;
  }
  if (baseline.headSha !== reviewerScope.headSha) {
    ctx.ui.notify(`HEAD moved since the last review (reviewed ${reviewerScope.headSha}, now ${baseline.headSha}); running a fresh review with comments instead.`, "warning");
    return false;
  }
  if (baseline.mainSha !== reviewerScope.mainSha) {
    ctx.ui.notify(`Local main moved since the last review (reviewed ${reviewerScope.mainSha}, now ${baseline.mainSha}); running a fresh review with comments instead.`, "warning");
    return false;
  }
  // A fresh or compacted session has no report in model context; refuse
  // rather than guess comments from the checklist alone.
  const lastReport = lastAssistantMessageBeforeLatestTodo(ctx);
  if (lastReport === undefined) {
    ctx.ui.notify("No published review report found in this session; running a fresh review with comments instead.", "warning");
    return false;
  }
  const textFindingsCount = publishedReviewFindingsCount(lastReport);
  if (textFindingsCount === undefined && completed.findingsCount !== undefined && findPublishedReviewFindingsHeader(lastReport) !== null) {
    ctx.ui.notify("Review report Findings count could not be parsed; running a fresh review with comments instead.", "warning");
    return false;
  }
  if (textFindingsCount !== undefined && textFindingsCount !== completed.findingsCount) {
    ctx.ui.notify(
      `Review findings count mismatch (checklist says ${completed.findingsCount ?? "unknown"}, report text has ${textFindingsCount}); using the report text.`,
      "warning",
    );
  }
  const effectiveFindingsCount = textFindingsCount ?? completed.findingsCount;
  if (effectiveFindingsCount === undefined) {
    ctx.ui.notify("Review report Findings count could not be parsed; running a fresh review with comments instead.", "warning");
    return false;
  }
  if (effectiveFindingsCount === 0) {
    ctx.ui.notify("Last review reported no findings; nothing to comment on.", "info");
    return true;
  }
  if (/^#{1,6}[ \t]+Comments for the author/im.test(lastReport)) {
    ctx.ui.notify("Last review already includes Comments for the author; nothing to generate.", "info");
    return true;
  }
  let reviewerReport = lastReport;
  let reviewerOmissionNote: string | undefined;
  if (Array.from(lastReport).length > MAX_REVIEWER_REPORT_CHARS) {
    const truncated = buildTruncatedFixReport(lastReport);
    // buildTruncatedFixReport is fix-oriented; reword its trailer for comments.
    reviewerReport = truncated.text.replace(
      "report each as left unapplied with its subject",
      "no comments generated for omitted entries",
    );
    if (truncated.unparsed) {
      ctx.ui.notify(
        `Review report exceeds ${MAX_REVIEWER_REPORT_CHARS} chars and its entries could not be parsed; the reviewer prompt keeps head plus tail with the Code overview when present.`,
        "warning",
      );
      reviewerOmissionNote =
        "Note: the report exceeded the length cap and its entries could not be parsed; comments cover only the kept head plus tail and may miss Findings.";
    } else {
      const totalKept = truncated.keptEntries + truncated.omittedEntries;
      ctx.ui.notify(
        `Review report exceeds ${MAX_REVIEWER_REPORT_CHARS} chars; the reviewer prompt keeps the Code overview plus ${truncated.keptEntries} of ${totalKept} finding entries.`,
        "warning",
      );
      if (truncated.omittedEntries > 0) {
        reviewerOmissionNote = `Note: ${truncated.omittedEntries} of ${totalKept} report entries were omitted for length; no comments generated for omitted entries.`;
      }
    }
  }
  const reviewerMessage = [
    "[pi-code-review] Generate reviewer comments.",
    `Branch ${reviewerScope.branch || "(detached)"} at ${reviewerScope.headSha} (local main ${reviewerScope.mainSha}).`,
    // security: same display sanitizer as review prompts; the model needs no raw paths here.
    `Changed files: ${reviewerScope.changedFiles.map((file) => sanitizeReviewPathForPrompt(file)).join(", ")}${reviewerScope.changedFilesTruncated ? ` (+${reviewerScope.changedFilesTruncated} more files beyond the reviewed scope)` : ""}.`,
    "Last published review report (authoritative; generate comments only from its Findings):",
    reviewerReport,
    ...(reviewerOmissionNote ? [reviewerOmissionNote] : []),
    "Emit only a `## Comments for the author` section for each Finding that is an `issue` or `todo` comment (blocking and non-blocking; never suggestions, nitpicks, or notes), preserving the report ordering (blocking first), in this exact shape:",
    "`#### path/file.ext:Lstart` on its own line, then one plain sentence of what is wrong, then a blank line, then `Check: <one concrete step the author can run or look at>`, then a `Fix:` line only when the fix is self-contained (at most 5 lines, fully resolves the issue) and near-certain. Keep each comment at most three lines (four with `Fix:`). No Conventional Comments labels, categories, confidence, praise, greetings, or hedging. Do not re-review the diff and do not emit new Findings or Optional feedback sections.",
  ].join("\n");
  try {
    // SAFETY: the cast only probes for a thenable (`typeof dispatch?.then`) and never assumes one; a void return stays undefined.
    const dispatch = pi.sendUserMessage(reviewerMessage) as unknown as Promise<void> | undefined;
    if (typeof dispatch?.then === "function") {
      dispatch.catch((error) => {
        ctx.ui.notify(`Reviewer comment dispatch failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      });
    }
  } catch (error) {
    ctx.ui.notify(`Unable to start reviewer comments: ${error instanceof Error ? error.message : String(error)}`, "error");
    return false;
  }
  return true;
}
