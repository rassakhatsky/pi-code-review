import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReviewThinkingLevel } from "./review-agent-settings.js";
import type { ReviewSubagentResult } from "./review-fanout-validation.js";
import type { ReviewDiffScope } from "./review-git-scope-guard.js";
import type { ReviewAgentName, ReviewTodoState } from "./review-todos.js";

export type PendingReviewPrompt = {
  generation: string;
  inputObserved: boolean;
  candidateInvalidated: boolean;
};

export type PendingReviewTodoPersistence = {
  context: ExtensionContext;
  state: ReviewTodoState;
  operation: string;
  finalize: boolean;
};

// Fixed 3-round budget for `--loop`: review -> auto-fix -> re-review until
// clean. Single source for startReviewLoop and the chain rule; the parser
// help text, command help, and README duplicate the number.
export const REVIEW_LOOP_MAX_ROUNDS = 3;

export type ReviewLoopPhase = "review" | "awaiting-fix";

export type ReviewLoopState = {
  remaining: number;
  maxRounds: number;
  phase: ReviewLoopPhase;
  // Pinned base for later rounds: the stable ref name, or the resolved SHA
  // for relative revs (`HEAD~N`, `ref^`, reflogs) that would otherwise
  // re-resolve against each round's new HEAD and shrink the scope.
  baseRef?: string;
};

// Mutable review lifecycle state, previously inline `let` bindings in the
// extension entry. One instance per extension registration; create it inside
// codeReviewExtension so concurrent harnesses never share state.
export type ReviewLifecycleState = {
  reviewScopeGuardActive: boolean;
  reviewFixCommitBlockActive: boolean;
  activeReviewScope: ReviewDiffScope | undefined;
  reviewReviewerThinking: Partial<Record<ReviewAgentName, ReviewThinkingLevel>> | undefined;
  reviewTodoState: ReviewTodoState | undefined;
  reviewToolsBefore: string[] | undefined;
  reviewTurnActive: boolean;
  reviewNitsEnabled: boolean;
  reviewDeepEnabled: boolean;
  reviewReviewerEnabled: boolean;
  reviewNoAutoFix: boolean;
  reviewCommentPrNumber: number | undefined;
  pendingReviewPrompt: PendingReviewPrompt | undefined;
  reviewPromptDispatchTimer: ReturnType<typeof setTimeout> | undefined;
  reviewAgentEndSettlementTimer: ReturnType<typeof setTimeout> | undefined;
  reviewAgentEndFailed: boolean;
  reviewAgentEndFailureDiagnostic: string | undefined;
  reviewAgentEndLastAssistantMessage: Record<string, unknown> | undefined;
  reviewUnsupportedAsyncDiagnostic: string | undefined;
  reviewToolFailureDiagnostic: string | undefined;
  reviewSubagentResultDiagnostic: string | undefined;
  reviewFailedSubagentResults: ReviewSubagentResult[];
  reviewConcurrentSubagentDiagnostic: string | undefined;
  reviewValidatedForegroundFanout: boolean;
  reviewAsyncAwaitingReport: boolean;
  reviewWorkflowRetryCount: number;
  reviewWorkflowRetryEligible: boolean;
  pendingReviewTodoPersistence: PendingReviewTodoPersistence | undefined;
  reviewNavigationBlockCount: number;
  // In-memory only, never persisted. Survives releaseReviewTodo across
  // loop rounds; cleared only by disarmReviewLoop on terminal failure,
  // interrupt, shutdown, command-start failure, or explicit disarm.
  reviewLoopState: ReviewLoopState | undefined;
};

export function createReviewLifecycleState(): ReviewLifecycleState {
  return {
    reviewLoopState: undefined,
    reviewScopeGuardActive: false,
    reviewFixCommitBlockActive: false,
    activeReviewScope: undefined,
    reviewReviewerThinking: undefined,
    reviewTodoState: undefined,
    reviewToolsBefore: undefined,
    reviewTurnActive: false,
    reviewNitsEnabled: false,
    reviewDeepEnabled: false,
    reviewReviewerEnabled: false,
    reviewNoAutoFix: false,
    reviewCommentPrNumber: undefined,
    pendingReviewPrompt: undefined,
    reviewPromptDispatchTimer: undefined,
    reviewAgentEndSettlementTimer: undefined,
    reviewAgentEndFailed: false,
    reviewAgentEndFailureDiagnostic: undefined,
    reviewAgentEndLastAssistantMessage: undefined,
    reviewUnsupportedAsyncDiagnostic: undefined,
    reviewToolFailureDiagnostic: undefined,
    reviewSubagentResultDiagnostic: undefined,
    reviewFailedSubagentResults: [],
    reviewConcurrentSubagentDiagnostic: undefined,
    reviewValidatedForegroundFanout: false,
    reviewAsyncAwaitingReport: false,
    reviewWorkflowRetryCount: 0,
    reviewWorkflowRetryEligible: false,
    pendingReviewTodoPersistence: undefined,
    reviewNavigationBlockCount: 0,
  };
}

export function startReviewLoop(state: ReviewLifecycleState, baseRef?: string, baseSha?: string): void {
  const pinnedBaseRef = baseRef !== undefined && baseSha !== undefined && (/[~^]/.test(baseRef) || baseRef.includes("@{"))
    ? baseSha
    : baseRef ?? baseSha;
  state.reviewLoopState = {
    remaining: REVIEW_LOOP_MAX_ROUNDS,
    maxRounds: REVIEW_LOOP_MAX_ROUNDS,
    phase: "review",
    ...(pinnedBaseRef !== undefined ? { baseRef: pinnedBaseRef } : {}),
  };
}

export function disarmReviewLoop(state: ReviewLifecycleState): void {
  state.reviewLoopState = undefined;
}

export function clearReviewPromptDispatchTimer(state: ReviewLifecycleState): void {
  if (state.reviewPromptDispatchTimer !== undefined) {
    clearTimeout(state.reviewPromptDispatchTimer);
    state.reviewPromptDispatchTimer = undefined;
  }
}

// Per-turn diagnostics reset shared by release, session restore, and the
// before_agent_start claim. Covers exactly the fields all three cleared
// before; per-site extras (failed receipts, retry count, intent flags) stay
// at their call sites so retry and re-review behavior cannot drift.
export function clearReviewTurnDiagnostics(state: ReviewLifecycleState): void {
  state.reviewAgentEndFailed = false;
  state.reviewAgentEndFailureDiagnostic = undefined;
  state.reviewAgentEndLastAssistantMessage = undefined;
  state.reviewUnsupportedAsyncDiagnostic = undefined;
  state.reviewToolFailureDiagnostic = undefined;
  state.reviewSubagentResultDiagnostic = undefined;
  state.reviewConcurrentSubagentDiagnostic = undefined;
  state.reviewValidatedForegroundFanout = false;
  state.reviewAsyncAwaitingReport = false;
  state.reviewWorkflowRetryEligible = false;
}
