import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeReviewSettingsFile } from "../internal/review-agent-settings.ts";
import { REVIEW_TODO_ENTRY } from "../internal/review-todos.ts";
import {
  createExtensionHarness,
  createReviewContext,
  createReviewRepository,
  emitSuccessfulReviewerFanout,
  startReviewTurn,
  completeEveryTodo,
  type ExtensionHarnessOptions,
} from "./code-review-extension-harness.ts";

const REPORT_ONE = "## Findings\n1. issue (blocking): fix the leak\n";

async function runLoopSettlement(repoRoot: string) {
  const { createReviewTodoState } = await import("../internal/review-todos.ts");
  const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
  const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
  const context = createReviewContext(repoRoot, harness);
  await startReviewTurn(harness, "code-review", "--loop", context);
  await emitSuccessfulReviewerFanout(harness, context);
  await completeEveryTodo(harness, context);
  const activeState = harness.appendedStates.at(-1);
  if (!activeState) throw new Error("No active checklist was persisted.");
  const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ONE]);
  (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
    getBranch: () => [
      { type: "message", message: { role: "assistant", content: REPORT_ONE } },
      { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
    ],
  };
  const sentBefore = harness.sentMessages.length;
  await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, settleContext);
  await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
  return { harness, sentBefore, settleContext };
}

describe("loop forced auto-fix and landing", () => {
  test("emits a one-time forced notice at loop start", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { includeOptional: false, landing: "unstaged", autoFix: false } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    const notices = harness.notifications.filter((n) => n.message.includes("--loop forces auto-fix"));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).toContain("per-fix commits");
  });

  test("forces auto-fix on and per-fix-commit landing without mutating stored config", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { includeOptional: false, landing: "unstaged", autoFix: false } });
    const before = readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8");
    const { harness, sentBefore } = await runLoopSettlement(repoRoot);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
    expect(dispatched.some((m) => m.includes("Commit each Finding"))).toBe(true);
    expect(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8")).toBe(before);
  });

  test("undispatched loop auto-fix stops loudly instead of arming a stale re-review", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { runGit } = await import("./code-review-extension-harness.ts");
    const { repoRoot } = createReviewRepository();
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    // Dirty the tree before settlement: the forced per-fix-commit landing
    // must refuse instead of sweeping unrelated changes into fix commits.
    writeFileSync(join(repoRoot, "unrelated.txt"), "unrelated\n");
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ONE]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ONE } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const sentBefore = harness.sentMessages.length;
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
    expect(harness.notifications.some((n) => n.message.includes("unrelated changes"))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("Auto-fix did not dispatch; --loop stopped."))).toBe(true);
    // Advancing HEAD afterwards must not trigger a stale re-review: the
    // loop was disarmed, not left armed in awaiting-fix.
    runGit(repoRoot, "add", "unrelated.txt");
    runGit(repoRoot, "commit", "-m", "unrelated");
    const settledCount = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.length).toBe(settledCount);
  });

  test("loop pins scope so unconfigured fix scope never prompts, even with UI", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { repoRoot } = createReviewRepository();
    const REPORT_BOTH = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    // No fix file: scope is unconfigured. UI is available but no prompt
    // may appear: the loop pins scope and landing for its duration.
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_BOTH]);
    (settleContext as unknown as { hasUI: boolean }).hasUI = true;
    (settleContext.ui as unknown as { select: () => Promise<never> }).select = async () => {
      throw new Error("loop must not prompt for fix scope or landing");
    };
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_BOTH } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const sentBefore = harness.sentMessages.length;
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_BOTH }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("optional suggestions skipped"))).toBe(true);
  });

  test("loop honors a configured findings-optional scope with optional suggestions", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { repoRoot } = createReviewRepository();
    const REPORT_BOTH = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    process.env.PI_REVIEW_FIX_SCOPE = "findings-optional";
    try {
      await startReviewTurn(harness, "code-review", "--loop", context);
      await emitSuccessfulReviewerFanout(harness, context);
      await completeEveryTodo(harness, context);
    } finally {
      delete process.env.PI_REVIEW_FIX_SCOPE;
    }
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    // UI is available but no prompt may appear: the configured scope
    // answers without asking, and the loop pins it for its duration.
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_BOTH]);
    (settleContext as unknown as { hasUI: boolean }).hasUI = true;
    (settleContext.ui as unknown as { select: () => Promise<never> }).select = async () => {
      throw new Error("loop must not prompt for fix scope or landing");
    };
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_BOTH } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const sentBefore = harness.sentMessages.length;
    process.env.PI_REVIEW_FIX_SCOPE = "findings-optional";
    try {
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_BOTH }] }, settleContext);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    } finally {
      delete process.env.PI_REVIEW_FIX_SCOPE;
    }
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
    // The optional block is included, not skipped.
    expect(dispatched.some((m) => m.includes("suggestion blocks under Optional feedback"))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("optional suggestions skipped"))).toBe(false);
  });

  test("rejected loop auto-fix disarms instead of arming a stale re-review", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { runGit } = await import("./code-review-extension-harness.ts");
    const { repoRoot } = createReviewRepository();
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    // Reject only the fix dispatch: the review turn itself must dispatch fine.
    const harnessOptions: ExtensionHarnessOptions = {};
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1), ["bash"], harnessOptions);
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    harnessOptions.rejectSendUserMessage = "boom";
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ONE]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ONE } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    // The async rejection clears the dispatched flag: the loop disarms
    // loudly instead of waiting on a fix turn that never starts.
    expect(harness.notifications.some((n) => n.message.includes("Review fix dispatch failed"))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("Auto-fix did not dispatch; --loop stopped."))).toBe(true);
    // Advancing HEAD afterwards must not trigger a stale re-review: the
    // loop was disarmed, not left armed in awaiting-fix.
    writeFileSync(join(repoRoot, "unrelated.txt"), "unrelated\n");
    runGit(repoRoot, "add", "unrelated.txt");
    runGit(repoRoot, "commit", "-m", "unrelated");
    const settledCount = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.length).toBe(settledCount);
  });

  test("mid-window disarm sticks instead of resurrecting a stale re-review", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { runGit } = await import("./code-review-extension-harness.ts");
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { includeOptional: false, landing: "unstaged", autoFix: true } });
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ONE]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ONE } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    // The forced auto-fix dispatched: the loop now waits for the fix turn.
    expect(harness.sentMessages.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
    // Advance HEAD with the fix, then navigate mid-window: the disarm lands
    // during runLoopReReview's awaits and the identity guard must hold it.
    writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
    runGit(repoRoot, "add", "fix.txt");
    runGit(repoRoot, "commit", "-m", "fix");
    setTimeout(() => { void harness.lifecycle.get("session_before_tree")?.({}, settleContext); }, 0);
    const sentBeforeRereview = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.length).toBe(sentBeforeRereview);
    // The mid-window disarm must happen before beginReviewTodo activates the
    // checklist or review tools, so nothing stays wedged in progress.
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false });
    expect(harness.activeTools()).toEqual(["bash"]);
    // The loop stays disarmed afterwards: another HEAD advance still settles quietly.
    writeFileSync(join(repoRoot, "fix2.txt"), "fix\n");
    runGit(repoRoot, "add", "fix2.txt");
    runGit(repoRoot, "commit", "-m", "fix2");
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.length).toBe(sentBeforeRereview);
    // And a fresh /code-review is not blocked by a leaked active checklist.
    await startReviewTurn(harness, "code-review", "--quick", settleContext);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: true, mode: "single", agent: "code-reviewer" });
  });

  test("void-returning Pi sendUserMessage keeps --loop armed for re-review", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { runGit } = await import("./code-review-extension-harness.ts");
    const { repoRoot } = createReviewRepository();
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harnessOptions: ExtensionHarnessOptions = {};
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1), ["bash"], harnessOptions);
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    // Real Pi ExtensionAPI.sendUserMessage returns undefined (void) on dispatch.
    harnessOptions.voidReturnSendUserMessage = true;
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ONE]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ONE } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const sentBefore = harness.sentMessages.length;
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("Auto-fix did not dispatch; --loop stopped."))).toBe(false);
    // Advancing HEAD after the fix turn must trigger the round-2 re-review.
    writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
    runGit(repoRoot, "add", "fix.txt");
    runGit(repoRoot, "commit", "-m", "fix");
    const beforeRereview = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.length).toBe(beforeRereview + 1);
    expect(harness.sentMessages.at(-1)).toContain("Re-review");
  });

  test("throwing fix dispatch disarms instead of arming a stale re-review", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { runGit } = await import("./code-review-extension-harness.ts");
    const { repoRoot } = createReviewRepository();
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harnessOptions: ExtensionHarnessOptions = {};
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1), ["bash"], harnessOptions);
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    harnessOptions.failSendUserMessage = true;
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ONE]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ONE } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const sentBefore = harness.sentMessages.length;
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
    expect(harness.notifications.some((n) => n.message.includes("Unable to start review fixes"))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("Auto-fix did not dispatch; --loop stopped."))).toBe(true);
    writeFileSync(join(repoRoot, "unrelated.txt"), "unrelated\n");
    runGit(repoRoot, "add", "unrelated.txt");
    runGit(repoRoot, "commit", "-m", "unrelated");
    const settledCount = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    expect(harness.sentMessages.length).toBe(settledCount);
  });

  test("loop with zero Findings and findings-optional stops clean without dispatching optional fixes", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { repoRoot } = createReviewRepository();
    const REPORT_ZERO_OPT = "## Findings\nNo issues found.\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    process.env.PI_REVIEW_FIX_SCOPE = "findings-optional";
    try {
      await startReviewTurn(harness, "code-review", "--loop", context);
      await emitSuccessfulReviewerFanout(harness, context);
      await completeEveryTodo(harness, context);
    } finally {
      delete process.env.PI_REVIEW_FIX_SCOPE;
    }
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT_ZERO_OPT]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ZERO_OPT } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const sentBefore = harness.sentMessages.length;
    process.env.PI_REVIEW_FIX_SCOPE = "findings-optional";
    try {
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ZERO_OPT }] }, settleContext);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    } finally {
      delete process.env.PI_REVIEW_FIX_SCOPE;
    }
    expect(harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
    expect(harness.notifications.some((n) => n.message.includes("--loop finished with no findings"))).toBe(true);
  });

  test("mid-settlement disarm during auto-fix await stops quietly without touching a new loop", async () => {
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const { repoRoot } = createReviewRepository();
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    // Omit the report so runReviewFixMode returns false after its async
    // baseline await; meanwhile navigate mid-await and start a fresh --loop
    // so the stale applyLoopChainRule must not disarm it.
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, []);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: "done" }] }, settleContext);
    // Schedule navigation + fresh --loop start during the async fix-mode awaits.
    let freshLoopStarted: Promise<string> | undefined;
    setTimeout(() => {
      void harness.lifecycle.get("session_before_tree")?.({}, context);
      freshLoopStarted = startReviewTurn(harness, "code-review", "--loop --quick", context);
    }, 0);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    await freshLoopStarted;
    expect(harness.notifications.some((n) => n.message.includes("Auto-fix did not dispatch; --loop stopped."))).toBe(false);
    // Complete the fresh --quick --loop round cleanly to prove it stayed armed
    // through the stale settlement and still dispatches auto-fix.
    await emitSuccessfulReviewerFanout(harness, context, ["code-reviewer"]);
    await completeEveryTodo(harness, context);
    const freshActive = harness.appendedStates.at(-1);
    if (!freshActive) throw new Error("Fresh loop checklist was not persisted.");
    const freshSettle = createReviewContext(repoRoot, harness, freshActive, () => true, [REPORT_ONE]);
    (freshSettle as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT_ONE } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: freshActive },
      ],
    };
    const beforeFreshFix = harness.sentMessages.length;
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT_ONE }] }, freshSettle);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, freshSettle);
    expect(harness.sentMessages.slice(beforeFreshFix).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
  });
});
