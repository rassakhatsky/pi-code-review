import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import reviewerConfig from "../../internal/review-reviewer-config.json" with { type: "json" };
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerReviewGitScopeGuard, type ReviewDiffScope } from "../../internal/review-git-scope-guard.js";
import { collectCommittedDiff, formatReviewDiffSize, resolveReviewScope, reviewScopeIdentity, REVIEW_INLINE_DIFF_MAX_BUFFER, type ReviewScope } from "../../internal/review-scope.js";
import {
  applyReviewTodoAction,
  completeSuccessfulReviewTodoState,
  createReviewTodoState,
  finalizeReviewTodoState,
  recordReviewTodoFailure,
  renderReviewTodo,
  findPublishedReviewFindingsHeader,
  describePublishedReviewOptional,
  publishedReviewFindingsCount,
  restoreReviewTodoStateResult,
  reviewFindingsCount,
  reviewIntentMatches,
  reviewTodoStateNeedsPersistence,
  REVIEW_TODO_ENTRY,
  REVIEW_TODO_PARAMS,
  REVIEW_TODO_TOOL_NAME,
  REVIEW_AGENT_NAMES,
  isRecord,
  type ReviewAgentName,
  type ReviewTodoMode,
  type ReviewTodoState,
} from "../../internal/review-todos.js";
import {
  currentReviewThinking,
  findInvalidReviewFileThinking,
  normalizeReviewThinking,
  readReviewSettingsFile,
  readReviewSettingsFileWithStatus,
  renderReviewAgentMarkdown,
  resolveReviewAgentSettings,
  reviewSettingsSource,
  reviewTierCoveredByEnv,
  writeReviewSettingsFile,
  REVIEW_SETTINGS_RELATIVE_PATH,
  REVIEW_THINKING_LEVELS,
  type ReviewAgentTier,
  type ReviewSettingsFile,
  type ReviewThinkingLevel,
} from "../../internal/review-agent-settings.js";
import {
  appendReviewFeedback,
  parseReviewFeedbackArgs,
  readReviewFeedbackSummary,
  REVIEW_FEEDBACK_RELATIVE_PATH,
} from "../../internal/review-feedback.js";

const COMMAND_MARKER = "[pi-code-review]";
const REVIEW_DIFF_TOOL_NAME = "review_diff";
const REVIEW_ONLY_TOOL_NAMES = new Set([REVIEW_TODO_TOOL_NAME, REVIEW_DIFF_TOOL_NAME]);
const REVIEW_WORKFLOW_VERSION = "2026-09-24T16:11:10Z";
const SUBAGENT_CALL_IN_PROGRESS_DIAGNOSTIC = "Rejected: a subagent call is already in progress.";
const NO_REVIEW_FAILURE_REASON = "reason not exposed by subagent status/result";
// Fix mode embeds the last published report so a fresh or compacted session
// does not guess fixes from the checklist alone.
const MAX_FIX_REPORT_CHARS = 8_000;
const MAX_FIX_OVERVIEW_CHARS = 2_000;

export function extractFixReportOverview(report: string): string | undefined {
  // Fix mode keeps tail findings; prepend the short Code overview section so
  // the fixer still sees what changed without the full head cost. Accept the
  // numbered and suffixed headings reports actually use. Bold terminators
  // accept the same bounded Findings suffix as review-todos, so
  // "**Findings** (1 blocking)" still terminates without treating prose like
  // "**Findings** \u2014 the two blockers" as a header.
  const match = /^(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?|\d+\.[ \t]+)?(?:\*\*)?Code overview(?:[ \t]*[:\-(\u2013\u2014][^*\n]*)?(?:\*\*)?[ \t]*\n([\s\S]*?)^(?:#{1,6}[ \t]+|\d+\.[ \t]+\*\*[^*\n]+\*\*(?:[ \t]*[:\-(\u2013\u2014][ \t]*(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:issues?|comments?|findings?))?|issues?|comments?|findings?)?|none|no[ \t]+(?:issues?|findings?))?[ \t]*\)?)?[ \t]*$|\*\*[^*\n]+\*\*(?:[ \t]*[:\-(\u2013\u2014][ \t]*(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:issues?|comments?|findings?))?|issues?|comments?|findings?)?|none|no[ \t]+(?:issues?|findings?))?[ \t]*\)?)?[ \t]*$)/im.exec(report);
  const overview = match?.[1]?.trim();
  if (!overview) return undefined;
  return overview.length > MAX_FIX_OVERVIEW_CHARS ? `${overview.slice(0, MAX_FIX_OVERVIEW_CHARS)}\n…` : overview;
}
// Concurrent Pi sessions in one repo own different generation directories;
// only prune directories idle longer than this so session B never deletes
// session A's live review assets.
const STALE_REVIEW_AGENT_DIR_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_INLINE_PR_BODY_CHARS = 5_000;
const MAX_FOREGROUND_WORKFLOW_RETRIES = 1;
// Scale for the review settlement timeouts, so the timing-sensitive tests
// can run fast (PI_CODE_REVIEW_TIMEOUT_SCALE=0.02 bun test). Defaults to 1.
function reviewTimeoutScale(): number {
  const parsed = Number(process.env.PI_CODE_REVIEW_TIMEOUT_SCALE);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}
const REVIEW_TIMEOUT_SCALE = reviewTimeoutScale();
export const REVIEW_PROMPT_DISPATCH_TIMEOUT_MS = Math.max(1, Math.round(6_000 * REVIEW_TIMEOUT_SCALE));
export const REVIEW_PROMPT_POST_INPUT_SETTLEMENT_TIMEOUT_MS = Math.max(1, Math.round(5_000 * REVIEW_TIMEOUT_SCALE));
export const REVIEW_AGENT_END_SETTLEMENT_TIMEOUT_MS = Math.max(1, Math.round(5_000 * REVIEW_TIMEOUT_SCALE));
const GENERATED_AGENT_DIR = ".pi/agents/pi-code-review";
const GENERATED_AGENT_EXCLUDE_PATTERN = ".pi/agents/pi-code-review/";
const REVIEW_FEEDBACK_EXCLUDE_PATTERN = ".pi/code-review-feedback.jsonl";
const REVIEW_SETTINGS_EXCLUDE_PATTERN = ".pi/code-review-settings.json";
const REVIEW_SETTINGS_BACKUP_EXCLUDE_PATTERN = ".pi/code-review-settings.bak.json";
const REVIEW_SCOPE_GUARD_BRIDGE_FILENAME = "review-git-scope-guard.ts";
const REVIEW_GIT_SCOPE_GUARD_PATH = fileURLToPath(new URL("../../internal/review-git-scope-guard.ts", import.meta.url));
// Canonical reviewer keys and result states live in
// internal/review-reviewer-config.json; the workflow script derives its
// fan-out from the extension-resolved runtimeAgents mapping and accepts the
// states via args so the two sides cannot disagree.
const WORKFLOW_SCRIPT_PATH = fileURLToPath(new URL("../../internal/code-review-workflow.js", import.meta.url));
let cachedReviewWorkflowPrompt: string | undefined;
function loadReviewWorkflowPrompt(): string {
  // Lazy so a missing prompt file fails review start, never extension load.
  if (cachedReviewWorkflowPrompt === undefined) {
    cachedReviewWorkflowPrompt = readFileSync(new URL("../../internal/code-review-workflow.md", import.meta.url), "utf8").trim();
  }
  return cachedReviewWorkflowPrompt;
}
const FULL_REVIEW_SELECTION = "full";

export const REVIEW_AGENT_SPECS = [
  {
    name: "code-reviewer",
    tier: "reviewer",
    description: "Specialized reviewer for AGENTS.md adherence, correctness, regressions, and security issues in changed code.",
    sourcePath: "../../internal/review-agents/code-reviewer.md",
  },
  {
    name: "code-simplifier",
    tier: "light",
    description: "Specialized reviewer for dangerous complexity and maintainability risks in changed code.",
    sourcePath: "../../internal/review-agents/code-simplifier.md",
  },
  {
    name: "comment-analyzer",
    tier: "light",
    description: "Specialized reviewer for inaccurate, misleading, or stale changed comments and test descriptions.",
    sourcePath: "../../internal/review-agents/comment-analyzer.md",
  },
  {
    name: "pr-test-analyzer",
    tier: "light",
    description: "Specialized reviewer for high-signal missing test coverage in changed behavior.",
    sourcePath: "../../internal/review-agents/pr-test-analyzer.md",
  },
  {
    name: "silent-failure-hunter",
    tier: "reviewer",
    description: "Specialized reviewer for silent failures, swallowed errors, and misleading fallback behavior.",
    sourcePath: "../../internal/review-agents/silent-failure-hunter.md",
  },
  {
    name: "type-design-analyzer",
    tier: "reviewer",
    description: "Specialized reviewer for typing, interface safety, and type-design issues introduced by the change.",
    sourcePath: "../../internal/review-agents/type-design-analyzer.md",
  },
  {
    name: "scale-lean-reviewer",
    tier: "reviewer",
    description: "Specialized reviewer for load, speed, and lean waste: races, unbounded growth, and code that should not exist.",
    sourcePath: "../../internal/review-agents/scale-lean-reviewer.md",
  },
] as const;

function reviewGenerationAssets(generation: string) {
  const generationKey = createHash("sha256").update(generation).digest("hex");
  return {
    generationKey,
    agents: REVIEW_AGENT_SPECS.map((spec, index) => ({
      ...spec,
      runtimeName: `pcr-${generationKey.slice(0, 32)}-${index + 1}`,
    })),
  };
}

function reviewGenerationRuntimeAgents(generation: string | undefined): Record<string, string> | undefined {
  if (!generation) return undefined;
  return Object.fromEntries(
    reviewGenerationAssets(generation).agents.map(({ name, runtimeName }) => [name, runtimeName]),
  );
}

type PendingReviewTodoPersistence = {
  context: ExtensionContext;
  state: ReviewTodoState;
  operation: string;
  finalize: boolean;
};

type PreparedReview =
  | { kind: "skip"; message: string }
  | { kind: "review"; message: string; state: ReviewTodoState };

function diagnosticText(value: unknown): string | undefined {
  let text: string | undefined;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean") text = String(value);
  else if (value instanceof Error) {
    text = value.message || value.name || String(value);
  }
  else if (isRecord(value) && typeof value.message === "string") text = value.message;
  else if (isRecord(value) && typeof value.reason === "string") text = value.reason;
  else if (value !== undefined && value !== null) {
    try {
      const serialized = JSON.stringify(value);
      text = serialized === undefined ? String(value) : serialized;
    } catch {
      text = String(value);
    }
  }
  const normalized = text?.replace(/\s+/g, " ").trim();
  return normalized || undefined;
}

export function boundReviewFailureDetail(detail: string): string {
  if (detail.length <= 450) return detail;
  // Back up to a separator only when the head stays at least 400 chars, so the
  // dropped tail is a whole token (SHA, path) rather than a halved one. A
  // separator further back is ignored: backing up that far loses too much.
  const raw = detail.slice(0, 449);
  const head = raw.replace(/[\s;]+[^\s;]*$/, "");
  return `${head.length >= 400 ? head : raw}…`;
}

function formatReviewToolFailureDiagnostic(content: unknown, details: unknown): string {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!isRecord(item) || item.type !== "text") continue;
      const text = diagnosticText(item.text);
      if (text) parts.push(text);
    }
  } else {
    const text = diagnosticText(content);
    if (text) parts.push(text);
  }
  if (isRecord(details)) {
    for (const key of ["error", "reason", "message", "diagnostic", "terminalOutcome"]) {
      const value = diagnosticText(details[key]);
      if (value) parts.push(`${key}: ${value}`);
    }
  }
  const detail = [...new Set(parts)].join("; ");
  const boundedDetail = boundReviewFailureDetail(detail);
  return boundedDetail
    ? `Reviewer workflow tool failed: ${boundedDetail}`
    : `Reviewer workflow tool failed: ${NO_REVIEW_FAILURE_REASON}`;
}

type ReviewSubagentResult = Record<string, unknown>;

const REVIEW_SUBAGENT_FAILURE_STATES = new Set<string>(reviewerConfig.failureStates);
const REVIEW_SUBAGENT_SUCCESS_STATES = new Set<string>(reviewerConfig.successStates);

// Foreground workflow details expose flattened child execution receipts under
// results, while the file-backed workflow's normalized return value is under
// workflow.value. Prefer the projected value when present; its stable keys and
// synthetic diagnostics are the contract consumed by the parent extension.
// Raw receipts use workflowKey/exitCode rather than the ok field returned by
// the workflow script, so normalize both shapes for compatibility fixtures and
// non-workflow subagent results.
function inferredReviewSubagentSuccess(result: Record<string, unknown>): boolean | undefined {
  if (result.stopped === true || result.detached === true || result.interrupted === true) return false;

  const state = diagnosticText(result.state)?.toLowerCase();
  if (state !== undefined && REVIEW_SUBAGENT_FAILURE_STATES.has(state)) return false;
  if (typeof result.exitCode === "number" && Number.isInteger(result.exitCode)) {
    return result.exitCode === 0;
  }
  if (state !== undefined && REVIEW_SUBAGENT_SUCCESS_STATES.has(state)) return true;

  return undefined;
}

function normalizeReviewSubagentResult(result: unknown): ReviewSubagentResult {
  if (!isRecord(result)) return {};

  const normalized = { ...result };
  const key = result.key;
  const workflowKey = result.workflowKey;
  if (typeof key === "string") {
    if (workflowKey !== undefined && (typeof workflowKey !== "string" || workflowKey !== key)) {
      delete normalized.key;
    }
  } else if (key === undefined && typeof workflowKey === "string") {
    normalized.key = workflowKey;
  } else {
    delete normalized.key;
  }

  const ok = result.ok;
  const success = result.success;
  if (typeof ok === "boolean") {
    if (success !== undefined && (typeof success !== "boolean" || success !== ok)) {
      delete normalized.ok;
    }
  } else if (ok === undefined && typeof success === "boolean") {
    normalized.ok = success;
  } else {
    delete normalized.ok;
    const inferredSuccess = inferredReviewSubagentSuccess(result);
    if (inferredSuccess !== undefined) normalized.ok = inferredSuccess;
  }

  return normalized;
}

function normalizedReviewSubagentResults(details: unknown): ReviewSubagentResult[] {
  if (!isRecord(details)) return [];

  const workflow = details.workflow;
  if (isRecord(workflow) && Array.isArray(workflow.value)) {
    return workflow.value.map(normalizeReviewSubagentResult);
  }

  if (!Array.isArray(details.results)) return [];
  return details.results.map(normalizeReviewSubagentResult);
}

function reviewSubagentResultFailures(details: unknown, expectedKeys?: readonly string[]): ReviewSubagentResult[] {
  // When the expected fan-out keys are known, ignore extra receipts (for
  // example duplicate provider deliveries): only mapped reviewer failures
  // may block coverage.
  const expected = expectedKeys ? new Set(expectedKeys) : undefined;
  return normalizedReviewSubagentResults(details).filter((result) => {
    if (expected !== undefined && (typeof result.key !== "string" || !expected.has(result.key))) return false;
    const state = diagnosticText(result.state)?.toLowerCase();
    return result.ok !== true || (state !== undefined && REVIEW_SUBAGENT_FAILURE_STATES.has(state));
  });
}

function mergeReviewSubagentResultFailures(
  current: readonly ReviewSubagentResult[],
  incoming: readonly ReviewSubagentResult[],
): ReviewSubagentResult[] {
  const merged = [...current];
  for (const result of incoming) {
    const key = typeof result.key === "string" ? result.key : undefined;
    const existingIndex = key === undefined
      ? -1
      : merged.findIndex((candidate) => candidate.key === key);
    if (existingIndex >= 0) merged[existingIndex] = result;
    else merged.push(result);
  }
  return merged;
}

function reviewSubagentReceiptDiagnostic(result: ReviewSubagentResult): string | undefined {
  return diagnosticText(result.error)
    ?? diagnosticText(result.reason)
    ?? diagnosticText(result.message)
    ?? diagnosticText(result.terminalOutcome);
}

function formatReviewSubagentResultFailureDiagnostic(details: unknown, expectedKeys?: readonly string[]): string | undefined {
  const failedResults = reviewSubagentResultFailures(details, expectedKeys);
  if (failedResults.length === 0) return undefined;

  const detail = failedResults.map((result) => {
    const key = diagnosticText(result.key) ?? "unknown reviewer";
    const reason = reviewSubagentReceiptDiagnostic(result)
      ?? NO_REVIEW_FAILURE_REASON;
    return `${key}: ${reason}`;
  }).join("; ");
  const boundedDetail = boundReviewFailureDetail(detail);
  return `Reviewer pass failed: ${boundedDetail}`;
}

function expectedReviewReviewerKeys(state: ReviewTodoState | undefined): readonly string[] {
  if (state?.mode === "single" && state.agent) return [state.agent];
  return REVIEW_AGENT_NAMES;
}

function reviewWorkflowScopeDiagnostic(
  input: Record<string, unknown>,
  scope: ReviewDiffScope | undefined,
): string | undefined {
  if (!scope || typeof scope.branch !== "string" || typeof scope.mergeBase !== "string") {
    return "Reviewer workflow could not be validated against a complete frozen review scope.";
  }

  const args = input.args;
  if (!isRecord(args)) {
    return "Reviewer workflow input did not include the required frozen review scope arguments.";
  }

  const changedFiles = args.changedFiles;
  const changedFilesMatch = Array.isArray(changedFiles)
    && changedFiles.length === scope.changedFiles.length
    && changedFiles.every((file, index) => file === scope.changedFiles[index]);
  if (
    args.branch === scope.branch
    && args.mergeBase === scope.mergeBase
    && args.head === scope.headSha
    && changedFilesMatch
  ) return undefined;

  const receivedChangedFiles = Array.isArray(changedFiles)
    ? JSON.stringify(changedFiles)
    : diagnosticText(changedFiles) ?? "(missing)";
  return [
    "Reviewer workflow arguments did not match the frozen review scope.",
    `Expected branch=${scope.branch}, mergeBase=${scope.mergeBase}, head=${scope.headSha}, changedFiles=${JSON.stringify(scope.changedFiles)};`,
    `received branch=${diagnosticText(args.branch) ?? "(missing)"}, mergeBase=${diagnosticText(args.mergeBase) ?? "(missing)"}, head=${diagnosticText(args.head) ?? "(missing)"}, changedFiles=${receivedChangedFiles}.`,
  ].join(" ");
}

function reviewRuntimeAgentMappingText(value: unknown): string {
  if (!isRecord(value)) return "(missing)";
  return Object.keys(value).sort().map((key) => `${key}=${diagnosticText(value[key]) ?? "(missing)"}`).join(", ");
}

function hasExpectedRuntimeAgentMapping(
  value: unknown,
  expected: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!expected || !isRecord(value)) return false;
  const expectedKeys = Object.keys(expected);
  const receivedKeys = Object.keys(value);
  return receivedKeys.length === expectedKeys.length
    && expectedKeys.every((key) => value[key] === expected[key]);
}

function validateReviewSubagentFanout(
  input: Record<string, unknown>,
  details: Record<string, unknown>,
  state: ReviewTodoState | undefined,
  expectedScope?: ReviewDiffScope,
  expectedRuntimeAgents?: Readonly<Record<string, string>>,
): { valid: boolean; diagnostic: string } {
  if (input.workflow !== WORKFLOW_SCRIPT_PATH) {
    return {
      valid: false,
      diagnostic: "Reviewer result did not come from the expected foreground review workflow.",
    };
  }
  if (details.mode !== "workflow" || !Array.isArray(details.results)) {
    return {
      valid: false,
      diagnostic: "Reviewer workflow result did not include a mapped foreground reviewer fan-out.",
    };
  }

  const scopeDiagnostic = reviewWorkflowScopeDiagnostic(input, expectedScope);
  if (scopeDiagnostic) return { valid: false, diagnostic: scopeDiagnostic };

  const inputArgs = isRecord(input.args) ? input.args : undefined;
  if (!hasExpectedRuntimeAgentMapping(inputArgs?.runtimeAgents, expectedRuntimeAgents)) {
    return {
      valid: false,
      diagnostic: [
        "Reviewer workflow runtime-agent mapping did not match the active generation.",
        `Expected: ${reviewRuntimeAgentMappingText(expectedRuntimeAgents)};`,
        `received: ${reviewRuntimeAgentMappingText(inputArgs?.runtimeAgents)}.`,
      ].join(" "),
    };
  }

  const expectedKeys = expectedReviewReviewerKeys(state);
  const resultKeys = normalizedReviewSubagentResults(details).map((result) =>
    typeof result.key === "string" ? result.key : undefined);
  const receivedKeys = resultKeys.map((key) => key ?? "(missing)").join(", ") || "(none)";
  // Accept a superset: one duplicate provider receipt must not invalidate an
  // otherwise complete fan-out. Every expected key must still be present.
  const hasExpectedKeys = expectedKeys.every((key) => resultKeys.includes(key));
  if (!hasExpectedKeys) {
    return {
      valid: false,
      diagnostic: `Reviewer workflow result keys did not match the expected reviewer fan-out. Expected: ${expectedKeys.join(", ")}; received: ${receivedKeys}.`,
    };
  }

  return { valid: true, diagnostic: "" };
}

export function truncatePrBodyForPrompt(body: string): string {
  // Array.from splits by code point so a cut never halves a surrogate pair.
  const chars = Array.from(body);
  if (chars.length <= MAX_INLINE_PR_BODY_CHARS) return body;
  return `${chars.slice(0, MAX_INLINE_PR_BODY_CHARS).join("")}\n\u2026(truncated from ${chars.length} chars)`;
}

function formatReviewScope(scope: ReviewScope) {
  const changedFiles = scope.changedFiles.length > 0
    ? scope.changedFiles.map((file) => `- ${file}`).join("\n")
    : "(none)";

  return [
    "Resolved review scope (computed by the extension; do not rerun metadata commands):",
    `Branch: ${scope.branch || "(detached HEAD)"}`,
    `Local main SHA: ${scope.mainSha}`,
    `HEAD SHA: ${scope.headSha}`,
    `Merge-base SHA: ${scope.mergeBase}`,
    ...(scope.staleMainCommits !== undefined && scope.staleMainCommits > 0
      ? [`WARNING: local main is ${scope.staleMainCommits} commits behind ${scope.staleMainRef ?? "origin/main"}; the baseline may be stale. Do not fetch or rebase during the review; tell the user to refresh local main and re-run. (--pr only adds PR title/body as intent context; it does not refresh the baseline.)`]
      : []),
    ...(scope.newCommitsOnly && scope.lastReviewedHead
      ? [`Re-review: new commits since last review at ${scope.lastReviewedHead}; prioritize the new-commits diff below.`]
      : []),
    ...(scope.prContextAvailable === true && scope.prNumber !== undefined
      ? [
        ...(scope.prBaseRefName !== undefined && scope.prBaseRefName !== "main"
          ? [`WARNING: PR #${scope.prNumber} targets ${scope.prBaseRefName}, but this review compares against local main; the baseline may not match the PR's intended target.`]
          : []),
        `PR context (author intent, not ground truth): #${scope.prNumber}`,
        ...(scope.prTitle ? [`Title: ${scope.prTitle}`] : []),
        ...(scope.prBody ? ["Body:", truncatePrBodyForPrompt(scope.prBody)] : []),
      ]
      : []),
    "Committed diff stat:",
    scope.diffStat || "(empty)",
    "Changed files:",
    changedFiles,
    `Diff delivery: ${scope.committedDiff === undefined ? `per-file via review_diff (${formatReviewDiffSize(scope.committedDiffBytes)} total)` : `inline (${formatReviewDiffSize(scope.committedDiffBytes)})`}`,
    "BEGIN COMMITTED DIFF (computed by the extension; inspect this directly and do not rerun it through Bash):",
    scope.committedDiff === undefined
      ? "The diff is intentionally not inlined. Use the review_diff tool once per changed file; do not invoke git diff through Bash."
      : scope.committedDiff || "(empty)",
    "END COMMITTED DIFF",
    ...(scope.newCommitsOnly
      ? [
        "BEGIN NEW COMMITS DIFF (computed by the extension; inspect this directly and do not rerun it through Bash):",
        scope.incrementalDiff === undefined
          ? `The new-commits diff is intentionally not inlined (${formatReviewDiffSize(scope.incrementalDiffBytes ?? 0)} total); review the main...HEAD diff and prioritize files changed by the new commits.`
          : scope.incrementalDiff || "(empty)",
        "END NEW COMMITS DIFF",
      ]
      : []),
  ].join("\n");
}

function reviewDispatchMarker(generation: string) {
  return `Dispatch marker: ${generation}`;
}

function reviewCorrelationMarker(generation: string) {
  const token = createHash("sha256").update(generation).digest("hex").slice(0, 16);
  return `${COMMAND_MARKER} Correlation marker: ${token}`;
}

function buildReviewMessage(agentDir: string, details: string, scope: ReviewScope, generation: string) {
  return [
    reviewCorrelationMarker(generation),
    `Version: ${REVIEW_WORKFLOW_VERSION}`,
    reviewDispatchMarker(generation),
    `Named review agents are bootstrapped in:\n${agentDir}`,
    details,
    "",
    formatReviewScope(scope),
  ].join("\n");
}

function resolveRepoRoot(cwd: string) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return cwd;
  }
}

function readCurrentFixBaseline(repoRoot: string): { headSha?: string; mainSha?: string } {
  let headSha: string | undefined;
  let mainSha: string | undefined;
  try {
    headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim() || undefined;
  } catch {
    headSha = undefined;
  }
  try {
    mainSha = execFileSync("git", ["rev-parse", "--verify", "refs/heads/main^{commit}"], { cwd: repoRoot, encoding: "utf8" }).trim() || undefined;
  } catch {
    mainSha = undefined;
  }
  return { headSha, mainSha };
}

function readWorkingTreeStatus(repoRoot: string): string | undefined {
  try {
    return execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
  } catch {
    return undefined;
  }
}

function ensureGitExclude(repoRoot: string) {
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const excludePath = isAbsolute(gitDir) ? join(gitDir, "info", "exclude") : join(repoRoot, gitDir, "info", "exclude");
    mkdirSync(dirname(excludePath), { recursive: true });

    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    // shortcut: append-only per-pattern so upgrading from an older install never duplicates existing lines.
    const existingLines = new Set(existing.split("\n").map((line) => line.trim()));
    const missing = [GENERATED_AGENT_EXCLUDE_PATTERN, REVIEW_FEEDBACK_EXCLUDE_PATTERN, REVIEW_SETTINGS_EXCLUDE_PATTERN, REVIEW_SETTINGS_BACKUP_EXCLUDE_PATTERN]
      .filter((pattern) => !existingLines.has(pattern));
    if (missing.length > 0) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      const header = existing.includes("# pi-code-review generated subagents") ? "" : "# pi-code-review generated subagents\n";
      const next = `${existing}${prefix}${header}${missing.join("\n")}\n`;
      // Atomic temp-file + rename: a crash must never leave a truncated exclude file behind.
      const tempPath = `${excludePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
      try {
        writeFileSync(tempPath, next, "utf8");
        renameSync(tempPath, excludePath);
      } catch (error) {
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // Ignore cleanup failures so the original error is preserved.
        }
        throw error;
      }
    }
  } catch {
    // Best-effort only.
  }
}

function assertReviewAgentPath(agentDir: string, filename: string): string {
  if (!filename || filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\")) {
    throw new Error(`Invalid review agent asset name: ${filename}`);
  }
  const full = join(agentDir, filename);
  if (relative(agentDir, full).startsWith("..")) {
    throw new Error(`Invalid review agent asset path: ${filename}`);
  }
  return full;
}

function ensureReviewAgentDirectory(repoRoot: string, agentDir: string): void {
  const relativePath = relative(repoRoot, agentDir);
  const segments = relativePath.split(sep);
  if (!relativePath || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid review agent directory: ${agentDir}`);
  }

  // Walk the segments one at a time, refusing symlinks before creating
  // anything beneath them: nothing may be written through a symlinked path.
  let current = repoRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let entry;
    try {
      entry = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(current);
      entry = lstatSync(current);
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Refusing to use symlinked or non-directory review agent path: ${current}`);
    }
  }

  // Crash leftovers: temp files from atomic writes are only removed on
  // rename failure, so sweep them here before writing fresh prompts.
  try {
    for (const file of readdirSync(agentDir)) {
      if (!file.includes(".tmp-")) continue;
      try {
        const target = join(agentDir, file);
        if (!lstatSync(target).isSymbolicLink()) rmSync(target, { force: true });
      } catch {
        continue;
      }
    }
  } catch {
    // Best-effort: stale temp files must never block review setup.
  }
}

function assertReviewAgentDir(agentDir: string): void {
  const entry = lstatSync(agentDir);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`Refusing to use symlinked or non-directory review agent path: ${agentDir}`);
  }
}

function readReviewAgentAsset(agentDir: string, filename: string): string | null {
  assertReviewAgentDir(agentDir);
  const full = assertReviewAgentPath(agentDir, filename);
  let entry;
  try {
    entry = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (entry.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked review agent asset: ${filename}`);
  }
  if (!entry.isFile()) {
    throw new Error(`Refusing to use non-file review agent asset: ${filename}`);
  }
  return readFileSync(full, "utf8");
}

export function writeReviewAgentAssetIfChanged(agentDir: string, filename: string, content: string) {
  assertReviewAgentDir(agentDir);
  const full = assertReviewAgentPath(agentDir, filename);
  let entry;
  try {
    entry = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (entry) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked review agent asset: ${filename}`);
    }
    if (!entry.isFile()) {
      throw new Error(`Refusing to use non-file review agent asset: ${filename}`);
    }
    if (readFileSync(full, "utf8") === content) return;
  }

  // Atomic temp-file + rename: a crash between truncate and write must never
  // leave an empty prompt behind. The rename replaces hard links instead of
  // mutating through them, so linked outside files keep their content.
  const tempPath = `${full}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tempPath, content, "utf8");
  try {
    renameSync(tempPath, full);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function renderReviewScopeGuardBridge(scopeGuardPath: string, scope: ReviewDiffScope) {
  const scopeGuardModuleUrl = pathToFileURL(scopeGuardPath).href;
  return [
    `import { registerReviewGitScopeGuard } from ${JSON.stringify(scopeGuardModuleUrl)};`,
    "",
    "const REVIEW_SCOPE = Object.freeze({",
    `  repoRoot: ${JSON.stringify(scope.repoRoot)},`,
    `  mainSha: ${JSON.stringify(scope.mainSha)},`,
    `  headSha: ${JSON.stringify(scope.headSha)},`,
    `  changedFiles: Object.freeze(${JSON.stringify([...scope.changedFiles])}),`,
    "});",
    "",
    "export default function reviewGitScopeGuard(pi) {",
    "  registerReviewGitScopeGuard(pi, () => true, () => REVIEW_SCOPE);",
    "  pi.on(\"before_agent_start\", () => {",
    "    const activeTools = pi.getActiveTools();",
    "    if (!activeTools.includes(\"review_diff\")) pi.setActiveTools([...activeTools, \"review_diff\"]);",
    "  });",
    "}",
    "",
  ].join("\n");
}

function currentSessionModelRef(ctx: ExtensionContext): string | undefined {
  const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  if (typeof model?.provider === "string" && typeof model?.id === "string" && model.id.length > 0) {
    return `${model.provider}/${model.id}`;
  }
  return undefined;
}

// Added: a follow-session thinking choice so first-run setup never pins a level the user didn't pick.
const FOLLOW_SESSION_THINKING_LABEL = "Follow session (/thinking)";

async function promptForReviewModel(ctx: ExtensionContext, title: string): Promise<string | undefined> {
  const inheritLabel = "Session model (inherit)";
  const customLabel = "Type a model id…";
  const options = [inheritLabel];
  const values: Array<string | undefined> = ["inherit"];
  const seen = new Set(values);
  const current = currentSessionModelRef(ctx);
  const scoped = (ctx.scopedModels ?? []).map((entry) => `${entry.model.provider}/${entry.model.id}`);
  for (const candidate of [...(current ? [current] : []), ...scoped]) {
    if (options.length >= 30) break;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    options.push(current !== undefined && candidate === current ? `${candidate} (current session model)` : candidate);
    values.push(candidate);
  }
  options.push(customLabel);
  values.push(undefined);
  const picked = await ctx.ui.select(title, options);
  if (picked === undefined) return undefined;
  if (picked === customLabel) {
    const typed = await ctx.ui.input(title, "provider/model-id");
    const trimmed = typed?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return values[options.indexOf(picked)] ?? "inherit";
}

async function promptForReviewThinking(
  ctx: ExtensionContext,
  title: string,
  currentThinking: string | undefined,
): Promise<ReviewThinkingLevel | "follow" | undefined> {
  const current = normalizeReviewThinking(currentThinking);
  const levels = current === undefined
    ? [...REVIEW_THINKING_LEVELS]
    : [current, ...REVIEW_THINKING_LEVELS.filter((level) => level !== current)];
  const picked = await ctx.ui.select(title, [FOLLOW_SESSION_THINKING_LABEL, ...levels]);
  if (picked === undefined) return undefined;
  if (picked === FOLLOW_SESSION_THINKING_LABEL) return "follow";
  return normalizeReviewThinking(picked) ?? "follow";
}

async function ensureReviewModelSetup(
  ctx: ExtensionContext,
  repoRoot: string,
  tiers: readonly ReviewAgentTier[],
  currentThinking: string | undefined,
): Promise<void> {
  const env = process.env;
  const settingsStatus = readReviewSettingsFileWithStatus(repoRoot);
  const existing = settingsStatus.file;
  if (settingsStatus.status === "unreadable" && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file ${REVIEW_SETTINGS_RELATIVE_PATH} is unreadable (corrupt or invalid); setup will re-prompt and the current file is kept as a backup.`,
      "warning",
    );
  }
  const invalidThinking = findInvalidReviewFileThinking(repoRoot);
  if (invalidThinking.length > 0 && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file has an unrecognized thinking level for ${invalidThinking.join(", ")}; falling back to the session level until fixed.`,
      "warning",
    );
  }
  const missing = tiers.filter((tier) => !reviewTierCoveredByEnv(env, tier) && existing?.[tier] === undefined);
  if (missing.length === 0) return;
  if (!ctx.hasUI) return;
  const file: ReviewSettingsFile = {};
  if (existing?.reviewer !== undefined) file.reviewer = existing.reviewer;
  if (existing?.light !== undefined) file.light = existing.light;
  const askTier = async (tier: ReviewAgentTier): Promise<boolean> => {
    const label = tier === "light" ? "Light lenses" : "Reviewer lenses";
    const model = await promptForReviewModel(ctx, `${label} model`);
    if (model === undefined) return false;
    const thinking = await promptForReviewThinking(ctx, `${label} thinking level`, currentThinking);
    if (thinking === undefined) return false;
    file[tier] = thinking === "follow" ? { model } : { model, thinking };
    return true;
  };
  if (missing.length > 1) {
    const shareOne = await ctx.ui.confirm("Review models", "Use one model and thinking level for all seven review lenses?");
    if (shareOne) {
      const model = await promptForReviewModel(ctx, "Review model");
      if (model === undefined) return;
      const thinking = await promptForReviewThinking(ctx, "Review thinking level", currentThinking);
      if (thinking === undefined) return;
      const settings = thinking === "follow" ? { model } : { model, thinking };
      file.reviewer = { ...settings };
      file.light = { ...settings };
    } else {
      for (const tier of missing) {
        if (!(await askTier(tier))) return;
      }
    }
  } else if (missing[0] !== undefined) {
    if (!(await askTier(missing[0]))) return;
  }
  try {
    if (settingsStatus.status === "unreadable" && settingsStatus.raw !== undefined) {
      // Keep the first backup: repeated corrupt setups must not destroy the original evidence.
      const backupPath = join(repoRoot, ".pi", "code-review-settings.bak.json");
      if (!existsSync(backupPath)) writeFileSync(backupPath, settingsStatus.raw, "utf8");
    }
    writeReviewSettingsFile(repoRoot, file);
    ensureGitExclude(repoRoot);
  } catch (error) {
    ctx.ui.notify(
      `Unable to save review model settings: ${error instanceof Error ? error.message : String(error)}`,
      "warning",
    );
  }
}

function reviewRoutingNotice(repoRoot: string, currentThinking: string | undefined): string {
  const file = readReviewSettingsFile(repoRoot);
  const source = reviewSettingsSource(process.env, file);
  const reviewer = resolveReviewAgentSettings(process.env, currentThinking, "reviewer", file);
  const light = resolveReviewAgentSettings(process.env, currentThinking, "light", file);
  const where = source === "env" ? "environment" : source === "repo" ? REVIEW_SETTINGS_RELATIVE_PATH : "the session";
  const detail = reviewer.model === light.model && reviewer.thinking === light.thinking
    ? `all lenses ${reviewer.model} / ${reviewer.thinking}`
    : `reviewer ${reviewer.model} / ${reviewer.thinking}, light ${light.model} / ${light.thinking}`;
  return `Review models (${where}): ${detail}.`;
}

function ensureProjectReviewAgents(
  ctx: ExtensionContext,
  reviewScope: ReviewDiffScope,
  generation: string,
  liveThinking?: string,
) {
  const repoRoot = reviewScope.repoRoot;
  const { generationKey, agents } = reviewGenerationAssets(generation);
  const agentDir = join(repoRoot, GENERATED_AGENT_DIR, generationKey);
  ensureReviewAgentDirectory(repoRoot, agentDir);
  const currentThinking = currentReviewThinking(ctx.sessionManager.getBranch(), liveThinking);
  const settingsFile = readReviewSettingsFile(repoRoot);
  const settingsByTier = {
    reviewer: resolveReviewAgentSettings(process.env, currentThinking, "reviewer", settingsFile),
    light: resolveReviewAgentSettings(process.env, currentThinking, "light", settingsFile),
  };
  const scopeGuardBridgePath = join(agentDir, REVIEW_SCOPE_GUARD_BRIDGE_FILENAME);
  const scopeGuardBridge = renderReviewScopeGuardBridge(REVIEW_GIT_SCOPE_GUARD_PATH, reviewScope);
  writeReviewAgentAssetIfChanged(agentDir, REVIEW_SCOPE_GUARD_BRIDGE_FILENAME, scopeGuardBridge);

  for (const agent of agents) {
    const body = readFileSync(new URL(agent.sourcePath, import.meta.url), "utf8");
    const content = renderReviewAgentMarkdown(agent.runtimeName, agent.description, body, settingsByTier[agent.tier], scopeGuardBridgePath);
    writeReviewAgentAssetIfChanged(agentDir, `${agent.runtimeName}.md`, content);
  }

  ensureGitExclude(repoRoot);
  return { repoRoot, agentDir };
}

export default function codeReviewExtension(pi: ExtensionAPI) {
  let reviewScopeGuardActive = false;
  let activeReviewScope: ReviewDiffScope | undefined;
  let reviewTodoState: ReviewTodoState | undefined;
  let reviewToolsBefore: string[] | undefined;
  let reviewTurnActive = false;
  let reviewNitsEnabled = false;
  let reviewDeepEnabled = false;
  let pendingReviewPrompt: {
    generation: string;
    inputObserved: boolean;
    candidateInvalidated: boolean;
  } | undefined;
  let reviewPromptDispatchTimer: ReturnType<typeof setTimeout> | undefined;
  let reviewAgentEndSettlementTimer: ReturnType<typeof setTimeout> | undefined;
  let reviewAgentEndFailed = false;
  let reviewAgentEndFailureDiagnostic: string | undefined;
  let reviewAgentEndLastAssistantMessage: Record<string, unknown> | undefined;
  let reviewUnsupportedAsyncDiagnostic: string | undefined;
  let reviewToolFailureDiagnostic: string | undefined;
  let reviewSubagentResultDiagnostic: string | undefined;
  let reviewFailedSubagentResults: ReviewSubagentResult[] = [];
  let reviewConcurrentSubagentDiagnostic: string | undefined;
  let reviewValidatedForegroundFanout = false;
  let reviewWorkflowRetryCount = 0;
  let reviewWorkflowRetryEligible = false;
  let pendingReviewTodoPersistence: PendingReviewTodoPersistence | undefined;

  const reviewGenerationForState = (state: ReviewTodoState | undefined) => {
    if (!state) return undefined;
    if (typeof state.generation === "string" && state.generation.trim().length > 0) return state.generation.trim();
    const scope = state.scope;
    return [
      "legacy",
      state.startedAt,
      state.mode,
      state.agent ?? "",
      scope?.mainSha ?? "",
      scope?.headSha ?? "",
      ...(scope?.changedFiles ?? []),
    ].join("\u0000");
  };

  const pruneStaleReviewAgentDirectories = (state: ReviewTodoState | undefined) => {
    const repoRoot = state?.scope?.repoRoot;
    const generation = state ? reviewGenerationForState(state) : undefined;
    if (!repoRoot || !generation) return;
    const keepKey = reviewGenerationAssets(generation).generationKey;
    const root = join(repoRoot, GENERATED_AGENT_DIR);
    // Never delete directories from concurrent sessions: only prune
    // generation directories idle longer than STALE_REVIEW_AGENT_DIR_MS.
    // The active generation is always kept regardless of age.
    const now = Date.now();
    try {
      const entries = readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === keepKey) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(join(root, entry.name)).mtimeMs;
        } catch {
          continue;
        }
        if (now - mtimeMs < STALE_REVIEW_AGENT_DIR_MS) continue;
        rmSync(join(root, entry.name), { recursive: true, force: true });
      }
    } catch {
      // Best-effort: never let stale-directory cleanup break review teardown.
    }
  };

  const reviewWorkflowPromptForState = (state: ReviewTodoState | undefined) => {
    const generation = reviewGenerationForState(state);
    const assets = generation ? reviewGenerationAssets(generation) : undefined;
    const selectedAgent = state?.mode === "single" && state.agent
      ? assets?.agents.find(({ name }) => name === state.agent)
      : undefined;
    const runtimeAgentName = (name: string) => assets?.agents.find((agent) => agent.name === name)?.runtimeName ?? "";
    return loadReviewWorkflowPrompt()
      .replaceAll("$WORKFLOW_SCRIPT_PATH", JSON.stringify(WORKFLOW_SCRIPT_PATH))
      .replaceAll("$SELECTED_CHECKLIST_ID", selectedAgent?.name ?? FULL_REVIEW_SELECTION)
      .replaceAll("$SELECTED_RUNTIME_AGENT", selectedAgent?.runtimeName ?? FULL_REVIEW_SELECTION)
      .replaceAll("$RUNTIME_CODE_REVIEWER", runtimeAgentName("code-reviewer"))
      .replaceAll("$RUNTIME_CODE_SIMPLIFIER", runtimeAgentName("code-simplifier"))
      .replaceAll("$RUNTIME_COMMENT_ANALYZER", runtimeAgentName("comment-analyzer"))
      .replaceAll("$RUNTIME_PR_TEST_ANALYZER", runtimeAgentName("pr-test-analyzer"))
      .replaceAll("$RUNTIME_SILENT_FAILURE_HUNTER", runtimeAgentName("silent-failure-hunter"))
      .replaceAll("$RUNTIME_TYPE_DESIGN_ANALYZER", runtimeAgentName("type-design-analyzer"))
      .replaceAll("$RUNTIME_SCALE_LEAN_REVIEWER", runtimeAgentName("scale-lean-reviewer"))
      .replaceAll("$REVIEWER_STATES_JSON", JSON.stringify({ failure: reviewerConfig.failureStates, success: reviewerConfig.successStates }))
      .replaceAll("$NITS_MODE_DIRECTIVE", reviewNitsEnabled
        ? "Nitpicks are enabled for this review (--nits): a precise, local style preference may appear as `nitpick (non-blocking)` under Optional feedback."
        : "Nitpicks are disabled for this review: do not emit any `nitpick (non-blocking)` comment. If a style preference is unusually useful, precise, and local, report it as `suggestion (non-blocking)` instead, or drop it.")
      .replaceAll("$DEEP_MODE_DIRECTIVE", reviewDeepEnabled
        ? "Deep mode is enabled for this review (--deep): for each candidate finding, run a bounded history lookup such as `git log main..HEAD --oneline -S'<term>' -- <path>` to confirm the issue was introduced by the committed diff before reporting it."
        : "Deep mode is disabled for this review: run a bounded history lookup only when a candidate finding's origin in the committed diff is genuinely ambiguous.");
  };

  const captureReviewScope = (
    scope: Pick<ReviewScope, "repoRoot" | "branch" | "mergeBase" | "mainSha" | "headSha" | "changedFiles">,
  ): ReviewDiffScope => {
    activeReviewScope = Object.freeze({
      repoRoot: scope.repoRoot,
      branch: scope.branch,
      mergeBase: scope.mergeBase,
      mainSha: scope.mainSha,
      headSha: scope.headSha,
      changedFiles: Object.freeze([...scope.changedFiles]),
    });
    return activeReviewScope;
  };

  const prepareReview = async (ctx: ExtensionContext, mode: ReviewTodoMode, agent?: ReviewAgentName, fullReview = false, prNumber?: number): Promise<PreparedReview> => {
    // Fail here (surfaced as a notify) rather than in before_agent_start.
    loadReviewWorkflowPrompt();
    const repoRoot = resolveRepoRoot(ctx.cwd);
    let scope = await resolveReviewScope(repoRoot, prNumber);
    if (!scope.branch) {
      throw new Error("Cannot review a detached HEAD; check out a topic branch first.");
    }
    if (scope.branch === "main") {
      throw new Error("Cannot review the local main branch; check out a topic branch first.");
    }
    if (scope.changedFiles.length === 0) {
      throw new Error("Cannot start code review because the committed main...HEAD diff is empty.");
    }

    if (prNumber !== undefined && !scope.prContextAvailable) {
      const reason = scope.prFailureReason ? ` (${scope.prFailureReason})` : "";
      ctx.ui.notify(
        `Unable to load PR #${prNumber} context${reason}; continuing with the local diff only.`,
        "warning",
      );
    }

    if (scope.staleMainFailureReason && scope.staleMainCommits === undefined) {
      ctx.ui.notify(
        `Unable to verify local main freshness (${scope.staleMainFailureReason}); continuing without a stale-baseline warning.`,
        "warning",
      );
    }

    // Truncated tail files are unreachable via review_diff and invisible to
    // fresh reviewer children, so refuse rather than publish a green review
    // with a blind spot, even when the diff is small enough to inline.
    if (scope.changedFilesTruncated) {
      const total = scope.changedFiles.length + (scope.changedFilesTruncated ?? 0);
      throw new Error(
        `Branch touches ${total} files; ` +
        `${scope.changedFilesTruncated} files beyond the first ${scope.changedFiles.length} would have no reviewer coverage. Split the branch and review in parts.`,
      );
    }

    // A single-lens review does not cover the seven lenses, so it cannot satisfy a full re-review.
    const previousCompleted = mode === "full"
      && reviewTodoState
      && reviewTodoState.mode === "full"
      && !reviewTodoState.active
      && reviewTodoState.outcome === "complete"
      && reviewTodoState.scope
      ? reviewTodoState
      : undefined;

    if (mode === "full" && !fullReview && prNumber === undefined && !reviewNitsEnabled && !reviewDeepEnabled && previousCompleted?.scope) {
      const previousScope = previousCompleted.scope;
      const currentIntent = { nits: reviewNitsEnabled, deep: reviewDeepEnabled };
      // A prior run under different intent flags never satisfies a plain re-review.
      const intentMatches = reviewIntentMatches(previousCompleted.reviewIntent, currentIntent);
      if (intentMatches && reviewScopeIdentity(previousScope) === reviewScopeIdentity(scope)) {
        const findingsCount = previousCompleted.findingsCount;
        return { kind: "skip", message: findingsCount === undefined ? `No changes since last review at ${scope.headSha} (findings count unknown).` : `No changes since last review at ${scope.headSha}; ${findingsCount} findings stand.` };
      }
      if (
        intentMatches
        && previousScope.mergeBase !== undefined
        && previousScope.mergeBase === scope.mergeBase
        && previousScope.mainSha === scope.mainSha
        && previousScope.headSha !== scope.headSha
      ) {
        // A pruned or rewritten old HEAD must not kill the review; fall back to a full review.
        try {
          const incremental = await collectCommittedDiff(repoRoot, ["diff", `${previousScope.headSha}..${scope.headSha}`], { maxBuffer: REVIEW_INLINE_DIFF_MAX_BUFFER });
          scope = {
            ...scope,
            newCommitsOnly: true,
            lastReviewedHead: previousScope.headSha,
            incrementalDiff: incremental.committedDiff,
            incrementalDiffBytes: incremental.committedDiffBytes,
          };
        } catch {
          // Full main...HEAD diff below stays authoritative.
        }
      }
    }

    const reviewScope = captureReviewScope(scope);
    const baseState = mode === "single"
      ? createReviewTodoState("single", agent!, reviewScope)
      : createReviewTodoState("full", undefined, reviewScope);
    const state = {
      ...baseState,
      reviewIntent: {
        nits: reviewNitsEnabled,
        deep: reviewDeepEnabled,
        ...(prNumber !== undefined ? { prNumber } : {}),
      },
    };
    const generation = reviewGenerationForState(state);
    if (!generation) throw new Error("Cannot prepare a review without a generation identity.");

    const { agents } = reviewGenerationAssets(generation);
    const selectedAgent = agent ? agents.find((candidate) => candidate.name === agent) : undefined;
    if (mode === "single" && !selectedAgent) {
      throw new Error(`Cannot prepare an unknown review agent: ${agent ?? "(missing)"}.`);
    }
    const feedbackSummary = readReviewFeedbackSummary(repoRoot);
    const details = (mode === "single"
      ? `Single-agent: ${selectedAgent!.runtimeName}. Stable checklist ID: ${agent}. Run exactly this generated reviewer and no other reviewer.`
      : `Review mode: full. Use these exact runtime subagent names when available (runtime name -> stable checklist item): ${agents.map(({ name, runtimeName }) => `${runtimeName} -> ${name}`).join(", ")}. Review the current branch against local main.`
        + (scope.prContextAvailable && scope.prNumber !== undefined
          ? ` PR context provided by extension for PR #${scope.prNumber}${scope.prTitle ? ` ("${scope.prTitle}")` : ""}; treat as author intent, not ground truth.`
          : ""))
      + (feedbackSummary ? `\n${feedbackSummary}` : "");
    const { agentDir } = ensureProjectReviewAgents(ctx, reviewScope, generation, pi.getThinkingLevel());
    return {
      kind: "review",
      message: buildReviewMessage(agentDir, details, scope, generation),
      state,
    };
  };

  registerReviewGitScopeGuard(pi, () => reviewScopeGuardActive, () => activeReviewScope);

  const persistReviewTodo = (state: ReviewTodoState | undefined = reviewTodoState) => {
    if (state) pi.appendEntry(REVIEW_TODO_ENTRY, state);
  };

  const reviewPersistenceErrorMessage = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

  const notifyReviewTodoPersistenceFailure = (ctx: ExtensionContext, operation: string, error: unknown) => {
    ctx.ui.notify(
      `Unable to persist code review ${operation}: ${reviewPersistenceErrorMessage(error)}`,
      "error",
    );
  };

  const updateReviewTodoStateInMemory = (ctx: ExtensionContext, state: ReviewTodoState) => {
    reviewTodoState = state;
    renderReviewTodo(ctx, state);
  };

  const setReviewTodoState = (
    ctx: ExtensionContext,
    state: ReviewTodoState,
    options: {
      operation?: string;
      retainOnFailure?: boolean;
      finalize?: boolean;
      notifyOnFailure?: boolean;
    } = {},
  ) => {
    const operation = options.operation ?? "the checklist state";
    try {
      persistReviewTodo(state);
    } catch (error) {
      if (!options.retainOnFailure && !options.finalize) throw error;

      pendingReviewTodoPersistence = {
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

    pendingReviewTodoPersistence = undefined;
    updateReviewTodoStateInMemory(ctx, state);
    return { persisted: true };
  };

  const retryPendingReviewTodoPersistence = (ctx?: ExtensionContext) => {
    const pending = pendingReviewTodoPersistence;
    if (!pending) return true;

    const retryContext = ctx ?? pending.context;
    try {
      persistReviewTodo(pending.state);
    } catch (error) {
      notifyReviewTodoPersistenceFailure(retryContext, `${pending.operation} retry`, error);
      if (pending.finalize) {
        // Durable terminal state is uncertain after a failed retry; keep the
        // TUI visibly incomplete while never letting the runtime-only review
        // guard or tools survive into an unrelated turn.
        const fallbackState = markReviewIncomplete(
          pending.state,
          `Checklist persistence failed during ${pending.operation} retry: ${reviewPersistenceErrorMessage(error)}`,
        );
        updateReviewTodoStateInMemory(retryContext, fallbackState);
        releaseReviewTodo();
      } else {
        const diagnostic = `Checklist persistence failed during ${pending.operation} retry: ${reviewPersistenceErrorMessage(error)}`;
        const terminalState = markReviewIncomplete(pending.state, diagnostic);
        pendingReviewTodoPersistence = {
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
        releaseReviewTodo();
      }
      return false;
    }

    pendingReviewTodoPersistence = undefined;
    updateReviewTodoStateInMemory(retryContext, pending.state);
    if (pending.finalize) releaseReviewTodo();
    return true;
  };

  const removeReviewOnlyTools = (tools: readonly string[]) =>
    tools.filter((name) => !REVIEW_ONLY_TOOL_NAMES.has(name));

  const activateReviewTools = () => {
    if (reviewToolsBefore === undefined) {
      reviewToolsBefore = removeReviewOnlyTools(pi.getActiveTools());
    }
    const activeTools = removeReviewOnlyTools(pi.getActiveTools());
    pi.setActiveTools([...activeTools, ...REVIEW_ONLY_TOOL_NAMES]);
  };

  const restoreReviewTools = () => {
    if (reviewToolsBefore !== undefined) {
      pi.setActiveTools(reviewToolsBefore);
      reviewToolsBefore = undefined;
      return;
    }
    pi.setActiveTools(removeReviewOnlyTools(pi.getActiveTools()));
  };

  const clearReviewPromptDispatchTimer = () => {
    if (reviewPromptDispatchTimer !== undefined) {
      clearTimeout(reviewPromptDispatchTimer);
      reviewPromptDispatchTimer = undefined;
    }
  };

  const releaseReviewTodo = () => {
    pruneStaleReviewAgentDirectories(reviewTodoState);
    clearReviewPromptDispatchTimer();
    if (reviewAgentEndSettlementTimer !== undefined) {
      clearTimeout(reviewAgentEndSettlementTimer);
      reviewAgentEndSettlementTimer = undefined;
    }
    pendingReviewPrompt = undefined;
    reviewAgentEndFailed = false;
    reviewAgentEndFailureDiagnostic = undefined;
    reviewAgentEndLastAssistantMessage = undefined;
    reviewUnsupportedAsyncDiagnostic = undefined;
    reviewToolFailureDiagnostic = undefined;
    reviewSubagentResultDiagnostic = undefined;
    reviewFailedSubagentResults = [];
    reviewConcurrentSubagentDiagnostic = undefined;
    reviewValidatedForegroundFanout = false;
    reviewWorkflowRetryCount = 0;
    reviewWorkflowRetryEligible = false;
    reviewTurnActive = false;
    reviewNitsEnabled = false;
    reviewDeepEnabled = false;
    reviewScopeGuardActive = false;
    activeReviewScope = undefined;
    restoreReviewTools();
  };

  const reviewIsInProgress = () => reviewTodoState?.active === true || pendingReviewTodoPersistence?.finalize === true;

  const notifyIfReviewIsInProgress = (ctx: ExtensionContext) => {
    // A failed terminal append must be retried before deciding whether a new
    // command can start. Otherwise a durable finalization failure looks like
    // an unrelated active review forever.
    if (pendingReviewTodoPersistence && !retryPendingReviewTodoPersistence(ctx)) return true;
    if (!reviewIsInProgress()) return false;
    ctx.ui.notify("A code review is already in progress. Wait until it finishes before starting another review.", "warning");
    return true;
  };

  const beginReviewTodo = (ctx: ExtensionContext, state: ReviewTodoState) => {
    if (reviewIsInProgress()) throw new Error("Cannot start a review while another review is in progress.");
    if (!activeReviewScope) throw new Error("Cannot start a review without a resolved scope.");
    reviewWorkflowRetryCount = 0;
    setReviewTodoState(ctx, state);
    try {
      activateReviewTools();
    } catch (error) {
      reviewTodoState = undefined;
      renderReviewTodo(ctx, undefined);
      restoreReviewTools();
      throw error;
    }
  };

  const reviewCoverageDiagnostics = () => {
    const diagnostics = [
      reviewUnsupportedAsyncDiagnostic,
      reviewToolFailureDiagnostic,
      reviewSubagentResultDiagnostic,
      !reviewValidatedForegroundFanout ? reviewConcurrentSubagentDiagnostic : undefined,
    ].filter((diagnostic): diagnostic is string => typeof diagnostic === "string" && diagnostic.length > 0);
    if (!reviewValidatedForegroundFanout && diagnostics.length === 0) {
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
    for (const failedResult of reviewFailedSubagentResults) {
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

    if (!reviewValidatedForegroundFanout && unmappedFailureKeys.length > 0) {
      nextState = recordReviewTodoFailure(
        nextState,
        "validate",
        `Reviewer coverage failed for unmapped receipt(s): ${unmappedFailureKeys.join(", ")}.`,
      ).state;
    }

    // A result without a validated workflow envelope is an aggregate coverage
    // problem, not evidence that every reviewer failed. This branch records only
    // the aggregate diagnostic on the validation row; mapped failed receipts are
    // handled above and may block their individual reviewer rows, while other
    // reviewer rows remain untouched.
    if (!reviewValidatedForegroundFanout && reviewTurnActive && diagnostics.length > 0) {
      nextState = recordReviewTodoFailure(
        nextState,
        "validate",
        `Reviewer coverage incomplete: ${diagnostics.join("; ")}`,
      ).state;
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

  const finishReviewTodo = (ctx: ExtensionContext, diagnostic?: string) => {
    if (!reviewTodoState?.active) return true;
    if (pendingReviewTodoPersistence && !retryPendingReviewTodoPersistence(ctx)) return false;
    if (!reviewTodoState?.active) return true;

    let state = reviewTodoState;
    if (diagnostic) {
      state = markReviewIncomplete(state, diagnostic);
      // Keep the active in-memory state until the terminal append succeeds.
      updateReviewTodoStateInMemory(ctx, { ...state, active: true, outcome: undefined, completedAt: undefined });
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
    const persistence = setReviewTodoState(ctx, finalState, {
      operation: "the final review state",
      finalize: true,
    });
    if (!persistence.persisted) {
      const fallbackState = markReviewIncomplete(
        finalState,
        `Checklist persistence failed during the final review state: ${persistence.error ?? "unknown error"}`,
      );
      // Keep pendingReviewTodoPersistence.state as the intended durable
      // terminal result, but show a terminal incomplete fallback until it can
      // be persisted successfully.
      updateReviewTodoStateInMemory(ctx, fallbackState);
      releaseReviewTodo();
      return false;
    }

    releaseReviewTodo();
    return true;
  };

  const finishReviewAfterTerminalFailure = (ctx: ExtensionContext, explicitDiagnostic?: string) => {
    if (!reviewTodoState?.active) return;
    const diagnostics = [
      reviewAgentEndFailureDiagnostic,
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

  const assistantMessageText = (message: Record<string, unknown> | undefined): string | undefined => {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return undefined;
    return content
      .map((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "")
      .join("\n");
  };

  // Reviews finalized before report-row inference kept the published report in
  // the session while blocking the row. Recover it so --fix is not lost.
  const PUBLISHED_REPORT_LEGACY_BLOCK_DETAIL = "Review stopped without a published structured report.";

  const lastAssistantMessageBeforeLatestTodo = (ctx: ExtensionContext): string | undefined => {
    const entries = ctx.sessionManager.getBranch();
    let todoIndex = -1;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as unknown as { type?: string; customType?: string };
      if (entry.type === "custom" && entry.customType === REVIEW_TODO_ENTRY) {
        todoIndex = index;
        break;
      }
    }
    for (let index = todoIndex - 1; index >= 0; index -= 1) {
      const entry = entries[index] as unknown as { type?: string; message?: unknown };
      if (entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") continue;
      const text = assistantMessageText(entry.message);
      // Follow-up chat after the review must not pose as the report:
      // only return a message shaped like a published review report
      // (a Findings header), even when the findings count is not machine-readable.
      if (text !== undefined && findPublishedReviewFindingsHeader(text)) return text;
    }
    return undefined;
  };

  const publishedReportBeforeLatestTodo = (ctx: ExtensionContext): number | undefined => {
    const text = lastAssistantMessageBeforeLatestTodo(ctx);
    return text === undefined ? undefined : publishedReviewFindingsCount(text);
  };

  const recoverPublishedReport = (ctx: ExtensionContext, state: ReviewTodoState): ReviewTodoState => {
    const report = state.items.find((item) => item.id === "report");
    const unresolvedOtherRows = state.items.some((item) =>
      item.id !== "report" && item.status !== "completed" && item.status !== "skipped");
    if (state.outcome !== "incomplete" || report?.status !== "blocked" || unresolvedOtherRows) return state;
    if (report.detail !== PUBLISHED_REPORT_LEGACY_BLOCK_DETAIL) return state;
    const findingsCount = publishedReportBeforeLatestTodo(ctx);
    if (findingsCount === undefined) return state;
    return finalizeReviewTodoState({
      ...state,
      items: state.items.map((item) => item.id === "report"
        ? { ...item, status: "completed" as const, detail: String(findingsCount) }
        : item),
      findingsCount,
    });
  };

  const restoreReviewSession = (ctx: ExtensionContext) => {
    if (pendingReviewTodoPersistence && !retryPendingReviewTodoPersistence(ctx)) return;
    reviewTurnActive = false;
    reviewScopeGuardActive = false;
    activeReviewScope = undefined;
    pendingReviewPrompt = undefined;
    clearReviewPromptDispatchTimer();
    if (reviewAgentEndSettlementTimer !== undefined) {
      clearTimeout(reviewAgentEndSettlementTimer);
      reviewAgentEndSettlementTimer = undefined;
    }
    reviewAgentEndFailed = false;
    reviewAgentEndFailureDiagnostic = undefined;
    reviewAgentEndLastAssistantMessage = undefined;
    reviewUnsupportedAsyncDiagnostic = undefined;
    reviewToolFailureDiagnostic = undefined;
    reviewSubagentResultDiagnostic = undefined;
    reviewFailedSubagentResults = [];
    reviewConcurrentSubagentDiagnostic = undefined;
    reviewValidatedForegroundFanout = false;
    reviewWorkflowRetryCount = 0;
    reviewWorkflowRetryEligible = false;
    restoreReviewTools();

    const restored = restoreReviewTodoStateResult(ctx);
    if (restored.kind === "missing") {
      reviewTodoState = undefined;
      renderReviewTodo(ctx, undefined);
      return;
    }

    const corruptionDiagnostic = restored.kind === "corrupt" ? restored.diagnostic : undefined;
    let state = restored.state;
    if (!state) {
      reviewTodoState = undefined;
      renderReviewTodo(ctx, undefined);
      if (corruptionDiagnostic) ctx.ui.notify(corruptionDiagnostic, "error");
      return;
    }
    const wasActive = state.active;
    const interruptionDiagnostic = wasActive
      ? "This code review was interrupted by session restoration or navigation; rerun /code-review."
      : undefined;

    if (interruptionDiagnostic) {
      state = markReviewIncomplete(state, interruptionDiagnostic);
    }
    if (corruptionDiagnostic) state = markReviewIncomplete(state, corruptionDiagnostic);
    const recoveredState = corruptionDiagnostic ? state : recoverPublishedReport(ctx, state);
    const recoveredPublishedReport = recoveredState !== state;
    state = recoveredState;

    updateReviewTodoStateInMemory(ctx, state);

    const needsPersistence = wasActive
      || recoveredPublishedReport
      || corruptionDiagnostic !== undefined
      || reviewTodoStateNeedsPersistence(state)
      || restored.kind !== "restored";
    if (needsPersistence) {
      const persistence = setReviewTodoState(ctx, state, {
        operation: "the restored terminal review state",
        finalize: true,
        retainOnFailure: true,
      });
      if (persistence.persisted) releaseReviewTodo();
      else restoreReviewTools();
    }
    if (interruptionDiagnostic) ctx.ui.notify(interruptionDiagnostic, "warning");
    if (corruptionDiagnostic) ctx.ui.notify(corruptionDiagnostic, "error");
    renderReviewTodo(ctx, reviewTodoState);
  };

  const settleReviewPromptDispatch = (
    ctx: ExtensionContext,
    generation: string,
    diagnostic?: string,
  ) => {
    const pending = pendingReviewPrompt;
    if (
      !pending
      || pending.generation !== generation
      || reviewTurnActive
      || reviewTodoState?.active !== true
    ) return;

    clearReviewPromptDispatchTimer();
    pendingReviewPrompt = undefined;
    finishReviewAfterTerminalFailure(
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
    clearReviewPromptDispatchTimer();
    if (!pendingReviewPrompt || pendingReviewPrompt.generation !== generation) return;
    reviewPromptDispatchTimer = setTimeout(() => {
      reviewPromptDispatchTimer = undefined;
      const pending = pendingReviewPrompt;
      // A correlated input has been accepted, but before_agent_start may still
      // be delayed by another extension. Give that hook one additional bounded
      // grace period, then fail closed if it never claims the review turn.
      if (pending?.generation === generation && pending.inputObserved) {
        reviewPromptDispatchTimer = setTimeout(() => {
          reviewPromptDispatchTimer = undefined;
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
    if (reviewAgentEndSettlementTimer !== undefined) return;

    const deadline = Date.now() + REVIEW_AGENT_END_SETTLEMENT_TIMEOUT_MS;
    const check = () => {
      reviewAgentEndSettlementTimer = undefined;
      if (!reviewAgentEndFailed || !reviewTurnActive) return;

      const idle = typeof ctx.isIdle !== "function" || ctx.isIdle();
      if (!idle) {
        const remaining = deadline - Date.now();
        // The deadline is only a polling grace period. A busy agent may still be
        // in an automatic retry, so never release review state while it is busy.
        reviewAgentEndSettlementTimer = setTimeout(check, remaining > 0 ? Math.min(25, remaining) : 25);
        return;
      }

      reviewAgentEndFailed = false;
      reviewTurnActive = false;
      finishReviewAfterTerminalFailure(ctx);
    };

    reviewAgentEndSettlementTimer = setTimeout(check, 0);
  };

  const retryReviewWorkflow = (ctx: ExtensionContext) => {
    if (
      reviewValidatedForegroundFanout
      || !reviewWorkflowRetryEligible
      || reviewSubagentResultDiagnostic === undefined
      || reviewWorkflowRetryCount >= MAX_FOREGROUND_WORKFLOW_RETRIES
    ) return false;

    const state = reviewTodoState;
    const generation = reviewGenerationForState(state);
    if (!state || !generation) return false;

    const retryTodo = applyReviewTodoAction(state, {
      action: "start",
      id: "validate",
      detail: `Retrying the foreground reviewer workflow (${reviewWorkflowRetryCount + 1}/${MAX_FOREGROUND_WORKFLOW_RETRIES})`,
    });
    if (retryTodo.state === state) return false;
    const persistence = setReviewTodoState(ctx, retryTodo.state, {
      operation: "the reviewer workflow retry state",
      retainOnFailure: true,
    });
    if (!persistence.persisted) {
      finishReviewAfterTerminalFailure(
        ctx,
        `Unable to persist the reviewer workflow retry state: ${persistence.error ?? "unknown error"}`,
      );
      return false;
    }

    reviewWorkflowRetryCount += 1;
    reviewTurnActive = false;
    reviewScopeGuardActive = false;
    reviewAgentEndFailed = false;
    reviewAgentEndFailureDiagnostic = undefined;
    reviewAgentEndLastAssistantMessage = undefined;
    pendingReviewPrompt = {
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
      const dispatch = pi.sendUserMessage(retryMessage) as unknown as Promise<void> | undefined;
      scheduleReviewPromptDispatchTimeout(ctx, generation);
      if (typeof dispatch?.then === "function") {
        observeReviewPromptDispatch(ctx, generation, dispatch);
      }
    } catch (error) {
      pendingReviewPrompt = undefined;
      finishReviewAfterTerminalFailure(
        ctx,
        `review workflow retry dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return true;
  };

  pi.registerTool({
    name: REVIEW_TODO_TOOL_NAME,
    label: "Review todo",
    defaultActive: false,
    description: "Update the persistent code-review checklist. Use { action: \"list\" } to show it; use start, complete, or skip with one checklist id; use block with an id and diagnostic detail.",
    parameters: REVIEW_TODO_PARAMS,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const state = reviewTodoState;
      if (!state || !state.active) {
        return {
          content: [{ type: "text", text: "No code review checklist is active." }],
          details: { error: "review checklist is not active" },
        };
      }

      const result = applyReviewTodoAction(state, params);
      if (result.error) {
        return {
          content: [{ type: "text", text: result.message }],
          details: { state: result.state, error: result.error },
        };
      }
      if (params.action === "list") {
        return {
          content: [{ type: "text", text: result.message }],
          details: result.state,
        };
      }

      const todoLabel = params.id;
      const persistence = setReviewTodoState(ctx, result.state, {
        operation: `todo '${todoLabel}'`,
        retainOnFailure: true,
      });
      if (!persistence.persisted) {
        throw new Error(`Unable to persist review todo '${todoLabel}': ${persistence.error}`);
      }
      return {
        content: [{ type: "text", text: result.message }],
        details: result.state,
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    restoreReviewSession(ctx);
  });

  pi.on("session_before_tree", async (_event, ctx) => {
    reviewTurnActive = false;
    // Resolve any failed append before the session leaf changes. Restoration
    // can leave a terminal state inactive in memory while its append is still
    // pending, so the active flag alone is not a navigation barrier.
    if (pendingReviewTodoPersistence && !retryPendingReviewTodoPersistence(ctx)) {
      return { cancel: true };
    }
    if (!reviewTodoState?.active) return;
    if (!finishReviewTodo(ctx, "Review was interrupted by session-tree navigation; rerun /code-review.")) {
      return { cancel: true };
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    restoreReviewSession(ctx);
  });

  pi.on("input", (event) => {
    const dispatchedReview = pendingReviewPrompt;
    if (!dispatchedReview) return;

    if (event.source !== "extension") {
      dispatchedReview.candidateInvalidated = true;
      return;
    }

    const hasDispatchMarker = event.text.includes(reviewDispatchMarker(dispatchedReview.generation));
    const hasCorrelationMarker = hasDispatchMarker
      || event.text.includes(reviewCorrelationMarker(dispatchedReview.generation));
    if (dispatchedReview.inputObserved) {
      if (!hasCorrelationMarker) dispatchedReview.candidateInvalidated = true;
      return;
    }

    // Require the first extension input to carry a generation-specific review
    // marker so a delayed input from an older dispatch cannot claim this lease.
    // The correlation marker intentionally retains the stable command prefix,
    // allowing a transformed prompt to be matched without exposing the UUID.
    if (!hasCorrelationMarker) {
      dispatchedReview.candidateInvalidated = true;
      return;
    }
    dispatchedReview.inputObserved = true;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!retryPendingReviewTodoPersistence(ctx)) return {};

    const dispatchedReview = pendingReviewPrompt;
    const dispatchMarker = dispatchedReview ? reviewDispatchMarker(dispatchedReview.generation) : undefined;
    const correlationMarker = dispatchedReview ? reviewCorrelationMarker(dispatchedReview.generation) : undefined;
    const hasDispatchMarker = dispatchMarker !== undefined && event.prompt.includes(dispatchMarker);
    const hasCorrelationMarker = correlationMarker !== undefined && event.prompt.includes(correlationMarker);
    const hasForeignReviewMarker = dispatchedReview !== undefined
      && ((event.prompt.includes("Dispatch marker: ") && !hasDispatchMarker)
        || (event.prompt.includes(COMMAND_MARKER) && !hasCorrelationMarker));
    const isActiveReviewPrompt = dispatchedReview !== undefined
      && dispatchedReview.inputObserved
      && !hasForeignReviewMarker
      && (!dispatchedReview.candidateInvalidated || hasDispatchMarker)
      && reviewTodoState?.active === true
      && activeReviewScope !== undefined
      && reviewGenerationForState(reviewTodoState) === dispatchedReview.generation;

    if (!isActiveReviewPrompt) {
      // A one-shot input lease correlates transformed prompts after a matching
      // generation-specific input. Explicitly different review markers cannot
      // reclaim the lease for a newer review.
      return {};
    }

    clearReviewPromptDispatchTimer();
    pendingReviewPrompt = undefined;
    if (reviewAgentEndSettlementTimer !== undefined) {
      clearTimeout(reviewAgentEndSettlementTimer);
      reviewAgentEndSettlementTimer = undefined;
    }
    reviewAgentEndFailed = false;
    reviewAgentEndFailureDiagnostic = undefined;
    reviewAgentEndLastAssistantMessage = undefined;
    reviewUnsupportedAsyncDiagnostic = undefined;
    reviewToolFailureDiagnostic = undefined;
    reviewSubagentResultDiagnostic = undefined;
    reviewConcurrentSubagentDiagnostic = undefined;
    reviewValidatedForegroundFanout = false;
    reviewWorkflowRetryEligible = false;
    reviewTurnActive = true;
    reviewScopeGuardActive = true;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${reviewWorkflowPromptForState(reviewTodoState)}`,
    };
  });

  pi.on("tool_result", (event) => {
    if (!reviewTurnActive || event.toolName !== "subagent") return;
    const input = isRecord(event.input) ? event.input : {};
    const details = isRecord(event.details) ? event.details : {};
    const hasExplicitAsyncMode = input.async === true
      || typeof details.asyncId === "string"
      || typeof details.asyncDir === "string"
      || details.mode === "async";
    const failedSubagentResults = reviewSubagentResultFailures(details, expectedReviewReviewerKeys(reviewTodoState));
    const hasWorkflowResults = details.mode === "workflow" && Array.isArray(details.results);
    if (!reviewValidatedForegroundFanout && hasWorkflowResults && failedSubagentResults.length > 0) {
      reviewFailedSubagentResults = mergeReviewSubagentResultFailures(
        reviewFailedSubagentResults,
        failedSubagentResults,
      );
    }
    if (hasExplicitAsyncMode) {
      reviewUnsupportedAsyncDiagnostic = "Detached reviewer runs are unsupported; rerun the review with foreground reviewer calls (async: false).";
    }
    if (!event.isError) {
      if (hasExplicitAsyncMode) return;

      const validation = validateReviewSubagentFanout(
        input,
        details,
        reviewTodoState,
        activeReviewScope,
        reviewGenerationRuntimeAgents(reviewGenerationForState(reviewTodoState)),
      );
      if (!validation.valid) {
        reviewSubagentResultDiagnostic = validation.diagnostic;
        reviewWorkflowRetryEligible = true;
        return;
      }

      reviewFailedSubagentResults = failedSubagentResults;
      // A later valid workflow result supersedes a transient malformed result
      // from an earlier retry. Do not leave the old diagnostic sticky.
      reviewSubagentResultDiagnostic = formatReviewSubagentResultFailureDiagnostic(details, expectedReviewReviewerKeys(reviewTodoState));
      reviewWorkflowRetryEligible = false;
      // A validated foreground workflow may finish after another top-level
      // call was rejected by the one-call-per-turn guard. Keep the active
      // result; the rejected call must not abort its settlement.
      reviewValidatedForegroundFanout = true;
      reviewConcurrentSubagentDiagnostic = undefined;
      reviewToolFailureDiagnostic = undefined;
      return;
    }

    const diagnostic = formatReviewToolFailureDiagnostic(event.content, event.details);
    if (diagnostic.includes(SUBAGENT_CALL_IN_PROGRESS_DIAGNOSTIC)) {
      reviewConcurrentSubagentDiagnostic = diagnostic;
      return;
    }
    reviewToolFailureDiagnostic = diagnostic;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (!reviewTurnActive) return;

    const messages: unknown[] = Array.isArray(event.messages) ? [...event.messages] : [];
    const lastAssistantMessage = [...messages].reverse().find((message) => isRecord(message) && message.role === "assistant");
    const endDiagnostic = isRecord(lastAssistantMessage)
      ? [lastAssistantMessage.errorMessage, lastAssistantMessage.error, lastAssistantMessage.reason, lastAssistantMessage.message]
        .find((value): value is string => typeof value === "string" && value.trim().length > 0)
      : undefined;
    const stopReason = isRecord(lastAssistantMessage) ? lastAssistantMessage.stopReason : undefined;
    const terminalFailureDiagnostic = !lastAssistantMessage
      ? "agent turn ended without an assistant message"
      : typeof stopReason !== "string" || stopReason.trim().length === 0
        ? "agent turn ended without a recognized stop reason"
        : stopReason === "length"
          ? "agent turn was truncated by the response length limit"
          : stopReason === "toolUse"
            ? "agent turn ended after tool use without a final response"
            : stopReason === "aborted"
              ? "agent turn was aborted"
              : stopReason === "error"
                ? "agent turn failed"
                : `agent turn ended with unexpected stop reason '${stopReason}'`;
    reviewAgentEndFailureDiagnostic = stopReason === "stop"
      ? undefined
      : (endDiagnostic ?? terminalFailureDiagnostic)?.replace(/\s+/g, " ").trim();
    reviewAgentEndFailed = stopReason !== "stop";
    reviewAgentEndLastAssistantMessage = isRecord(lastAssistantMessage) ? lastAssistantMessage : undefined;
    if (reviewAgentEndFailed) {
      scheduleReviewAgentEndSettlement(ctx);
      return;
    }

    if (reviewAgentEndSettlementTimer !== undefined) {
      clearTimeout(reviewAgentEndSettlementTimer);
      reviewAgentEndSettlementTimer = undefined;
    }
    reviewAgentEndFailureDiagnostic = undefined;
  });

  const completePublishedReportTodo = (message: Record<string, unknown> | undefined) => {
    const report = reviewTodoState?.active
      ? reviewTodoState.items.find((item) => item.id === "report")
      : undefined;
    if (!report || report.status === "completed" || report.status === "blocked") return;
    const text = assistantMessageText(message);
    const findingsCount = text === undefined ? undefined : publishedReviewFindingsCount(text);
    if (findingsCount === undefined) return;
    const completed = applyReviewTodoAction(reviewTodoState!, {
      action: "complete",
      id: "report",
      detail: String(findingsCount),
    });
    if (!completed.error) reviewTodoState = completed.state;
  };

  pi.on("agent_settled", async (_event, ctx) => {
    if (!reviewTurnActive) return;

    if (reviewAgentEndFailed) {
      if (reviewAgentEndSettlementTimer !== undefined) {
        clearTimeout(reviewAgentEndSettlementTimer);
        reviewAgentEndSettlementTimer = undefined;
      }
      reviewAgentEndFailed = false;
      reviewTurnActive = false;
      finishReviewAfterTerminalFailure(ctx);
      return;
    }

    if (!reviewAgentEndLastAssistantMessage) return;

    const lastAssistantMessage = reviewAgentEndLastAssistantMessage;
    reviewAgentEndFailureDiagnostic = undefined;
    if (retryReviewWorkflow(ctx)) return;
    completePublishedReportTodo(reviewAgentEndLastAssistantMessage);

    // Reviewer coverage failures are represented by individual checklist rows
    // and a warning note. They must not turn a cleanly stopped parent turn
    // into a global terminal error.
    const finished = finishReviewTodo(ctx);
    if (!finished && lastAssistantMessage.role === "assistant") {
      lastAssistantMessage.stopReason = "error";
      lastAssistantMessage.errorMessage = "Review checklist persistence failed; review completion was not recorded.";
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (reviewTodoState?.active) {
      reviewTurnActive = false;
      const finished = finishReviewTodo(ctx, "Review was interrupted by session shutdown; rerun /code-review.");
      // Shutdown is the last chance to flush a terminal checklist state;
      // retry once before the extension runtime is disposed.
      if (!finished) retryPendingReviewTodoPersistence(ctx);
      return;
    }
    retryPendingReviewTodoPersistence(ctx);
  });

  const reviewHelpText = () => [
    "/code-review [options]",
    "",
    "Review the committed diff of the current branch against local main.",
    "Staged, unstaged, and untracked files are not reviewed.",
    "",
    "Options:",
    "  (none)      Full review with all seven lenses",
    "  --quick     Run only the code-reviewer lens",
    "  --deep      Full reviewer set plus per-finding history lookups",
    "  --full      Force a whole-diff re-review even when the diff is unchanged",
    "  --nits      Include nitpick (non-blocking) feedback; dropped by default",
    "  --pr <n>    Add PR #n title/body as author-intent context (uses gh)",
    "  --fix       Apply fixes from the last completed review; run alone",
    "  --help      Show this help",
    "",
    "Examples:",
    "  /code-review",
    "  /code-review --quick --nits",
    "  /code-review --pr 123",
    "  /code-review --fix",
  ].join("\n");

  const reviewOneHelpText = () => [
    "/code-review-one <agent>",
    "",
    "Run one named review agent against the committed diff of the current branch",
    "against local main.",
    "",
    "Agents:",
    ...REVIEW_AGENT_SPECS.map((spec) => `  ${spec.name} — ${spec.description}`),
    "",
    "Example: /code-review-one code-reviewer",
    "Run /code-review --help for the full review options.",
  ].join("\n");

  const registerReviewCommand = (name: "code-review" | "code-review-one") => {
    pi.registerCommand(name, {
      description: name === "code-review"
        ? "Review the current branch against local main"
        : "Run one named review agent against the current branch and local main",
      handler: async (args, ctx) => {
        let fullReview = false;
        let nitsReview = false;
        let quickReview = false;
        let deepReview = false;
        let fixReview = false;
        let prNumber: number | undefined;
        const requestedHelp = name === "code-review"
          ? args.trim().split(/\s+/).includes("--help")
          : args.trim() === "--help";
        if (requestedHelp) {
          ctx.ui.notify(name === "code-review" ? reviewHelpText() : reviewOneHelpText(), "info");
          return;
        }
        if (name === "code-review") {
          const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
          const unknownTokens: string[] = [];
          for (let index = 0; index < tokens.length; index++) {
            const token = tokens[index];
            if (token === "--full") {
              fullReview = true;
              continue;
            }
            if (token === "--nits") {
              nitsReview = true;
              continue;
            }
            if (token === "--quick") {
              quickReview = true;
              continue;
            }
            if (token === "--deep") {
              deepReview = true;
              continue;
            }
            if (token === "--fix") {
              fixReview = true;
              continue;
            }
            if (token === "--pr") {
              const value = tokens[index + 1];
              const parsed = value === undefined ? NaN : Number(value);
              if (!Number.isInteger(parsed) || parsed < 1) {
                ctx.ui.notify("/code-review --pr requires a positive PR number, e.g. /code-review --pr 123.", "warning");
                return;
              }
              prNumber = parsed;
              index++;
              continue;
            }
            unknownTokens.push(token);
          }
          if (unknownTokens.length > 0) {
            ctx.ui.notify("/code-review accepts only --quick, --deep, --full, --nits, --fix, --pr <n>, and --help; it reviews the current branch against local main.", "warning");
            return;
          }
          if (fixReview && (quickReview || deepReview || fullReview || nitsReview || prNumber !== undefined)) {
            ctx.ui.notify("/code-review --fix cannot be combined with --quick, --deep, --full, --nits, or --pr <n>; run it alone after a completed review.", "warning");
            return;
          }
          if (quickReview && deepReview) {
            ctx.ui.notify("/code-review --quick and --deep are mutually exclusive; --quick runs only the code-reviewer lens, --deep runs the full reviewer set with per-finding history lookups.", "warning");
            return;
          }
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("Agent is busy. Wait until it is idle before starting a code review.", "warning");
          return;
        }
        if (notifyIfReviewIsInProgress(ctx)) return;
        reviewNitsEnabled = nitsReview;
        reviewDeepEnabled = deepReview;

        if (name === "code-review" && fixReview) {
          const completed = reviewTodoState
            && !reviewTodoState.active
            && reviewTodoState.outcome === "complete"
            && reviewTodoState.scope
            ? reviewTodoState
            : undefined;
          if (!completed?.scope) {
            ctx.ui.notify("No completed review to fix; run /code-review first.", "warning");
            return;
          }
          const fixScope = completed.scope;
          // The report describes the pinned review HEAD. Refuse to fix when
          // the branch or local main moved since, so validated fixes never
          // land on code the report did not describe.
          const fixRepoRoot = fixScope.repoRoot ?? resolveRepoRoot(ctx.cwd);
          const fixBaseline = readCurrentFixBaseline(fixRepoRoot);
          if (fixBaseline.headSha !== undefined && fixBaseline.headSha !== fixScope.headSha) {
            ctx.ui.notify(`HEAD moved since the last review (reviewed ${fixScope.headSha}, now ${fixBaseline.headSha}); rerun /code-review before --fix.`, "warning");
            return;
          }
          if (fixBaseline.mainSha !== undefined && fixBaseline.mainSha !== fixScope.mainSha) {
            ctx.ui.notify(`Local main moved since the last review (reviewed ${fixScope.mainSha}, now ${fixBaseline.mainSha}); rerun /code-review before --fix.`, "warning");
            return;
          }
          // A fresh or compacted session has no report in model context;
          // refuse rather than let fix mode guess from the checklist alone.
          const lastReport = lastAssistantMessageBeforeLatestTodo(ctx);
          if (lastReport === undefined) {
            if (completed.findingsCount === 0) {
              ctx.ui.notify("Last review reported no findings to fix.", "info");
              return;
            }
            ctx.ui.notify("No published review report found in this session; rerun /code-review before --fix.", "warning");
            return;
          }
          let fixOptionalOnly = false;
          let fixIncludeOptional = false;
          if (completed.findingsCount === 0) {
            const optional = describePublishedReviewOptional(lastReport);
            // Absent Optional section means no suggestions (workflow omits empty section).
            if (optional.kind === "absent") {
              ctx.ui.notify("Last review reported no findings to fix.", "info");
              return;
            }
            if (optional.kind === "unparsable") {
              ctx.ui.notify("Optional feedback is present but could not be parsed; apply any suggestions manually.", "info");
              return;
            }
            if (optional.kind === "empty") {
              ctx.ui.notify("Optional feedback is present but has no actionable suggestions to apply; apply any remaining items manually.", "info");
              return;
            }
            // shortcut: non-UI cannot ask, so stop with an actionable message.
            if (!ctx.hasUI) {
              ctx.ui.notify(`Last review reported no Findings, but ${optional.count} suggestions in Optional feedback. Rerun with UI to apply them.`, "info");
              return;
            }
            const optionalChoice = await ctx.ui.select(`No Findings, ${optional.count} suggestions in Optional feedback. Apply them?`, [
              "Apply suggestions",
              "Stop",
            ]);
            if (optionalChoice !== "Apply suggestions") return;
            fixOptionalOnly = true;
          } else {
            // Findings and actionable Optional feedback coexist: let the user pick the fix scope, like the commit landing menu below.
            const optional = describePublishedReviewOptional(lastReport);
            if (optional.kind === "unparsable") {
              ctx.ui.notify("Optional feedback is present but could not be parsed; apply any suggestions manually.", "info");
            }
            if (optional.kind === "count" && optional.count > 0) {
              if (!ctx.hasUI) {
                ctx.ui.notify(`${optional.count} optional suggestions skipped; rerun with UI for Findings + optional.`, "info");
              } else {
              const findingsOnlyOption = "Findings only";
              const findingsAndOptionalOption = `Findings + optional (${optional.count} suggestions)`;
              const scopeChoice = await ctx.ui.select("What should review fixes cover?", [
                findingsOnlyOption,
                findingsAndOptionalOption,
              ]);
              if (scopeChoice === undefined) return;
              fixIncludeOptional = scopeChoice === findingsAndOptionalOption;
              }
            }
          }
          const fixReportTruncated = lastReport.length > MAX_FIX_REPORT_CHARS;
          // Findings live at the end of the report; keep the tail so no
          // validated fix is silently dropped. Prepend the Code overview
          // excerpt when present so the fixer still sees what changed.
          const fixOverview = fixReportTruncated ? extractFixReportOverview(lastReport) : undefined;
          const fixReport = fixReportTruncated
            ? `${fixOverview ? `Code overview (from full report):\n${fixOverview}\n\n` : ""}\u2026(head omitted, truncated from ${lastReport.length} chars)\n${lastReport.slice(lastReport.length - MAX_FIX_REPORT_CHARS)}`
            : lastReport;
          if (fixReportTruncated) {
            ctx.ui.notify(
              `Review report exceeds ${MAX_FIX_REPORT_CHARS} chars; the fix prompt keeps tail findings plus the Code overview excerpt when present.`,
              "warning",
            );
          }
          let fixCommitPerFinding = false;
          if (ctx.hasUI) {
            const fixCommitChoice = await ctx.ui.select("How should review fixes land?", [
              "Leave fixes unstaged",
              "Commit each fix as you go (one commit per fix)",
            ]);
            if (fixCommitChoice === undefined) return;
            fixCommitPerFinding = fixCommitChoice.startsWith("Commit each fix");
          }
          if (fixCommitPerFinding) {
            // Fixes are not applied yet, so any working-tree change now is
            // unrelated by definition and could be swept into fix commits.
            const treeStatus = readWorkingTreeStatus(fixRepoRoot);
            if (treeStatus !== undefined && treeStatus.trim().length > 0) {
              ctx.ui.notify("Working tree has unrelated changes; stash or commit them before --fix with per-fix commits, or leave fixes unstaged.", "warning");
              return;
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
            `Branch ${fixScope.branch ?? "(detached)"} at ${fixScope.headSha} (local main ${fixScope.mainSha}).`,
            `Changed files: ${fixScope.changedFiles.join(", ")}.`,
            "Last published review report (authoritative; apply only fixes validated here):",
            fixReport,
            `Apply each validated fix from the last completed review report (${fixOptionalOnly ? "suggestion blocks under Optional feedback" : fixIncludeOptional ? "Findings and the suggestion blocks under Optional feedback" : "suggestion blocks and the concrete fix directions under Findings"}) to the working tree. ${fixCommitInstruction}`,
            "Then verify without review_diff: run targeted checks (bun run typecheck when available) and report files changed plus verification run.",
            fixCommitPerFinding
              ? "Review the result with plain `git diff` (unstaged leftovers) and `git log` (fix commits) before finishing."
              : "Review the unstaged result with plain `git diff` before finishing.",
          ].join("\n");
          try {
            const dispatch = pi.sendUserMessage(fixMessage) as unknown as Promise<void> | undefined;
            if (typeof dispatch?.then === "function") {
              dispatch.catch((error) => ctx.ui.notify(`Review fix dispatch failed: ${error instanceof Error ? error.message : String(error)}`, "error"));
            }
          } catch (error) {
            ctx.ui.notify(`Unable to start review fixes: ${error instanceof Error ? error.message : String(error)}`, "error");
          }
          return;
        }

        let mode: ReviewTodoMode = "full";
        let agent: ReviewAgentName | undefined;
        if (name === "code-review-one") {
          agent = args.trim() as ReviewAgentName;
          const availableAgents: readonly ReviewAgentName[] = REVIEW_AGENT_SPECS.map(({ name: agentName }) => agentName);
          if (!agent) {
            ctx.ui.notify(`Specify an agent name. Available agents: ${availableAgents.join(", ")}`, "warning");
            return;
          }
          if (!availableAgents.includes(agent)) {
            ctx.ui.notify(`Unknown agent "${agent}". Available agents: ${availableAgents.join(", ")}`, "warning");
            return;
          }
          mode = "single";
        } else if (quickReview) {
          mode = "single";
          agent = "code-reviewer";
        }

        const setupRepoRoot = resolveRepoRoot(ctx.cwd);
        const setupThinking = currentReviewThinking(ctx.sessionManager.getBranch(), pi.getThinkingLevel());
        let setupBranch: string | undefined;
        try {
          setupBranch = execFileSync("git", ["branch", "--show-current"], { cwd: setupRepoRoot, encoding: "utf8" }).trim() || undefined;
        } catch {
          setupBranch = undefined;
        }
        if (setupBranch !== undefined && setupBranch !== "main") {
          const setupTiers: readonly ReviewAgentTier[] = mode === "single"
            ? [REVIEW_AGENT_SPECS.find((spec) => spec.name === agent)?.tier ?? "reviewer"]
            : ["reviewer", "light"];
          await ensureReviewModelSetup(ctx, setupRepoRoot, setupTiers, setupThinking);
        }
        ctx.ui.notify(reviewRoutingNotice(setupRepoRoot, setupThinking), "info");

        let preparedReview: PreparedReview;
        try {
          preparedReview = await prepareReview(ctx, mode, agent, fullReview, prNumber);
        } catch (error) {
          reviewScopeGuardActive = false;
          activeReviewScope = undefined;
          ctx.ui.notify(
            `Unable to prepare code review: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }

        if (preparedReview.kind === "skip") {
          ctx.ui.notify(preparedReview.message, "info");
          return;
        }

        try {
          beginReviewTodo(ctx, preparedReview.state);
        } catch (error) {
          reviewScopeGuardActive = false;
          activeReviewScope = undefined;
          restoreReviewTools();
          ctx.ui.notify(
            `Unable to start code review: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }

        const generation = reviewGenerationForState(preparedReview.state);
        if (!generation) {
          finishReviewAfterTerminalFailure(ctx, "review generation identity was unavailable");
          return;
        }
        pendingReviewPrompt = {
          generation,
          inputObserved: false,
          candidateInvalidated: false,
        };
        try {
          // Reviewer fan-out is intentionally foreground-only. The review
          // prompt is claimed by the matching before_agent_start event.
          const dispatch = pi.sendUserMessage(preparedReview.message) as unknown as Promise<void> | undefined;
          // Pi 1.0.2 can discard this dispatch promise in both its
          // ExtensionAPI wrapper and bound runtime action. That runtime has no
          // extension-visible error lifecycle, so the original asynchronous
          // failure cannot be preserved here. Observe a returned promise when
          // available, but always retain the intentional bounded cleanup fallback.
          scheduleReviewPromptDispatchTimeout(ctx, generation);
          if (typeof dispatch?.then === "function") {
            observeReviewPromptDispatch(ctx, generation, dispatch);
          }
        } catch (error) {
          pendingReviewPrompt = undefined;
          reviewTurnActive = false;
          finishReviewAfterTerminalFailure(ctx, `review prompt dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
  };

  registerReviewCommand("code-review");
  registerReviewCommand("code-review-one");

  pi.registerCommand("code-review-feedback", {
    description: "Record whether a review finding was fixed, wrong, intentional, or wontfix",
    handler: async (args, ctx) => {
      const parsed = parseReviewFeedbackArgs(args);
      if ("error" in parsed) {
        ctx.ui.notify(parsed.error, "warning");
        return;
      }
      const repoRoot = resolveRepoRoot(ctx.cwd);
      try {
        const entry = appendReviewFeedback(repoRoot, parsed.lens, parsed.outcome);
        ensureGitExclude(repoRoot);
        const tuningNote = entry.lens.startsWith("finding-")
          ? " Finding-number entries are log-only and do not tune per-lens accuracy; use a lens name to influence future reviews."
          : "";
        ctx.ui.notify(`Recorded ${entry.lens} as ${entry.outcome} in ${REVIEW_FEEDBACK_RELATIVE_PATH}.${tuningNote}`, "info");
      } catch (error) {
        ctx.ui.notify(
          `Unable to record review feedback: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });
}
