import { describe, expect, test } from "bun:test";
import { writeReviewSettingsFile } from "../internal/review-agent-settings.ts";
import { REVIEW_TODO_ENTRY } from "../internal/review-todos.ts";
import {
  completeEveryTodo,
  createExtensionHarness,
  createReviewContext,
  createReviewRepository,
  emitSuccessfulReviewerFanout,
  startReviewTurn,
} from "./code-review-extension-harness.ts";

const REPORT = "## Findings\n1. issue (blocking): fix the leak\n";

async function runSettlement(repoRoot: string, settingsFix: { includeOptional: boolean; landing: "unstaged"; autoFix: boolean }, args: string, report?: string) {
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
    const { harness, sentBefore } = await runSettlement(repoRoot, { includeOptional: false, landing: "unstaged", autoFix: true }, "", REPORT);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(true);
  });

  test("--no-auto-fix skips settlement fix", async () => {
    const { repoRoot } = createReviewRepository();
    const { harness, sentBefore } = await runSettlement(repoRoot, { includeOptional: false, landing: "unstaged", autoFix: true }, "--no-auto-fix", REPORT);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
  });

  test("autoFix off never dispatches on settlement", async () => {
    const { repoRoot } = createReviewRepository();
    const { harness, sentBefore } = await runSettlement(repoRoot, { includeOptional: false, landing: "unstaged", autoFix: false }, "", REPORT);
    const dispatched = harness.sentMessages.slice(sentBefore);
    expect(dispatched.some((m) => m.includes("[pi-code-review] Apply review fixes."))).toBe(false);
  });
});
