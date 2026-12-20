import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  applyAutoSkippedReviewLenses,
  applyReviewTodoAction,
  correctPublishedReportTodoCount,
  createReviewTodoState,
  finalizeReviewTodoState,
  invalidateReviewTodoState,
  recordReviewTodoFailure,
  restoreReviewTodoState,
  restoreReviewTodoStateResult,
  reviewFindingsCount,
  reviewIntentMatches,
  REVIEW_AGENT_NAMES,
  REVIEW_TODO_ENTRY,
  REVIEW_TODO_PARAMS,
  renderReviewTodo,
  renderReviewTodoCall,
  renderReviewTodoResult,
  type ReviewTodoParams,
  type ReviewTodoScope,
} from "../internal/review-todos.ts";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };

const scope: ReviewTodoScope = {
  mainSha: "main-sha",
  headSha: "head-sha",
  changedFiles: ["extensions/code-review/index.ts"],
};

describe("review todo tool schema", () => {
  test("keeps reviewer keys in sync with the shared reviewer config", () => {
    expect<string[]>([...REVIEW_AGENT_NAMES]).toEqual(reviewerConfig.reviewerKeys);
  });

  test("requires fields based on the requested action", () => {
    // Single object schema for Gemini/Copilot compat: root has type object,
    // never anyOf. Per-action id/detail requirements are runtime-enforced.
    expect((REVIEW_TODO_PARAMS as { type?: unknown }).type).toBe("object");
    expect((REVIEW_TODO_PARAMS as { anyOf?: unknown }).anyOf).toBeUndefined();
    const actionSchema = (REVIEW_TODO_PARAMS.properties as { action?: { type?: unknown; enum?: unknown; anyOf?: unknown } }).action;
    expect(actionSchema?.type).toBe("string");
    expect(actionSchema?.enum).toEqual(["list", "start", "complete", "skip", "block"]);
    expect(actionSchema?.anyOf).toBeUndefined();
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "list" })).toBe(true);
    // Loose wire shape stays valid so Gemini/Copilot translators accept
    // incomplete calls; per-action requirements are runtime-enforced below.
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete" })).toBe(true);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "block", id: "scope" })).toBe(true);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete", id: "scope" })).toBe(true);
    expect(Value.Check(REVIEW_TODO_PARAMS, {
      action: "block",
      id: "scope",
      detail: "blocked because the reviewer failed",
    })).toBe(true);
    // ID length limits hold at wire; overlong detail is accepted and truncated
    // in applyReviewTodoAction instead of failing tool validation.
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete", id: "" })).toBe(false);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete", id: "x".repeat(65) })).toBe(false);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete", id: "scope", detail: "x".repeat(501) })).toBe(true);

    const state = createReviewTodoState("full", undefined, scope, 123);
    const truncated = applyReviewTodoAction(state, { action: "complete", id: "diff", detail: "x".repeat(550) });
    expect(truncated.error).toBeUndefined();
    const diffDetail = truncated.state.items.find((item) => item.id === "diff")?.detail;
    expect(diffDetail).toBe(`${"x".repeat(499)}…`);
    expect(restoreReviewTodoStateResult(contextWithState(truncated.state)).kind).toBe("restored");
    expect(applyReviewTodoAction(state, { action: "complete" } as ReviewTodoParams).error).toBe("id is required");
    expect(applyReviewTodoAction(state, { action: "block", id: "scope" } as ReviewTodoParams).error).toBe(
      "detail is required when blocking a review todo",
    );
    expect(
      applyReviewTodoAction(state, { action: "block", id: "scope", detail: "  " }).error,
    ).toBe("detail is required when blocking a review todo");
  });
});

function contextWithState(data: unknown): ExtensionContext {
  return contextWithEntries([data]);
}

function contextWithEntries(data: readonly unknown[]): ExtensionContext {
  return {
    sessionManager: {
      getBranch: () => data.map((entry) => ({ type: "custom", customType: REVIEW_TODO_ENTRY, data: entry })),
    },
  } as unknown as ExtensionContext;
}

describe("review todo persistence", () => {
  test("stores and restores the immutable review scope with the checklist", () => {
    const changedFiles = ["extensions/code-review/index.ts"];
    const state = createReviewTodoState("full", undefined, {
      ...scope,
      changedFiles,
    }, 123);
    changedFiles.push("internal/review-todos.ts");

    const restored = restoreReviewTodoState(contextWithState(state));

    expect(state.scope).toEqual(scope);
    expect(restored).toEqual(state);
    expect(restored?.scope).not.toBe(state.scope);
  });

  test("persists and restores optional baseRef/baseBranch while legacy scopes stay valid", () => {
    const state = createReviewTodoState("full", undefined, { ...scope, baseRef: "develop", baseBranch: "develop" }, 123);
    const restored = restoreReviewTodoState(contextWithState(state));
    expect(restored?.scope?.baseRef).toBe("develop");
    expect(restored?.scope?.baseBranch).toBe("develop");

    const legacy = createReviewTodoState("full", undefined, scope, 123);
    expect(restoreReviewTodoState(contextWithState(legacy))?.scope?.baseRef).toBeUndefined();
    expect(restoreReviewTodoState(contextWithState(legacy))?.scope?.baseBranch).toBeUndefined();
    expect(restoreReviewTodoState(contextWithState({ ...legacy, scope: { ...legacy.scope, baseRef: "  " } }))).toBeUndefined();
    expect(restoreReviewTodoState(contextWithState({ ...legacy, scope: { ...legacy.scope, baseBranch: "  " } }))).toBeUndefined();
  });

  test("stores and restores the reported findings count", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const counted = { ...state, findingsCount: 3 };

    expect(restoreReviewTodoState(contextWithState(counted))).toEqual(counted);
  });

  test("restores auto-skipped lenses and accepts their skipped rows as coverage", () => {
    const state = applyAutoSkippedReviewLenses(
      createReviewTodoState("full", undefined, scope, 123),
      [{ agent: "type-design-analyzer", reason: "docs-only diff" }],
      124,
    );

    const restored = restoreReviewTodoState(contextWithState(state));
    expect(restored).toEqual(state);

    const completed = {
      ...restored!,
      items: restored!.items.map((item) => item.id === "type-design-analyzer"
        ? item
        : { ...item, status: "completed" as const }),
    };
    expect(finalizeReviewTodoState(completed, 456).outcome).toBe("complete");
    // The same skipped row without the extension marker is still a coverage gap.
    expect(finalizeReviewTodoState({ ...completed, autoSkippedLenses: undefined }, 456).outcome).toBe("incomplete");
  });

  test("matches review intent including the reviewer flag", () => {
    expect(reviewIntentMatches({ nits: false, deep: false, reviewer: true }, { nits: false, deep: false, reviewer: false })).toBe(false);
    expect(reviewIntentMatches({ nits: false, deep: false, reviewer: true }, { nits: false, deep: false })).toBe(false);
    expect(reviewIntentMatches({ nits: false, deep: false }, { nits: false, deep: false })).toBe(true);
    expect(reviewIntentMatches({ nits: false, deep: false, reviewer: false }, { nits: false, deep: false })).toBe(true);
    expect(reviewIntentMatches(undefined, undefined)).toBe(true);
  });

  test("restore round-trips the reviewer intent flag", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const withReviewer = { ...state, reviewIntent: { nits: false, deep: false, reviewer: true as const } };
    expect(restoreReviewTodoState(contextWithState(withReviewer))).toEqual(withReviewer);
  });

  test("rejects malformed reviewer intent", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    for (const reviewer of ["yes", 1, null, {}]) {
      const result = restoreReviewTodoStateResult(contextWithState({ ...state, reviewIntent: { nits: false, deep: false, reviewer } }));
      expect(result.kind).toBe("corrupt");
    }
    const withFalse = { ...state, reviewIntent: { nits: false, deep: false, reviewer: false as const } };
    expect(restoreReviewTodoState(contextWithState(withFalse))).toEqual({ ...withFalse, reviewIntent: { nits: false, deep: false } });
  });

  test("rejects malformed findings counts", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    for (const findingsCount of [-1, 1.5, "3", null]) {
      const result = restoreReviewTodoStateResult(contextWithState({ ...state, findingsCount }));
      expect(result.kind).toBe("corrupt");
    }
  });

  test("derives the findings count only from a decimal report detail", () => {
    const stateWith = (detail: string | undefined) => {
      const state = createReviewTodoState("full", undefined, scope, 123);
      return {
        ...state,
        items: state.items.map((item) => item.id === "report" && detail !== undefined ? { ...item, detail } : item),
      };
    };
    expect(reviewFindingsCount(stateWith(undefined))).toBeUndefined();
    expect(reviewFindingsCount(stateWith("2"))).toBe(2);
    expect(reviewFindingsCount(stateWith("  3  "))).toBe(3);
    expect(reviewFindingsCount(stateWith("0 findings"))).toBe(0);
    expect(reviewFindingsCount(stateWith("3 findings"))).toBe(3);
    for (const bad of ["", "abc", "3.5", "-1", "none", "3  findings  extra"]) {
      expect(reviewFindingsCount(stateWith(bad))).toBeUndefined();
    }
  });

  test("corrects a model-completed report count from the report text", () => {
    const reportWith = (detail: string | undefined) => {
      const state = createReviewTodoState("full", undefined, scope, 123);
      const completed = applyReviewTodoAction(state, { action: "complete", id: "report", ...(detail === undefined ? {} : { detail }) }, 124);
      if (completed.error) throw new Error(completed.message);
      return completed.state;
    };
    const text = "## Findings\n\n1. issue (blocking): a\n\n2. todo (non-blocking): b";
    // Lying detail is corrected to the text count.
    const lied = correctPublishedReportTodoCount(reportWith("0"), text, 125);
    expect(lied.corrected).toBe(true);
    expect(reviewFindingsCount(lied.state)).toBe(2);
    // Unparsable honest detail is corrected too.
    const prose = correctPublishedReportTodoCount(reportWith("2 findings (1 blocking)"), text, 125);
    expect(prose.corrected).toBe(true);
    expect(reviewFindingsCount(prose.state)).toBe(2);
    // Matching machine detail is left alone.
    const clean = correctPublishedReportTodoCount(reportWith("2"), text, 125);
    expect(clean.corrected).toBe(false);
    expect(clean.state.updatedAt).toBe(124);
    // Pending rows still complete from text (existing settlement behavior).
    const pending = correctPublishedReportTodoCount(createReviewTodoState("full", undefined, scope, 123), text, 125);
    expect(pending.corrected).toBe(true);
    expect(reviewFindingsCount(pending.state)).toBe(2);
    // Unparsable text never overwrites the row.
    const kept = correctPublishedReportTodoCount(reportWith("0"), "no structured report here", 125);
    expect(kept.corrected).toBe(false);
    expect(reviewFindingsCount(kept.state)).toBe(0);
  });

  test("blocks a claimed count when the Findings header is unparsable", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const completed = applyReviewTodoAction(state, { action: "complete", id: "report", detail: "0" }, 124);
    if (completed.error) throw new Error(completed.message);
    const blocked = correctPublishedReportTodoCount(completed.state, "## Findings\n\n3 findings (1 blocking)", 125);
    expect(blocked.corrected).toBe(true);
    expect(blocked.state.items.find((item) => item.id === "report")?.status).toBe("blocked");
  });

  test("reports malformed persisted scopes instead of treating them as missing", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    for (const changedFiles of [[], [""], ["  "]]) {
      const result = restoreReviewTodoStateResult(contextWithState({
        ...state,
        scope: { ...scope, changedFiles },
      }));
      expect(result.kind).toBe("corrupt");
      expect(restoreReviewTodoState(contextWithState({ ...state, scope: { ...scope, changedFiles } }))).toBeUndefined();
    }
  });

  test("rejects malformed persisted checklist diagnostics", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const validDetailState = {
      ...state,
      items: state.items.map((item) => item.id === "code-reviewer" ? { ...item, detail: "model unavailable" } : item),
    };
    const restored = restoreReviewTodoState(contextWithState(validDetailState));
    expect(restored?.items.find((item) => item.id === "code-reviewer")?.detail).toBe("model unavailable");

    for (const detail of [123, null, {}, [], false, undefined, "x".repeat(501)] as unknown[]) {
      const malformed = {
        ...state,
        items: state.items.map((item) => item.id === "code-reviewer" ? { ...item, detail } : item),
      };
      const result = restoreReviewTodoStateResult(contextWithState(malformed));
      expect(result.kind).toBe("corrupt");
    }
  });

  test("round-trips emoji-heavy details through truncate and restore", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    // 300 emoji are 300 code points but 600 UTF-16 units: truncate keeps the
    // detail, so restore must accept it too.
    const blocked = recordReviewTodoFailure(state, "code-reviewer", "\uD83D\uDE42".repeat(300), 124);
    expect(blocked.changed).toBe(true);
    const stored = blocked.state.items.find((item) => item.id === "code-reviewer")?.detail ?? "";
    expect(Array.from(stored).length).toBeLessThanOrEqual(500);
    expect(stored.length).toBeGreaterThan(500);
    expect(restoreReviewTodoState(contextWithState(blocked.state))).toEqual(blocked.state);
  });

  test("treats an explicitly invalid outcome as checklist corruption", () => {
    const legacyState = createReviewTodoState("full", undefined, scope, 123);
    expect(restoreReviewTodoState(contextWithState(legacyState))).toEqual(legacyState);

    const invalidState = { ...legacyState, outcome: "unknown" };
    const result = restoreReviewTodoStateResult(contextWithEntries([legacyState, invalidState]));

    expect(result).toMatchObject({
      kind: "corrupt",
      state: { active: false, outcome: "incomplete" },
    });
  });

  test("enforces the checklist mode-agents relationship", () => {
    // eslint-disable-next-line no-constant-condition -- type-level assertions only (the calls throw at runtime).
    if (false) {
      // @ts-expect-error selected-lens mode requires at least one agent
      createReviewTodoState("single", undefined, scope, 123);
      // @ts-expect-error full mode forbids agents
      createReviewTodoState("full", ["code-reviewer"], scope, 123);
    }

    const createUnchecked = createReviewTodoState as unknown as (...args: unknown[]) => unknown;
    expect(() => createUnchecked("single", undefined, scope, 123)).toThrow("requires at least one known review agent");
    expect(() => createUnchecked("single", [], scope, 123)).toThrow("requires at least one known review agent");
    expect(() => createUnchecked("full", ["code-reviewer"], scope, 123)).toThrow("cannot specify agents");
    expect(() => createUnchecked("single", ["unknown-agent"], scope, 123)).toThrow("requires at least one known review agent");
    expect(() => createUnchecked("single", ["code-reviewer", "code-reviewer"], scope, 123)).toThrow("requires at least one known review agent");

    const state = createReviewTodoState("full", undefined, scope, 123);
    const malformed = { ...state, agents: ["code-reviewer"] };
    expect(restoreReviewTodoStateResult(contextWithState(malformed)).kind).toBe("corrupt");
  });

  test("creates and restores checklists for multiple selected lenses", () => {
    const state = createReviewTodoState("single", ["code-reviewer", "silent-failure-hunter"], scope, 123);
    const reviewerRows = state.items.filter((item) =>
      REVIEW_AGENT_NAMES.includes(item.id as (typeof REVIEW_AGENT_NAMES)[number]));
    expect(reviewerRows.map(({ id }) => id)).toEqual(["code-reviewer", "silent-failure-hunter"]);
    expect(restoreReviewTodoState(contextWithState(state))).toEqual(state);

    const { agents: _agents, ...legacyBase } = state;
    const restoredLegacy = restoreReviewTodoState(contextWithState({
      ...legacyBase,
      agent: "silent-failure-hunter",
      items: state.items.filter((item) => item.id !== "code-reviewer"),
    }));
    expect(restoredLegacy?.agents).toEqual(["silent-failure-hunter"]);
  });

  test("keeps the scope across checklist updates", () => {
    const state = createReviewTodoState("single", ["code-reviewer"], scope, 123);
    const result = applyReviewTodoAction(state, { action: "complete", id: "scope" }, 456);

    expect(result.error).toBeUndefined();
    expect(result.state.scope).toEqual(scope);
  });

  test("requires a diagnostic detail when blocking a review pass", () => {
    const state = createReviewTodoState("single", ["code-reviewer"], scope, 123);
    const missingDetail = applyReviewTodoAction(state, { action: "block", id: "code-reviewer" } as unknown as Parameters<typeof applyReviewTodoAction>[1], 456);

    expect(missingDetail.error).toBe("detail is required when blocking a review todo");
    expect(missingDetail.state).toEqual(state);

    const blocked = applyReviewTodoAction(state, {
      action: "block",
      id: "code-reviewer",
      detail: "Foreground reviewer failed: model is unavailable",
    }, 456);
    expect(blocked.error).toBeUndefined();
    expect(blocked.state.items.find((item) => item.id === "code-reviewer")).toMatchObject({
      status: "blocked",
      detail: "Foreground reviewer failed: model is unavailable",
    });

    const blockedTransition = applyReviewTodoAction(blocked.state, {
      action: "complete",
      id: "code-reviewer",
    }, 789);
    expect(blockedTransition.error).toBe("review todo 'code-reviewer' is blocked");
    expect(blockedTransition.state).toBe(blocked.state);
  });

  test("requires every non-optional checklist row despite skipped optional checks", () => {
    const full = createReviewTodoState("full", undefined, scope, 123);
    const completed = {
      ...full,
      items: full.items.map((item) => ({ ...item, status: "completed" as const })),
    };

    for (const requiredId of ["scope", "guidance", "diff", "code-simplifier", "validate", "report"]) {
      const skippedRequired = {
        ...completed,
        items: completed.items.map((item) => item.id === requiredId
          ? { ...item, status: "skipped" as const }
          : item),
      };
      expect(finalizeReviewTodoState(skippedRequired).outcome).toBe("incomplete");
    }

    const skippedOptionalCheck = {
      ...completed,
      items: completed.items.map((item) => item.id === "checks"
        ? { ...item, status: "skipped" as const }
        : item),
    };
    expect(finalizeReviewTodoState(skippedOptionalCheck).outcome).toBe("complete");
  });

  test("does not promote a terminal checklist with unverified report publication", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const incomplete = {
      ...state,
      active: false,
      completedAt: 456,
      updatedAt: 456,
      outcome: "incomplete" as const,
      items: state.items.map((item) => item.id === "report"
        ? item
        : { ...item, status: "completed" as const }),
    };

    const result = restoreReviewTodoStateResult(contextWithState(incomplete));

    expect(result).toMatchObject({
      kind: "restored",
      state: { active: false, outcome: "incomplete" },
    });
    expect(result.kind === "restored" && result.state.items.find((item) => item.id === "report")?.status).toBe("pending");
  });

  test("requires explicit completion for all setup and review rows on finalize", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const partiallyBlocked = {
      ...state,
      items: state.items.map((item) => item.id === "code-reviewer"
        ? { ...item, status: "blocked" as const, detail: "reviewer unavailable" }
        : item.id === "checks"
          ? { ...item, status: "skipped" as const }
          : item),
    };

    const finalized = finalizeReviewTodoState(partiallyBlocked, 456);

    expect(finalized.updatedAt).toBe(456);
    expect(finalized.outcome).toBe("incomplete");
    expect(finalized.items.find((item) => item.id === "code-reviewer")).toMatchObject({
      status: "blocked",
      detail: "reviewer unavailable",
    });
    expect(finalized.items.find((item) => item.id === "checks")?.status).toBe("skipped");
    for (const id of ["scope", "diff", "guidance", "agents-compliance-reviewer", "code-simplifier", "comment-analyzer", "pr-test-analyzer", "silent-failure-hunter", "type-design-analyzer", "scale-lean-reviewer", "validate", "report"]) {
      expect(finalized.items.find((item) => item.id === id)?.status).toBe("pending");
    }
    expect(finalized.items.filter((item) => item.status === "completed")).toHaveLength(0);
  });

  test("records a late failure on an already finalized checklist", () => {
    const base = createReviewTodoState("full", undefined, scope, 123);
    const finalized = {
      ...base,
      items: base.items.map((item) => ({ ...item, status: "completed" as const })),
      active: false,
      completedAt: 456,
      updatedAt: 456,
      outcome: "incomplete" as const,
    };
    const pendingFinalized = {
      ...finalized,
      items: finalized.items.map((item) => item.id === "code-simplifier"
        ? { ...item, status: "pending" as const }
        : item),
    };

    const result = recordReviewTodoFailure(
      pendingFinalized,
      "code-simplifier",
      "Foreground reviewer failed: fan-out aborted",
      789,
    );

    expect(result.changed).toBe(true);
    expect(result.state).toMatchObject({
      active: false,
      completedAt: 456,
      outcome: "incomplete",
      updatedAt: 789,
    });
    expect(result.state.items.find((item) => item.id === "code-simplifier")).toMatchObject({
      status: "blocked",
      detail: "Foreground reviewer failed: fan-out aborted",
    });
  });

  test("bounds generated failure diagnostics before persistence", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const result = recordReviewTodoFailure(state, "code-reviewer", "x".repeat(2_000), 456);
    const expectedDetail = `${"x".repeat(499)}…`;

    expect(result.changed).toBe(true);
    expect(result.state.items.find((item) => item.id === "code-reviewer")?.detail).toBe(expectedDetail);
    expect(restoreReviewTodoState(contextWithState(result.state))).toEqual(result.state);
  });

  test("rejects explicitly malformed terminal completion timestamps", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const completed = {
      ...state,
      active: false,
      completedAt: 456,
      updatedAt: 456,
      outcome: "complete" as const,
      items: state.items.map((item) => ({ ...item, status: "completed" as const })),
    };

    for (const completedAt of [null, "456", undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as unknown[]) {
      const result = restoreReviewTodoStateResult(contextWithState({ ...completed, completedAt }));
      expect(result.kind).toBe("corrupt");
      expect(restoreReviewTodoState(contextWithState({ ...completed, completedAt }))).toBeUndefined();
    }

    const { completedAt: _completedAt, ...legacyCompleted } = completed;
    expect(restoreReviewTodoState(contextWithState(legacyCompleted))).toMatchObject({
      active: false,
      outcome: "complete",
    });
  });

  test("repairs contradictory terminal success outcomes during restoration", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const completed = {
      ...state,
      active: false,
      completedAt: 456,
      updatedAt: 456,
      outcome: "complete" as const,
      items: state.items.map((item) => ({ ...item, status: "completed" as const })),
    };

    for (const [id, status] of [["scope", "pending"], ["report", "blocked"]] as const) {
      const contradictory = {
        ...completed,
        items: completed.items.map((item) => item.id === id ? { ...item, status } : item),
      };
      const result = restoreReviewTodoStateResult(contextWithState(contradictory));

      expect(result).toMatchObject({
        kind: "corrupt",
        state: { active: false, outcome: "incomplete" },
      });
      if (result.kind !== "corrupt") throw new Error("Expected a corrupt restore.");
      expect(result.diagnostic).toContain("claimed complete coverage with unfinished rows");
    }
  });

  test("keeps legacy active states available until the extension invalidates them", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const legacyState = { ...state, scope: undefined };
    const restored = restoreReviewTodoState(contextWithState(legacyState));

    expect(restored?.active).toBe(true);
    expect(restored?.scope).toBeUndefined();
    expect(invalidateReviewTodoState(restored!, 456)).toMatchObject({
      active: false,
      completedAt: 456,
      outcome: "incomplete",
      updatedAt: 456,
    });
  });

  test("does not revive an older review after a newer checklist entry is malformed", () => {
    const olderState = createReviewTodoState("full", undefined, scope, 123);
    const result = restoreReviewTodoStateResult(contextWithEntries([
      olderState,
      { version: 999, active: true, mode: "full" },
    ]));

    expect(result.kind).toBe("corrupt");
    expect(result).toMatchObject({ state: { active: false, outcome: "incomplete" } });
  });

  test("marks a malformed newest checklist with an explicit terminal state", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const malformed = {
      ...state,
      items: [{ id: "unknown", label: "unknown", status: "completed" as const }],
    };

    const result = restoreReviewTodoStateResult(contextWithState(malformed));
    expect(result).toMatchObject({ kind: "corrupt", state: { active: false, outcome: "incomplete" } });
    expect(finalizeReviewTodoState(malformed).outcome).toBe("incomplete");
  });

  test("reports a sole malformed checklist entry", () => {
    const result = restoreReviewTodoStateResult(contextWithState({ version: 999, active: true }));

    expect(result).toEqual({
      kind: "corrupt",
      diagnostic: "The newest code-review checklist entry is malformed and no valid predecessor was available.",
    });
  });

  test("enforces autoSkippedLenses invariants on apply and restore", () => {
    const base = createReviewTodoState("full", undefined, scope, 123);
    const withBlockedAndCompleted = {
      ...base,
      items: base.items.map((item) => item.id === "code-simplifier"
        ? { ...item, status: "blocked" as const, detail: "unavailable" }
        : item.id === "pr-test-analyzer"
          ? { ...item, status: "completed" as const }
          : item),
    };
    const applied = applyAutoSkippedReviewLenses(withBlockedAndCompleted, [
      { agent: "code-reviewer", reason: "always-on must not skip" },
      { agent: "agents-compliance-reviewer", reason: "always-on must not skip" },
      { agent: "code-simplifier", reason: "docs-only diff" },
      { agent: "pr-test-analyzer", reason: "docs-only diff" },
      { agent: "type-design-analyzer", reason: "docs-only diff" },
    ]);
    expect(applied.autoSkippedLenses).toEqual(["type-design-analyzer"]);
    expect(applied.items.find((item) => item.id === "code-reviewer")?.status).toBe("pending");
    expect(applied.items.find((item) => item.id === "agents-compliance-reviewer")?.status).toBe("pending");
    expect(applied.items.find((item) => item.id === "code-simplifier")?.status).toBe("blocked");
    expect(applied.items.find((item) => item.id === "pr-test-analyzer")?.status).toBe("completed");
    expect(applied.items.find((item) => item.id === "type-design-analyzer")).toMatchObject({
      status: "skipped",
      detail: "skipped: docs-only diff",
    });

    const alwaysOnCorrupt = {
      ...base,
      autoSkippedLenses: ["code-reviewer"],
      items: base.items.map((item) => item.id === "code-reviewer"
        ? { ...item, status: "skipped" as const, detail: "skipped: docs-only diff" }
        : item),
    };
    expect(restoreReviewTodoStateResult(contextWithState(alwaysOnCorrupt)).kind).toBe("corrupt");

    const unboundRowCorrupt = {
      ...base,
      autoSkippedLenses: ["type-design-analyzer"],
    };
    expect(restoreReviewTodoStateResult(contextWithState(unboundRowCorrupt)).kind).toBe("corrupt");

    const mutated = applyReviewTodoAction(applied, { action: "complete", id: "type-design-analyzer" }, 456);
    expect(mutated.error).toBe("cannot complete auto-skipped item");
    expect(mutated.state).toEqual(applied);
    expect(restoreReviewTodoStateResult(contextWithState(mutated.state)).kind).toBe("restored");
  });

  test("preserves earlier auto-skipped lenses when applyAutoSkippedReviewLenses is called again", () => {
    const initial = createReviewTodoState("full", undefined, scope, 123);
    const first = applyAutoSkippedReviewLenses(
      initial,
      [{ agent: "type-design-analyzer", reason: "no typed files" }],
      124,
    );
    const second = applyAutoSkippedReviewLenses(
      first,
      [{ agent: "comment-analyzer", reason: "no comments" }],
      125,
    );
    expect(second.autoSkippedLenses).toEqual(["comment-analyzer", "type-design-analyzer"]);
    expect(restoreReviewTodoStateResult(contextWithState(second)).kind).toBe("restored");
  });
});

describe("renderReviewTodo status color", () => {
  function render(state: ReturnType<typeof createReviewTodoState>) {
    const colors: string[] = [];
    const statuses: (string | undefined)[] = [];
    const ctx = {
      mode: "tui",
      ui: {
        theme: { fg: (color: string, text: string) => { colors.push(color); return text; } },
        setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      },
    } as unknown as ExtensionContext;
    renderReviewTodo(ctx, state);
    return { colors, statuses };
  }

  test("warns for an inactive review that never completed", () => {
    const state = { ...createReviewTodoState("full", undefined, scope, 123), active: false, outcome: undefined };
    const { colors, statuses } = render(state);
    expect(colors).toEqual(["warning"]);
    expect(statuses[0]).toBe(`review ! 0/${state.items.length}`);
  });

  test("uses accent for an active review", () => {
    const { colors } = render(createReviewTodoState("full", undefined, scope, 123));
    expect(colors).toEqual(["accent"]);
  });
});

describe("review_todo tool TUI renderers", () => {
  function createMockTheme() {
    const colors: string[] = [];
    const theme = {
      fg: (color: string, text: string) => {
        colors.push(color);
        return text;
      },
      bold: (text: string) => text,
    } as unknown as Theme;
    return { theme, colors };
  }

  function createRenderContext(
    args: Partial<ReviewTodoParams>,
    overrides: { expanded?: boolean; isError?: boolean } = {},
  ) {
    return {
      args,
      lastComponent: undefined,
      expanded: false,
      isError: false,
      ...overrides,
    };
  }

  test("renderReviewTodoCall hides routine calls when collapsed and renders header when expanded, blocked, or errored", () => {
    const { theme } = createMockTheme();
    const collapsedStart = renderReviewTodoCall(
      { action: "start", id: "scale-lean-reviewer" },
      theme,
      createRenderContext({ action: "start", id: "scale-lean-reviewer" }),
    );
    expect(collapsedStart.render(120)).toEqual([]);

    const expandedWithId = renderReviewTodoCall(
      { action: "start", id: "scale-lean-reviewer" },
      theme,
      createRenderContext({ action: "start", id: "scale-lean-reviewer" }, { expanded: true }),
    );
    expect(expandedWithId.render(120).join("\n").trim()).toBe("review_todo start scale-lean-reviewer");

    const blockedCall = renderReviewTodoCall(
      { action: "block", id: "diff" },
      theme,
      createRenderContext({ action: "block", id: "diff" }),
    );
    expect(blockedCall.render(120).join("\n").trim()).toBe("review_todo block diff");

    const erroredList = renderReviewTodoCall(
      { action: "list" },
      theme,
      createRenderContext({ action: "list" }, { isError: true }),
    );
    expect(erroredList.render(120).join("\n").trim()).toBe("review_todo list");
  });

  test("renderReviewTodoResult hides normal updates when collapsed and expands to full checklist", () => {
    let state = createReviewTodoState("full", undefined, scope, 123);
    state = applyReviewTodoAction(state, { action: "complete", id: "scope" }).state;
    const actionResult = applyReviewTodoAction(state, { action: "start", id: "diff" });
    const toolResult = {
      content: [{ type: "text" as const, text: actionResult.message }],
      details: actionResult.state,
    };

    const collapsedTheme = createMockTheme();
    const collapsed = renderReviewTodoResult(
      toolResult,
      { expanded: false, isPartial: false },
      collapsedTheme.theme,
      createRenderContext({ action: "start", id: "diff" }),
    );
    expect(collapsed.render(120)).toEqual([]);
    expect(collapsedTheme.colors).toEqual([]);

    const expandedTheme = createMockTheme();
    const expanded = renderReviewTodoResult(
      toolResult,
      { expanded: true, isPartial: false },
      expandedTheme.theme,
      createRenderContext({ action: "start", id: "diff" }, { expanded: true }),
    );
    const expandedText = expanded.render(200).join("\n");
    expect(expandedText).toContain("Started review todo 'diff'.");
    expect(expandedText).toContain("Code review progress:");
  });

  test("renderReviewTodoResult shows blocked detail in warning color when collapsed", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const actionResult = applyReviewTodoAction(state, {
      action: "block",
      id: "diff",
      detail: "subagent timed out",
    });
    const { theme, colors } = createMockTheme();
    const rendered = renderReviewTodoResult(
      {
        content: [{ type: "text" as const, text: actionResult.message }],
        details: actionResult.state,
      },
      { expanded: false, isPartial: false },
      theme,
      createRenderContext({ action: "block", id: "diff", detail: "subagent timed out" }),
    );
    expect(rendered.render(120).join("\n").trim()).toBe(
      `0/${actionResult.state.items.length} complete (1 blocked) — subagent timed out`,
    );
    expect(colors).toEqual(["warning"]);

    const multiline = renderReviewTodoResult(
      {
        content: [{ type: "text" as const, text: actionResult.message }],
        details: actionResult.state,
      },
      { expanded: false, isPartial: false },
      theme,
      createRenderContext({ action: "block", id: "diff", detail: "line one\n  line two" }),
    );
    expect(multiline.render(120).join("\n").trim()).toBe(
      `0/${actionResult.state.items.length} complete (1 blocked) — line one line two`,
    );
  });

  test("renderReviewTodoResult shows errors inline in error color even when collapsed", () => {
    const { theme, colors } = createMockTheme();
    const rendered = renderReviewTodoResult(
      {
        content: [{ type: "text" as const, text: "No code review checklist is active." }],
        details: { error: "review checklist is not active" },
      },
      { expanded: false, isPartial: false },
      theme,
      createRenderContext({ action: "list" }, { isError: true }),
    );
    expect(rendered.render(120).join("\n").trim()).toBe("No code review checklist is active.");
    expect(colors).toEqual(["error"]);
  });
});
