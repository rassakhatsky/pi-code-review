import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  collectInvalidReviewFixEnvWarnings,
  findInvalidReviewFields,
  getReviewSettingsTrackingAsync,
  readReviewSettingsFileWithStatus,
  resolveReviewFixDefaults,
  reviewTrackedFixWarning,
  REVIEW_SETTINGS_RELATIVE_PATH,
} from "./review-agent-settings.js";
import {
  isTruncationIncompleteReview,
  runReviewFixMode,
  shouldAutoFixAfterReview,
  type ReviewFixModeOverrides,
} from "./review-fix-mode.js";
import { resolveRepoRootAsync } from "./review-git-exclude.js";
import {
  disarmReviewLoop,
  type ReviewLifecycleState,
  type ReviewLoopState,
} from "./review-lifecycle-state.js";
import { removeReviewDiffFile } from "./review-scope.js";
import {
  isReviewAgentName,
  reviewFindingsCount,
  type ReviewAgentName,
  type ReviewTodoMode,
  type ReviewTodoState,
} from "./review-todos.js";

const execFileAsync = promisify(execFile);

export type PreparedReview =
  | { kind: "skip"; message: string }
  | { kind: "review"; message: string; state: ReviewTodoState; diffFilePath?: string };

export type ReviewLoopOrchestrationDeps = {
  pi: ExtensionAPI;
  lifecycle: ReviewLifecycleState;
  prepareReview: (
    ctx: ExtensionContext,
    mode: ReviewTodoMode,
    agents?: readonly ReviewAgentName[],
    fullReview?: boolean,
    prNumber?: number,
    currentBranch?: string,
    baseRef?: string,
  ) => Promise<PreparedReview>;
  startAndDispatchReview: (
    ctx: ExtensionContext,
    prepared: { message: string; state: ReviewTodoState },
    options: { startErrorLabel: string; beforeDispatch?: () => void },
  ) => void;
  removeFinishedReviewAgentDirectory: (state: ReviewTodoState | undefined) => void;
};

export function createReviewLoopOrchestration({
  pi,
  lifecycle,
  prepareReview,
  startAndDispatchReview,
  removeFinishedReviewAgentDirectory,
}: ReviewLoopOrchestrationDeps) {
  // Loop re-review for a settled fix turn, extracted from the agent_settled
  // handler so the settlement flow stays readable. Every failure exit disarms
  // the loop with its own stop message; the stale-entry guard below returns
  // quietly to preserve a prior disarm.
  const runLoopReReview = async (ctx: ExtensionContext, loopAtEntry: ReviewLoopState): Promise<void> => {
    const completed = lifecycle.reviewTodoState;
    if (!completed?.scope) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Review state has no scope; --loop stopped.", "warning");
      return;
    }
    let loopRepoRoot: string | undefined = completed.scope.repoRoot;
    try {
      if (!loopRepoRoot) loopRepoRoot = await resolveRepoRootAsync(ctx.cwd);
    } catch (error) {
      if (lifecycle.reviewLoopState !== loopAtEntry) return;
      disarmReviewLoop(lifecycle);
      ctx.ui.notify(`Unable to resolve repository for loop re-review (${error instanceof Error ? error.message : String(error)}); --loop stopped.`, "warning");
      return;
    }
    if (lifecycle.reviewLoopState !== loopAtEntry) return;
    if (!loopRepoRoot) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Unable to resolve repository for loop re-review; --loop stopped.", "warning");
      return;
    }
    let currentHead: string | undefined;
    let loopHeadError: string | undefined;
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: loopRepoRoot, encoding: "utf8", timeout: 15_000 });
      currentHead = stdout.trim() || undefined;
    } catch (error) {
      currentHead = undefined;
      loopHeadError = error instanceof Error ? error.message : String(error);
    }
    if (lifecycle.reviewLoopState !== loopAtEntry) return;
    if (!currentHead) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify(`Could not verify HEAD for loop re-review${loopHeadError ? ` (${loopHeadError})` : ""}; --loop stopped.`, "warning");
      return;
    }
    if (currentHead === completed.scope.headSha) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Fixes not applied (HEAD unchanged since last review); --loop stopped.", "warning");
      return;
    }
    if (loopAtEntry.remaining <= 1) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify(`--loop budget exhausted after ${loopAtEntry.maxRounds} rounds; stopping.`, "warning");
      return;
    }
    // releaseReviewTodo clears intent flags after each round; restore the
    // original intent from the completed state so the re-review matches
    // round 1 (selected-lens loops re-run the same lenses fresh; full-mode
    // incremental scope resolution is free inside prepareReview).
    const loopIntent = completed.reviewIntent;
    lifecycle.reviewNitsEnabled = loopIntent?.nits ?? false;
    lifecycle.reviewDeepEnabled = loopIntent?.deep ?? false;
    lifecycle.reviewReviewerEnabled = loopIntent?.reviewer ?? false;
    lifecycle.reviewNoAutoFix = false;
    const loopMode = completed.mode;
    let loopAgents: ReviewAgentName[] | undefined;
    if (completed.mode === "single") {
      // A corrupt or legacy persisted checklist could carry an arbitrary
      // agent string: fail fast with an explicit disarm instead of failing
      // later inside prepareReview.
      const selectedAgents = completed.agents?.filter(isReviewAgentName);
      if (!selectedAgents || selectedAgents.length === 0 || selectedAgents.length !== completed.agents?.length) {
        disarmReviewLoop(lifecycle);
        ctx.ui.notify(`Loop re-review has an unrecognized review agent (${String(completed.agents?.join(", ") ?? "(missing)")}); --loop stopped.`, "warning");
        return;
      }
      loopAgents = selectedAgents;
    }
    const loopPr = loopIntent?.prNumber;
    let loopPrepared: PreparedReview;
    try {
      loopPrepared = await prepareReview(ctx, loopMode, loopAgents, false, loopPr, undefined, loopAtEntry.baseRef);
    } catch (error) {
      if (lifecycle.reviewLoopState !== loopAtEntry) return;
      disarmReviewLoop(lifecycle);
      ctx.ui.notify(`Unable to prepare loop re-review: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    // A disarm during the awaits above (navigation, shutdown, restore, or
    // terminal failure) must stick before beginReviewTodo persists an active
    // checklist and activates review tools, otherwise the session stays wedged.
    if (lifecycle.reviewLoopState !== loopAtEntry) {
      if (loopPrepared.kind === "review") {
        removeFinishedReviewAgentDirectory(loopPrepared.state);
        removeReviewDiffFile(loopPrepared.diffFilePath);
      }
      if (!lifecycle.reviewTodoState?.active && !lifecycle.reviewTurnActive && !lifecycle.pendingReviewPrompt) {
        lifecycle.activeReviewScope = undefined;
        lifecycle.reviewNitsEnabled = false;
        lifecycle.reviewDeepEnabled = false;
        lifecycle.reviewReviewerEnabled = false;
        lifecycle.reviewNoAutoFix = false;
      }
      return;
    }
    if (loopPrepared.kind === "skip") {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify(loopPrepared.message, "info");
      return;
    }
    startAndDispatchReview(ctx, loopPrepared, {
      startErrorLabel: "start loop re-review",
      beforeDispatch: () => {
        lifecycle.reviewLoopState = { ...loopAtEntry, remaining: loopAtEntry.remaining - 1, phase: "review" };
      },
    });
  };

  // Settlement auto-fix, extracted from the agent_settled handler. Returns
  // whether the fix prompt was dispatched: runReviewFixMode returns false on
  // quiet early returns, synchronous throws, or immediate rejections, so the
  // loop chain rule arms awaiting-fix only when a fix turn was sent.
  const maybeRunAutoFixAfterReview = async (
    ctx: ExtensionContext,
    completedState: ReviewTodoState | undefined,
    isLoopAutoFix: boolean,
    effectiveSkipAutoFix: boolean,
    loopAtEntry?: ReviewLoopState,
  ): Promise<boolean> => {
    let autoFixDispatched = false;
    if (completedState && !completedState.active && completedState.outcome === "complete" && completedState.scope) {
      let autoRepoRoot: string | undefined;
      let autoDefaults: { autoFix: boolean } | undefined;
      let autoOverrides: ReviewFixModeOverrides | undefined;
      try {
        autoRepoRoot = completedState.scope.repoRoot ?? await resolveRepoRootAsync(ctx.cwd);
        if (autoRepoRoot) {
          const autoStatus = readReviewSettingsFileWithStatus(autoRepoRoot);
          const autoFile = autoStatus.file;
          const autoTracking = await getReviewSettingsTrackingAsync(autoRepoRoot);
          autoDefaults = resolveReviewFixDefaults(process.env, autoFile, autoTracking);
          autoOverrides = { env: process.env, fileResolution: autoFile ? { kind: "snapshot", file: autoFile } : { kind: "absent" }, tracking: autoTracking };
          if (isLoopAutoFix) {
            autoDefaults = { ...autoDefaults, autoFix: true };
            // Force the landing answer (env, then file, then safe default)
            // the same way: an unconfigured landing would otherwise prompt
            // with UI or diverge headless.
            autoOverrides = { ...autoOverrides, cli: { ...autoOverrides.cli, landing: "per-fix-commit" } };
          }
          // Raw disk problems surface here on every path: gate-true
          // dispatches with a normalized snapshot that can no longer see
          // them, so fix mode cannot warn once for these.
          if (autoStatus.status === "unreadable") {
            ctx.ui.notify(`Review settings file ${REVIEW_SETTINGS_RELATIVE_PATH} is unreadable (corrupt or invalid); falling back to safe defaults until fixed.`, "warning");
          } else {
            const invalidFix = findInvalidReviewFields(autoStatus.record).fix;
            if (invalidFix.length > 0) {
              ctx.ui.notify(`Review settings file has unrecognized fix defaults for ${invalidFix.join(", ")}; falling back to safe defaults until fixed.`, "warning");
            }
          }
          // Gate-false path never runs fix mode, so surface remaining bad fix config here.
          // Gate-true path lets fix mode warn once when it dispatches.
          if (!shouldAutoFixAfterReview(completedState, autoDefaults, effectiveSkipAutoFix)) {
            const trackedWarning = reviewTrackedFixWarning(autoTracking, autoFile);
            if (trackedWarning) ctx.ui.notify(trackedWarning, "warning");
            for (const warning of collectInvalidReviewFixEnvWarnings(process.env)) {
              ctx.ui.notify(warning, "warning");
            }
          }
        } else {
          ctx.ui.notify("Auto-fix skipped: could not resolve repository root; run /code-review --fix manually.", "warning");
        }
      } catch (error) {
        // Best-effort: a failed auto-fix resolve never breaks the review.
        ctx.ui.notify(`Auto-fix settings resolve failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
      if (isLoopAutoFix && lifecycle.reviewLoopState !== loopAtEntry) return false;
      if (autoRepoRoot && autoDefaults && shouldAutoFixAfterReview(completedState, autoDefaults, effectiveSkipAutoFix)) {
        try {
          autoFixDispatched = await runReviewFixMode(pi, ctx, completedState, (unstaged) => {
            lifecycle.reviewFixCommitBlockActive = unstaged;
          }, { ...autoOverrides, cli: { ...autoOverrides?.cli, selection: "all" } });
        } catch (error) {
          ctx.ui.notify(`Auto-fix failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
        }
      }
    }
    return autoFixDispatched;
  };

  // Loop stop check before dispatching auto-fix so a clean or truncated
  // review never dispatches an unreviewed fix turn before stopping.
  const canContinueLoopToAutoFix = (ctx: ExtensionContext, loopCompleted: ReviewTodoState | undefined): boolean => {
    if (!loopCompleted || loopCompleted.active || loopCompleted.outcome !== "complete") {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Review ended with incomplete coverage; --loop stopped.", "warning");
      return false;
    }
    if (isTruncationIncompleteReview(loopCompleted)) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Review has incomplete diff coverage; --loop stopped.", "warning");
      return false;
    }
    const loopFindings = loopCompleted.findingsCount ?? reviewFindingsCount(loopCompleted);
    if (loopFindings === 0) {
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Review clean; --loop finished with no findings.", "info");
      return false;
    }
    return true;
  };

  // Loop chain rule after auto-fix attempts for a review-settled turn.
  // Identity-check against loopAtEntry so a mid-await disarm or new --loop
  // never gets falsely stopped, resurrected, or overwritten.
  const applyLoopChainRule = (ctx: ExtensionContext, loopAtEntry: ReviewLoopState | undefined, autoFixDispatched: boolean): void => {
    if (loopAtEntry?.phase !== "review") return;
    if (lifecycle.reviewLoopState !== loopAtEntry) return;
    if (autoFixDispatched) {
      lifecycle.reviewLoopState = { ...loopAtEntry, phase: "awaiting-fix" };
    } else {
      // The fix turn never started (refused, cancelled, or resolve
      // failure), so no fix settlement will arrive: stop loudly
      // instead of leaving a stale armed loop.
      disarmReviewLoop(lifecycle);
      ctx.ui.notify("Auto-fix did not dispatch; --loop stopped.", "warning");
    }
  };

  return { runLoopReReview, maybeRunAutoFixAfterReview, canContinueLoopToAutoFix, applyLoopChainRule };
}
