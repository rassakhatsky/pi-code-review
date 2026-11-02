import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  applyReviewTodoAction,
  completeSuccessfulReviewTodoState,
  createReviewTodoState,
  finalizeReviewTodoState,
  invalidateReviewTodoState,
  recordReviewTodoFailure,
  restoreReviewTodoState,
  restoreReviewTodoStateResult,
  reviewFindingsCount,
  publishedReviewFindingsCount,
  describePublishedReviewOptional,
  publishedReviewOptionalCount,
  reviewTodoStateNeedsPersistence,
  REVIEW_AGENT_NAMES,
  REVIEW_TODO_ENTRY,
  REVIEW_TODO_PARAMS,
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
    expect([...REVIEW_AGENT_NAMES]).toEqual(reviewerConfig.reviewerKeys);
  });

  test("requires fields based on the requested action", () => {
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "list" })).toBe(true);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete" })).toBe(false);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "complete", id: "scope" })).toBe(true);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "block", id: "scope" })).toBe(false);
    expect(Value.Check(REVIEW_TODO_PARAMS, { action: "block", id: "scope", detail: "  " })).toBe(false);
    expect(Value.Check(REVIEW_TODO_PARAMS, {
      action: "block",
      id: "scope",
      detail: "blocked because the reviewer failed",
    })).toBe(true);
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

  test("stores and restores the reported findings count", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const counted = { ...state, findingsCount: 3 };

    expect(restoreReviewTodoState(contextWithState(counted))).toEqual(counted);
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

  test("recognizes the published structured report", () => {
    const report = (findings: string) => [
      "## Code overview",
      "summary",
      "## Findings",
      "```text",
      findings,
      "```",
      "## Optional feedback",
      "```text",
      "1. suggestion (non-blocking): ignored here",
      "```",
    ].join("\n");

    expect(publishedReviewFindingsCount(report("1. issue (blocking): a\n\n2. todo (non-blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount(report("1. suggestion (blocking): a\n\n2. issue (blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount("**Findings**\n\n1. issue (blocking): a\n\n**Optional feedback**\n\n1. suggestion (non-blocking): b")).toBe(1);
    expect(publishedReviewFindingsCount(report("- issue (blocking): a\n\n- todo (non-blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount(report("* issue (blocking): a"))).toBe(1);
    expect(publishedReviewFindingsCount(report("**1. issue (blocking):** a"))).toBe(1);
    expect(publishedReviewFindingsCount(report("- **issue (blocking):** a"))).toBe(1);
    expect(publishedReviewFindingsCount(report("issue (blocking): a\n\ntodo (non-blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount(report("**issue (blocking):** a"))).toBe(1);
    expect(publishedReviewFindingsCount("## Findings\n\n**1. issue (blocking): a**\n\n**2. todo (non-blocking): b**")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings (2 blocking)\n\n1. issue (blocking): a\n\n2. todo (non-blocking): b")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings: 2 issues\n\n1. issue (blocking): a\n\n2. todo (non-blocking): b")).toBe(2);
    expect(publishedReviewFindingsCount("**Findings (1)**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings** (1 blocking)\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings:**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings: 2 issues**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings \u2014 2 issues**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings and next steps**\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewFindingsCount("**Findings summary**\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewFindingsCount("## Findings (none)\n\nNo issues found.")).toBe(0);
    expect(publishedReviewFindingsCount("3. **Findings**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("3. **Findings** (1 blocking)\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("## 3. Findings\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("## 3. Findings (1 blocking)\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings** \u2014 the two blockers are the retry loop\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewFindingsCount(report("No issues found. Checked for bugs and AGENTS.md compliance."))).toBe(0);
    expect(publishedReviewFindingsCount(report("No issues found."))).toBe(0);
    expect(publishedReviewFindingsCount("## Findings\n\nOnly prose.")).toBeUndefined();
    expect(publishedReviewFindingsCount("## Code overview\nnothing")).toBeUndefined();
  });

  test("counts Optional feedback suggestions separately from Findings", () => {
    const report = "## Findings\n\n`No issues found. Checked for bugs and AGENTS.md compliance.`\n\n## Optional feedback\n\n1. suggestion (non-blocking): restore the boundary test\n\n2. suggestion (non-blocking): match the choice exactly";
    expect(publishedReviewOptionalCount(report)).toBe(2);
    expect(publishedReviewOptionalCount("## Findings\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewOptionalCount("## Code overview\nsummary")).toBeUndefined();
    expect(publishedReviewOptionalCount("## Optional feedback\n\nNo suggestions.")).toBe(0);
    expect(publishedReviewOptionalCount("**Optional feedback**\n\n1. nitpick (non-blocking): comma"))
      .toBe(1);
    expect(publishedReviewOptionalCount("## Optional feedback (2 suggestions)\n\n1. suggestion (non-blocking): a\n\n2. nitpick (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("**Optional feedback:**\n\n1. suggestion (non-blocking): a"))
      .toBe(1);
    expect(publishedReviewOptionalCount("**Optional feedback** (2 non-blocking)\n\n1. suggestion (non-blocking): a\n\n2. suggestion (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("3. **Optional feedback**\n\n1. suggestion (non-blocking): a\n\n2. suggestion (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("## 3. Optional feedback\n\n1. suggestion (non-blocking): a\n\n2. nitpick (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("## Optional feedback: 2 suggestions\n\n1. suggestion (non-blocking): a\n\n2. suggestion (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("## Optional feedback\n\nNo actionable suggestions.")).toBe(0);
    expect(publishedReviewOptionalCount("## Optional feedback\n\n1. note (non-blocking): context that needs no action")).toBe(0);
    expect(publishedReviewOptionalCount("## Optional feedback\n\n1. note (non-blocking): context\n\n2. suggestion (non-blocking): act")).toBe(1);
    expect(publishedReviewOptionalCount("## Optional feedback\n\n**1. suggestion (non-blocking): a**\n\n**2. suggestion (non-blocking): b**")).toBe(2);
    expect(publishedReviewOptionalCount("## Optional feedback\n\nA suggestion was discussed here")).toBeUndefined();
  });

  test("distinguishes absent Optional feedback from present-but-unparsable", () => {
    // Incidental prose mention must not pose as an unparsable section.
    expect(describePublishedReviewOptional("## Findings\n\n`No issues found.`\n\n## Code overview\nOptional feedback was great"))
      .toEqual({ kind: "absent" });
    expect(describePublishedReviewOptional("## Findings\n\n1. issue (blocking): a"))
      .toEqual({ kind: "absent" });
    expect(describePublishedReviewOptional("## Optional feedback\n\nA suggestion was discussed here"))
      .toEqual({ kind: "unparsable" });
    expect(describePublishedReviewOptional("## Optional feedback\n\nNo suggestions."))
      .toEqual({ kind: "empty" });
    expect(describePublishedReviewOptional("## Optional feedback\n\n1. suggestion (non-blocking): act"))
      .toEqual({ kind: "count", count: 1 });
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
      if (result.kind === "corrupt" && result.state) {
        expect(reviewTodoStateNeedsPersistence(result.state)).toBe(true);
      }
    }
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
    expect(result.kind === "corrupt" && result.state && reviewTodoStateNeedsPersistence(result.state)).toBe(true);
  });

  test("enforces the checklist mode-agent relationship", () => {
    if (false) {
      // @ts-expect-error single-agent mode requires an agent
      createReviewTodoState("single", undefined, scope, 123);
      // @ts-expect-error full mode forbids an agent
      createReviewTodoState("full", "code-reviewer", scope, 123);
    }

    const createUnchecked = createReviewTodoState as unknown as (...args: unknown[]) => unknown;
    expect(() => createUnchecked("single", undefined, scope, 123)).toThrow("requires a known review agent");
    expect(() => createUnchecked("full", "code-reviewer", scope, 123)).toThrow("cannot specify an agent");
    expect(() => createUnchecked("single", "unknown-agent", scope, 123)).toThrow("requires a known review agent");

    const state = createReviewTodoState("full", undefined, scope, 123);
    const malformed = { ...state, agent: "code-reviewer" };
    expect(restoreReviewTodoStateResult(contextWithState(malformed)).kind).toBe("corrupt");
  });

  test("keeps the scope across checklist updates", () => {
    const state = createReviewTodoState("single", "code-reviewer", scope, 123);
    const result = applyReviewTodoAction(state, { action: "complete", id: "scope" }, 456);

    expect(result.error).toBeUndefined();
    expect(result.state.scope).toEqual(scope);
  });

  test("requires a diagnostic detail when blocking a review pass", () => {
    const state = createReviewTodoState("single", "code-reviewer", scope, 123);
    const missingDetail = applyReviewTodoAction(state, { action: "block", id: "code-reviewer" }, 456);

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
    expect(result.kind === "restored" && reviewTodoStateNeedsPersistence(result.state)).toBe(false);
  });

  test("completes only setup rows after a successful review without hiding skipped coverage", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const partiallyBlocked = {
      ...state,
      items: state.items.map((item) => item.id === "code-reviewer"
        ? { ...item, status: "blocked" as const, detail: "reviewer unavailable" }
        : item.id === "checks"
          ? { ...item, status: "skipped" as const }
          : item),
    };

    const completed = completeSuccessfulReviewTodoState(partiallyBlocked, 456);

    expect(completed.updatedAt).toBe(456);
    expect(completed.items.find((item) => item.id === "code-reviewer")).toMatchObject({
      status: "blocked",
      detail: "reviewer unavailable",
    });
    expect(completed.items.find((item) => item.id === "checks")?.status).toBe("skipped");
    expect(completed.items.find((item) => item.id === "scope")?.status).toBe("completed");
    expect(completed.items.find((item) => item.id === "diff")?.status).toBe("completed");
    // Guidance stays explicit: the model must show it read AGENTS.md, otherwise
    // the terminal state reports incomplete coverage. Reviewer, validate, and
    // report rows stay pending so the terminal state reports incomplete coverage
    // for lenses the model never finished.
    for (const id of ["guidance", "code-simplifier", "comment-analyzer", "pr-test-analyzer", "silent-failure-hunter", "type-design-analyzer", "scale-lean-reviewer", "validate", "report"]) {
      expect(completed.items.find((item) => item.id === id)?.status).toBe("pending");
    }
    expect(completed.items.filter((item) => item.status === "completed")).toHaveLength(2);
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
        kind: "restored",
        state: { active: false, outcome: "incomplete" },
      });
      expect(result.kind === "restored" && reviewTodoStateNeedsPersistence(result.state)).toBe(true);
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
    expect(result.kind === "corrupt" && result.state && reviewTodoStateNeedsPersistence(result.state)).toBe(true);
  });

  test("marks a malformed newest checklist with an explicit terminal state", () => {
    const state = createReviewTodoState("full", undefined, scope, 123);
    const malformed = {
      ...state,
      items: [{ id: "unknown", label: "unknown", status: "completed" as const }],
    };

    const result = restoreReviewTodoStateResult(contextWithState(malformed));
    expect(result).toMatchObject({ kind: "corrupt", state: { active: false, outcome: "incomplete" } });
    expect(result.kind === "corrupt" && result.state && reviewTodoStateNeedsPersistence(result.state)).toBe(true);
    expect(finalizeReviewTodoState(malformed).outcome).toBe("incomplete");
  });

  test("reports a sole malformed checklist entry", () => {
    const result = restoreReviewTodoStateResult(contextWithState({ version: 999, active: true }));

    expect(result).toEqual({
      kind: "corrupt",
      diagnostic: "The newest code-review checklist entry is malformed and no valid predecessor was available.",
    });
  });
});
