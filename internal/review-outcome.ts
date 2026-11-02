// Canonical reviewer-receipt outcome shared by the extension and its tests.
//
// The file-backed workflow script (code-review-workflow.js) executes through
// AsyncFunction and cannot import modules, so it mirrors this precedence
// inline. Keep the two identical: the parity test pins every verdict, and the
// state fallbacks stay owned by internal/review-reviewer-config.json.
export interface ReviewerReceipt {
  stopped?: unknown;
  detached?: unknown;
  interrupted?: unknown;
  state?: unknown;
  ok?: unknown;
  success?: unknown;
  exitCode?: unknown;
}

// Whitespace-collapsed lowercase state: a provider "Completed " must classify
// the same as "completed" on both sides of the fan-out.
export function normalizeReviewerState(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/g, " ").trim().toLowerCase();
  return normalized || undefined;
}

export function classifyReviewerReceipt(
  result: ReviewerReceipt,
  failureStates: ReadonlySet<string>,
  successStates: ReadonlySet<string>,
): boolean | undefined {
  if (result.stopped === true || result.detached === true || result.interrupted === true) return false;
  const state = normalizeReviewerState(result.state);
  if (state !== undefined && failureStates.has(state)) return false;
  if (typeof result.ok === "boolean" && (typeof result.success !== "boolean" || result.success === result.ok)) {
    return result.ok;
  }
  if (typeof result.ok !== "boolean" && typeof result.success === "boolean") return result.success;
  // A conflicting ok/success pair is corrupt: trust neither and fall through
  // to the transport and state signals instead of picking one side.
  if (typeof result.exitCode === "number" && Number.isInteger(result.exitCode)) {
    return result.exitCode === 0;
  }
  if (state !== undefined && successStates.has(state)) return true;
  return undefined;
}
