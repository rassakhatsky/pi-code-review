import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import reviewerConfig from "./review-reviewer-config.json" with { type: "json" };

export const REVIEW_TODO_TOOL_NAME = "review_todo";
export const REVIEW_TODO_ENTRY = "pi-code-review/todos";
export const REVIEW_TODO_STATUS_KEY = "pi-code-review";

const REVIEW_TODO_STATUSES = ["pending", "in_progress", "completed", "blocked", "skipped"] as const;
const REVIEW_TODO_OUTCOMES = ["complete", "incomplete"] as const;

export type ReviewTodoStatus = (typeof REVIEW_TODO_STATUSES)[number];
export type ReviewTodoOutcome = (typeof REVIEW_TODO_OUTCOMES)[number];
export type ReviewTodoMode = "full" | "single";

export interface ReviewTodoScope {
  /** Repository root retained for review_diff when available; rootless scopes are also supported for compatibility. */
  readonly repoRoot?: string;
  /** Branch and merge-base are retained to bind model-authored workflow args to the frozen scope. */
  readonly branch?: string;
  readonly mergeBase?: string;
  readonly mainSha: string;
  readonly headSha: string;
  readonly changedFiles: readonly string[];
}

/** Intent flags captured so an unchanged-diff skip never reuses a review run under different flags. */
export interface ReviewIntent {
  nits: boolean;
  deep: boolean;
  prNumber?: number;
}

export interface ReviewTodoItem {
  id: string;
  label: string;
  status: ReviewTodoStatus;
  detail?: string;
}

export interface ReviewTodoState {
  version: 1;
  active: boolean;
  mode: ReviewTodoMode;
  generation?: string;
  scope?: ReviewTodoScope;
  agent?: string;
  items: ReviewTodoItem[];
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  outcome?: ReviewTodoOutcome;
  /** Findings reported by the last completed review, used by the unchanged-diff skip. */
  findingsCount?: number;
  /** Intent flags of the review run; missing (legacy) means a plain full review. */
  reviewIntent?: ReviewIntent;
}

const MAX_TUI_DETAIL_CHARS = 500;
const REVIEW_TODO_STATES_NEEDING_PERSISTENCE = new WeakSet<object>();

const REVIEW_TODO_ID = Type.String({ minLength: 1, maxLength: 64 });
const REVIEW_TODO_DETAIL = Type.String({ maxLength: 500 });
const REVIEW_TODO_NON_BLOCK_ACTION = Type.Union([
  Type.Literal("start"),
  Type.Literal("complete"),
  Type.Literal("skip"),
]);

export const REVIEW_TODO_PARAMS = Type.Union([
  Type.Object({
    action: Type.Literal("list"),
  }),
  Type.Object({
    action: REVIEW_TODO_NON_BLOCK_ACTION,
    id: REVIEW_TODO_ID,
    detail: Type.Optional(REVIEW_TODO_DETAIL),
  }),
  Type.Object({
    action: Type.Literal("block"),
    id: REVIEW_TODO_ID,
    detail: Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" }),
  }),
]);

export type ReviewTodoParams = Static<typeof REVIEW_TODO_PARAMS>;

type ReviewAgentNameTuple = readonly [
  "code-reviewer",
  "code-simplifier",
  "comment-analyzer",
  "pr-test-analyzer",
  "silent-failure-hunter",
  "type-design-analyzer",
  "scale-lean-reviewer",
];

export const REVIEW_AGENT_NAMES = reviewerConfig.reviewerKeys as unknown as ReviewAgentNameTuple;

export type ReviewAgentName = (typeof REVIEW_AGENT_NAMES)[number];

const REVIEW_SETUP_TODOS = [
  { id: "scope", label: "Freeze the extension-provided main...HEAD scope" },
  { id: "guidance", label: "Read applicable AGENTS.md and repository instructions" },
  { id: "diff", label: "Inspect and summarize the committed diff" },
] as const;

const REVIEW_FINISH_TODOS = [
  { id: "validate", label: "Deduplicate and validate candidate findings" },
  { id: "checks", label: "Run targeted tests and checks when relevant" },
  { id: "report", label: "Publish the structured review report" },
] as const;

const REVIEW_OPTIONAL_TODO_IDS = new Set(["checks"]);

function isReviewTodoStatus(value: unknown): value is ReviewTodoStatus {
  return typeof value === "string" && (REVIEW_TODO_STATUSES as readonly string[]).includes(value);
}

function isReviewTodoOutcome(value: unknown): value is ReviewTodoOutcome {
  return typeof value === "string" && (REVIEW_TODO_OUTCOMES as readonly string[]).includes(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Code-point safe truncation shared by prompt builders: Array.from splits by
// code point so a cut never halves a surrogate pair.
export function truncateTextByCodePoints(text: string, maxChars: number): string {
  return Array.from(text).slice(0, maxChars).join("");
}

/**
 * Code-point safe truncation with an ellipsis. Backs up to a separator when
 * the head stays at least minHeadChars, so a dropped SHA or path stays whole
 * instead of leaving a halved token.
 */
export function truncateWithSeparatorBackup(text: string, maxChars: number, minHeadChars: number): string {
  if (Array.from(text).length <= maxChars) return text;
  const raw = truncateTextByCodePoints(text, maxChars - 1);
  const head = raw.replace(/[\s;]+[^\s;]*$/, "");
  return `${Array.from(head).length >= minHeadChars ? head : raw}…`;
}

function cloneItems(items: readonly ReviewTodoItem[]): ReviewTodoItem[] {
  return items.map((item) => ({ ...item }));
}

function cloneReviewTodoScope(scope: ReviewTodoScope): ReviewTodoScope {
  return {
    ...(scope.repoRoot ? { repoRoot: scope.repoRoot } : {}),
    ...(scope.branch ? { branch: scope.branch } : {}),
    ...(scope.mergeBase ? { mergeBase: scope.mergeBase } : {}),
    mainSha: scope.mainSha,
    headSha: scope.headSha,
    changedFiles: [...scope.changedFiles],
  };
}

function isReviewAgentName(value: unknown): value is ReviewAgentName {
  return typeof value === "string" && (REVIEW_AGENT_NAMES as readonly string[]).includes(value);
}

function assertReviewTodoModeAndAgent(mode: unknown, agent: unknown): asserts mode is ReviewTodoMode {
  if (mode !== "full" && mode !== "single") throw new Error("Review todo mode must be either 'full' or 'single'.");
  if (mode === "full" && agent !== undefined) throw new Error("Full review todo state cannot specify an agent.");
  if (mode === "single" && !isReviewAgentName(agent)) {
    throw new Error("Single review todo state requires a known review agent.");
  }
}

export function createReviewTodoState(mode: "full", agent?: undefined, now?: number): ReviewTodoState;
export function createReviewTodoState(mode: "single", agent: ReviewAgentName, now?: number): ReviewTodoState;
export function createReviewTodoState(
  mode: "full",
  agent: undefined,
  scope: ReviewTodoScope,
  now?: number,
): ReviewTodoState;
export function createReviewTodoState(
  mode: "single",
  agent: ReviewAgentName,
  scope: ReviewTodoScope,
  now?: number,
): ReviewTodoState;
export function createReviewTodoState(
  mode: ReviewTodoMode,
  agent: string | undefined = undefined,
  scopeOrNow: ReviewTodoScope | number = Date.now(),
  now = Date.now(),
): ReviewTodoState {
  assertReviewTodoModeAndAgent(mode, agent);
  const scope = typeof scopeOrNow === "number" ? undefined : scopeOrNow;
  const timestamp = typeof scopeOrNow === "number" ? scopeOrNow : now;
  const reviewerNames = mode === "single" ? [agent as ReviewAgentName] : REVIEW_AGENT_NAMES;
  const reviewTodos = [
    ...REVIEW_SETUP_TODOS,
    ...reviewerNames.map((name) => ({ id: name, label: `Run the ${name} review pass` })),
    ...REVIEW_FINISH_TODOS,
  ].map((todo) => ({ ...todo, status: "pending" as const }));

  return {
    version: 1,
    active: true,
    mode,
    generation: randomUUID(),
    ...(scope ? { scope: cloneReviewTodoScope(scope) } : {}),
    ...(agent ? { agent } : {}),
    items: reviewTodos,
    startedAt: timestamp,
    updatedAt: timestamp,
  };
}

function expectedReviewTodoIds(state: Pick<ReviewTodoState, "mode" | "agent">): readonly string[] | undefined {
  const reviewerNames = state.mode === "single"
    ? state.agent && (REVIEW_AGENT_NAMES as readonly string[]).includes(state.agent)
      ? [state.agent]
      : undefined
    : state.agent === undefined
      ? REVIEW_AGENT_NAMES
      : undefined;
  if (!reviewerNames) return undefined;
  return [
    ...REVIEW_SETUP_TODOS.map(({ id }) => id),
    ...reviewerNames,
    ...REVIEW_FINISH_TODOS.map(({ id }) => id),
  ];
}

function reviewTodoItemsAreCanonical(state: Pick<ReviewTodoState, "mode" | "agent" | "items">): boolean {
  const expectedIds = expectedReviewTodoIds(state);
  if (!expectedIds || state.items.length !== expectedIds.length) return false;
  const actualIds = state.items.map((item) => item.id);
  return new Set(actualIds).size === actualIds.length
    && expectedIds.every((id, index) => actualIds[index] === id);
}

function reviewTodoLabel(id: string): string {
  const fixedTodo = [...REVIEW_SETUP_TODOS, ...REVIEW_FINISH_TODOS].find((todo) => todo.id === id);
  return fixedTodo?.label ?? `Run the ${id} review pass`;
}

function canonicalReviewTodoItems(
  state: Pick<ReviewTodoState, "mode" | "agent" | "items">,
): ReviewTodoItem[] {
  const expectedIds = expectedReviewTodoIds(state);
  if (!expectedIds) return cloneItems(state.items);

  const itemsById = new Map<string, ReviewTodoItem>();
  for (const item of state.items) {
    if (!itemsById.has(item.id)) itemsById.set(item.id, item);
  }

  return expectedIds.map((id) => {
    const item = itemsById.get(id);
    return {
      id,
      label: reviewTodoLabel(id),
      status: item?.status ?? "pending",
      ...(item?.detail === undefined ? {} : { detail: item.detail }),
    };
  });
}

function reviewTodoStateIsIncomplete(state: Pick<ReviewTodoState, "mode" | "agent" | "items">): boolean {
  return !reviewTodoItemsAreCanonical(state) || state.items.some((item) =>
    item.status === "pending"
    || item.status === "in_progress"
    || item.status === "blocked"
    || (item.status === "skipped" && !REVIEW_OPTIONAL_TODO_IDS.has(item.id)),
  );
}

export function finalizeReviewTodoState(state: ReviewTodoState, now = Date.now(), outcome?: ReviewTodoOutcome): ReviewTodoState {
  const incomplete = outcome ?? (reviewTodoStateIsIncomplete(state) ? "incomplete" : "complete");

  return {
    ...state,
    active: false,
    updatedAt: now,
    completedAt: now,
    outcome: incomplete,
    items: canonicalReviewTodoItems(state),
  };
}

export function invalidateReviewTodoState(state: ReviewTodoState, now = Date.now()): ReviewTodoState {
  return finalizeReviewTodoState(state, now, "incomplete");
}

/**
 * Treat a cleanly finished review turn as completion of the extension-provided
 * setup work the model did not explicitly update. Only scope and diff are
 * implicit: the extension already froze the scope, so re-marking them is safe.
 * Guidance stays explicit: the model must show it read AGENTS.md, otherwise the
 * terminal state reports incomplete coverage. Reviewer, validate, checks, and
 * report rows are never auto-completed: a lens the model did not explicitly
 * finish stays pending so the terminal state reports incomplete coverage.
 * Preserve blocked and skipped rows as before.
 */
export function completeSuccessfulReviewTodoState(state: ReviewTodoState, now = Date.now()): ReviewTodoState {
  // shortcut: only scope/diff auto-complete; guidance needs explicit model action,
  // upgrade to full explicit setup when reviewers must prove every step.
  const IMPLICIT_SETUP_IDS = new Set(["scope", "diff"]);
  const hasUnresolvedImplicitRows = state.items.some((item) =>
    IMPLICIT_SETUP_IDS.has(item.id) && (item.status === "pending" || item.status === "in_progress"),
  );
  if (!hasUnresolvedImplicitRows) return state;

  return {
    ...state,
    items: state.items.map((item) =>
      IMPLICIT_SETUP_IDS.has(item.id) && (item.status === "pending" || item.status === "in_progress")
        ? { ...item, status: "completed" as const }
        : { ...item },
    ),
    updatedAt: now,
  };
}

export function applyReviewTodoAction(
  state: ReviewTodoState,
  params: ReviewTodoParams,
  now = Date.now(),
): { state: ReviewTodoState; message: string; error?: string } {
  if (params.action === "list") {
    return { state, message: formatReviewTodoState(state) };
  }

  if (!state.active) {
    return { state, message: "No code review is currently in progress.", error: "review is not active" };
  }

  if (!params.id) {
    return { state, message: "Error: id is required for this action.", error: "id is required" };
  }

  const index = state.items.findIndex((item) => item.id === params.id);
  if (index < 0) {
    return {
      state,
      message: `Error: review todo '${params.id}' was not found.`,
      error: `todo '${params.id}' was not found`,
    };
  }

  const item = state.items[index]!;
  if (item.status === "blocked") {
    return {
      state,
      message: `Error: blocked review todo '${params.id}' cannot be changed.`,
      error: `review todo '${params.id}' is blocked`,
    };
  }

  if (params.action === "block" && !params.detail?.trim()) {
    return {
      state,
      message: `Error: a diagnostic detail is required when blocking review todo '${params.id}'.`,
      error: "detail is required when blocking a review todo",
    };
  }

  let status: ReviewTodoStatus;
  switch (params.action) {
    case "start":
      status = "in_progress";
      break;
    case "complete":
      status = "completed";
      break;
    case "block":
      status = "blocked";
      break;
    case "skip":
      status = "skipped";
      break;
  }
  const items = cloneItems(state.items);
  items[index] = {
    ...item,
    status,
    ...(params.detail === undefined ? {} : { detail: params.detail }),
  };
  const nextState: ReviewTodoState = {
    ...state,
    items,
    updatedAt: now,
  };

  const actionLabel = {
    start: "Started",
    complete: "Completed",
    block: "Blocked",
    skip: "Skipped",
  }[params.action];

  return {
    state: nextState,
    message: `${actionLabel} review todo '${params.id}'.\n${formatReviewTodoState(nextState)}`,
  };
}

export function recordReviewTodoFailure(
  state: ReviewTodoState,
  id: string,
  detail: string,
  now = Date.now(),
): { state: ReviewTodoState; changed: boolean } {
  const index = state.items.findIndex((item) => item.id === id);
  if (index < 0 || !detail.trim()) return { state, changed: false };

  const item = state.items[index]!;
  if (item.status === "blocked") return { state, changed: false };

  const items = cloneItems(state.items);
  items[index] = {
    ...items[index]!,
    status: "blocked",
    detail: truncateReviewTodoDetail(detail),
  };
  return {
    state: {
      ...state,
      items,
      updatedAt: now,
      ...(state.active ? {} : { outcome: "incomplete" as const }),
    },
    changed: true,
  };
}

function truncateReviewTodoDetail(detail: string): string {
  if (Array.from(detail).length <= MAX_TUI_DETAIL_CHARS) return detail;
  return `${truncateTextByCodePoints(detail, MAX_TUI_DETAIL_CHARS - 1).trimEnd()}…`;
}

export function formatReviewTodoState(state: ReviewTodoState): string {
  const completed = state.items.filter((item) => item.status === "completed" || item.status === "skipped").length;
  const blocked = state.items.filter((item) => item.status === "blocked").length;
  const heading = state.active
    ? `Code review progress: ${completed}/${state.items.length} complete`
    : state.outcome === "complete"
      ? `Code review complete: ${completed}/${state.items.length}`
      : `Code review ended with incomplete coverage: ${completed}/${state.items.length}`;
  const suffix = blocked > 0 ? ` (${blocked} blocked)` : "";

  return [
    `${heading}${suffix}`,
    ...state.items.map((item) => {
      const icon = reviewTodoIcon(item.status);
      const detail = item.detail ? ` — ${item.detail}` : "";
      return `${icon} ${item.id}: ${item.label}${detail}`;
    }),
  ].join("\n");
}

export function renderReviewTodo(ctx: ExtensionContext, state: ReviewTodoState | undefined): void {
  if (ctx.mode !== "tui") return;

  // The status is useful while active, and an incomplete terminal state
  // carries a warning. Once the report is complete, remove the transient
  // TUI status instead of leaving a finished review marker in the footer.
  if (!state || (!state.active && state.outcome === "complete")) {
    ctx.ui.setStatus(REVIEW_TODO_STATUS_KEY, undefined);
    return;
  }

  const completed = state.items.filter((item) => item.status === "completed" || item.status === "skipped").length;
  const blocked = state.items.filter((item) => item.status === "blocked").length;
  const progress = `${completed}/${state.items.length}`;
  const statusLabel = state.active
    ? `review ${progress}`
    : state.outcome === "complete"
      ? `review ✓ ${progress}`
      : `review ! ${progress}`;
  const statusLine = state.outcome === "incomplete" || blocked > 0
    ? ctx.ui.theme.fg("warning", statusLabel)
    : state.active
      ? ctx.ui.theme.fg("accent", statusLabel)
      : ctx.ui.theme.fg("success", statusLabel);

  ctx.ui.setStatus(REVIEW_TODO_STATUS_KEY, statusLine);
}

export function reviewTodoStateNeedsPersistence(state: ReviewTodoState): boolean {
  return REVIEW_TODO_STATES_NEEDING_PERSISTENCE.has(state);
}

export type ReviewTodoRestoreResult =
  | { kind: "missing" }
  | { kind: "restored"; state: ReviewTodoState }
  | { kind: "corrupt"; diagnostic: string; state?: ReviewTodoState };

export function restoreReviewTodoStateResult(ctx: ExtensionContext): ReviewTodoRestoreResult {
  const entries = ctx.sessionManager.getBranch();
  let latestMatchingIndex = -1;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as unknown as { type?: string; customType?: string; data?: unknown };
    if (entry.type === "custom" && entry.customType === REVIEW_TODO_ENTRY) {
      latestMatchingIndex = index;
      break;
    }
  }

  if (latestMatchingIndex < 0) return { kind: "missing" };

  const latestEntry = entries[latestMatchingIndex] as unknown as { data?: unknown };
  const latestState = parseReviewTodoState(latestEntry.data);
  if (latestState && reviewTodoItemsAreCanonical(latestState)) {
    // A terminal success is only trustworthy when every required row is
    // complete. Preserve intentionally incomplete terminal states, including
    // legacy states without an outcome, but repair a contradictory success
    // claim before the extension renders or persists it.
    if (!latestState.active && latestState.outcome === "complete" && reviewTodoStateIsIncomplete(latestState)) {
      const repaired = { ...latestState, outcome: "incomplete" as const };
      REVIEW_TODO_STATES_NEEDING_PERSISTENCE.add(repaired);
      return { kind: "restored", state: repaired };
    }

    return { kind: "restored", state: latestState };
  }
  if (latestState) {
    const invalidated = invalidateReviewTodoState(latestState);
    REVIEW_TODO_STATES_NEEDING_PERSISTENCE.add(invalidated);
    return {
      kind: "corrupt",
      state: invalidated,
      diagnostic: "The newest code-review checklist has an invalid row layout and was marked incomplete.",
    };
  }

  // A malformed newest checklist entry invalidates the review history at this
  // branch point. Never revive an older active review with a stale pinned
  // scope; use an older state only to record a terminal invalidation.
  for (let index = latestMatchingIndex - 1; index >= 0; index -= 1) {
    const entry = entries[index] as unknown as { type?: string; customType?: string; data?: unknown };
    if (entry.type !== "custom" || entry.customType !== REVIEW_TODO_ENTRY) continue;

    const fallback = parseReviewTodoState(entry.data);
    if (!fallback) continue;
    const invalidated = fallback.active ? invalidateReviewTodoState(fallback) : fallback;
    if (invalidated !== fallback) REVIEW_TODO_STATES_NEEDING_PERSISTENCE.add(invalidated);
    return {
      kind: "corrupt",
      state: invalidated,
      diagnostic: "The newest code-review checklist entry is malformed; the older checklist was not revived.",
    };
  }

  return {
    kind: "corrupt",
    diagnostic: "The newest code-review checklist entry is malformed and no valid predecessor was available.",
  };
}

export function restoreReviewTodoState(ctx: ExtensionContext): ReviewTodoState | undefined {
  const result = restoreReviewTodoStateResult(ctx);
  return "state" in result ? result.state : undefined;
}

function parseReviewTodoScope(value: unknown): ReviewTodoScope | undefined {
  if (!isRecord(value) || typeof value.mainSha !== "string" || value.mainSha.length === 0) return undefined;
  if (
    typeof value.headSha !== "string"
    || value.headSha.length === 0
    || !Array.isArray(value.changedFiles)
    || value.changedFiles.length === 0
  ) {
    return undefined;
  }
  if (value.changedFiles.some((file) => typeof file !== "string" || file.trim().length === 0)) return undefined;
  const hasRepoRoot = Object.prototype.hasOwnProperty.call(value, "repoRoot");
  if (hasRepoRoot && (typeof value.repoRoot !== "string" || value.repoRoot.trim().length === 0)) return undefined;
  const hasBranch = Object.prototype.hasOwnProperty.call(value, "branch");
  if (hasBranch && (typeof value.branch !== "string" || value.branch.trim().length === 0)) return undefined;
  const hasMergeBase = Object.prototype.hasOwnProperty.call(value, "mergeBase");
  if (hasMergeBase && (typeof value.mergeBase !== "string" || value.mergeBase.trim().length === 0)) return undefined;

  return {
    ...(typeof value.repoRoot === "string" ? { repoRoot: value.repoRoot } : {}),
    ...(typeof value.branch === "string" ? { branch: value.branch } : {}),
    ...(typeof value.mergeBase === "string" ? { mergeBase: value.mergeBase } : {}),
    mainSha: value.mainSha,
    headSha: value.headSha,
    changedFiles: [...value.changedFiles] as string[],
  };
}

function parseReviewTodoState(value: unknown): ReviewTodoState | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.active !== "boolean") return undefined;
  if (value.mode !== "full" && value.mode !== "single") return undefined;
  const hasAgent = Object.prototype.hasOwnProperty.call(value, "agent");
  if (value.mode === "full" ? hasAgent : !hasAgent || !isReviewAgentName(value.agent)) return undefined;
  if (!Array.isArray(value.items) || typeof value.startedAt !== "number" || typeof value.updatedAt !== "number") {
    return undefined;
  }

  const scope = parseReviewTodoScope(value.scope);
  if (value.scope !== undefined && !scope) return undefined;
  let generation: string | undefined;
  if ("generation" in value && value.generation !== undefined) {
    if (typeof value.generation !== "string" || value.generation.trim().length === 0) return undefined;
    generation = value.generation.trim();
  }
  const hasOutcome = Object.prototype.hasOwnProperty.call(value, "outcome");
  if (hasOutcome && !isReviewTodoOutcome(value.outcome)) return undefined;
  const hasCompletedAt = Object.prototype.hasOwnProperty.call(value, "completedAt");
  if (
    hasCompletedAt
    && (typeof value.completedAt !== "number" || !Number.isFinite(value.completedAt))
  ) return undefined;
  const hasFindingsCount = Object.prototype.hasOwnProperty.call(value, "findingsCount");
  if (
    hasFindingsCount
    && (!Number.isSafeInteger(value.findingsCount) || (value.findingsCount as number) < 0)
  ) return undefined;
  const hasReviewIntent = Object.prototype.hasOwnProperty.call(value, "reviewIntent");
  let reviewIntent: ReviewIntent | undefined;
  if (hasReviewIntent) {
    const intent = value.reviewIntent;
    if (!isRecord(intent) || typeof intent.nits !== "boolean" || typeof intent.deep !== "boolean") return undefined;
    const hasPr = Object.prototype.hasOwnProperty.call(intent, "prNumber");
    if (hasPr && (!Number.isInteger(intent.prNumber) || (intent.prNumber as number) < 1)) return undefined;
    reviewIntent = {
      nits: intent.nits,
      deep: intent.deep,
      ...(typeof intent.prNumber === "number" ? { prNumber: intent.prNumber as number } : {}),
    };
  }

  const items: ReviewTodoItem[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.label !== "string" || !isReviewTodoStatus(item.status)) {
      return undefined;
    }
    const hasDetail = Object.prototype.hasOwnProperty.call(item, "detail");
    if (hasDetail && (typeof item.detail !== "string" || item.detail.length > MAX_TUI_DETAIL_CHARS)) return undefined;
    items.push({
      id: item.id,
      label: item.label,
      status: item.status,
      ...(hasDetail ? { detail: item.detail as string } : {}),
    });
  }

  return {
    version: 1,
    active: value.active,
    mode: value.mode,
    ...(generation ? { generation } : {}),
    ...(scope ? { scope } : {}),
    ...(hasAgent ? { agent: value.agent as string } : {}),
    items,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(hasCompletedAt ? { completedAt: value.completedAt as number } : {}),
    ...(hasOutcome ? { outcome: value.outcome as ReviewTodoOutcome } : {}),
    ...(hasFindingsCount ? { findingsCount: value.findingsCount as number } : {}),
    ...(reviewIntent ? { reviewIntent } : {}),
  };
}

export function reviewIntentMatches(a?: ReviewIntent, b?: ReviewIntent): boolean {
  return (a?.nits ?? false) === (b?.nits ?? false)
    && (a?.deep ?? false) === (b?.deep ?? false)
    && (a?.prNumber ?? undefined) === (b?.prNumber ?? undefined);
}

export function reviewFindingsCount(state: Pick<ReviewTodoState, "items">): number | undefined {
  const detail = state.items.find((item) => item.id === "report")?.detail;
  if (detail === undefined) return undefined;
  // Tolerant of a short prose suffix ("3 findings") because the model authors free-form detail; still rejects decimals/negatives.
  const match = detail.trim().match(/^(\d+)(?:\s+(?:findings?|issues?|todos?))?$/i);
  if (!match) return undefined;
  const count = Number(match[1]);
  return Number.isSafeInteger(count) ? count : undefined;
}

// Count/status suffix accepted after the Findings label. It is bounded to the
// shapes reports actually use, so a chat line such as "**Findings** - I
// disagree with the second one" cannot pose as the published report.
const PUBLISHED_FINDINGS_STATUS = String.raw`(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:issues?|comments?|findings?))?|issues?|comments?|findings?)?|none|no[ \t]+(?:issues?|findings?))`;
const PUBLISHED_FINDINGS_SUFFIX = String.raw`(?:[ \t]*[:\-(\u2013\u2014][ \t]*(?:${PUBLISHED_FINDINGS_STATUS})?[ \t]*\)?)?`;
// The numbered prefix matches the report template's `3. **Findings**` and
// `## 3. Findings` headings.
const PUBLISHED_FINDINGS_HEADER = new RegExp(
  String.raw`^(?:\d+\.[ \t]+)?(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?Findings${PUBLISHED_FINDINGS_SUFFIX}|\*\*Findings${PUBLISHED_FINDINGS_SUFFIX}\*\*${PUBLISHED_FINDINGS_SUFFIX})[ \t]*$`,
  "im",
);

/**
 * Match the published report's Findings header, including an optional
 * count/status suffix. Shared by report detection and count parsing so the
 * two cannot drift.
 */
export function findPublishedReviewFindingsHeader(text: string): RegExpExecArray | null {
  return PUBLISHED_FINDINGS_HEADER.exec(text);
}

/**
 * Findings count when `text` is the structured report mandated by the review
 * workflow. The report is normally published as the final assistant message,
 * where the model can no longer call review_todo, so this lets settlement
 * record the report row without trusting an arbitrary final message.
 */
export function publishedReviewFindingsCount(text: string): number | undefined {
  const { findings: section } = extractPublishedReviewSections(text);
  if (section === undefined) return undefined;
  const entries = section.match(PUBLISHED_FINDINGS_ENTRY_PATTERN);
  if (entries) return entries.length;
  // Tolerant no-issues match: model may reword mandated sentence.
  if (/no\s+(?:blocking\s+|non-blocking\s+)?issues?\s+found/i.test(section)) return 0;
  return undefined;
}

// Count/suffix tolerance mirrors the Findings header so a report that decorates
// the Optional heading the same way still reaches `--fix`.
const PUBLISHED_OPTIONAL_STATUS = String.raw`(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:suggestions?|comments?|notes?|items?))?|suggestions?|comments?|notes?|items?)?|none|no[ \t]+(?:suggestions?|comments?|notes?|items?))`;
const PUBLISHED_OPTIONAL_SUFFIX = String.raw`(?:[ \t]*[:\-(\u2013\u2014][ \t]*(?:${PUBLISHED_OPTIONAL_STATUS})?[ \t]*\)?)?`;
const PUBLISHED_OPTIONAL_HEADER = new RegExp(
  String.raw`^(?:\d+\.[ \t]+)?(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?Optional feedback${PUBLISHED_OPTIONAL_SUFFIX}|\*\*Optional feedback${PUBLISHED_OPTIONAL_SUFFIX}\*\*${PUBLISHED_OPTIONAL_SUFFIX})[ \t]*$`,
  "im",
);

/**
 * Entry-line patterns shared by counting and `--fix` extraction so the two
 * cannot drift: Findings entries plus the Optional suggestion entries.
 */
export const PUBLISHED_FINDINGS_ENTRY_PATTERN = /^\s*(?:\*\*)?(?:(?:\d+\.[ \t]+|[-*•][ \t]+))?(?:\*\*)?(?:issue|todo|suggestion)\b[ \t]*\((?:blocking|non-blocking)\)/gim;
export const PUBLISHED_OPTIONAL_ENTRY_PATTERN = /^\s*(?:\*\*)?(?:(?:\d+\.[ \t]+|[-*•][ \t]+))?(?:\*\*)?(?:suggestion|nitpick)\b[ \t]*\(non-blocking\)/gim;

/**
 * Raw section bodies of the published report (between the section header and
 * the next header). Shared by counting and `--fix` entry extraction so both
 * slice the report identically.
 */
export function extractPublishedReviewSections(text: string): { findings?: string; optional?: string } {
  const result: { findings?: string; optional?: string } = {};
  const findingsHeader = findPublishedReviewFindingsHeader(text);
  if (findingsHeader) {
    const rest = text.slice(findingsHeader.index + findingsHeader[0].length);
    const nextHeader = /^(?:#{1,6}[ \t]+|\*\*(?![^*\n]*\((?:blocking|non-blocking)\))[^*\n]+\*\*[ \t]*$)/m.exec(rest);
    result.findings = nextHeader ? rest.slice(0, nextHeader.index) : rest;
  }
  const optionalHeader = PUBLISHED_OPTIONAL_HEADER.exec(text);
  if (optionalHeader) {
    const rest = text.slice(optionalHeader.index + optionalHeader[0].length);
    // A fully-bolded entry line must not serve as the section terminator.
    const nextHeader = /^(?:#{1,6}[ \t]+|\*\*(?![^*\n]*\(non-blocking\))[^*\n]+\*\*[ \t]*$)/m.exec(rest);
    result.optional = nextHeader ? rest.slice(0, nextHeader.index) : rest;
  }
  return result;
}

/**
 * Split a section body into whole entry blocks at entry-line starts, so a
 * length-capped prompt keeps complete findings instead of a halved middle.
 */
export function splitReviewEntryBlocks(section: string, entryPattern: RegExp): string[] {
  const scan = new RegExp(entryPattern.source, entryPattern.flags.includes("g") ? entryPattern.flags : `${entryPattern.flags}g`);
  const starts: number[] = [];
  let match: RegExpExecArray | null;
  // Entry patterns always consume characters, so every exec advances.
  while ((match = scan.exec(section)) !== null) starts.push(match.index);
  return starts.map((start, index) => section.slice(start, starts[index + 1] ?? section.length));
}

/**
 * Optional-feedback status for `--fix`. Findings track issue/todo/suggestion
 * entries, so a zero-Findings report can still hold nitpick entries.
 * `note` entries are context only and never counted. A single header test
 * decides absent vs present so callers never re-derive with a loose prose
 * match that misfires on incidental mentions.
 */
export type PublishedReviewOptionalStatus =
  | { kind: "absent" }
  | { kind: "unparsable" }
  | { kind: "empty" }
  | { kind: "count"; count: number };

export function describePublishedReviewOptional(text: string): PublishedReviewOptionalStatus {
  const { optional: section } = extractPublishedReviewSections(text);
  if (section === undefined) return { kind: "absent" };
  const entries = section.match(PUBLISHED_OPTIONAL_ENTRY_PATTERN);
  if (entries) return { kind: "count", count: entries.length };
  // Explicit empty signal means present-but-empty. Otherwise a suggestion-like
  // line that failed to parse is unknown, not empty; truly empty prose stays empty.
  if (/\b(?:none|no\s+(?:actionable\s+)?(?:suggestions?|comments?|notes?|items?))\b/i.test(section)) return { kind: "empty" };
  if (/\b(?:suggestion|nitpick)\b/i.test(section)) return { kind: "unparsable" };
  return { kind: "empty" };
}

/**
 * Optional-feedback actionable count for `--fix`. Wrapper over
 * describePublishedReviewOptional: absent and present-but-unparsable both
 * map to undefined, empty maps to 0.
 */
export function publishedReviewOptionalCount(text: string): number | undefined {
  const status = describePublishedReviewOptional(text);
  if (status.kind === "count") return status.count;
  if (status.kind === "empty") return 0;
  return undefined;
}

function reviewTodoIcon(status: ReviewTodoStatus): string {
  return {
    pending: "○",
    in_progress: "▶",
    completed: "✓",
    blocked: "!",
    skipped: "–",
  }[status];
}
