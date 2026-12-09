import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReviewLifecycleState } from "./review-lifecycle-state.js";
import type { ReviewTodoState } from "./review-todos.js";

export type ReviewTodoPersistenceOptions = {
  operation?: string;
  retainOnFailure?: boolean;
  finalize?: boolean;
  notifyOnFailure?: boolean;
};

type ReviewTodoPersistenceDeps = {
  lifecycle: ReviewLifecycleState;
  appendTodoState: (state: ReviewTodoState) => void;
  renderTodo: (ctx: ExtensionContext, state: ReviewTodoState) => void;
  markIncomplete: (state: ReviewTodoState, diagnostic: string) => ReviewTodoState;
  releaseReview: () => void;
};

function reviewPersistenceErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createReviewTodoPersistence({
  lifecycle,
  appendTodoState,
  renderTodo,
  markIncomplete,
  releaseReview,
}: ReviewTodoPersistenceDeps) {
  const notifyReviewTodoPersistenceFailure = (ctx: ExtensionContext, operation: string, error: unknown) => {
    ctx.ui.notify(
      `Unable to persist code review ${operation}: ${reviewPersistenceErrorMessage(error)}`,
      "error",
    );
  };

  const updateReviewTodoStateInMemory = (ctx: ExtensionContext, state: ReviewTodoState) => {
    lifecycle.reviewTodoState = state;
    renderTodo(ctx, state);
  };

  const setReviewTodoState = (
    ctx: ExtensionContext,
    state: ReviewTodoState,
    options: ReviewTodoPersistenceOptions = {},
  ) => {
    const operation = options.operation ?? "the checklist state";
    try {
      appendTodoState(state);
    } catch (error) {
      if (!options.retainOnFailure && !options.finalize) throw error;

      lifecycle.pendingReviewTodoPersistence = {
        context: ctx,
        state,
        operation,
        finalize: options.finalize === true,
      };
      if (!options.finalize) updateReviewTodoStateInMemory(ctx, state);
      const diagnostic = reviewPersistenceErrorMessage(error);
      if (options.notifyOnFailure !== false) notifyReviewTodoPersistenceFailure(ctx, operation, error);
      return { persisted: false, error: diagnostic };
    }

    lifecycle.pendingReviewTodoPersistence = undefined;
    updateReviewTodoStateInMemory(ctx, state);
    return { persisted: true };
  };

  const retryPendingReviewTodoPersistence = (ctx?: ExtensionContext) => {
    const pending = lifecycle.pendingReviewTodoPersistence;
    if (!pending) return true;

    const retryContext = ctx ?? pending.context;
    try {
      appendTodoState(pending.state);
    } catch (error) {
      notifyReviewTodoPersistenceFailure(retryContext, `${pending.operation} retry`, error);
      if (pending.finalize) {
        // Durable terminal state is uncertain after a failed retry; keep the
        // TUI visibly incomplete while never letting the runtime-only review
        // guard or tools survive into an unrelated turn.
        const fallbackState = markIncomplete(
          pending.state,
          `Checklist persistence failed during ${pending.operation} retry: ${reviewPersistenceErrorMessage(error)}`,
        );
        updateReviewTodoStateInMemory(retryContext, fallbackState);
        releaseReview();
      } else {
        const diagnostic = `Checklist persistence failed during ${pending.operation} retry: ${reviewPersistenceErrorMessage(error)}`;
        const terminalState = markIncomplete(pending.state, diagnostic);
        lifecycle.pendingReviewTodoPersistence = {
          ...pending,
          state: terminalState,
          operation: "the incomplete review state",
          finalize: true,
        };
        // Keep the in-memory review active until the terminal append succeeds,
        // while ensuring releaseReviewTodo() can safely clear the runtime.
        updateReviewTodoStateInMemory(retryContext, {
          ...terminalState,
          active: true,
          outcome: undefined,
          completedAt: undefined,
        });
        releaseReview();
      }
      return false;
    }

    lifecycle.pendingReviewTodoPersistence = undefined;
    updateReviewTodoStateInMemory(retryContext, pending.state);
    if (pending.finalize) releaseReview();
    return true;
  };

  return {
    notifyReviewTodoPersistenceFailure,
    updateReviewTodoStateInMemory,
    setReviewTodoState,
    retryPendingReviewTodoPersistence,
  };
}
