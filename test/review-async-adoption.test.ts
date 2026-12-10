import { expect, test, describe, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  asyncFanoutPollMs,
  asyncFanoutWaitMs,
  collectInvalidAsyncEnvWarnings,
  findAsyncWorkflowCompletion,
  hasReviewerFanoutStarted,
  isReviewerFanoutOutstanding,
  readAsyncWorkflowResults,
} from "../internal/review-async-adoption.ts";
import { REVIEW_AGENT_NAMES, createReviewTodoState } from "../internal/review-todos.ts";
import {
  createExtensionHarness,
  createReviewContext,
  createReviewRepository,
  finishReviewTurn,
  reviewWorkflowInput,
  startReviewTurn,
  successfulReviewerResults,
  testRoot,
  workflowDetails,
} from "./code-review-extension-harness.ts";

const RUNTIME_AGENTS = Object.fromEntries(REVIEW_AGENT_NAMES.map((key, index) => [key, `pcr-test-${index}-${key}`]));

function backgroundNotify(children: Array<{ key: string; agent: string; status: string; outputArtifactPath?: string }>) {
  return {
    type: "custom_message",
    customType: "subagent-notify",
    content: "Background task completed: **workflow**",
    details: {
      runs: [
        {
          agent: "workflow",
          status: "completed",
          childRuns: children.map(({ key, agent, status, outputArtifactPath }) => ({
            workflowKey: key,
            agent,
            status,
            ...(outputArtifactPath === undefined ? {} : { outputArtifactPath }),
          })),
        },
      ],
    },
  };
}

function pendingState() {
  return createReviewTodoState(
    "full",
    undefined,
    { repoRoot: "/repo", mainSha: "m".repeat(40), headSha: "h".repeat(40), changedFiles: ["a.ts"] },
    123,
  );
}

describe("review async adoption", () => {
  const savedWait = process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
  afterEach(() => {
    if (savedWait === undefined) delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
    else process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = savedWait;
  });

  test("finds the latest complete background receipt for the active generation", () => {
    const keys = [...REVIEW_AGENT_NAMES];
    const complete = backgroundNotify(keys.map((key) => ({ key, agent: RUNTIME_AGENTS[key]!, status: "completed", outputArtifactPath: `/out/${key}.md` })));
    const foreign = backgroundNotify(keys.map((key) => ({ key, agent: `other-${key}`, status: "completed" })));
    const incremental = { type: "custom_message", customType: "subagent-incremental-child-notify", content: "child done" };
    expect(findAsyncWorkflowCompletion([complete, foreign], RUNTIME_AGENTS)?.children).toHaveLength(keys.length);
    expect(findAsyncWorkflowCompletion([complete], RUNTIME_AGENTS)?.children[0]).toMatchObject({ key: keys[0], agent: RUNTIME_AGENTS[keys[0]!] });
    expect(findAsyncWorkflowCompletion([incremental], RUNTIME_AGENTS)).toBeUndefined();
    expect(findAsyncWorkflowCompletion([], RUNTIME_AGENTS)).toBeUndefined();
    // Incomplete coverage never binds: one reviewer still running.
    const partial = backgroundNotify(keys.slice(1).map((key) => ({ key, agent: RUNTIME_AGENTS[key]!, status: "completed" })));
    expect(findAsyncWorkflowCompletion([partial], RUNTIME_AGENTS)).toBeUndefined();
    // Batched subagent-notify carrying multiple runs still matches later runs.
    const batched = {
      type: "custom_message",
      customType: "subagent-notify",
      content: "Batched background tasks",
      details: {
        runs: [
          {
            agent: "workflow",
            status: "completed",
            childRuns: keys.map((key) => ({ workflowKey: key, agent: `other-${key}`, status: "completed" })),
          },
          {
            agent: "workflow",
            status: "completed",
            childRuns: keys.map((key) => ({
              workflowKey: key,
              agent: RUNTIME_AGENTS[key]!,
              status: "completed",
              outputArtifactPath: `/out/${key}.md`,
            })),
          },
        ],
      },
    };
    expect(findAsyncWorkflowCompletion([batched], RUNTIME_AGENTS)?.children).toHaveLength(keys.length);
  });

  test("binds failed and error receipts instead of dropping them", () => {
    const keys = [...REVIEW_AGENT_NAMES];
    const failed = backgroundNotify(keys.map((key, index) => ({
      key,
      agent: RUNTIME_AGENTS[key]!,
      status: index % 2 === 0 ? "failed" : "error",
      outputArtifactPath: `/out/${key}.md`,
    })));
    const completion = findAsyncWorkflowCompletion([failed], RUNTIME_AGENTS);
    expect(completion?.children).toHaveLength(keys.length);
    const results = readAsyncWorkflowResults(completion!, () => "stale output");
    expect(results.every((result) => result.ok === false)).toBe(true);
    expect(results.every((result) => /failed|error/i.test(result.state))).toBe(true);
  });

  test("binds cancelled and stopped receipts instead of waiting out the budget", () => {
    const keys = [...REVIEW_AGENT_NAMES];
    const cancelled = backgroundNotify(keys.map((key, index) => ({
      key,
      agent: RUNTIME_AGENTS[key]!,
      status: index % 2 === 0 ? "cancelled" : "stopped",
    })));
    const completion = findAsyncWorkflowCompletion([cancelled], RUNTIME_AGENTS);
    expect(completion?.children).toHaveLength(keys.length);
    const results = readAsyncWorkflowResults(completion!, () => "must not be read");
    expect(results.every((result) => result.ok === false)).toBe(true);
  });

  test("completed run without an output path is a failure, never a silent pass", () => {
    const keys = [...REVIEW_AGENT_NAMES];
    const noPaths = backgroundNotify(keys.map((key) => ({ key, agent: RUNTIME_AGENTS[key]!, status: "completed" })));
    const completion = findAsyncWorkflowCompletion([noPaths], RUNTIME_AGENTS);
    expect(completion?.children).toHaveLength(keys.length);
    const results = readAsyncWorkflowResults(completion!, () => "must not be read");
    expect(results.every((result) => result.ok === false)).toBe(true);
  });

  test("reads persisted reviewer outputs and fails missing or failed runs", () => {
    const dir = mkdtempSync(join(testRoot, "async-adopt-"));
    writeFileSync(join(dir, "good.md"), "findings text");
    writeFileSync(join(dir, "empty.md"), "   \n");
    const completion = {
      children: [
        { key: "a", agent: "rt-a", status: "completed", outputArtifactPath: join(dir, "good.md") },
        { key: "b", agent: "rt-b", status: "completed", outputArtifactPath: join(dir, "empty.md") },
        { key: "c", agent: "rt-c", status: "completed", outputArtifactPath: join(dir, "missing.md") },
        { key: "d", agent: "rt-d", status: "failed" },
      ],
    };
    const results = readAsyncWorkflowResults(completion, (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    });
    expect(results.find((r) => r.key === "a")).toMatchObject({ ok: true, output: "findings text" });
    expect(results.find((r) => r.key === "b")).toMatchObject({ ok: false });
    expect(results.find((r) => r.key === "c")).toMatchObject({ ok: false });
    expect(results.find((r) => r.key === "d")).toMatchObject({ ok: false, state: "failed" });
  });

  test("fan-out is outstanding while rows are untouched and started once begun", () => {
    const keys = [...REVIEW_AGENT_NAMES];
    expect(isReviewerFanoutOutstanding(pendingState(), keys)).toBe(true);
    expect(hasReviewerFanoutStarted(pendingState(), keys)).toBe(false);
    const started = { ...pendingState(), items: pendingState().items.map((item) => ({ ...item })) };
    started.items.find((item) => item.id === keys[0])!.status = "in_progress";
    expect(isReviewerFanoutOutstanding(started, keys)).toBe(true);
    expect(hasReviewerFanoutStarted(started, keys)).toBe(true);
    const done = { ...pendingState(), items: pendingState().items.map((item) => ({ ...item })) };
    done.items.find((item) => item.id === keys[0])!.status = "completed";
    expect(isReviewerFanoutOutstanding(done, keys)).toBe(false);
    const blocked = { ...pendingState(), items: pendingState().items.map((item) => ({ ...item })) };
    blocked.items.find((item) => item.id === keys[0])!.status = "blocked";
    expect(isReviewerFanoutOutstanding(blocked, keys)).toBe(false);
    expect(isReviewerFanoutOutstanding(undefined, keys)).toBe(false);
    expect(isReviewerFanoutOutstanding({ ...pendingState(), active: false }, keys)).toBe(false);
  });

  test("async wait budget honors the override", () => {
    process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "42";
    expect(asyncFanoutWaitMs()).toBe(42);
    delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
    expect(asyncFanoutWaitMs()).toBeGreaterThan(0);
  });

  test("empty async wait override falls back to the default", () => {
    process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "";
    expect(asyncFanoutWaitMs()).toBeGreaterThan(0);
    delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
  });

  test("async-marked complete workflow results validate instead of being rejected", async () => {
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);

    const input = reviewWorkflowInput(context);
    const results = successfulReviewerResults();
    await harness.lifecycle.get("tool_result")?.({
      type: "tool_result",
      toolName: "subagent",
      input,
      // Detached transport markers with a complete mapped fan-out.
      details: { ...workflowDetails(results), asyncDir: "/tmp/detached-run", mode: "workflow", results },
      isError: false,
    }, context);

    expect(harness.notifications.some((n) => n.message.includes("Detached reviewer runs"))).toBe(false);
    const tool = harness.tools.get("review_todo");
    if (!tool) throw new Error("review_todo was not registered.");
    const state = harness.appendedStates.at(-1);
    if (!state) throw new Error("No active checklist was persisted.");
    for (const item of state.items) {
      await tool.execute("tool-call", { action: "complete", id: item.id }, undefined, undefined, context);
    }
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
  });

  test("settlement adopts a background completion instead of failing closed", async () => {
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    // The fan-out started: one reviewer row is in progress, no result yet.
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

    const input = reviewWorkflowInput(context);
    const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
    const dir = mkdtempSync(join(testRoot, "async-adopt-settle-"));
    const children = Object.entries(runtimeAgents).map(([key, agent]) => {
      const path = join(dir, `${key}.md`);
      writeFileSync(path, `${key} findings`);
      return { key, agent, status: "completed", outputArtifactPath: path };
    });
    const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [] }, notifyCtx);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);

    expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
    // Still open: the report turn has yet to publish.
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
    expect(harness.activeTools()).toContain("review_todo");
  });

  test("settlement adopts a single-lens background completion instead of waiting for all 7 lenses", async () => {
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "--quick", context);
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: "code-reviewer" }, undefined, undefined, context);

    const input = reviewWorkflowInput(context);
    const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
    const dir = mkdtempSync(join(testRoot, "async-adopt-single-"));
    const path = join(dir, "code-reviewer.md");
    writeFileSync(path, "code-reviewer findings");
    const children = [{ key: "code-reviewer", agent: runtimeAgents["code-reviewer"]!, status: "completed", outputArtifactPath: path }];
    const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [] }, notifyCtx);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);

    expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: true, mode: "single", agents: ["code-reviewer"] });
    expect(harness.activeTools()).toContain("review_todo");
  });

  test("settlement with an adopted report-bearing turn completes instead of re-arming the wait", async () => {
    const REPORT = "## Findings\n1. issue (blocking): adopted\n";
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    // The fan-out started: one reviewer row is in progress, no result yet.
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

    const input = reviewWorkflowInput(context);
    const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
    const dir = mkdtempSync(join(testRoot, "async-adopt-report-"));
    const children = Object.entries(runtimeAgents).map(([key, agent]) => {
      const path = join(dir, `${key}.md`);
      writeFileSync(path, `${key} findings`);
      return { key, agent, status: "completed", outputArtifactPath: path };
    });
    const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT }] }, notifyCtx);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);

    // The settled message already publishes the report, so adoption finishes
    // the turn instead of re-arming the bounded wait for a report turn.
    expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, findingsCount: 1 });
    expect(harness.activeTools()).not.toContain("review_todo");
  });

  test("failed background completion settles immediately on clean stop without escalating to terminal error", async () => {
    const REPORT = "## Findings\n1. issue (blocking): partial report\n";
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

    const input = reviewWorkflowInput(context);
    const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
    const dir = mkdtempSync(join(testRoot, "async-adopt-failed-"));
    const children = Object.entries(runtimeAgents).map(([key, agent], index) => {
      if (index === 0) {
        return { key, agent, status: "failed" };
      }
      const path = join(dir, `${key}.md`);
      writeFileSync(path, `${key} findings`);
      return { key, agent, status: "completed", outputArtifactPath: path };
    });
    const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT }] }, notifyCtx);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);

    const finalState = harness.appendedStates.at(-1);
    expect(finalState).toMatchObject({ active: false, outcome: "incomplete" });
    expect(finalState?.items.find((item) => item.id === REVIEW_AGENT_NAMES[0])).toMatchObject({
      status: "blocked",
      detail: expect.stringContaining("failed"),
    });
    expect(finalState?.items.find((item) => item.id === "report")).toMatchObject({ status: "completed" });
    expect(harness.notifications.some((n) => n.message.includes("Review turn failed"))).toBe(false);
  });

  test("normal-path adopted reportless turn stays open for the report turn instead of failing at 0ms", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.1";
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
      const REPORT = "## Findings\n1. issue (blocking): adopted\n";
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", "", context);
      const todo = harness.tools.get("review_todo");
      if (!todo) throw new Error("review_todo was not registered.");
      await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

      const input = reviewWorkflowInput(context);
      const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
      const dir = mkdtempSync(join(testRoot, "async-adopt-reportless-"));
      const children = Object.entries(runtimeAgents).map(([key, agent]) => {
        const path = join(dir, `${key}.md`);
        writeFileSync(path, `${key} findings`);
        return { key, agent, status: "completed", outputArtifactPath: path };
      });
      const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: "Waiting for background reviewers." }] }, notifyCtx);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);
      // Let the initial 0ms timer check run: it must wait, not fail closed.
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
      expect(harness.notifications.some((n) => n.message.includes("Review turn failed"))).toBe(false);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });

      // Follow-up report turn completes the review cleanly.
      for (const item of harness.appendedStates.at(-1)!.items) {
        if (item.id !== "report" && item.status !== "completed") {
          await todo.execute("tool-call", { action: "complete", id: item.id }, undefined, undefined, notifyCtx);
        }
      }
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: REPORT }] }, notifyCtx);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete", findingsCount: 1 });
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });

  test("normal-path adopted reportless turn fails closed once the budget expires", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.1";
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", "", context);
      const todo = harness.tools.get("review_todo");
      if (!todo) throw new Error("review_todo was not registered.");
      await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

      const input = reviewWorkflowInput(context);
      const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
      const dir = mkdtempSync(join(testRoot, "async-adopt-reportless-timeout-"));
      const children = Object.entries(runtimeAgents).map(([key, agent]) => {
        const path = join(dir, `${key}.md`);
        writeFileSync(path, `${key} findings`);
        return { key, agent, status: "completed", outputArtifactPath: path };
      });
      const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: "Waiting for background reviewers." }] }, notifyCtx);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });

      process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "0";
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(harness.notifications.some((n) => n.message.includes("no review report was published"))).toBe(true);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "incomplete" });
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });

  test("waiting fan-out keeps the turn open without a timeout note", async () => {
    // Default budget with a freshly started fan-out and no completion yet:
    // settlement must wait for the report turn, not fail closed.
    delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);

    expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
    expect(harness.notifications.some((n) => n.message.includes("did not complete"))).toBe(false);
    expect(harness.activeTools()).toContain("review_todo");
  });

  test("invalid async tuning warns instead of silently falling back", () => {
    expect(collectInvalidAsyncEnvWarnings({})).toEqual([]);
    expect(collectInvalidAsyncEnvWarnings({
      PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS: "60000",
      PI_CODE_REVIEW_TIMEOUT_SCALE: "2",
    })).toEqual([]);
    expect(collectInvalidAsyncEnvWarnings({ PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS: "5m" })).toHaveLength(1);
    expect(collectInvalidAsyncEnvWarnings({ PI_CODE_REVIEW_TIMEOUT_SCALE: "fast" })).toHaveLength(1);
    expect(collectInvalidAsyncEnvWarnings({
      PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS: "-1",
      PI_CODE_REVIEW_TIMEOUT_SCALE: "0",
    })).toHaveLength(2);
  });

  test("async fan-out poll interval honors scale with a floor", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      expect(asyncFanoutPollMs()).toBe(2000);
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.1";
      expect(asyncFanoutPollMs()).toBe(250);
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "3";
      expect(asyncFanoutPollMs()).toBe(6000);
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });

  test("normal-path waiting schedules a bounded re-poll instead of hanging", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.1";
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", "", context);
      const todo = harness.tools.get("review_todo");
      if (!todo) throw new Error("review_todo was not registered.");
      await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
      // Still open with no timeout note: the re-poll timer is now armed.
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
      expect(harness.notifications.some((n) => n.message.includes("did not complete"))).toBe(false);
      // Spend the budget: the re-poll must fail closed with the timeout note.
      process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "0";
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(harness.notifications.some((n) => n.message.includes("Background reviewer fan-out did not complete"))).toBe(true);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "incomplete" });
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });

  test("detached async with partial workflow results stays unsupported", async () => {
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    const input = { ...reviewWorkflowInput(context), async: true };
    const partial = successfulReviewerResults().slice(1);
    await harness.lifecycle.get("tool_result")?.({
      type: "tool_result",
      toolName: "subagent",
      input,
      details: { ...workflowDetails(partial), asyncDir: "/tmp/detached-run", mode: "workflow", results: partial },
      isError: false,
    }, context);
    // 6/7 keys must not count as covering the fan-out. Leave rows open
    // like a real detached run: the coverage failure must block validate
    // (and the report, which was never completed) instead of validating.
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)?.items.find((item) => item.id === "validate")).toMatchObject({
      status: "blocked",
      detail: expect.stringContaining("Detached reviewer runs are unsupported"),
    });
    expect(harness.appendedStates.at(-1)?.items.find((item) => item.id === "report")).toMatchObject({
      status: "blocked",
    });
  });

  test("settlement fails closed with a timeout note once the budget is spent", async () => {
    process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "0";
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    // The fan-out started but never delivers: budget is already spent.
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [] }, context);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);

    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "incomplete" });
    expect(harness.notifications.some((n) => n.message.includes("Background reviewer fan-out did not complete"))).toBe(true);
  });

  test("untouched fan-out settles immediately without waiting", async () => {
    // Even with an hour of budget, a fan-out that never started must not
    // wait: pollAsyncFanout returns "proceed" and settlement finishes.
    process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "3600000";
    try {
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", "", context);
      // No reviewer row is ever started: the fan-out never began.
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);

      expect(harness.notifications.some((n) => n.message.includes("Background reviewer fan-out did not complete"))).toBe(false);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: false });
    } finally {
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
    }
  });

  test("re-settlement adopts a completion that lands mid-wait", async () => {
    const { repoRoot } = createReviewRepository();
    const harness = createExtensionHarness(pendingState());
    const context = createReviewContext(repoRoot, harness);
    await startReviewTurn(harness, "code-review", "", context);
    const todo = harness.tools.get("review_todo");
    if (!todo) throw new Error("review_todo was not registered.");
    await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

    // No completion yet: settlement arms the bounded wait and stays open.
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
    expect(harness.notifications.some((n) => n.message.includes("did not complete"))).toBe(false);

    // The background fan-out delivers mid-wait: the next settlement
    // adopts it instead of failing closed, and the turn stays open for
    // the report turn.
    const input = reviewWorkflowInput(context);
    const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
    const dir = mkdtempSync(join(testRoot, "async-adopt-midwait-"));
    const children = Object.entries(runtimeAgents).map(([key, agent]) => {
      const path = join(dir, `${key}.md`);
      writeFileSync(path, `${key} findings`);
      return { key, agent, status: "completed", outputArtifactPath: path };
    });
    const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);
    await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [] }, notifyCtx);
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);

    expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
    expect(harness.notifications.some((n) => n.message.includes("did not complete"))).toBe(false);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
  });

  test("settlement timer adopts a completion that lands mid-wait", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.02";
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      // The timer holds this context, so pushing into the shared extras
      // simulates a branch notify arriving after the wait was armed.
      const branchExtras: unknown[] = [];
      const context = createReviewContext(repoRoot, harness, undefined, () => true, [], branchExtras);
      await startReviewTurn(harness, "code-review", "", context);
      const todo = harness.tools.get("review_todo");
      if (!todo) throw new Error("review_todo was not registered.");
      await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
      // Let the first timer check observe the still-running fan-out, then
      // deliver the completion before the re-poll fires.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const input = reviewWorkflowInput(context);
      const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
      const dir = mkdtempSync(join(testRoot, "async-adopt-timer-"));
      branchExtras.push(backgroundNotify(Object.entries(runtimeAgents).map(([key, agent]) => {
        const path = join(dir, `${key}.md`);
        writeFileSync(path, `${key} findings`);
        return { key, agent, status: "completed", outputArtifactPath: path };
      })));
      await new Promise((resolve) => setTimeout(resolve, 800));

      expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
      expect(harness.notifications.some((n) => n.message.includes("did not complete"))).toBe(false);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });
      await harness.lifecycle.get("session_shutdown")?.({ type: "session_shutdown" }, context);
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });

  test("failed-end adoption fails closed once the report-turn budget expires", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.1";
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      const context = createReviewContext(repoRoot, harness);
      await startReviewTurn(harness, "code-review", "", context);
      const todo = harness.tools.get("review_todo");
      if (!todo) throw new Error("review_todo was not registered.");
      await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);

      const input = reviewWorkflowInput(context);
      const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
      const dir = mkdtempSync(join(testRoot, "async-adopt-failed-end-timeout-"));
      const children = Object.entries(runtimeAgents).map(([key, agent]) => {
        const path = join(dir, `${key}.md`);
        writeFileSync(path, `${key} findings`);
        return { key, agent, status: "completed", outputArtifactPath: path };
      });
      const notifyCtx = createReviewContext(repoRoot, harness, undefined, () => true, [], [backgroundNotify(children)]);

      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [] }, notifyCtx);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, notifyCtx);
      expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });

      process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "0";
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(harness.notifications.some((n) => n.message.includes("no review report was published"))).toBe(true);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "incomplete" });
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });

  test("timer adoption fails closed once the report-turn budget expires", async () => {
    const savedScale = process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
    try {
      process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = "0.02";
      delete process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS;
      const { repoRoot } = createReviewRepository();
      const harness = createExtensionHarness(pendingState());
      const branchExtras: unknown[] = [];
      const context = createReviewContext(repoRoot, harness, undefined, () => true, [], branchExtras);
      await startReviewTurn(harness, "code-review", "", context);
      const todo = harness.tools.get("review_todo");
      if (!todo) throw new Error("review_todo was not registered.");
      await todo.execute("tool-call", { action: "start", id: REVIEW_AGENT_NAMES[0] }, undefined, undefined, context);
      await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, context);
      await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
      await new Promise((resolve) => setTimeout(resolve, 150));

      const input = reviewWorkflowInput(context);
      const runtimeAgents = input.args.runtimeAgents as Record<string, string>;
      const dir = mkdtempSync(join(testRoot, "async-adopt-timer-timeout-"));
      branchExtras.push(backgroundNotify(Object.entries(runtimeAgents).map(([key, agent]) => {
        const path = join(dir, `${key}.md`);
        writeFileSync(path, `${key} findings`);
        return { key, agent, status: "completed", outputArtifactPath: path };
      })));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(harness.notifications.some((n) => n.message.includes("Adopted the background reviewer fan-out"))).toBe(true);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: true });

      process.env.PI_CODE_REVIEW_ASYNC_FANOUT_WAIT_MS = "0";
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(harness.notifications.some((n) => n.message.includes("no review report was published"))).toBe(true);
      expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "incomplete" });
    } finally {
      if (savedScale === undefined) delete process.env.PI_CODE_REVIEW_TIMEOUT_SCALE;
      else process.env.PI_CODE_REVIEW_TIMEOUT_SCALE = savedScale;
    }
  });
});
