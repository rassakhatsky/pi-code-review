import { REVIEW_SUBAGENT_FAILURE_STATES, REVIEW_SUBAGENT_SUCCESS_STATES } from "./review-fanout-validation.js";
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
