import reviewerConfig from "./review-reviewer-config.json" with { type: "json" };
import { classifyReviewerReceipt } from "./review-outcome.js";
import { isRecord, REVIEW_AGENT_NAMES, type ReviewTodoState } from "./review-todos.js";
import { truncateWithSeparatorBackup } from "./review-text.js";
import type { ReviewDiffScope } from "./review-git-scope-guard.js";

export type ReviewSubagentResult = Record<string, unknown>;

export const REVIEW_SUBAGENT_FAILURE_STATES = new Set<string>(reviewerConfig.failureStates);
export const REVIEW_SUBAGENT_SUCCESS_STATES = new Set<string>(reviewerConfig.successStates);

export const NO_REVIEW_FAILURE_REASON = "reason not exposed by subagent status/result";

// Last-resort tag for values JSON cannot render (functions, symbols, bigint,
// circular shapes). Never String(): an awkward object must not smuggle
// "[object Object]" or function source into prompt diagnostics.
function diagnosticValueTag(value: unknown): string {
  if (typeof value === "function") return `[function ${value.name || "anonymous"}]`;
  if (typeof value === "symbol") {
    return value.description === undefined ? "Symbol()" : `Symbol(${value.description})`;
  }
  if (typeof value === "bigint") return `${value}`;
  return "[unserializable value]";
}

export function diagnosticText(value: unknown): string | undefined {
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
      text = JSON.stringify(value) ?? diagnosticValueTag(value);
    } catch {
      text = diagnosticValueTag(value);
    }
  }
  const normalized = text?.replace(/\s+/g, " ").trim();
  return normalized || undefined;
}

// Failure diagnostics keep both ends: provider errors often put the failing
// lens or file at the tail, so a head-only cut hides the fix location.
const MAX_FAILURE_DETAIL_CHARS = 450;
const FAILURE_DETAIL_HEAD_CHARS = 240;
const FAILURE_DETAIL_TAIL_CHARS = 200;
export function boundReviewFailureDetail(detail: string): string {
  const chars = Array.from(detail);
  if (chars.length <= MAX_FAILURE_DETAIL_CHARS) return detail;
  const headRaw = truncateWithSeparatorBackup(chars.slice(0, FAILURE_DETAIL_HEAD_CHARS).join(""), 221, 150);
  const head = headRaw.endsWith("…") ? headRaw.slice(0, -1) : headRaw;
  const tail = chars.slice(chars.length - FAILURE_DETAIL_TAIL_CHARS).join("");
  const omitted = chars.length - Array.from(head).length - FAILURE_DETAIL_TAIL_CHARS;
  return `${head}…[+${omitted} chars]…${tail}`;
}

// Foreground workflow details expose flattened child execution receipts under
// results, while the file-backed workflow's normalized return value is under
// workflow.value. Prefer the projected value when present; its stable keys and
// synthetic diagnostics are the contract consumed by the parent extension.
// Raw receipts use workflowKey/exitCode rather than the ok field returned by
// the workflow script, so normalize both shapes for compatibility fixtures and
// non-workflow subagent results. Outcome precedence is canonical in
// internal/review-outcome.ts; the workflow script mirrors it.
export function normalizeReviewSubagentResult(result: unknown): ReviewSubagentResult {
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

  delete normalized.ok;
  const classified = classifyReviewerReceipt(result, REVIEW_SUBAGENT_FAILURE_STATES, REVIEW_SUBAGENT_SUCCESS_STATES);
  if (classified !== undefined) normalized.ok = classified;

  return normalized;
}

export function normalizedReviewSubagentResults(details: unknown): ReviewSubagentResult[] {
  if (!isRecord(details)) return [];

  const workflow = details.workflow;
  if (isRecord(workflow) && Array.isArray(workflow.value)) {
    return workflow.value.map(normalizeReviewSubagentResult);
  }

  if (!Array.isArray(details.results)) return [];
  return details.results.map(normalizeReviewSubagentResult);
}

export function reviewSubagentResultFailures(details: unknown, expectedKeys?: readonly string[]): ReviewSubagentResult[] {
  // When the expected fan-out keys are known, ignore extra receipts (for
  // example duplicate provider deliveries): only mapped reviewer failures
  // may block coverage. Fail closed on conflict: any failure receipt for a
  // key blocks coverage, since a success receipt may be the stale replay
  // and a failure may report the fresh run.
  const expected = expectedKeys ? new Set(expectedKeys) : undefined;
  const all = normalizedReviewSubagentResults(details).filter((result) => {
    if (expected !== undefined && (typeof result.key !== "string" || !expected.has(result.key))) return false;
    return true;
  });
  const seenFailureKeys = new Set<string>();
  return all.filter((result) => {
    if (typeof result.key === "string" && seenFailureKeys.has(result.key)) return false;
    const state = diagnosticText(result.state)?.toLowerCase();
    const failed = result.ok !== true || (state !== undefined && REVIEW_SUBAGENT_FAILURE_STATES.has(state));
    if (failed && typeof result.key === "string") seenFailureKeys.add(result.key);
    return failed;
  });
}

export function mergeReviewSubagentResultFailures(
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

export function reviewSubagentReceiptDiagnostic(result: ReviewSubagentResult): string | undefined {
  return diagnosticText(result.error)
    ?? diagnosticText(result.reason)
    ?? diagnosticText(result.message)
    ?? diagnosticText(result.terminalOutcome);
}

export function formatReviewSubagentResultFailureDiagnostic(details: unknown, expectedKeys?: readonly string[]): string | undefined {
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

export function expectedReviewReviewerKeys(state: ReviewTodoState | undefined): readonly string[] {
  if (!state) return REVIEW_AGENT_NAMES;
  if (state.mode === "single" && state.agent) return [state.agent];
  const autoSkipped = new Set<string>(state.autoSkippedLenses ?? []);
  return REVIEW_AGENT_NAMES.filter((name) => !autoSkipped.has(name));
}

// Total order for fingerprint comparison: the match is order-insensitive
// because both sides share this comparator, not because of default sort.
// Keys stay explicit (never String()); JSON failures fall back to the
// diagnostic tag so bigint/circular shapes still sort deterministically.
function sortKeyForUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? diagnosticValueTag(value);
  } catch {
    return diagnosticValueTag(value);
  }
}

function compareUnknownForSort(a: unknown, b: unknown): number {
  const keyA = sortKeyForUnknown(a);
  const keyB = sortKeyForUnknown(b);
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

// SHAs arrive via model-copied workflow args, so a single duplicated hex
// digit (41 chars) must not fail the whole review. Tail corruption (dropped
// + swapped digits at the end of a 40-char copy) must not either: different
// commits diverge early, so a 32-hex shared prefix already binds to the same
// commit. The actual diff still comes from the frozen scope via review_diff;
// the args label only needs to bind to the same commit. Only exact,
// short-hash prefix, long-prefix (32+ shared hex on full-length SHAs), and
// single-insertion/deletion (indel) forms bind; anything else is drift and fails closed.
function normalizeScopeSha(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function scopeShasMatch(received: unknown, expected: unknown): boolean {
  if (received === expected) return true;
  const r = normalizeScopeSha(received);
  const e = normalizeScopeSha(expected);
  if (r === undefined || e === undefined) return false;
  if (r === e) return true;
  if (!/^[0-9a-f]+$/.test(r) || !/^[0-9a-f]+$/.test(e)) return false;
  const minLen = Math.min(r.length, e.length);
  // Short-hash prefix only: the received arg binds when it is a prefix
  // of the frozen SHA. The reverse (frozen prefix of a longer received
  // value) must fall through to the single-insertion check below so a
  // 45-char extension fails closed instead of binding.
  if (minLen >= 7 && e.startsWith(r)) return true;
  // Long-prefix bind for full-length SHAs: a 32-hex (128-bit) shared prefix
  // cannot be a different commit, but model tail typos (dropped/swapped end
  // digits) share 30+ chars. Lengths must still match within one char so an
  // over-long extension stays drift and fails closed. Fail-closed below
  // still rejects early divergence.
  if (minLen >= 39 && Math.abs(r.length - e.length) <= 1) {
    let shared = 0;
    while (shared < minLen && r[shared] === e[shared]) shared += 1;
    if (shared >= 32) return true;
  }
  // Single duplicated/deleted digit only: one side is a full-length SHA
  // with exactly one extra char (e.g. 40 vs 41). A shared 12-char prefix
  // with a diverged suffix is drift, not a typo.
  if (Math.abs(r.length - e.length) !== 1) return false;
  if (minLen < 39) return false;
  const longer = r.length > e.length ? r : e;
  const shorter = r.length > e.length ? e : r;
  for (let i = 0; i < longer.length; i += 1) {
    if (longer.slice(0, i) + longer.slice(i + 1) === shorter) return true;
  }
  return false;
}

export function reviewWorkflowScopeDiagnostic(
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
  const sortedReceived = Array.isArray(changedFiles)
    ? [...changedFiles].sort(compareUnknownForSort)
    : undefined;
  const sortedExpected = [...scope.changedFiles].sort(compareUnknownForSort);
  const changedFilesMatch = sortedReceived !== undefined
    && sortedReceived.length === sortedExpected.length
    && sortedReceived.every((file, index) => file === sortedExpected[index]);
  if (
    args.branch === scope.branch
    && scopeShasMatch(args.mergeBase, scope.mergeBase)
    && scopeShasMatch(args.head, scope.headSha)
    && changedFilesMatch
  ) return undefined;

  const receivedChangedFiles = diagnosticText(changedFiles) ?? "(missing)";
  return [
    "Reviewer workflow arguments did not match the frozen review scope.",
    `Expected branch=${scope.branch}, mergeBase=${scope.mergeBase}, head=${scope.headSha}, changedFiles=${JSON.stringify(scope.changedFiles)};`,
    `received branch=${diagnosticText(args.branch) ?? "(missing)"}, mergeBase=${diagnosticText(args.mergeBase) ?? "(missing)"}, head=${diagnosticText(args.head) ?? "(missing)"}, changedFiles=${receivedChangedFiles}.`,
  ].join(" ");
}

export function reviewRuntimeAgentMappingText(value: unknown): string {
  if (!isRecord(value)) return "(missing)";
  return Object.keys(value).sort().map((key) => `${key}=${diagnosticText(value[key]) ?? "(missing)"}`).join(", ");
}

export function hasExpectedRuntimeAgentMapping(
  value: unknown,
  expected: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!expected || !isRecord(value)) return false;
  const expectedKeys = Object.keys(expected);
  const receivedKeys = Object.keys(value);
  return receivedKeys.length === expectedKeys.length
    && expectedKeys.every((key) => value[key] === expected[key]);
}

// Mirror of one finding element in internal/code-review-validation-workflow.js:
// the TS validator is the authoritative/fail-closed layer, so it must reject
// the same malformed finding shapes the workflow script rejects.
export interface ValidationFindingInput {
  id: string;
  checklistId?: string;
  title: string;
  location: string;
  description: string;
  evidence?: string;
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateReviewValidationWorkflow(
  input: Record<string, unknown>,
  details: Record<string, unknown>,
  primaryFanoutSettled: boolean,
  expectedScope: ReviewDiffScope | undefined,
  expectedRuntimeAgents: Readonly<Record<string, string>> | undefined,
  workflowScriptPath: string,
): { valid: true; diagnostic: "" } | { valid: false; diagnostic: string } {
  if (workflowScriptPath === undefined || input.workflow !== workflowScriptPath) {
    return {
      valid: false,
      diagnostic: "Validation result did not come from the expected foreground validation workflow.",
    };
  }
  // Validation is a second top-level fan-out: it may only run once the primary
  // reviewer fan-out settled, so a stray early call cannot overwrite the
  // primary fan-out diagnostics or arm a primary retry.
  if (!primaryFanoutSettled) {
    return {
      valid: false,
      diagnostic: "Validation workflow ran before the reviewer fan-out settled; validate every candidate finding manually.",
    };
  }
  // The workflow is the only supported parallelism; a detached validation
  // call cannot deliver receipts before the review turn ends.
  if (input.async !== false) {
    return {
      valid: false,
      diagnostic: "Validation workflow must run with async: false; validate the affected findings manually.",
    };
  }

  const inputArgs = isRecord(input.args) ? input.args : undefined;
  const scopeDiagnostic = reviewWorkflowScopeDiagnostic(input, expectedScope);
  if (scopeDiagnostic) {
    return {
      valid: false,
      diagnostic: `${scopeDiagnostic} Validate the affected findings manually.`,
    };
  }
  const parsedFindings = parseValidationWorkflowFindingIds(inputArgs, expectedRuntimeAgents);
  const findingIds = parsedFindings.ok ? parsedFindings.ids : undefined;
  if (!hasExpectedRuntimeAgentMapping(inputArgs?.runtimeAgents, expectedRuntimeAgents)) {
    const affected = findingIds !== undefined && findingIds.length > 0
      ? `Validate finding(s) ${findingIds.join(", ")} manually.`
      : "Validate every candidate finding manually.";
    return {
      valid: false,
      diagnostic: [
        "Validation workflow runtime-agent mapping did not match the active generation.",
        affected,
        `Expected: ${reviewRuntimeAgentMappingText(expectedRuntimeAgents)};`,
        `received: ${reviewRuntimeAgentMappingText(inputArgs?.runtimeAgents)}.`,
      ].join(" "),
    };
  }

  if (!isNonEmptyString(inputArgs?.diffDelivery) || !isNonEmptyString(inputArgs?.summary)) {
    return {
      valid: false,
      diagnostic: "Validation workflow input did not include required diffDelivery/summary arguments; validate every candidate finding manually.",
    };
  }

  if (!parsedFindings.ok) {
    return {
      valid: false,
      diagnostic: `${parsedFindings.diagnostic} validate every candidate finding manually.`,
    };
  }
  const validatedFindingIds = parsedFindings.ids;
  if (details.mode !== "workflow" || !Array.isArray(details.results)) {
    return {
      valid: false,
      diagnostic: "Validation workflow result did not include a mapped foreground validation fan-out; validate every candidate finding manually.",
    };
  }

  // Fail closed on conflicting receipts: a failure receipt for an ID means the
  // candidate was not verified, even when a duplicate success receipt arrived.
  const receiptsById = new Map<string, ReviewSubagentResult[]>();
  const expectedIds = new Set(validatedFindingIds);
  for (const receipt of normalizedReviewSubagentResults(details)) {
    if (typeof receipt.key !== "string" || !expectedIds.has(receipt.key)) continue;
    const receipts = receiptsById.get(receipt.key) ?? [];
    receipts.push(receipt);
    receiptsById.set(receipt.key, receipts);
  }
  const unvalidatedIds = validatedFindingIds.filter((id) => {
    const receipts = receiptsById.get(id) ?? [];
    const verdicts = new Set(
      receipts.map((receipt) => validationReceiptVerdict(receipt)).filter((verdict) => verdict !== undefined),
    );
    return receipts.length === 0
      || verdicts.size > 1
      || receipts.some((receipt) => receipt.ok !== true || !validationReceiptHasVerdict(receipt));
  });
  if (unvalidatedIds.length === 0) return { valid: true, diagnostic: "" };

  // Emit every unverified finding ID in full so manual fallback never misses a
  // candidate under mass provider failure; bound only the diagnostic reasons.
  const idList = unvalidatedIds.join(", ");
  const reasonDetail = unvalidatedIds
    .map((id) => {
      const reason = (receiptsById.get(id) ?? [])
        .map((receipt) => reviewSubagentReceiptDiagnostic(receipt))
        .find((value): value is string => value !== undefined);
      return reason === undefined ? undefined : `${id}: ${reason}`;
    })
    .filter((entry): entry is string => entry !== undefined)
    .join("; ");
  return {
    valid: false,
    diagnostic: reasonDetail.length === 0
      ? `Validation workflow returned no verified verdict for ${idList}; validate those findings manually.`
      : `Validation workflow returned no verified verdict for ${idList} (${boundReviewFailureDetail(reasonDetail)}); validate those findings manually.`,
  };
}

const VALIDATION_VERDICT_BLOCK =
  /^[ \t]*VERDICT:[ \t]*(confirmed|rejected)[ \t]*\r?\n[ \t]*CONFIDENCE:[ \t]*(\d{1,3})[ \t]*\r?\n[ \t]*LABEL:[ \t]*(\S[^\r\n]*)\r?\n[ \t]*EVIDENCE:[ \t]*(\S[^\r\n]*)$/gim;

export type ValidationVerdict = "confirmed" | "rejected";

export function parseValidationVerdict(value: unknown): ValidationVerdict | undefined {
  if (typeof value !== "string") return undefined;
  const matches = [...value.matchAll(VALIDATION_VERDICT_BLOCK)];
  if (matches.length !== 1) return undefined;
  const [, verdict, confidence] = matches[0]!;
  if (Number(confidence) > 100) return undefined;
  return verdict!.toLowerCase() as ValidationVerdict;
}

function validationReceiptVerdict(receipt: ReviewSubagentResult): ValidationVerdict | undefined {
  const verdicts = new Set<ValidationVerdict>();
  for (const candidate of [receipt.output, receipt.result, receipt.text]) {
    if (typeof candidate !== "string") continue;
    if ([...candidate.matchAll(VALIDATION_VERDICT_BLOCK)].length === 0) continue;
    const verdict = parseValidationVerdict(candidate);
    if (verdict === undefined) return undefined;
    verdicts.add(verdict);
  }
  return verdicts.size === 1 ? [...verdicts][0] : undefined;
}

function validationReceiptHasVerdict(receipt: ReviewSubagentResult): boolean {
  // An ok receipt without the full structured verdict block (VERDICT,
  // CONFIDENCE, LABEL, EVIDENCE) never verified the candidate: empty,
  // prose, or merely mentioned verdicts must fall back to manual validation.
  return validationReceiptVerdict(receipt) !== undefined;
}

// Mirror of MAX_VALIDATION_FINDINGS and the finding-element checks in
// internal/code-review-validation-workflow.js: the TS validator is the
// fail-closed layer, so it must reject the same oversized, duplicate-ID,
// malformed-field, and unmapped-checklist fan-outs the workflow script rejects.
const MAX_VALIDATION_FINDINGS = 20;

function parseValidationWorkflowFindingIds(
  inputArgs: Record<string, unknown> | undefined,
  runtimeAgents: Readonly<Record<string, string>> | undefined,
): { ok: true; ids: string[] } | { ok: false; diagnostic: string } {
  if (inputArgs === undefined || !Array.isArray(inputArgs.findings) || inputArgs.findings.length === 0) {
    return { ok: false, diagnostic: "Validation workflow input did not include the candidate finding IDs;" };
  }
  if (inputArgs.findings.length > MAX_VALIDATION_FINDINGS) {
    return { ok: false, diagnostic: `Validation workflow input exceeded the maximum of ${MAX_VALIDATION_FINDINGS} candidate findings;` };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const finding of inputArgs.findings) {
    if (!isRecord(finding) || typeof finding.id !== "string" || finding.id.trim().length === 0) {
      return { ok: false, diagnostic: "Validation workflow input contained an invalid candidate finding ID;" };
    }
    if (seen.has(finding.id)) {
      return { ok: false, diagnostic: `Validation workflow input contained duplicate candidate finding ID '${finding.id}';` };
    }
    seen.add(finding.id);
    ids.push(finding.id);
    for (const field of ["title", "location", "description"] as const) {
      if (!isNonEmptyString(finding[field])) {
        return { ok: false, diagnostic: `Validation workflow input contained an invalid candidate finding '${finding.id}': ${field} must be a non-empty string;` };
      }
    }
    if (finding.checklistId !== undefined) {
      if (!isNonEmptyString(finding.checklistId)) {
        return { ok: false, diagnostic: `Validation workflow input contained an invalid candidate finding '${finding.id}': checklistId must be a non-empty string;` };
      }
      const checklistId = (finding.checklistId as string).trim();
      if (!isNonEmptyString(runtimeAgents?.[checklistId])) {
        return { ok: false, diagnostic: `Validation workflow input contained an invalid candidate finding '${finding.id}': checklist ID '${checklistId}' has no mapped runtime agent;` };
      }
    } else if (!isNonEmptyString(runtimeAgents?.["code-reviewer"])) {
      return { ok: false, diagnostic: `Validation workflow input contained an invalid candidate finding '${finding.id}': runtimeAgents['code-reviewer'] is required as the fallback for findings without a checklist ID;` };
    }
  }
  return { ok: true, ids };
}

export function validateReviewSubagentFanout(
  input: Record<string, unknown>,
  details: Record<string, unknown>,
  state: ReviewTodoState | undefined,
  expectedScope?: ReviewDiffScope,
  expectedRuntimeAgents?: Readonly<Record<string, string>>,
  workflowScriptPath?: string,
): { valid: boolean; diagnostic: string } {
  if (workflowScriptPath === undefined || input.workflow !== workflowScriptPath) {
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

