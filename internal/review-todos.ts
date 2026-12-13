import { randomUUID } from "node:crypto";
import { StringEnum } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionContext,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import reviewerConfig from "./review-reviewer-config.json" with { type: "json" };
import { findPublishedReviewFindingsHeader, publishedReviewFindingsCount } from "./review-report-parse.js";
import { truncateTextByCodePoints } from "./review-text.js";

export const REVIEW_TODO_TOOL_NAME = "review_todo";
export const REVIEW_TODO_ENTRY = "pi-code-review/todos";
export const REVIEW_TODO_STATUS_KEY = "pi-code-review";

const REVIEW_TODO_STATUSES = ["pending", "in_progress", "completed", "blocked", "skipped"] as const;
const REVIEW_TODO_OUTCOMES = ["complete", "incomplete"] as const;

export type ReviewTodoStatus = (typeof REVIEW_TODO_STATUSES)[number];
export type ReviewTodoOutcome = (typeof REVIEW_TODO_OUTCOMES)[number];
/** `single` is the selected-lens mode: one or more lenses chosen with --only/--quick. */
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
  /** Files beyond the reviewed first page on truncated single-lens reviews; absent when fully covered. */
  readonly changedFilesTruncated?: number;
}

/** Intent flags captured so an unchanged-diff skip never reuses a review run under different flags. */
export interface ReviewIntent {
  nits: boolean;
  deep: boolean;
  reviewer?: boolean;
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
  /** Selected lenses for mode `single`; absent for a full review. */
  agents?: readonly ReviewAgentName[];
  items: ReviewTodoItem[];
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  outcome?: ReviewTodoOutcome;
  /** Findings reported by the last completed review, used by the unchanged-diff skip. */
  findingsCount?: number;
  /** Intent flags of the review run; missing (legacy) means a plain full review. */
  reviewIntent?: ReviewIntent;
  /** Lenses the extension auto-skipped for this diff; their skipped rows do not fail coverage. */
  autoSkippedLenses?: readonly AutoSkippableReviewAgentName[];
}

const MAX_TUI_DETAIL_CHARS = 500;

const REVIEW_TODO_ID = Type.String({ minLength: 1, maxLength: 64 });
const REVIEW_TODO_DETAIL = Type.String({ maxLength: 500 });

const REVIEW_TODO_ACTIONS = ["list", "start", "complete", "skip", "block"] as const;
export type ReviewTodoAction = (typeof REVIEW_TODO_ACTIONS)[number];

// Single object schema: Gemini/Copilot rejects root-level anyOf, so per-action
// id/detail requirements are enforced at runtime in applyReviewTodoAction.
// The block detail keeps no pattern constraint (whitespace is rejected at
// runtime) to stay within the Copilot-to-Gemini translator subset.
export const REVIEW_TODO_PARAMS = Type.Object({
  action: StringEnum(REVIEW_TODO_ACTIONS),
  id: Type.Optional(REVIEW_TODO_ID),
  detail: Type.Optional(REVIEW_TODO_DETAIL),
});

// TypeBox's Static does not recognize pi-schema's StringEnum brand, so it
// would widen action to unknown. Keep the literal union explicit so a typo in
// an action comparison stays a compile error.
export type ReviewTodoParams = Omit<Static<typeof REVIEW_TODO_PARAMS>, "action"> & { action: ReviewTodoAction };

// Strict internal shape: wire schema stays loose for Gemini/Copilot compat,
// but validated params narrow to this so invalid states are unrepresentable
// past the handler boundary.
type ValidReviewTodoParams =
  | { action: "list" }
  | { action: "start" | "complete" | "skip"; id: string; detail?: string }
  | { action: "block"; id: string; detail: string };

function isValidNonListReviewTodoParams(
  params: ReviewTodoParams,
): params is Exclude<ValidReviewTodoParams, { action: "list" }> {
  if (params.action === "list") return false;
  if (typeof params.id !== "string") return false;
  if (params.action === "block") return typeof params.detail === "string";
  return params.action === "start" || params.action === "complete" || params.action === "skip";
}

type ReviewAgentNameTuple = readonly [
  "agents-compliance-reviewer",
  "code-reviewer",
  "code-simplifier",
  "comment-analyzer",
  "pr-test-analyzer",
  "silent-failure-hunter",
  "type-design-analyzer",
  "scale-lean-reviewer",
];

// SAFETY: reviewerKeys is package-owned config; its shape is pinned by the reviewer-consistency test.
export const REVIEW_AGENT_NAMES = reviewerConfig.reviewerKeys as unknown as ReviewAgentNameTuple;

export type ReviewAgentName = (typeof REVIEW_AGENT_NAMES)[number];

const ALWAYS_ON_REVIEW_AGENT_NAMES = new Set<ReviewAgentName>([
  "agents-compliance-reviewer",
  "code-reviewer",
]);

export type AutoSkippableReviewAgentName = Exclude<
  ReviewAgentName,
  "agents-compliance-reviewer" | "code-reviewer"
>;

function isAutoSkippableReviewAgentName(value: unknown): value is AutoSkippableReviewAgentName {
  return isReviewAgentName(value) && !ALWAYS_ON_REVIEW_AGENT_NAMES.has(value);
}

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
    ...(scope.changedFilesTruncated !== undefined ? { changedFilesTruncated: scope.changedFilesTruncated } : {}),
  };
}

export function isReviewAgentName(value: unknown): value is ReviewAgentName {
  return typeof value === "string" && (REVIEW_AGENT_NAMES as readonly string[]).includes(value);
}

function normalizeReviewAgents(agents: unknown): ReviewAgentName[] | undefined {
  if (!Array.isArray(agents) || agents.length === 0) return undefined;
  if (agents.some((agent) => !isReviewAgentName(agent))) return undefined;
  if (new Set(agents).size !== agents.length) return undefined;
  return [...agents] as ReviewAgentName[];
}

function assertReviewTodoModeAndAgents(mode: unknown, agents: unknown): asserts mode is ReviewTodoMode {
  if (mode !== "full" && mode !== "single") throw new Error("Review todo mode must be either 'full' or 'single'.");
  if (mode === "full" && agents !== undefined) throw new Error("Full review todo state cannot specify agents.");
  if (mode === "single" && normalizeReviewAgents(agents) === undefined) {
    throw new Error("Selected-lens review todo state requires at least one known review agent.");
  }
}

export function createReviewTodoState(mode: "full", agents?: undefined, now?: number): ReviewTodoState;
export function createReviewTodoState(mode: "single", agents: readonly ReviewAgentName[], now?: number): ReviewTodoState;
export function createReviewTodoState(
  mode: "full",
  agents: undefined,
  scope: ReviewTodoScope,
  now?: number,
): ReviewTodoState;
export function createReviewTodoState(
  mode: "single",
  agents: readonly ReviewAgentName[],
  scope: ReviewTodoScope,
  now?: number,
): ReviewTodoState;
export function createReviewTodoState(
  mode: ReviewTodoMode,
  agents?: readonly string[],
  scopeOrNow: ReviewTodoScope | number = Date.now(),
  now = Date.now(),
): ReviewTodoState {
  assertReviewTodoModeAndAgents(mode, agents);
  const scope = typeof scopeOrNow === "number" ? undefined : scopeOrNow;
  const timestamp = typeof scopeOrNow === "number" ? scopeOrNow : now;
  const selectedAgents = mode === "single" ? normalizeReviewAgents(agents) : undefined;
  const reviewerNames = selectedAgents ?? REVIEW_AGENT_NAMES;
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
    ...(selectedAgents ? { agents: selectedAgents } : {}),
    items: reviewTodos,
    startedAt: timestamp,
    updatedAt: timestamp,
  };
}

export interface AutoSkippedReviewLens {
  readonly agent: ReviewAgentName;
  readonly reason: string;
}

/**
 * Pre-mark lenses the extension proved inapplicable for this diff. The rows
 * stay in the checklist (canonical layout) but are skipped with the reason so
 * the model never spawns them and coverage finalization accepts them.
 */
export function applyAutoSkippedReviewLenses(
  state: ReviewTodoState,
  skipped: readonly AutoSkippedReviewLens[],
  now = state.updatedAt,
): ReviewTodoState {
  if (state.mode !== "full" || skipped.length === 0) return state;
  const reasons = new Map<AutoSkippableReviewAgentName, string>();
  for (const { agent, reason } of skipped) {
    if (isAutoSkippableReviewAgentName(agent)) reasons.set(agent, reason);
  }
  if (reasons.size === 0) return state;
  const applied: AutoSkippableReviewAgentName[] = [];
  const items = state.items.map((item) => {
    if (!isAutoSkippableReviewAgentName(item.id) || item.status !== "pending") return { ...item };
    const reason = reasons.get(item.id);
    if (reason === undefined) return { ...item };
    applied.push(item.id);
    return { ...item, status: "skipped" as const, detail: `skipped: ${reason}` };
  });
  if (applied.length === 0) return state;
  const combined = new Set<AutoSkippableReviewAgentName>([...(state.autoSkippedLenses ?? []), ...applied]);
  const autoSkippedLenses = REVIEW_AGENT_NAMES.filter(
    (name): name is AutoSkippableReviewAgentName => isAutoSkippableReviewAgentName(name) && combined.has(name),
  );
  return {
    ...state,
    autoSkippedLenses,
    items,
    updatedAt: now,
  };
}

/** Lens names that should still fan out for the active checklist. */
export function applicableReviewAgentNames(state: ReviewTodoState | undefined): readonly ReviewAgentName[] {
  if (!state) return REVIEW_AGENT_NAMES;
  if (state.mode === "single") return normalizeReviewAgents(state.agents) ?? [];
  const autoSkipped = new Set<ReviewAgentName>(state.autoSkippedLenses ?? []);
  return REVIEW_AGENT_NAMES.filter((name) => !autoSkipped.has(name));
}

function expectedReviewTodoIds(state: Pick<ReviewTodoState, "mode" | "agents">): readonly string[] | undefined {
  const reviewerNames = state.mode === "single"
    ? normalizeReviewAgents(state.agents)
    : state.agents === undefined
      ? REVIEW_AGENT_NAMES
      : undefined;
  if (!reviewerNames) return undefined;
  return [
    ...REVIEW_SETUP_TODOS.map(({ id }) => id),
    ...reviewerNames,
    ...REVIEW_FINISH_TODOS.map(({ id }) => id),
  ];
}

function reviewTodoItemsAreCanonical(state: Pick<ReviewTodoState, "mode" | "agents" | "items">): boolean {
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
  state: Pick<ReviewTodoState, "mode" | "agents" | "items">,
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

function reviewTodoStateIsIncomplete(
  state: Pick<ReviewTodoState, "mode" | "agents" | "items" | "autoSkippedLenses">,
): boolean {
  const autoSkipped = new Set<string>(state.autoSkippedLenses ?? []);
  return !reviewTodoItemsAreCanonical(state) || state.items.some((item) =>
    item.status === "pending"
    || item.status === "in_progress"
    || item.status === "blocked"
    || (item.status === "skipped" && !REVIEW_OPTIONAL_TODO_IDS.has(item.id) && !autoSkipped.has(item.id)),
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
 * setup work the model did not explicitly update. Only scope is implicit:
 * the extension already froze the scope, so re-marking it is safe. Diff and
 * guidance stay explicit: the model must show it inspected the committed
 * diff and read AGENTS.md, otherwise the terminal state reports incomplete
 * coverage. Reviewer, validate, checks, and report rows are never
 * auto-completed: a lens the model did not explicitly finish stays pending so
 * the terminal state reports incomplete coverage.
 * Preserve blocked and skipped rows as before.
 */
export function completeSuccessfulReviewTodoState(state: ReviewTodoState, now = Date.now()): ReviewTodoState {
  // shortcut: scope alone auto-completes, upgrade to full explicit setup when reviewers must prove every step.
  const IMPLICIT_SETUP_IDS = new Set(["scope"]);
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

  if (!isValidNonListReviewTodoParams(params)) {
    return {
      state,
      message: `Error: unknown action '${String((params as { action?: unknown }).action)}'.`,
      error: "unknown action",
    };
  }
  // Narrowed past the handler boundary: id/detail requirements checked above.
  return applyValidReviewTodoAction(state, params, index, now);
}

function applyValidReviewTodoAction(
  state: ReviewTodoState,
  params: Exclude<ValidReviewTodoParams, { action: "list" }>,
  index: number,
  now: number,
): { state: ReviewTodoState; message: string; error?: string } {
  const item = state.items[index]!;
  if (state.autoSkippedLenses?.includes(item.id as AutoSkippableReviewAgentName)) {
    return {
      state,
      message: `Cannot ${params.action} auto-skipped review lens ${item.id}. Leave it skipped.`,
      error: `cannot ${params.action} auto-skipped item`,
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

export function formatReviewTodoProgress(state: ReviewTodoState): string {
  const completed = state.items.filter((item) => item.status === "completed" || item.status === "skipped").length;
  const blocked = state.items.filter((item) => item.status === "blocked").length;
  const suffix = blocked > 0 ? ` (${blocked} blocked)` : "";
  return `${completed}/${state.items.length} complete${suffix}`;
}

function getReviewTodoResultText(result: AgentToolResult<unknown>): string {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function extractReviewTodoStateFromDetails(details: unknown): ReviewTodoState | undefined {
  if (!details || typeof details !== "object") return undefined;
  const candidate = "items" in details ? details : "state" in details ? (details as { state?: unknown }).state : undefined;
  if (!candidate || typeof candidate !== "object" || !Array.isArray((candidate as ReviewTodoState).items)) {
    return undefined;
  }
  return candidate as ReviewTodoState;
}

function extractReviewTodoErrorFromDetails(details: unknown): string | undefined {
  if (!details || typeof details !== "object" || !("error" in details)) return undefined;
  const error = (details as { error?: unknown }).error;
  return typeof error === "string" && error.trim().length > 0 ? error.trim() : undefined;
}

function getOrCreateTextComponent(lastComponent: Component | undefined): Text {
  return lastComponent instanceof Text ? lastComponent : new Text("", 0, 0);
}

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};

export interface ReviewTodoRenderArgs {
  action?: unknown;
  id?: string;
  detail?: string;
}

export interface ReviewTodoRenderContext {
  args?: ReviewTodoRenderArgs;
  lastComponent?: Component;
  expanded?: boolean;
  isError?: boolean;
}

export function renderReviewTodoCall(
  args: ReviewTodoRenderArgs | undefined,
  theme: Theme,
  context: ReviewTodoRenderContext,
): Component {
  if (!context.expanded && !context.isError && args?.action !== "block") {
    return EMPTY_COMPONENT;
  }
  const text = getOrCreateTextComponent(context.lastComponent);
  const parts = [theme.fg("toolTitle", theme.bold(REVIEW_TODO_TOOL_NAME))];
  if (typeof args?.action === "string" && args.action.length > 0) {
    parts.push(theme.fg("muted", args.action));
  }
  if (typeof args?.id === "string" && args.id.length > 0) {
    parts.push(theme.fg("accent", args.id));
  }
  text.setText(parts.join(" "));
  return text;
}

export function renderReviewTodoResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ReviewTodoRenderContext,
): Component {
  const output = getReviewTodoResultText(result);
  const errorDetail = extractReviewTodoErrorFromDetails(result.details);
  if (context.isError || errorDetail) {
    const text = getOrCreateTextComponent(context.lastComponent);
    const errorText = output || errorDetail || "Review todo failed.";
    text.setText(errorText.split("\n").map((line) => theme.fg("error", line)).join("\n"));
    return text;
  }

  if (options.expanded) {
    const text = getOrCreateTextComponent(context.lastComponent);
    text.setText(output ? output.split("\n").map((line) => theme.fg("toolOutput", line)).join("\n") : "");
    return text;
  }

  if (context.args?.action === "block") {
    const text = getOrCreateTextComponent(context.lastComponent);
    const state = extractReviewTodoStateFromDetails(result.details);
    const summary = state ? formatReviewTodoProgress(state) : (output.split("\n")[0] ?? "");
    const itemId = context.args?.id;
    const rawDetail = typeof context.args?.detail === "string" && context.args.detail.trim().length > 0
      ? context.args.detail.trim()
      : state?.items.find((item) => item.id === itemId)?.detail;
    const itemDetail = rawDetail ? truncateReviewTodoDetail(rawDetail.replace(/\s+/g, " ")) : undefined;
    const line = itemDetail ? `${summary} — ${itemDetail}` : summary;
    text.setText(theme.fg("warning", line));
    return text;
  }

  return EMPTY_COMPONENT;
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
  const statusLabel = state.active ? `review ${progress}` : `review ! ${progress}`;
  const statusLine = state.active && blocked === 0
    ? ctx.ui.theme.fg("accent", statusLabel)
    : ctx.ui.theme.fg("warning", statusLabel);

  ctx.ui.setStatus(REVIEW_TODO_STATUS_KEY, statusLine);
}

export type ReviewTodoRestoreResult =
  | { kind: "missing" }
  | { kind: "restored"; state: ReviewTodoState }
  | { kind: "corrupt"; diagnostic: string; state?: ReviewTodoState };

export function restoreReviewTodoStateResult(ctx: ExtensionContext): ReviewTodoRestoreResult {
  const entries = ctx.sessionManager.getBranch();
  let latestMatchingIndex = -1;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    // SAFETY: session entries are untyped at the boundary; narrowed by the type/customType checks below.
    const entry = entries[index] as unknown as { type?: string; customType?: string; data?: unknown };
    if (entry.type === "custom" && entry.customType === REVIEW_TODO_ENTRY) {
      latestMatchingIndex = index;
      break;
    }
  }

  if (latestMatchingIndex < 0) return { kind: "missing" };

  // SAFETY: untyped session entry; data is validated by parseReviewTodoState before use.
  const latestEntry = entries[latestMatchingIndex] as unknown as { data?: unknown };
  const latestState = parseReviewTodoState(latestEntry.data);
  if (latestState && reviewTodoItemsAreCanonical(latestState)) {
    // A terminal success is only trustworthy when every required row is
    // complete. A contradictory success claim is corruption, not a restore.
    if (!latestState.active && latestState.outcome === "complete" && reviewTodoStateIsIncomplete(latestState)) {
      return {
        kind: "corrupt",
        state: { ...latestState, outcome: "incomplete" as const },
        diagnostic: "The restored code-review checklist claimed complete coverage with unfinished rows and was marked incomplete.",
      };
    }

    return { kind: "restored", state: latestState };
  }
  if (latestState) {
    return {
      kind: "corrupt",
      state: invalidateReviewTodoState(latestState),
      diagnostic: "The newest code-review checklist has an invalid row layout and was marked incomplete.",
    };
  }

  // A malformed newest checklist entry invalidates the review history at this
  // branch point. Never revive an older active review with a stale pinned
  // scope; use an older state only to record a terminal invalidation.
  for (let index = latestMatchingIndex - 1; index >= 0; index -= 1) {
    // SAFETY: session entries are untyped at the boundary; narrowed by the type/customType checks below.
    const entry = entries[index] as unknown as { type?: string; customType?: string; data?: unknown };
    if (entry.type !== "custom" || entry.customType !== REVIEW_TODO_ENTRY) continue;

    const fallback = parseReviewTodoState(entry.data);
    if (!fallback) continue;
    const invalidated = fallback.active ? invalidateReviewTodoState(fallback) : fallback;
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
  const hasTruncated = Object.prototype.hasOwnProperty.call(value, "changedFilesTruncated");
  if (hasTruncated && (!Number.isSafeInteger(value.changedFilesTruncated) || (value.changedFilesTruncated as number) < 0)) return undefined;

  return {
    ...(typeof value.repoRoot === "string" ? { repoRoot: value.repoRoot } : {}),
    ...(typeof value.branch === "string" ? { branch: value.branch } : {}),
    ...(typeof value.mergeBase === "string" ? { mergeBase: value.mergeBase } : {}),
    mainSha: value.mainSha,
    headSha: value.headSha,
    changedFiles: [...value.changedFiles] as string[],
    ...(hasTruncated ? { changedFilesTruncated: value.changedFilesTruncated as number } : {}),
  };
}

function parseReviewTodoState(value: unknown): ReviewTodoState | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.active !== "boolean") return undefined;
  if (value.mode !== "full" && value.mode !== "single") return undefined;
  const hasAgents = Object.prototype.hasOwnProperty.call(value, "agents");
  const hasLegacyAgent = Object.prototype.hasOwnProperty.call(value, "agent");
  let agents: ReviewAgentName[] | undefined;
  if (value.mode === "full") {
    if (hasAgents || hasLegacyAgent) return undefined;
  } else if (hasAgents && !hasLegacyAgent) {
    agents = normalizeReviewAgents(value.agents);
    if (agents === undefined) return undefined;
  } else if (hasLegacyAgent && !hasAgents && isReviewAgentName(value.agent)) {
    // Sessions persisted before multi-lens --only stored a single agent string.
    agents = [value.agent];
  } else {
    return undefined;
  }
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
  if (hasReviewIntent) {    const intent = value.reviewIntent;
    if (!isRecord(intent) || typeof intent.nits !== "boolean" || typeof intent.deep !== "boolean") return undefined;
    const hasPr = Object.prototype.hasOwnProperty.call(intent, "prNumber");
    if (hasPr && (!Number.isInteger(intent.prNumber) || (intent.prNumber as number) < 1)) return undefined;
    const hasReviewer = Object.prototype.hasOwnProperty.call(intent, "reviewer");
    if (hasReviewer && typeof intent.reviewer !== "boolean") return undefined;
    reviewIntent = {
      nits: intent.nits,
      deep: intent.deep,
      ...(typeof intent.prNumber === "number" ? { prNumber: intent.prNumber as number } : {}),
      ...(intent.reviewer === true ? { reviewer: true } : {}),
    };
  }

  const hasAutoSkippedLenses = Object.prototype.hasOwnProperty.call(value, "autoSkippedLenses");
  let autoSkippedLenses: AutoSkippableReviewAgentName[] | undefined;
  if (hasAutoSkippedLenses) {
    if (value.mode !== "full" || !Array.isArray(value.autoSkippedLenses)) return undefined;
    if (value.autoSkippedLenses.some((agent) => !isAutoSkippableReviewAgentName(agent))) return undefined;
    if (new Set(value.autoSkippedLenses).size !== value.autoSkippedLenses.length) return undefined;
    autoSkippedLenses = [...value.autoSkippedLenses] as AutoSkippableReviewAgentName[];
  }

  const items: ReviewTodoItem[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.label !== "string" || !isReviewTodoStatus(item.status)) {
      return undefined;
    }
    const hasDetail = Object.prototype.hasOwnProperty.call(item, "detail");
    if (hasDetail && (typeof item.detail !== "string" || Array.from(item.detail).length > MAX_TUI_DETAIL_CHARS)) return undefined;
    items.push({
      id: item.id,
      label: item.label,
      status: item.status,
      ...(hasDetail ? { detail: item.detail as string } : {}),
    });
  }

  if (autoSkippedLenses !== undefined) {
    const itemsById = new Map(items.map((item) => [item.id, item]));
    for (const agent of autoSkippedLenses) {
      const row = itemsById.get(agent);
      if (!row || row.status !== "skipped" || typeof row.detail !== "string" || !row.detail.startsWith("skipped: ")) {
        return undefined;
      }
    }
  }

  return {
    version: 1,
    active: value.active,
    mode: value.mode,
    ...(generation ? { generation } : {}),
    ...(scope ? { scope } : {}),
    ...(agents ? { agents } : {}),
    items,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(hasCompletedAt ? { completedAt: value.completedAt as number } : {}),
    ...(hasOutcome ? { outcome: value.outcome as ReviewTodoOutcome } : {}),
    ...(hasFindingsCount ? { findingsCount: value.findingsCount as number } : {}),
    ...(reviewIntent ? { reviewIntent } : {}),
    ...(autoSkippedLenses ? { autoSkippedLenses } : {}),
  };
}

export function reviewIntentMatches(a?: ReviewIntent, b?: ReviewIntent): boolean {
  return (a?.nits ?? false) === (b?.nits ?? false)
    && (a?.deep ?? false) === (b?.deep ?? false)
    && (a?.reviewer ?? false) === (b?.reviewer ?? false)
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

export function correctPublishedReportTodoCount(
  state: ReviewTodoState,
  reportText: string | undefined,
  now = Date.now(),
): { state: ReviewTodoState; corrected: boolean } {
  const report = state.items.find((item) => item.id === "report");
  if (!report || report.status === "blocked") return { state, corrected: false };
  // Single source of truth is the report text: a model-completed row may
  // carry a lying ("0") or unparsable ("3 findings (1 blocking)") detail,
  // which would otherwise persist into the stored findings count and the
  // next unchanged-diff skip message.
  const textCount = reportText === undefined ? undefined : publishedReviewFindingsCount(reportText);
  if (textCount === undefined) {
    // Fail-closed like fix mode: a Findings header with an unparsable count
    // leaves a claimed checklist count unconfirmed, so block rather than
    // persist a possibly-lying zero into the next skip message. Text with
    // no Findings header still keeps the row (nothing to confirm against).
    if (
      reportText !== undefined
      && findPublishedReviewFindingsHeader(reportText) !== null
      && report.status === "completed"
      && reviewFindingsCount(state) !== undefined
    ) {
      const blocked = applyReviewTodoAction(state, { action: "block", id: "report", detail: "Report Findings count could not be parsed; rerun /code-review." }, now);
      if (blocked.error) return { state, corrected: false };
      return { state: blocked.state, corrected: true };
    }
    return { state, corrected: false };
  }
  if (report.status === "completed" && reviewFindingsCount(state) === textCount) return { state, corrected: false };
  const completed = applyReviewTodoAction(state, { action: "complete", id: "report", detail: String(textCount) }, now);
  if (completed.error) return { state, corrected: false };
  return { state: completed.state, corrected: true };
}

export {
  extractPublishedReviewFindingsSection,
  findPublishedReviewFindingsHeader,
  PUBLISHED_FINDINGS_ENTRY_PATTERN,
  publishedReviewFindingsCount,
  splitReviewEntryBlocks,
} from "./review-report-parse.js";

function reviewTodoIcon(status: ReviewTodoStatus): string {
  return {
    pending: "○",
    in_progress: "▶",
    completed: "✓",
    blocked: "!",
    skipped: "–",
  }[status];
}
