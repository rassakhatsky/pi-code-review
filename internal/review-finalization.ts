import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  formatReviewDiffTruncatedDiagnostic,
  getReviewDiffIncompleteFiles,
  REVIEW_DIFF_TRUNCATED_SIGNAL,
} from "./review-diff-cache.js";
import type { ReviewLifecycleState } from "./review-lifecycle-state.js";
import { disarmReviewLoop } from "./review-lifecycle-state.js";
import type { ReviewTodoPersistenceOptions } from "./review-persistence.js";
import {
  completeSuccessfulReviewTodoState,
  finalizeReviewTodoState,
  recordReviewTodoFailure,
  reviewFindingsCount,
  type ReviewTodoState,
} from "./review-todos.js";
import {
  expectedReviewReviewerKeys,
  NO_REVIEW_FAILURE_REASON,
  reviewSubagentReceiptDiagnostic,
} from "./review-fanout-validation.js";

// Terminal review finalization and coverage accounting, extracted from the
// extension entry so index.ts keeps registration and wiring only. The
// lifecycle, persistence callbacks, and release hook are owned by the entry.
export type ReviewFinalizationDeps = {
  lifecycle: ReviewLifecycleState;
  setReviewTodoState: (
    ctx: ExtensionContext,
    state: ReviewTodoState,
    options?: ReviewTodoPersistenceOptions,
  ) => { persisted: boolean; error?: string };
  updateReviewTodoStateInMemory: (ctx: ExtensionContext, state: ReviewTodoState) => void;
  retryPendingReviewTodoPersistence: (ctx: ExtensionContext) => boolean;
  releaseReviewTodo: () => void;
};

export function createReviewFinalization(deps: ReviewFinalizationDeps) {
  const { lifecycle } = deps;

  const truncatedDiagnosticFrom = (diagnostics: readonly string[]): string | undefined =>
    diagnostics.find((diagnostic) => diagnostic.startsWith(REVIEW_DIFF_TRUNCATED_SIGNAL));

  const reviewCoverageDiagnostics = () => {
    const incomplete = getReviewDiffIncompleteFiles();
    const truncatedDiagnostic = formatReviewDiffTruncatedDiagnostic(incomplete);
    const diagnostics = [
      truncatedDiagnostic,
      lifecycle.reviewUnsupportedAsyncDiagnostic,
      lifecycle.reviewToolFailureDiagnostic,
      lifecycle.reviewSubagentResultDiagnostic,
      !lifecycle.reviewValidatedForegroundFanout ? lifecycle.reviewConcurrentSubagentDiagnostic : undefined,
    ].filter((diagnostic): diagnostic is string => typeof diagnostic === "string" && diagnostic.length > 0);
    if (!lifecycle.reviewValidatedForegroundFanout && diagnostics.length === 0) {
      diagnostics.push("No validated foreground reviewer fan-out result; use the documented fallback.");
    }
    return [...new Set(diagnostics)];
  };

  const applyReviewCoverageFailures = (
    state: ReviewTodoState,
    diagnostics: readonly string[],
  ): ReviewTodoState => {
    let nextState = state;
    const expectedReviewerKeys = new Set(expectedReviewReviewerKeys(state));
    const unmappedFailureKeys: string[] = [];
    for (const failedResult of lifecycle.reviewFailedSubagentResults) {
      const reviewerId = typeof failedResult.key === "string" ? failedResult.key : undefined;
      if (!reviewerId || !expectedReviewerKeys.has(reviewerId)) {
        unmappedFailureKeys.push(reviewerId ?? "(missing reviewer key)");
        continue;
      }
      const reason = reviewSubagentReceiptDiagnostic(failedResult)
        ?? NO_REVIEW_FAILURE_REASON;
      nextState = recordReviewTodoFailure(
        nextState,
        reviewerId,
        `Reviewer pass failed: ${reason}`,
      ).state;
    }

    // A result without a validated workflow envelope is an aggregate coverage
    // problem, not evidence that every reviewer failed. This branch records only
    // the aggregate diagnostic on the validation row; mapped failed receipts are
    // handled above and may block their individual reviewer rows, while other
    // reviewer rows remain untouched. The unmapped-receipt note folds into the
    // same single validate write: a second validate write would be discarded
    // by recordReviewTodoFailure once the row is blocked, silently dropping
    // the truncated-coverage signal and letting --fix proceed on a partial
    // report. Truncated coverage sorts first so the 500-char detail cap
    // cannot amputate the fail-closed signal.
    if (!lifecycle.reviewValidatedForegroundFanout && lifecycle.reviewTurnActive) {
      const aggregateDiagnostics = [
        truncatedDiagnosticFrom(diagnostics),
        ...diagnostics.filter((diagnostic) => diagnostic !== truncatedDiagnosticFrom(diagnostics)),
        ...(unmappedFailureKeys.length > 0
          ? [`Reviewer coverage failed for unmapped receipt(s): ${unmappedFailureKeys.join(", ")}.`]
          : []),
      ].filter((diagnostic): diagnostic is string => typeof diagnostic === "string" && diagnostic.length > 0);
      if (aggregateDiagnostics.length > 0) {
        nextState = recordReviewTodoFailure(
          nextState,
          "validate",
          `Reviewer coverage incomplete: ${aggregateDiagnostics.join("; ")}`,
        ).state;
      }
    }

    // Partial review_diff coverage is fail-closed even when the fanout
    // validated: a truncated tail means the tail was never reviewed, so a
    // complete outcome would misreport blind-spot coverage and let the
    // unchanged-diff skip and --fix treat it as fully reviewed. Gate on the
    // coverage signal itself; the diagnostic string is display-only.
    if (lifecycle.reviewValidatedForegroundFanout && lifecycle.reviewTurnActive && getReviewDiffIncompleteFiles().length > 0) {
      const truncatedDiagnostic = truncatedDiagnosticFrom(diagnostics)
        ?? formatReviewDiffTruncatedDiagnostic(getReviewDiffIncompleteFiles());
      if (truncatedDiagnostic !== undefined) {
        nextState = recordReviewTodoFailure(
          nextState,
          "validate",
          `Reviewer coverage incomplete: ${truncatedDiagnostic}`,
        ).state;
      }
    }

    return nextState;
  };

  const markReviewIncomplete = (state: ReviewTodoState, diagnostic: string) => {
    const failedReviewerState = applyReviewCoverageFailures(state, reviewCoverageDiagnostics());

    // This path is reserved for terminal parent-turn failures. Coverage-only
    // failures are handled by finishReviewTodo without a terminal diagnostic,
    // so a published report can survive with an incomplete reviewer row.
    const reportItem = failedReviewerState.items.find((item) =>
      item.id === "report"
      && item.status !== "blocked",
    );
    const result = reportItem
      ? recordReviewTodoFailure(failedReviewerState, reportItem.id, diagnostic)
      : { state: failedReviewerState, changed: false };
    return finalizeReviewTodoState(result.state);
  };

  const interruptReviewDiagnostic = (base: string) => {
    // Interrupts clear the review turn before finalizing, so the aggregate
    // coverage write in applyReviewCoverageFailures is skipped. Fold a
    // truncated tail into the interrupt detail so --fix still refuses
    // partial-coverage reports via isTruncationIncompleteReview.
    const truncated = truncatedDiagnosticFrom(reviewCoverageDiagnostics());
    return truncated === undefined ? base : `${base} ${truncated}`;
  };

  const finishReviewTodo = (ctx: ExtensionContext, diagnostic?: string) => {
    if (!lifecycle.reviewTodoState?.active) return true;
    if (lifecycle.pendingReviewTodoPersistence && !deps.retryPendingReviewTodoPersistence(ctx)) return false;
    if (!lifecycle.reviewTodoState?.active) return true;

    let state = lifecycle.reviewTodoState;
    if (diagnostic) {
      state = markReviewIncomplete(state, diagnostic);
      // Keep the active in-memory state until the terminal append succeeds.
      deps.updateReviewTodoStateInMemory(ctx, { ...state, active: true, outcome: undefined, completedAt: undefined });
      ctx.ui.notify(diagnostic, "error");
    }

    if (!diagnostic) {
      const coverageDiagnostics = reviewCoverageDiagnostics();
      const coverageOnly = coverageDiagnostics.length > 0;
      state = applyReviewCoverageFailures(state, coverageDiagnostics);
      if (!coverageOnly) state = completeSuccessfulReviewTodoState(state);
      const reportItem = state.items.find((item) => item.id === "report");
      if (reportItem && reportItem.status !== "completed") {
        const reportDiagnostic = coverageDiagnostics.length > 0
          ? `Review stopped without a published structured report. Reviewer coverage note: ${coverageDiagnostics.join("; ")}`
          : "Review stopped without a published structured report.";
        state = recordReviewTodoFailure(
          state,
          reportItem.id,
          reportDiagnostic,
        ).state;
      }
      if (coverageDiagnostics.length > 0) {
        ctx.ui.notify(`Reviewer coverage note: ${coverageDiagnostics.join("; ")}`, "warning");
      }
    }
    const findingsCount = diagnostic ? undefined : reviewFindingsCount(state);
    const finalState = diagnostic
      ? state
      : {
        ...finalizeReviewTodoState(state),
        ...(findingsCount !== undefined ? { findingsCount } : {}),
      };
    // Incomplete terminal state ends any active loop; a complete state
    // preserves it for the agent_settled chain rule (zero findings
    // disarms there).
    if (finalState.outcome !== "complete") disarmReviewLoop(lifecycle);
    const persistence = deps.setReviewTodoState(ctx, finalState, {
      operation: "the final review state",
      finalize: true,
    });
    if (!persistence.persisted) {
      const fallbackState = markReviewIncomplete(
        finalState,
        `Checklist persistence failed during the final review state: ${persistence.error ?? "unknown error"}`,
      );
      // Keep lifecycle.pendingReviewTodoPersistence.state as the intended durable
      // terminal result, but show a terminal incomplete fallback until it can
      // be persisted successfully.
      disarmReviewLoop(lifecycle);
      deps.updateReviewTodoStateInMemory(ctx, fallbackState);
      deps.releaseReviewTodo();
      return false;
    }

    deps.releaseReviewTodo();
    return true;
  };

  const finishReviewAfterTerminalFailure = (ctx: ExtensionContext, explicitDiagnostic?: string) => {
    if (!lifecycle.reviewTodoState?.active) return;
    const diagnostics = [
      lifecycle.reviewAgentEndFailureDiagnostic,
      ...reviewCoverageDiagnostics(),
    ].filter((diagnostic): diagnostic is string => typeof diagnostic === "string" && diagnostic.length > 0);
    const diagnostic = explicitDiagnostic
      ? explicitDiagnostic.startsWith("Review turn failed:")
        ? explicitDiagnostic
        : `Review turn failed: ${explicitDiagnostic}`
      : diagnostics.length > 0
        ? `Review turn failed: ${diagnostics.join("; ")}`
        : "Review turn failed with a terminal agent error.";
    finishReviewTodo(ctx, diagnostic);
  };

  return {
    reviewCoverageDiagnostics,
    applyReviewCoverageFailures,
    markReviewIncomplete,
    interruptReviewDiagnostic,
    finishReviewTodo,
    finishReviewAfterTerminalFailure,
  };
}
