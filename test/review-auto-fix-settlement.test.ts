import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeReviewSettingsFile, type ReviewFixLanding } from "../internal/review-agent-settings.ts";
import { runReviewFixMode } from "../internal/review-fix-mode.ts";
import { REVIEW_TODO_ENTRY } from "../internal/review-todos.ts";
import {
  completeEveryTodo,
  createExtensionHarness,
  createReviewContext,
  createReviewRepository,
  emitSuccessfulReviewerFanout,
  runGit,
  startReviewTurn,
} from "./code-review-extension-harness.ts";

const REPORT = "## Findings\n1. issue (blocking): fix the leak\n";

async function runSettlement(repoRoot: string, settingsFix: { landing: ReviewFixLanding; autoFix: boolean }, args: string, report?: string, options?: { hasUI?: boolean; custom?: () => Promise<never> }) {
  writeReviewSettingsFile(repoRoot, { fix: settingsFix });
  const { createReviewTodoState, finalizeReviewTodoState } = await import("../internal/review-todos.ts");
  const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
  const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
  const context = createReviewContext(repoRoot, harness);
  await startReviewTurn(harness, "code-review", args, context);
  await emitSuccessfulReviewerFanout(harness, context);
  await completeEveryTodo(harness, context);
  const activeState = harness.appendedStates.at(-1);
  if (!activeState) throw new Error("No active checklist was persisted.");
  const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, report ? [report] : []);
  if (options?.hasUI) {
    (settleContext as unknown as { hasUI: boolean }).hasUI = true;
    (settleContext.ui as unknown as { custom: () => Promise<never> }).custom = options.custom
      ?? (async () => { throw new Error("autoFix must not prompt for finding selection"); });
  }
  // Patch the branch to include the report before the latest todo, mirroring a published report.
  const branch = settleContext.sessionManager.getBranch();
  (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
    getBranch: () => [
      ...(report ? [{ type: "message", message: { role: "assistant", content: report } }] : []),
      { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
    ],
  };
  void branch;
  const sentBefore = harness.sentMessages.length;
  await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, settleContext);
  await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
  void finalizeReviewTodoState;
  return { harness, sentBefore };
}

describe("auto-fix settlement dispatch", () => {
  test("completed review with autoFix dispatches fix", async () => {
    const { repoRoot } = createReviewRepository();
    const { harness, sentBefore } = await runSettlement(repoRoot, { landing: "unstaged", autoFix: true }, "", REPORT);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
  });

  test("autoFix applies all findings without opening the selection picker", async () => {
    const { repoRoot } = createReviewRepository();
    let customCalls = 0;
    const { harness, sentBefore } = await runSettlement(repoRoot, { landing: "unstaged", autoFix: true }, "", REPORT, {
      hasUI: true,
      custom: async () => {
        customCalls += 1;
        throw new Error("autoFix must not prompt for finding selection");
      },
    });
    expect(customCalls).toBe(0);
    expect(harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
  });

  test("--no-auto-fix skips settlement fix", async () => {
    const { repoRoot } = createReviewRepository();
    const { harness, sentBefore } = await runSettlement(repoRoot, { landing: "unstaged", autoFix: true }, "--no-auto-fix", REPORT);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
  });

  test("autoFix off never dispatches on settlement", async () => {
    const { repoRoot } = createReviewRepository();
    const { harness, sentBefore } = await runSettlement(repoRoot, { landing: "unstaged", autoFix: false }, "", REPORT);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
  });

  test("malformed fix file warns and falls back to safe defaults", async () => {
    const { repoRoot } = createReviewRepository();
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify({ fix: { includeOptional: "yes", landing: "bogus", autoFix: 1 } }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
    const headSha = git("rev-parse", "HEAD");
    const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
    const state = {
      version: 1, active: false, mode: "full",
      scope: { repoRoot, branch: "review-b", mainSha, headSha, changedFiles: ["b.txt"] },
      items: [], startedAt: 1, updatedAt: 1, completedAt: 1, outcome: "complete", findingsCount: 1,
    } as never;
    const notifications: Array<{ message: string; level: string }> = [];
    const sent: string[] = [];
    const pi = { sendUserMessage: (message: string) => { sent.push(message); } };
    const ctx = {
      cwd: repoRoot, hasUI: false,
      ui: { notify: (message: string, level: string) => { notifications.push({ message, level }); }, select: async () => undefined, input: async () => undefined, confirm: async () => false },
      sessionManager: { getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
      ] },
    };
    await runReviewFixMode(pi as never, ctx as never, state);
    expect(sent).toHaveLength(1);
    expect(notifications.some((n) => n.message.includes("unrecognized fix defaults"))).toBe(true);
  });

  test("one-shot --no-auto-fix skips once and the next review auto-fixes", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));

    async function runRound(args: string, keys?: readonly string[]) {
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", args, context);
      await emitSuccessfulReviewerFanout(harness, context, keys);
      await completeEveryTodo(harness, context);
      const activeState = harness.appendedStates.at(-1);
      if (!activeState) throw new Error("No active checklist was persisted.");
      const settleContext = createReviewContext(repoRoot, harness);
      (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: REPORT } },
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
        ],
      };
      const sentBefore = harness.sentMessages.length;
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, settleContext);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
      return harness.sentMessages.slice(sentBefore).some((m) => m.includes("[pi-code-review] Apply review fixes."));
    }

    expect(await runRound("--quick --no-auto-fix", ["code-reviewer"])).toBe(false);
    expect(await runRound("--full")).toBe(true);
  });

  test("settlement gate-false warns on unreadable file and invalid env without dispatch", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: false } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "{not json");
    const prevLanding = process.env.PI_REVIEW_FIX_LANDING;
    process.env.PI_REVIEW_FIX_LANDING = "bogus";
    try {
      const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT]);
      (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: REPORT } },
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
        ],
      };
      const sentBefore = harness.sentMessages.length;
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, settleContext);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
      const dispatched = harness.sentMessages.slice(sentBefore);
      expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
      expect(harness.notifications.some((n) => n.message.includes("unreadable"))).toBe(true);
      expect(harness.notifications.some((n) => n.message.includes('Ignoring invalid PI_REVIEW_FIX_LANDING'))).toBe(true);
    } finally {
      if (prevLanding === undefined) delete process.env.PI_REVIEW_FIX_LANDING;
      else process.env.PI_REVIEW_FIX_LANDING = prevLanding;
    }
  });

  test("settlement warns raw-disk fix defaults once on gate-true dispatch", async () => {
    const { repoRoot } = createReviewRepository();
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify({ fix: { landing: "bogus", autoFix: true } }));
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    const activeState = harness.appendedStates.at(-1);
    if (!activeState) throw new Error("No active checklist was persisted.");
    const settleContext = createReviewContext(repoRoot, harness, activeState, () => true, [REPORT]);
    (settleContext as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager = {
      getBranch: () => [
        { type: "message", message: { role: "assistant", content: REPORT } },
        { type: "custom", customType: REVIEW_TODO_ENTRY, data: activeState },
      ],
    };
    const notifyBefore = harness.notifications.length;
    const sentBefore = harness.sentMessages.length;
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
    const newNotifies = harness.notifications.slice(notifyBefore);
    expect(newNotifies.filter((n) => n.message.includes("unrecognized fix defaults")).length).toBe(1);
  });

  test("settlement forwards file landing to the fixer dispatch", async () => {
    // Landing only surfaces in the dispatched fixer message, which proxies
    // the commit-block callback settlement cannot observe from the harness.
    for (const [landing, text] of [["per-fix-commit", "Commit each Finding"], ["unstaged", "Keep fixes unstaged"]] as const) {
      const { repoRoot } = createReviewRepository();
      const { harness, sentBefore } = await runSettlement(repoRoot, { landing, autoFix: true }, "", REPORT);
      const dispatched = harness.sentMessages.slice(sentBefore);
      expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
      expect(dispatched.some((m) => m.includes(text))).toBe(true);
    }
  });
});

describe("loop chain rule", () => {
  const REPORT_ONE = "## Findings\n1. issue (blocking): fix the leak\n";
  const REPORT_ZERO = "## Findings\nNo issues found\n";

  async function finishWithReport(harness: ReturnType<typeof createExtensionHarness>, context: ExtensionContext, report: string) {
    // Carry the published report in the session branch the way a real
    // review turn does: settlement auto-fix reads it from there, and the
    // loop chain rule must only arm after a real dispatch.
    const activeState = harness.appendedStates.at(-1);
    const settleContext = activeState
      ? createReviewContext(context.cwd, harness, activeState, () => true, [report])
      : context;
    const messages = [{ role: "assistant", stopReason: "stop", content: report }];
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages }, settleContext);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, settleContext);
  }

  test("zero findings disarms without re-review", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    await finishWithReport(harness, context, REPORT_ZERO);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete", findingsCount: 0 });
    expect(harness.notifications.some((n) => n.message.includes("no findings"))).toBe(true);
    const sentAfterReview = harness.sentMessages.length;
    writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
    runGit(repoRoot, "add", "fix.txt");
    runGit(repoRoot, "commit", "-m", "fix");
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentAfterReview);
  });

  test("incomplete coverage disarms with a message", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "incomplete" });
    expect(harness.notifications.some((n) => n.message.includes("incomplete") && n.message.includes("--loop stopped"))).toBe(true);
    const sentAfter = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentAfter);
  });

  test("HEAD advanced dispatches a re-review and preserves intent", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop --nits", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    await finishWithReport(harness, context, REPORT_ONE);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete", findingsCount: 1 });
    const sentAfterReview = harness.sentMessages.length;
    writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
    runGit(repoRoot, "add", "fix.txt");
    runGit(repoRoot, "commit", "-m", "fix");
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentAfterReview + 1);
    const rereview = harness.sentMessages.at(-1) ?? "";
    expect(rereview.includes("Correlation marker")).toBe(true);
    expect(rereview.includes("Re-review")).toBe(true);
    expect(harness.appendedStates.at(-1)?.reviewIntent).toMatchObject({ nits: true });
  });

  test("truncated complete coverage disarms without arming a re-review", async () => {
    const { REVIEW_DIFF_TRUNCATED_SIGNAL } = await import("../internal/review-git-scope-guard.ts");
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    const tool = harness.tools.get("review_todo");
    if (!tool) throw new Error("review_todo was not registered.");
    const active = harness.appendedStates.at(-1);
    if (!active) throw new Error("No active checklist was persisted.");
    for (const [index, item] of active.items.entries()) {
      await tool.execute("tool-call", {
        action: "complete",
        id: item.id,
        ...(index === 0 ? { detail: `${REVIEW_DIFF_TRUNCATED_SIGNAL}: 1 file(s) truncated before the tail was fetched` } : {}),
      }, undefined, undefined, context);
    }
    await finishWithReport(harness, context, REPORT_ONE);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
    expect(harness.sentMessages.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
    expect(harness.notifications.some((n) => n.message.includes("incomplete diff coverage") && n.message.includes("--loop stopped"))).toBe(true);
    const sentAfterReview = harness.sentMessages.length;
    writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
    runGit(repoRoot, "add", "fix.txt");
    runGit(repoRoot, "commit", "-m", "fix");
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentAfterReview);
  });

  test("HEAD advanced dispatches a re-review and preserves deep and reviewer intent", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop --deep --reviewer", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    await finishWithReport(harness, context, REPORT_ONE);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete", findingsCount: 1 });
    const sentAfterReview = harness.sentMessages.length;
    writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
    runGit(repoRoot, "add", "fix.txt");
    runGit(repoRoot, "commit", "-m", "fix");
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentAfterReview + 1);
    expect(harness.appendedStates.at(-1)?.reviewIntent).toMatchObject({ deep: true, reviewer: true });
  });

  test("HEAD stuck disarms with fixes-not-applied", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    await finishWithReport(harness, context, REPORT_ONE);
    const sentAfterReview = harness.sentMessages.length;
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentAfterReview);
    expect(harness.notifications.some((n) => n.message.toLowerCase().includes("fixes not applied"))).toBe(true);
  });

  test("budget exhausted stops after 3 rounds", async () => {
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const { createReviewTodoState } = await import("../internal/review-todos.ts");
    const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
    const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--loop", context);
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    await finishWithReport(harness, context, REPORT_ONE);
    for (let i = 2; i <= 3; i++) {
      writeFileSync(join(repoRoot, `fix${i}.txt`), "fix\n");
      runGit(repoRoot, "add", `fix${i}.txt`);
      runGit(repoRoot, "commit", "-m", `fix${i}`);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
      const prompt = harness.sentMessages.at(-1);
      if (!prompt) throw new Error("Re-review was not dispatched.");
      await harness.lifecycle.get("before_agent_start")?.({ prompt, systemPrompt: "base" }, context);
      await emitSuccessfulReviewerFanout(harness, context);
      await completeEveryTodo(harness, context);
      await finishWithReport(harness, context, REPORT_ONE);
    }
    const sentBeforeFinalFix = harness.sentMessages.length;
    writeFileSync(join(repoRoot, "fix4.txt"), "fix\n");
    runGit(repoRoot, "add", "fix4.txt");
    runGit(repoRoot, "commit", "-m", "fix4");
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.sentMessages.length).toBe(sentBeforeFinalFix);
    expect(harness.notifications.some((n) => n.message.includes("budget exhausted"))).toBe(true);
  });

  test("HEAD advanced under --loop --pr dispatches an incremental re-review and preserves prNumber", async () => {
    const { chmodSync, mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { repoRoot } = createReviewRepository();
    writeReviewSettingsFile(repoRoot, { fix: { landing: "unstaged", autoFix: true } });
    const binDir = mkdtempSync(join(tmpdir(), "pi-loop-pr-gh-"));
    const ghPath = join(binDir, "gh");
    writeFileSync(
      ghPath,
      "#!/bin/sh\nif [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then echo '{\"title\":\"T\",\"body\":\"B\",\"baseRefName\":\"main\"}'; exit 0; fi\nexit 1\n",
    );
    chmodSync(ghPath, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;
    try {
      const { createReviewTodoState } = await import("../internal/review-todos.ts");
      const dummyScope = { repoRoot, branch: "review-b", mainSha: "m", headSha: "h", changedFiles: ["b.txt"] } as never;
      const harness = createExtensionHarness(createReviewTodoState("full", undefined, dummyScope, 1));
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", "--loop --pr 123", context);
      await emitSuccessfulReviewerFanout(harness, context);
      await completeEveryTodo(harness, context);
      await finishWithReport(harness, context, REPORT_ONE);
      const sentAfterReview = harness.sentMessages.length;
      writeFileSync(join(repoRoot, "fix.txt"), "fix\n");
      runGit(repoRoot, "add", "fix.txt");
      runGit(repoRoot, "commit", "-m", "fix");
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
      expect(harness.sentMessages.length).toBe(sentAfterReview + 1);
      const rereview = harness.sentMessages.at(-1) ?? "";
      expect(rereview).toContain("Re-review");
      expect(rereview).toContain("#123");
      expect(harness.appendedStates.at(-1)?.reviewIntent).toMatchObject({ prNumber: 123 });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
