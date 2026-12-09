import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  expectedReviewReviewerKeys,
  formatReviewSubagentResultFailureDiagnostic,
  mergeReviewSubagentResultFailures,
  reviewSubagentResultFailures,
  REVIEW_SUBAGENT_FAILURE_STATES,
  REVIEW_SUBAGENT_SUCCESS_STATES,
} from "./review-fanout-validation.js";
import type { AsyncFanoutPollAction } from "./review-dispatch.js";
import { reviewGenerationForState, reviewGenerationRuntimeAgents } from "./review-generated-agents.js";
import type { ReviewLifecycleState } from "./review-lifecycle-state.js";
import { isRecord, type ReviewTodoState } from "./review-todos.js";

// A receipt binds only once every expected reviewer reached a terminal
// state. The gate must accept the full documented terminal set (shared
// with the foreground fan-out states): anything narrower silently drops a
// deterministically finished run and burns the whole wait budget instead.
function isAsyncTerminalStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return REVIEW_SUBAGENT_SUCCESS_STATES.has(normalized) || REVIEW_SUBAGENT_FAILURE_STATES.has(normalized);
}

// Background (detached/async) reviewer fan-out completions arrive as session
// `custom_message` notifies (pi-subagents `subagent-notify`), never as the
// `tool_result` the extension observes. When the parent run settles before
// the fan-out finishes, the results still land in the branch: adopt them
// here instead of failing the review closed while children are working.

export type AsyncWorkflowChildCompletion = {
  key: string;
  agent: string;
  status: string;
  outputArtifactPath?: string;
};

export type AsyncWorkflowCompletion = {
  children: AsyncWorkflowChildCompletion[];
};

function notifiedChildRunGroups(entry: unknown): AsyncWorkflowChildCompletion[][] {
  if (!isRecord(entry) || entry.type !== "custom_message" || entry.customType !== "subagent-notify") return [];
  if (!isRecord(entry.details) || !Array.isArray(entry.details.runs)) return [];
  const groups: AsyncWorkflowChildCompletion[][] = [];
  for (const run of entry.details.runs) {
    if (!isRecord(run) || !Array.isArray(run.childRuns)) continue;
    const children: AsyncWorkflowChildCompletion[] = [];
    for (const child of run.childRuns) {
      if (!isRecord(child) || typeof child.workflowKey !== "string" || typeof child.agent !== "string" || typeof child.status !== "string") continue;
      children.push({
        key: child.workflowKey,
        agent: child.agent,
        status: child.status,
        ...(typeof child.outputArtifactPath === "string" ? { outputArtifactPath: child.outputArtifactPath } : {}),
      });
    }
    if (children.length > 0) groups.push(children);
  }
  return groups;
}

// Latest branch receipt whose children cover every expected reviewer at a
// terminal status. Agent runtime names are generation-unique, so matching
// every expected key to its exact runtime agent binds the receipt to the
// active generation without trusting model-authored input.
export function findAsyncWorkflowCompletion(
  branch: readonly unknown[],
  runtimeAgents: Readonly<Record<string, string>>,
): AsyncWorkflowCompletion | undefined {
  const expectedKeys = Object.keys(runtimeAgents);
  if (expectedKeys.length === 0) return undefined;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const groups = notifiedChildRunGroups(branch[index]);
    for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
      const byKey = new Map(groups[groupIndex]!.map((child) => [child.key, child]));
      if (!expectedKeys.every((key) => byKey.get(key)?.agent === runtimeAgents[key])) continue;
      if (!expectedKeys.every((key) => isAsyncTerminalStatus(byKey.get(key)!.status))) continue;
      return { children: expectedKeys.map((key) => byKey.get(key)!) };
    }
  }
  return undefined;
}

export type AsyncWorkflowResult = {
  key: string;
  ok: boolean;
  state: string;
  output?: string;
  error?: string;
};

// Read the persisted per-reviewer outputs. A completed run without a
// readable output is a failure, never a silent pass: findings must come
// from evidence, not from a status flag alone.
export function readAsyncWorkflowResults(
  completion: AsyncWorkflowCompletion,
  readFile: (path: string) => string | undefined,
): AsyncWorkflowResult[] {
  return completion.children.map((child) => {
    if (!REVIEW_SUBAGENT_SUCCESS_STATES.has(child.status.toLowerCase())) {
      return { key: child.key, ok: false, state: child.status, error: `Background reviewer run ended with status '${child.status}'.` };
    }
    const output = child.outputArtifactPath ? readFile(child.outputArtifactPath) : undefined;
    if (output === undefined || output.trim().length === 0) {
      return { key: child.key, ok: false, state: child.status, error: `Background reviewer output for '${child.key}' is missing or empty.` };
    }
    return { key: child.key, ok: true, state: "completed", output };
  });
}

// The fan-out is outstanding while every expected reviewer row is still
// pending or in progress (not yet terminal). A blocked/failed row means
// the run already concluded.
export function isReviewerFanoutOutstanding(
  state: ReviewTodoState | undefined,
  expectedKeys: readonly string[],
): boolean {
  if (!state?.active) return false;
  const byId = new Map(state.items.map((item) => [item.id, item]));
  return expectedKeys.length > 0 && expectedKeys.every((key) => {
    const item = byId.get(key);
    return item !== undefined && (item.status === "pending" || item.status === "in_progress");
  });
}

// Waiting is only worthwhile once reviewers actually started: untouched rows
// with no fan-out signal mean nothing was dispatched, so settlement keeps
// its fail-closed behavior instead of idling out the budget.
export function hasReviewerFanoutStarted(
  state: ReviewTodoState | undefined,
  expectedKeys: readonly string[],
): boolean {
  if (!state?.active) return false;
  const byId = new Map(state.items.map((item) => [item.id, item]));
  return expectedKeys.some((key) => byId.get(key)?.status === "in_progress");
}

const DEFAULT_ASYNC_FANOUT_WAIT_MS = 15 * 60 * 1000;

export const ASYNC_FANOUT_WAIT_MS_ENV = "PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS";
export const ASYNC_TIMEOUT_SCALE_ENV = "PI_CODE_REVIEW_TIMEOUT_SCALE";

function isValidAsyncWaitOverride(value: string): boolean {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0;
}

function isValidTimeoutScale(value: string): boolean {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}

// Mirror the PI_REVIEW_FIX_* handling: a typo silently changes the wait
// into a 15-minute hang, so invalid values warn and fall back explicitly.
export function collectInvalidAsyncEnvWarnings(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const warnings: string[] = [];
  const rawWait = env[ASYNC_FANOUT_WAIT_MS_ENV];
  if (rawWait !== undefined && rawWait.trim().length > 0 && !isValidAsyncWaitOverride(rawWait)) {
    warnings.push(`Ignoring invalid ${ASYNC_FANOUT_WAIT_MS_ENV}="${rawWait.trim()}" (expected a non-negative number of milliseconds).`);
  }
  const rawScale = env[ASYNC_TIMEOUT_SCALE_ENV];
  if (rawScale !== undefined && rawScale.trim().length > 0 && !isValidTimeoutScale(rawScale)) {
    warnings.push(`Ignoring invalid ${ASYNC_TIMEOUT_SCALE_ENV}="${rawScale.trim()}" (expected a positive number).`);
  }
  return warnings;
}

// Bounded wait so a detached fan-out gets adopted, but a lost one still
// fails closed instead of hanging the review forever.
export function asyncFanoutWaitMs(): number {
  const raw = process.env[ASYNC_FANOUT_WAIT_MS_ENV];
  if (raw !== undefined && raw.trim().length > 0) {
    const override = Number(raw);
    if (Number.isFinite(override) && override >= 0) return override;
  }
  const scale = Number(process.env[ASYNC_TIMEOUT_SCALE_ENV]);
  const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(1, Math.round(DEFAULT_ASYNC_FANOUT_WAIT_MS * factor));
}

export function asyncFanoutPollMs(): number {
  const scale = Number(process.env[ASYNC_TIMEOUT_SCALE_ENV]);
  const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(250, Math.round(2000 * factor));
}

// Adopt a detached fan-out whose completion landed in the branch as a
// background notify instead of a tool_result. The lifecycle and its
// diagnostics are owned by the extension entry; this factory only reads and
// updates them.
export type ReviewAsyncAdoptionDeps = {
  lifecycle: ReviewLifecycleState;
};

export function createReviewAsyncAdoption({ lifecycle }: ReviewAsyncAdoptionDeps) {
  // Returns true when usable results were adopted and the review can continue.
  const adoptAsyncWorkflowCompletion = (ctx: ExtensionContext): boolean => {
    const state = lifecycle.reviewTodoState;
    if (!lifecycle.reviewTurnActive || !state?.active || !state.scope) return false;
    if (lifecycle.reviewValidatedForegroundFanout) return false;
    const generation = reviewGenerationForState(state);
    const runtimeAgents = reviewGenerationRuntimeAgents(generation);
    if (!generation || !runtimeAgents) return false;
    const expectedKeys = expectedReviewReviewerKeys(state);
    if (!isReviewerFanoutOutstanding(state, expectedKeys)) return false;
    const expectedRuntimeAgents = Object.fromEntries(
      expectedKeys
        .map((key) => [key, runtimeAgents[key]] as const)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0),
    );
    if (Object.keys(expectedRuntimeAgents).length !== expectedKeys.length) return false;
    const completion = findAsyncWorkflowCompletion(ctx.sessionManager.getBranch(), expectedRuntimeAgents);
    if (!completion) return false;
    // Keep the first read error per artifact: the downstream failure note
    // only says "missing or empty", which hides ENOENT vs EACCES vs
    // transient I/O when debugging a detached delivery.
    const readErrors: string[] = [];
    const results = readAsyncWorkflowResults(completion, (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch (error) {
        readErrors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    });
    if (readErrors.length > 0) {
      ctx.ui.notify(`Background reviewer artifact read failed for ${readErrors.join("; ")}.`, "warning");
    }
    const details = { mode: "workflow", results };
    lifecycle.reviewFailedSubagentResults = mergeReviewSubagentResultFailures(
      lifecycle.reviewFailedSubagentResults,
      reviewSubagentResultFailures(details, expectedKeys),
    );
    // An adopted result supersedes a transient malformed result from an
    // earlier attempt. Do not leave the old diagnostic sticky.
    lifecycle.reviewSubagentResultDiagnostic = formatReviewSubagentResultFailureDiagnostic(details, expectedKeys);
    // Failed background runs never count as usable: fail closed so the
    // recorded failure diagnostic and retry path surface instead of
    // completing on missing evidence.
    if (!results.every((result) => result.ok)) return false;
    lifecycle.reviewWorkflowRetryEligible = false;
    lifecycle.reviewValidatedForegroundFanout = true;
    lifecycle.reviewConcurrentSubagentDiagnostic = undefined;
    lifecycle.reviewToolFailureDiagnostic = undefined;
    lifecycle.reviewUnsupportedAsyncDiagnostic = undefined;
    ctx.ui.notify("Adopted the background reviewer fan-out result; continuing the review.", "info");
    return true;
  };

  // Bounded wait for a detached fan-out: adopt its completion, keep
  // waiting while started reviewers are still running, or let settlement
  // proceed (fail-closed with a timeout note) once the budget is spent.
  // Waiting applies only while no fan-out signal has arrived yet and at
  // least one reviewer started; untouched rows mean nothing was
  // dispatched, so settlement keeps its fail-closed behavior. A received
  // result keeps the existing retry and fail-closed paths untouched.
  const pollAsyncFanout = (ctx: ExtensionContext): AsyncFanoutPollAction => {
    const state = lifecycle.reviewTodoState;
    if (lifecycle.reviewTurnActive && lifecycle.reviewAsyncAwaitingReport) {
      const startedAt = state?.startedAt ?? Date.now();
      if (Date.now() - startedAt > asyncFanoutWaitMs()) {
        const invalidAsyncEnv = collectInvalidAsyncEnvWarnings(process.env);
        lifecycle.reviewToolFailureDiagnostic =
          `Background reviewer fan-out was adopted, but no review report was published within ${Math.max(1, Math.round(asyncFanoutWaitMs() / 60000))} minutes; rerun the review.${invalidAsyncEnv.length > 0 ? ` ${invalidAsyncEnv.join(" ")}` : ""}`;
        return "proceed";
      }
      return "waiting";
    }
    if (!lifecycle.reviewTurnActive || lifecycle.reviewValidatedForegroundFanout) return "proceed";
    if (
      lifecycle.reviewFailedSubagentResults.length > 0
      || lifecycle.reviewSubagentResultDiagnostic !== undefined
      || lifecycle.reviewToolFailureDiagnostic !== undefined
      || lifecycle.reviewConcurrentSubagentDiagnostic !== undefined
      || lifecycle.reviewUnsupportedAsyncDiagnostic !== undefined
      || lifecycle.reviewWorkflowRetryEligible
    ) return "proceed";
    const expectedKeys = expectedReviewReviewerKeys(state);
    if (!isReviewerFanoutOutstanding(state, expectedKeys) || !hasReviewerFanoutStarted(state, expectedKeys)) return "proceed";
    if (adoptAsyncWorkflowCompletion(ctx)) return "adopted";
    // Adoption may have seen a terminal background completion with failed or
    // missing outputs and recorded diagnostics above: proceed immediately so a
    // clean-stop turn records blocked reviewer rows instead of arming a timer
    // that escalates into a terminal agent failure on the next tick.
    if (
      lifecycle.reviewFailedSubagentResults.length > 0
      || lifecycle.reviewSubagentResultDiagnostic !== undefined
    ) return "proceed";
    const startedAt = state?.startedAt ?? Date.now();
    if (Date.now() - startedAt > asyncFanoutWaitMs()) {
      // A typo here looks like a hang, so point at it instead of leaving
      // the generic timeout note as the only clue.
      const invalidAsyncEnv = collectInvalidAsyncEnvWarnings(process.env);
      lifecycle.reviewToolFailureDiagnostic =
        `Background reviewer fan-out did not complete within ${Math.max(1, Math.round(asyncFanoutWaitMs() / 60000))} minutes; rerun the review.${invalidAsyncEnv.length > 0 ? ` ${invalidAsyncEnv.join(" ")}` : ""}`;
      return "proceed";
    }
    return "waiting";
  };

  return { adoptAsyncWorkflowCompletion, pollAsyncFanout };
}
