import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  clearReviewPromptDispatchTimer,
  type ReviewLifecycleState,
} from "./review-lifecycle-state.js";
import { applyReviewTodoAction, type ReviewTodoState } from "./review-todos.js";
import {
  reviewCorrelationMarker,
  reviewDispatchMarker,
} from "./review-prompt.js";

// Scale for the review settlement timeouts, so the timing-sensitive tests
// can run fast (PI_CODE_REVIEW_TIMEOUT_SCALE=0.02 bun test). Defaults to 1.
function reviewTimeoutScale(): number {
  const parsed = Number(process.env.PI_CODE_REVIEW_TIMEOUT_SCALE);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}
const REVIEW_TIMEOUT_SCALE = reviewTimeoutScale();
export const REVIEW_PROMPT_DISPATCH_TIMEOUT_MS = Math.max(1, Math.round(6_000 * REVIEW_TIMEOUT_SCALE));
export const REVIEW_PROMPT_POST_INPUT_SETTLEMENT_TIMEOUT_MS = Math.max(1, Math.round(5_000 * REVIEW_TIMEOUT_SCALE));
// Initial fast-poll grace window after a failed agent_end. This is not a hard
// settlement deadline: while Pi stays busy past it, settlement polls back off
// to REVIEW_AGENT_END_BUSY_POLL_INTERVAL_MS until the agent becomes idle.
export const REVIEW_AGENT_END_SETTLEMENT_GRACE_MS = Math.max(1, Math.round(5_000 * REVIEW_TIMEOUT_SCALE));
// Low-frequency poll interval after the initial fast-poll grace period while
// Pi is busy (e.g., during built-in auto-retry backoff or a retried LLM call).
export const REVIEW_AGENT_END_BUSY_POLL_INTERVAL_MS = Math.max(25, Math.round(1_000 * REVIEW_TIMEOUT_SCALE));
const MAX_FOREGROUND_WORKFLOW_RETRIES = 1;

export function clearReviewAgentEndSettlementTimer(state: ReviewLifecycleState): void {
  if (state.reviewAgentEndSettlementTimer !== undefined) {
    clearTimeout(state.reviewAgentEndSettlementTimer);
    state.reviewAgentEndSettlementTimer = undefined;
  }
}

export type AsyncFanoutPollAction = "adopted" | "waiting" | "proceed";

export type ReviewDispatchDeps = {
  lifecycle: ReviewLifecycleState;
  finishAfterTerminalFailure: (ctx: ExtensionContext, diagnostic?: string) => void;
  generationForState: (state: ReviewTodoState | undefined) => string | undefined;
  persistTodoState: (
    ctx: ExtensionContext,
    state: ReviewTodoState,
    options: { operation: string; retainOnFailure?: boolean },
  ) => { persisted: boolean; error?: string };
  sendUserMessage: (message: string) => unknown;
  // Adopt-or-wait for a detached reviewer fan-out whose results may still
  // arrive as branch notifies instead of a tool_result. Absent in tests
  // that settle synchronously.
  asyncFanout?: {
    poll: (ctx: ExtensionContext) => AsyncFanoutPollAction;
    pollMs?: () => number;
  };
};

// Prompt dispatch and settlement timers, extracted from the extension entry
// so index.ts keeps registration and wiring only. Created once per extension
// registration; the lifecycle and callbacks are owned by the entry.
export function createReviewDispatch(deps: ReviewDispatchDeps) {
  const { lifecycle } = deps;

  const settleReviewPromptDispatch = (
    ctx: ExtensionContext,
    generation: string,
    diagnostic?: string,
  ) => {
    const pending = lifecycle.pendingReviewPrompt;
    if (
      !pending
      || pending.generation !== generation
      || lifecycle.reviewTurnActive
      || lifecycle.reviewTodoState?.active !== true
    ) return;

    clearReviewPromptDispatchTimer(lifecycle);
    lifecycle.pendingReviewPrompt = undefined;
    deps.finishAfterTerminalFailure(
      ctx,
      diagnostic ?? "review prompt dispatch completed without starting a review turn",
    );
  };

  const observeReviewPromptDispatch = (
    ctx: ExtensionContext,
    generation: string,
    dispatch: Promise<void>,
  ) => {
    void dispatch.then(
      () => settleReviewPromptDispatch(ctx, generation),
      (error) => settleReviewPromptDispatch(
        ctx,
        generation,
        `review prompt dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  };

  const scheduleReviewPromptDispatchTimeout = (ctx: ExtensionContext, generation: string) => {
    clearReviewPromptDispatchTimer(lifecycle);
    if (!lifecycle.pendingReviewPrompt || lifecycle.pendingReviewPrompt.generation !== generation) return;
    lifecycle.reviewPromptDispatchTimer = setTimeout(() => {
      lifecycle.reviewPromptDispatchTimer = undefined;
      const pending = lifecycle.pendingReviewPrompt;
      // A correlated input has been accepted, but before_agent_start may still
      // be delayed by another extension. Give that hook one additional bounded
      // grace period, then fail closed if it never claims the review turn.
      if (pending?.generation === generation && pending.inputObserved) {
        lifecycle.reviewPromptDispatchTimer = setTimeout(() => {
          lifecycle.reviewPromptDispatchTimer = undefined;
          settleReviewPromptDispatch(
            ctx,
            generation,
            "review prompt dispatch timed out after input was observed without starting a review turn",
          );
        }, REVIEW_PROMPT_POST_INPUT_SETTLEMENT_TIMEOUT_MS);
        return;
      }
      settleReviewPromptDispatch(ctx, generation, "review prompt dispatch timed out before starting a review turn");
    }, REVIEW_PROMPT_DISPATCH_TIMEOUT_MS);
  };

  const scheduleReviewAgentEndSettlement = (ctx: ExtensionContext) => {
    if (lifecycle.reviewAgentEndSettlementTimer !== undefined) return;

    const deadline = Date.now() + REVIEW_AGENT_END_SETTLEMENT_GRACE_MS;
    const check = () => {
      lifecycle.reviewAgentEndSettlementTimer = undefined;
      if (!lifecycle.reviewAgentEndFailed || !lifecycle.reviewTurnActive) return;

      // A detached fan-out keeps working after the parent run ends. Adopt
      // its branch-delivered completion, or wait bounded, instead of
      // failing closed while reviewers are still running.
      if (deps.asyncFanout) {
        const action = deps.asyncFanout.poll(ctx);
        if (action === "adopted") {
          // Wait bounded for the follow-up report turn instead of disarming
          // the settlement timer; if no report arrives before the budget
          // expires, the next poll returns "proceed" and fails closed.
          lifecycle.reviewAsyncAwaitingReport = true;
          lifecycle.reviewAgentEndFailureDiagnostic = undefined;
          const pollMs = deps.asyncFanout.pollMs?.() ?? 2000;
          lifecycle.reviewAgentEndSettlementTimer = setTimeout(check, pollMs);
          return;
        }
        if (action === "waiting") {
          const pollMs = deps.asyncFanout.pollMs?.() ?? 2000;
          lifecycle.reviewAgentEndSettlementTimer = setTimeout(check, pollMs);
          return;
        }
      }

      const idle = typeof ctx.isIdle !== "function" || ctx.isIdle();
      if (!idle) {
        const remaining = deadline - Date.now();
        // A busy agent after an error agent_end may still be in Pi's built-in
        // automatic retry (backoff + retried LLM request, which can take minutes).
        // Never release active review state, tools, or generated agents while
        // the agent is busy; back off to a low-frequency poll after the initial
        // grace period until it becomes idle, retries, or settles.
        const nextDelay = remaining > 0 ? Math.min(25, remaining) : REVIEW_AGENT_END_BUSY_POLL_INTERVAL_MS;
        lifecycle.reviewAgentEndSettlementTimer = setTimeout(check, nextDelay);
        return;
      }

      lifecycle.reviewAgentEndFailed = false;
      lifecycle.reviewTurnActive = false;
      deps.finishAfterTerminalFailure(ctx);
    };

    lifecycle.reviewAgentEndSettlementTimer = setTimeout(check, 0);
  };

  const retryReviewWorkflow = (ctx: ExtensionContext) => {
    if (
      lifecycle.reviewValidatedForegroundFanout
      || !lifecycle.reviewWorkflowRetryEligible
      || lifecycle.reviewSubagentResultDiagnostic === undefined
      || lifecycle.reviewWorkflowRetryCount >= MAX_FOREGROUND_WORKFLOW_RETRIES
    ) return false;

    const state = lifecycle.reviewTodoState;
    const generation = deps.generationForState(state);
    if (!state || !generation) return false;
    if (state.items.some((item) => item.id === "report" && item.status === "completed")) return false;

    const retryTodo = applyReviewTodoAction(state, {
      action: "start",
      id: "validate",
      detail: `Retrying the foreground reviewer workflow (${lifecycle.reviewWorkflowRetryCount + 1}/${MAX_FOREGROUND_WORKFLOW_RETRIES})`,
    });
    if (retryTodo.state === state) return false;
    const persistence = deps.persistTodoState(ctx, retryTodo.state, {
      operation: "the reviewer workflow retry state",
      retainOnFailure: true,
    });
    if (!persistence.persisted) {
      deps.finishAfterTerminalFailure(
        ctx,
        `Unable to persist the reviewer workflow retry state: ${persistence.error ?? "unknown error"}`,
      );
      return false;
    }

    lifecycle.reviewWorkflowRetryCount += 1;
    lifecycle.reviewTurnActive = false;
    lifecycle.reviewScopeGuardActive = false;
    lifecycle.reviewAgentEndFailed = false;
    lifecycle.reviewAgentEndFailureDiagnostic = undefined;
    lifecycle.reviewAgentEndLastAssistantMessage = undefined;
    lifecycle.pendingReviewPrompt = {
      generation,
      inputObserved: false,
      candidateInvalidated: false,
    };

    const retryMessage = [
      reviewCorrelationMarker(generation),
      reviewDispatchMarker(generation),
      "The previous reviewer result was not recognized as the package-owned foreground workflow.",
      "Retry the exact file-backed workflow once with async: false. Do not call individual reviewers directly.",
      "If the retry still fails, preserve any mapped reviewer results, mark only the unavailable reviewer or validation step, and publish a partial report.",
    ].join("\n");

    try {
      // Declared return type is void; the runtime may still hand back a promise.
      // SAFETY: the cast only probes for a thenable (`typeof dispatch?.then`) and never assumes one; a void return stays undefined.
      const dispatch = deps.sendUserMessage(retryMessage) as unknown as Promise<void> | undefined;
      scheduleReviewPromptDispatchTimeout(ctx, generation);
      if (typeof dispatch?.then === "function") {
        observeReviewPromptDispatch(ctx, generation, dispatch);
      }
    } catch (error) {
      lifecycle.pendingReviewPrompt = undefined;
      deps.finishAfterTerminalFailure(
        ctx,
        `review workflow retry dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return true;
  };

  const clearSettlementTimer = () => clearReviewAgentEndSettlementTimer(lifecycle);

  return {
    settleReviewPromptDispatch,
    observeReviewPromptDispatch,
    scheduleReviewPromptDispatchTimeout,
    scheduleReviewAgentEndSettlement,
    retryReviewWorkflow,
    clearSettlementTimer,
  };
}
