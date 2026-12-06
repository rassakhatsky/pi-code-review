import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };
import { classifyReviewerReceipt } from "../internal/review-outcome.ts";

const workflow = readFileSync(new URL("../internal/code-review-workflow.md", import.meta.url), "utf8");
const workflowScript = readFileSync(new URL("../internal/code-review-workflow.js", import.meta.url), "utf8");

type WorkflowTask = {
  key: string;
  label: string;
  agent: string;
  task: string;
  async: boolean;
};

type WorkflowResult = {
  key?: string;
  workflowKey?: string;
  ok?: boolean;
  success?: boolean;
  state?: string;
  output?: string;
  error?: string;
  reason?: string;
  message?: string;
  stopped?: boolean;
  detached?: boolean;
  exitCode?: number;
  terminalOutcome?: unknown;
};

type WorkflowRuns = {
  all: (tasks: WorkflowTask[]) => Promise<WorkflowResult[]>;
};

type WorkflowFunction = (args: Record<string, unknown>, runs: WorkflowRuns) => Promise<unknown>;

const runtimeAgentNames = {
  "code-reviewer": "runtime-code-reviewer",
  "code-simplifier": "runtime-code-simplifier",
  "comment-analyzer": "runtime-comment-analyzer",
  "pr-test-analyzer": "runtime-pr-test-analyzer",
  "silent-failure-hunter": "runtime-silent-failure-hunter",
  "type-design-analyzer": "runtime-type-design-analyzer",
  "scale-lean-reviewer": "runtime-scale-lean-reviewer",
} as const;

const validScopeArgs = {
  branch: "feature/review",
  mergeBase: "merge-base",
  head: "head-sha",
  changedFiles: ["src/a.ts"],
  diffDelivery: "inline",
  summary: "test summary",
  reviewerLenses: Object.fromEntries(reviewerConfig.reviewerKeys.map((key) => [`${key}`, `Lens for ${key}`])),
  reviewerStates: {
    failure: [...reviewerConfig.failureStates],
    success: [...reviewerConfig.successStates],
  },
  // Keep retry-backoff tests fast; production defaults to [2000, 5000].
  retryBackoffMs: [0, 0],
};

function createWorkflowFunction(): WorkflowFunction {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...parameters: string[]
  ) => WorkflowFunction;
  return new AsyncFunction("args", "runs", workflowScript);
}

describe("code review workflow delegation", () => {
  test("uses the file-backed workflow fan-out API", () => {
    expect(workflow).toContain("workflow: $WORKFLOW_SCRIPT_PATH");
    expect(workflow).toContain("file-backed workflow API");
    expect(workflow).toContain("context: \"fresh\"");
    expect(workflow).toContain("async: false");
    expect(workflow).toContain("Omit `action` on this execution call");
    expect(workflow).toContain("top-level call itself must be foreground");
    expect(workflow).toContain("verbatim from the Resolved review scope block");
    expect(workflow).toContain("runtimeAgents");
    expect(workflow).toContain("Do not include a workflow code block");
    expect(workflowScript).toContain("let results;");
    expect(workflowScript).toContain("results = await runs.all(");
    expect(workflowScript).toContain("args?.runtimeAgents");
    expect(workflowScript).toContain("const selectedChecklistId");
    expect(workflowScript).toContain("const passesToRun = isFullReview");
    expect(workflowScript).toContain('const fullReviewSelection = "full"');
    expect(workflowScript).toContain("return finalResults.map");
    expect(workflowScript).not.toContain("$SELECTED_CHECKLIST_ID");
    expect(workflowScript).not.toContain("$SELECTED_RUNTIME_AGENT");
    expect(workflowScript).not.toContain("$RUNTIME_");
    expect(workflow).toContain('non-empty sentinel `"full"`');
    expect(workflow).not.toContain("empty strings in full mode");
    expect(workflow).not.toContain("workflowScript");
    expect(workflow).not.toContain("workflowScriptPath");
    expect(workflow).not.toContain("```typescript\nsubagent");
    expect(workflowScript).not.toContain("tasks: reviewerPasses");
    expect(workflowScript).not.toContain("concurrency: reviewerPasses.length");
  });

  test("keeps the file-backed workflow script syntactically valid", () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => Function;
    expect(() => new AsyncFunction(workflowScript)).not.toThrow();
  });

  test("defaults to dropping nitpicks unless --nits is enabled", () => {
    expect(workflow).toContain("$NITS_MODE_DIRECTIVE");
    expect(workflow).toContain("Nitpicks are omitted by default");
    expect(workflow).toContain("When nitpicks are enabled");
  });

  test("supports --deep bounded-history lookup per finding", () => {
    expect(workflow).toContain("$DEEP_MODE_DIRECTIVE");
    expect(workflow).toContain("Validation pass for each unique issue");
  });

  test("supports --reviewer author comments after the report", () => {
    expect(workflow).toContain("$REVIEWER_MODE_DIRECTIVE");
    expect(workflow).toContain("Comments for the author (reviewer mode only)");
  });

  test("instructs paginated review_diff until truncated is false", () => {
    expect(workflow).toContain("follow paginated pages until `truncated` is false");
    expect(workflow).toContain("offset`/`nextOffset");
  });

  test("defines nothing about fix mode in the review workflow prompt", () => {
    // Fix turns are dispatched as plain user messages, so the workflow prompt is never injected for them.
    expect(workflow).not.toContain("Fix mode (--fix)");
  });

  test("instructs incremental re-review and reports the findings count", () => {
    expect(workflow).toContain("BEGIN NEW COMMITS DIFF");
    expect(workflow).toContain("prioritize that new-commits diff");
    expect(workflow).toContain("re-report earlier findings only if still present");
    expect(workflow).toContain("pass `detail` as the decimal count of all comments listed under **Findings**");
  });

  test("keeps every actionable comment in a single Findings section", () => {
    expect(workflow).not.toContain("Optional feedback");
    expect(workflow).not.toContain("note (non-blocking)");
    expect(workflow).toContain("Place every `issue`, `todo`, `suggestion`, and `nitpick` comment under **Findings**");
    expect(workflow).toContain("For every comment listed under **Findings**");
    expect(workflow).toContain("a plain number such as `7`");
    expect(workflowScript).not.toContain("note for context");
  });

  test("specifies committable suggestion blocks for small self-contained fixes", () => {
    expect(workflow).toContain("at most 5 lines");
    expect(workflow).toContain("fenced `suggestion` block");
    expect(workflow).toContain("Never emit a suggestion block unless applying it fully fixes the issue.");
  });

  test("treats extension-provided PR context as author intent, not ground truth", () => {
    expect(workflow).toContain("PR intent is provided by the extension");
    expect(workflow).toContain("treat it as author intent, not ground truth");
    expect(workflow).toContain("PR context");
  });

  test("declares review guard topics that are explicitly out of scope", () => {
    expect(workflow).toContain("explicitly **out of scope**");
    expect(workflow).toContain("git branch");
    expect(workflow).toContain("git config");
    expect(workflow).toContain("git stash");
    expect(workflow).toContain("ordinary shell redirections");
    expect(workflow).toContain("routine diagnostic probes");
    expect(workflow).toContain("opaque shell wrappers/evaluation and command substitution");
    expect(workflow).toContain("unresolved executables");
    expect(workflow).toContain("Bash remains available");
    expect(workflow).toContain("not a security or policy gate");
    expect(workflow).toContain("README enumerates every workflow-level guard block");
    expect(workflowScript).toContain("Do not report these as issues.");
  });

  test("covers every configured reviewer with a dedicated lens", () => {
    // Every reviewer key needs an extension-owned lens in args; the script
    // fails fast instead of silently falling back to a generic lens.
    expect(workflowScript).toContain("missing non-empty lens");
  });

  test("uses parent-provided reviewer lenses and fails fast when absent", async () => {
    // The extension owns lens wording (REVIEW_AGENT_SPECS) and always passes
    // it in args; the script has no fallback copy for older callers.
    expect(workflowScript).not.toContain("reviewerLensesFallback");
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed" }));
      },
    };
    const runWorkflow = createWorkflowFunction();
    await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      reviewerLenses: Object.fromEntries(reviewerConfig.reviewerKeys.map((key) => [key, `Lens for ${key}`])),
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs);
    expect(calls[0]?.[0]?.task).toContain("Lens for code-reviewer");
  });

  test("rejects reviewer runs without parent-provided lenses", async () => {
    const runs: WorkflowRuns = {
      all: async (tasks) => tasks.map(({ key }) => ({ key, ok: true, state: "completed" })),
    };
    const runWorkflow = createWorkflowFunction();
    const { reviewerLenses: _, ...argsWithoutLenses } = validScopeArgs;
    let missingError: unknown;
    try {
      await runWorkflow({
        ...argsWithoutLenses,
        runtimeAgents: runtimeAgentNames,
        selectedChecklistId: "full",
        selectedRuntimeAgent: "full",
      }, runs);
    } catch (error) {
      missingError = error;
    }
    expect(String(missingError)).toContain("reviewerLenses");
    let partialError: unknown;
    try {
      await runWorkflow({
        ...validScopeArgs,
        runtimeAgents: runtimeAgentNames,
        reviewerLenses: Object.fromEntries(
          reviewerConfig.reviewerKeys.filter((key) => key !== "code-reviewer").map((key) => [key, `Lens for ${key}`]),
        ),
        selectedChecklistId: "full",
        selectedRuntimeAgent: "full",
      }, runs);
    } catch (error) {
      partialError = error;
    }
    expect(String(partialError)).toContain("code-reviewer");
  });

  test("executes the full reviewer fan-out and projects results", async () => {
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        return tasks.map(({ key }) => ({
          key,
          ok: true,
          state: "completed",
          output: `output:${key}`,
          error: undefined,
          stopped: false,
          detached: false,
          terminalOutcome: { state: "complete" },
        }));
      },
    };
    const runWorkflow = createWorkflowFunction();
    const result = await runWorkflow({
      branch: "feature/review",
      mergeBase: "merge-base",
      head: "head-sha",
      changedFiles: ["src/a.ts", "src/b.ts"],
      diffDelivery: "inline",
      summary: "test summary",
      runtimeAgents: runtimeAgentNames,
      reviewerLenses: Object.fromEntries(reviewerConfig.reviewerKeys.map((key) => [key, `Lens for ${key}`])),
      reviewerStates: {
        failure: [...reviewerConfig.failureStates],
        success: [...reviewerConfig.successStates],
      },
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs);

    expect(calls).toHaveLength(1);
    const tasks = calls[0]!;
    expect(tasks.map(({ key }) => key)).toEqual([
      "code-reviewer",
      "code-simplifier",
      "comment-analyzer",
      "pr-test-analyzer",
      "silent-failure-hunter",
      "type-design-analyzer",
      "scale-lean-reviewer",
    ]);
    expect(tasks.map(({ agent }) => agent)).toEqual(Object.values(runtimeAgentNames));
    expect(tasks.every(({ async }) => async === false)).toBe(true);
    expect(tasks.every(({ task }) => task.startsWith("Return findings only."))).toBe(true);
    expect(tasks.every(({ task }) => task.includes("Always call the review_diff tool once for each changed file"))).toBe(true);
    expect(tasks.every(({ task }) => task.includes("until details.truncated is false"))).toBe(true);
    expect(tasks[0]?.task).toContain("Branch: feature/review");
    expect(tasks[0]?.task).toContain("Merge-base: merge-base");
    expect(tasks[0]?.task).toContain("src/a.ts\nsrc/b.ts");
    expect(tasks[0]?.task).toContain("Change summary:\ntest summary");
    expect(result).toEqual(tasks.map(({ key }) => ({
      key,
      ok: true,
      state: "completed",
      output: `output:${key}`,
      error: undefined,
      stopped: false,
      detached: false,
      terminalOutcome: { state: "complete" },
    })));
  });

  test("retries only failed reviewer passes and preserves successful receipts", async () => {
    const calls: WorkflowTask[][] = [];
    const failedKey = "comment-analyzer";
    const launchedKeys = new Set<string>();
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        for (const { key } of tasks) {
          if (launchedKeys.has(key)) throw new Error(`Workflow key '${key}' is already in use.`);
          launchedKeys.add(key);
        }
        return tasks.map(({ key }) => key === failedKey && calls.length === 1
          ? {
            key,
            ok: false,
            state: "failed",
            output: "transient failure",
            error: "provider unavailable",
          }
          : {
            key,
            ok: true,
            state: "completed",
            output: `output:${key}`,
          });
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toHaveLength(7);
    expect(calls[1]?.map(({ key }) => key)).toEqual([`${failedKey}-retry-1`]);
    expect(result).toHaveLength(7);
    expect((result as WorkflowResult[]).find((receipt) => receipt.key === failedKey)).toMatchObject({
      key: failedKey,
      ok: true,
      state: "completed",
    });
  });

  test("retries each reviewer after initial fan-out rejection", async () => {
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          throw new Error("aggregate provider unavailable");
        }
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as Array<Record<string, unknown>>;

    expect(calls).toHaveLength(8);
    expect(calls[0]).toHaveLength(7);
    // Sequential retries: one lens per runs.all call so a 429 burst cannot repeat.
    expect(calls.slice(1).map((tasks) => tasks.length)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(calls.slice(1).map(([task]) => task?.key)).toEqual([
      "code-reviewer-retry-1",
      "code-simplifier-retry-1",
      "comment-analyzer-retry-1",
      "pr-test-analyzer-retry-1",
      "silent-failure-hunter-retry-1",
      "type-design-analyzer-retry-1",
      "scale-lean-reviewer-retry-1",
    ]);
    expect(result).toHaveLength(7);
    expect(result.every((receipt) => receipt.ok === true)).toBe(true);
  });

  test("retains reviewer-specific failures after initial fan-out rejection and retry failure", async () => {
    const unavailableKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === unavailableKey
            ? { key, ok: false, state: "failed", error: "provider unavailable" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        throw new Error("reviewer unavailable");
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as Array<Record<string, unknown>>;

    expect(calls).toHaveLength(3);
    expect(calls.slice(1).map((tasks) => tasks.map(({ key }) => key))).toEqual([
      [`${unavailableKey}-retry-1`],
      [`${unavailableKey}-retry-2`],
    ]);
    expect(result).toHaveLength(7);
    expect(result.find((receipt) => receipt.key === unavailableKey)).toMatchObject({
      key: unavailableKey,
      ok: false,
      state: "failed",
      // Genuine first-attempt receipt survives a failed retry fan-out.
      error: "provider unavailable",
    });
    expect(result.filter((receipt) => receipt.ok === true)).toHaveLength(6);
  });

  test("retains a keyed failure when an absent reviewer retry exposes no receipt", async () => {
    const missingKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (calls.length === 1) {
          return tasks
            .filter(({ key }) => key !== missingKey)
            .map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
        }
        return [];
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as Array<Record<string, unknown>>;

    expect(calls).toHaveLength(3);
    expect(result).toHaveLength(7);
    expect(result.find((receipt) => receipt.key === missingKey)).toMatchObject({
      key: missingKey,
      ok: false,
      state: "failed",
      error: `Reviewer retry returned no receipt for '${missingKey}'.`,
    });
  });

  test("retains a keyed retry error when an absent reviewer retry throws", async () => {
    const missingKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (calls.length === 1) {
          return tasks
            .filter(({ key }) => key !== missingKey)
            .map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
        }
        throw new Error("provider unavailable");
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as Array<Record<string, unknown>>;

    expect(calls).toHaveLength(3);
    expect(result).toHaveLength(7);
    expect(result.find((receipt) => receipt.key === missingKey)).toMatchObject({
      key: missingKey,
      ok: false,
      state: "failed",
      error: "Reviewer retry failed: provider unavailable",
    });
  });

  test("runs retries sequentially with concurrency 1", async () => {
    const failedKeys = ["code-reviewer", "comment-analyzer", "scale-lean-reviewer"];
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    let inFlight = 0;
    let maxRetryConcurrency = 0;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => failedKeys.includes(key)
            ? { key, ok: false, state: "failed", error: "429 concurrency limit" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        inFlight += 1;
        maxRetryConcurrency = Math.max(maxRetryConcurrency, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];

    expect(calls).toHaveLength(1 + failedKeys.length);
    expect(calls.slice(1).every((tasks) => tasks.length === 1)).toBe(true);
    expect(maxRetryConcurrency).toBe(1);
    expect(result).toHaveLength(7);
    expect(result.every((receipt) => receipt.ok === true)).toBe(true);
  });

  test("retries only still-failed lenses in the second round", async () => {
    const earlyKey = "code-reviewer";
    const lateKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === earlyKey || key === lateKey
            ? { key, ok: false, state: "failed", error: "rate limited" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        return tasks.map(({ key }) => key === `${lateKey}-retry-1`
          ? { key, ok: false, state: "failed", error: "rate limited" }
          : { key, ok: true, state: "completed", output: `output:${key}` });
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];

    expect(calls.slice(1).map(([task]) => task?.key)).toEqual([
      `${earlyKey}-retry-1`,
      `${lateKey}-retry-1`,
      `${lateKey}-retry-2`,
    ]);
    expect(result).toHaveLength(7);
    expect(result.find((receipt) => receipt.key === earlyKey)?.output).toBe(`output:${earlyKey}-retry-1`);
    expect(result.find((receipt) => receipt.key === lateKey)?.output).toBe(`output:${lateKey}-retry-2`);
  });

  test("exhausted retries preserve successful lenses and the failed receipt", async () => {
    const failedKey = "silent-failure-hunter";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === failedKey
            ? { key, ok: false, state: "failed", error: "initial rate limit" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        return tasks.map(({ key }) => ({ key, ok: false, state: "failed", error: `rate limited (${key})` }));
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];

    expect(calls.slice(1).map(([task]) => task?.key)).toEqual([
      `${failedKey}-retry-1`,
      `${failedKey}-retry-2`,
    ]);
    expect(result).toHaveLength(7);
    expect(result.filter((receipt) => receipt.ok === true)).toHaveLength(6);
    expect(result.find((receipt) => receipt.key === failedKey)).toMatchObject({
      key: failedKey,
      ok: false,
      state: "failed",
      error: `rate limited (${failedKey}-retry-2)`,
    });
  });

  test("keeps a genuine receipt when one retry throws and still retries other lenses", async () => {
    const throwingKey = "code-reviewer";
    const recoveringKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === throwingKey || key === recoveringKey
            ? { key, ok: false, state: "failed", error: `initial failure ${key}` }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        if (tasks[0]?.key?.startsWith(throwingKey)) throw new Error("provider unavailable");
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];

    // Round 1: throwing lens throws, the other failed lens is still retried.
    // Round 2: only the throwing lens is still failed, and its genuine
    // first-attempt receipt survives the second throw.
    expect(calls.slice(1).map(([task]) => task?.key)).toEqual([
      `${throwingKey}-retry-1`,
      `${recoveringKey}-retry-1`,
      `${throwingKey}-retry-2`,
    ]);
    expect(result).toHaveLength(7);
    expect(result.find((receipt) => receipt.key === throwingKey)).toMatchObject({
      key: throwingKey,
      ok: false,
      state: "failed",
      error: `initial failure ${throwingKey}`,
    });
    expect(result.find((receipt) => receipt.key === recoveringKey)?.output).toBe(`output:${recoveringKey}-retry-1`);
  });

  test("waits retryBackoffMs before each retry round and skips waits when all lenses succeed", async () => {
    const failingKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === failingKey
            ? { key, ok: false, state: "failed", error: "rate limited" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        return tasks.map(({ key }) => key === `${failingKey}-retry-1`
          ? { key, ok: false, state: "failed", error: "rate limited" }
          : { key, ok: true, state: "completed", output: `output:${key}` });
      },
    };
    const runWorkflow = createWorkflowFunction();
    const selectionArgs = {
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    };

    const startedAt = Date.now();
    await runWorkflow({ ...selectionArgs, retryBackoffMs: [10, 20] }, runs);
    const elapsed = Date.now() - startedAt;

    expect(calls).toHaveLength(3);
    expect(elapsed).toBeGreaterThanOrEqual(25);

    const noRetryCalls: WorkflowTask[][] = [];
    const noRetryRuns: WorkflowRuns = {
      all: async (tasks) => {
        noRetryCalls.push(tasks);
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const noRetryStart = Date.now();
    await runWorkflow({ ...selectionArgs, retryBackoffMs: [1000, 1000] }, noRetryRuns);

    expect(noRetryCalls).toHaveLength(1);
    expect(Date.now() - noRetryStart).toBeLessThan(500);
  });

  test("preserves duplicate expected reviewer receipts", async () => {
    const duplicateKey = "comment-analyzer";
    const runs: WorkflowRuns = {
      all: async (tasks) => [
        ...tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` })),
        { key: duplicateKey, ok: true, state: "completed", output: "duplicate output" },
      ],
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as Array<Record<string, unknown>>;

    const duplicateReceipts = result.filter((receipt) => receipt.key === duplicateKey);
    expect(result).toHaveLength(8);
    expect(duplicateReceipts).toHaveLength(2);
    expect(duplicateReceipts.map((receipt) => receipt.output)).toEqual([
      `output:${duplicateKey}`,
      "duplicate output",
    ]);
  });

  test("preserves duplicate receipts returned by a reviewer retry", async () => {
    const duplicateKey = "comment-analyzer";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === duplicateKey
            ? { key, ok: false, state: "failed", error: "transient failure" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        const retryKey = `${duplicateKey}-retry-1`;
        return [
          { key: retryKey, ok: true, state: "completed", output: "retry output" },
          { key: retryKey, ok: true, state: "completed", output: "retry duplicate output" },
        ];
      },
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as Array<Record<string, unknown>>;

    expect(calls).toHaveLength(2);
    const duplicateReceipts = result.filter((receipt) => receipt.key === duplicateKey);
    expect(result).toHaveLength(8);
    expect(duplicateReceipts.map((receipt) => receipt.output)).toEqual(["retry output"]);
    expect(result.find((receipt) => receipt.key === `${duplicateKey}-retry-1`)).toMatchObject({
      output: "retry duplicate output",
    });
  });

  test("normalizes production-shaped child receipts", async () => {
    const runs: WorkflowRuns = {
      all: async (tasks) => tasks.map(({ key }) => ({
        workflowKey: key,
        exitCode: 0,
        output: `output:${key}`,
      })),
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      branch: "feature/review",
      mergeBase: "merge-base",
      head: "head-sha",
      changedFiles: ["src/a.ts"],
      diffDelivery: "inline",
      summary: "test summary",
      runtimeAgents: runtimeAgentNames,
      reviewerLenses: Object.fromEntries(reviewerConfig.reviewerKeys.map((key) => [key, `Lens for ${key}`])),
      reviewerStates: {
        failure: [...reviewerConfig.failureStates],
        success: [...reviewerConfig.successStates],
      },
      selectedChecklistId: "code-reviewer",
      selectedRuntimeAgent: runtimeAgentNames["code-reviewer"],
    }, runs);

    expect(result).toEqual([{
      key: "code-reviewer",
      ok: true,
      state: undefined,
      output: "output:code-reviewer",
      error: undefined,
      stopped: undefined,
      detached: undefined,
      terminalOutcome: undefined,
      exitCode: 0,
    }]);
  });

  test("normalizes direct reviewer diagnostics into the projected error", async () => {
    const runs: WorkflowRuns = {
      all: async (tasks) => tasks.map(({ key }) => ({
        workflowKey: key,
        exitCode: 1,
        reason: "model unavailable",
        message: "provider fallback message",
      })),
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "code-reviewer",
      selectedRuntimeAgent: runtimeAgentNames["code-reviewer"],
    }, runs);

    expect(result).toEqual([{
      key: "code-reviewer",
      ok: false,
      state: undefined,
      output: undefined,
      error: "model unavailable",
      stopped: undefined,
      detached: undefined,
      terminalOutcome: undefined,
      exitCode: 1,
    }]);
  });

  test("rejects malformed review scope arguments before fan-out", async () => {
    const malformedScopes = [
      { branch: "" },
      { mergeBase: 42 },
      { head: null },
      { diffDelivery: [] },
      { summary: "   " },
      { changedFiles: [] },
      { changedFiles: ["   "] },
      { changedFiles: [42] },
    ];

    for (const malformedScope of malformedScopes) {
      const calls: WorkflowTask[][] = [];
      const runs: WorkflowRuns = {
        all: async (tasks) => {
          calls.push(tasks);
          return [];
        },
      };
      const runWorkflow = createWorkflowFunction();
      let error: unknown;
      try {
        await runWorkflow({
          ...validScopeArgs,
          ...malformedScope,
          runtimeAgents: runtimeAgentNames,
          selectedChecklistId: "full",
          selectedRuntimeAgent: "full",
        }, runs);
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("Invalid reviewer scope argument");
      expect(calls).toHaveLength(0);
    }
  });

  test("rejects incomplete runtime mappings before fan-out", async () => {
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        return [];
      },
    };
    const runWorkflow = createWorkflowFunction();
    const incompleteRuntimeAgents = {
      ...runtimeAgentNames,
      "type-design-analyzer": "",
    };

    let error: unknown;
    try {
      await runWorkflow({
        ...validScopeArgs,
        runtimeAgents: incompleteRuntimeAgents,
        selectedChecklistId: "full",
        selectedRuntimeAgent: "full",
      }, runs);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("Invalid reviewer runtime mapping");
    expect(calls).toHaveLength(0);
  });

  test("allows duplicate runtime agent names and fans out", async () => {
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const runWorkflow = createWorkflowFunction();
    const duplicateRuntimeAgents = {
      ...runtimeAgentNames,
      "code-simplifier": runtimeAgentNames["code-reviewer"],
    };
    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: duplicateRuntimeAgents,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(7);
    // Same agent serves two lenses, tasks stay distinct by key/lens text.
    const sharedAgent = runtimeAgentNames["code-reviewer"];
    const sharedTasks = calls[0]?.filter((task) => task.agent === sharedAgent) ?? [];
    expect(sharedTasks).toHaveLength(2);
    expect(sharedTasks.map((task) => task.key).sort()).toEqual(["code-reviewer", "code-simplifier"]);
    expect(sharedTasks.find((task) => task.key === "code-reviewer")?.task).toContain("Checklist ID: code-reviewer");
    expect(sharedTasks.find((task) => task.key === "code-simplifier")?.task).toContain("Checklist ID: code-simplifier");
    expect(sharedTasks[0]?.task).not.toEqual(sharedTasks[1]?.task);
    expect(result).toHaveLength(7);
    expect(result.every((receipt) => receipt.ok === true)).toBe(true);
    expect(result.find((receipt) => receipt.key === "code-reviewer")?.output).toBe("output:code-reviewer");
    expect(result.find((receipt) => receipt.key === "code-simplifier")?.output).toBe("output:code-simplifier");
  });

  test("retries only the failed duplicate-agent pass by key", async () => {
    const failedKey = "code-simplifier";
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => key === failedKey
            ? { key, ok: false, state: "failed", error: "transient failure" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const runWorkflow = createWorkflowFunction();
    const duplicateRuntimeAgents = {
      ...runtimeAgentNames,
      "code-simplifier": runtimeAgentNames["code-reviewer"],
    };
    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: duplicateRuntimeAgents,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];
    expect(calls).toHaveLength(2);
    expect(calls[1]?.map(({ key }) => key)).toEqual([`${failedKey}-retry-1`]);
    expect(calls[1]?.[0]?.agent).toBe(duplicateRuntimeAgents[failedKey]);
    expect(result).toHaveLength(7);
    expect(result.find((receipt) => receipt.key === failedKey)).toMatchObject({
      key: failedKey,
      ok: true,
      state: "completed",
    });
    expect(result.find((receipt) => receipt.key === failedKey)?.output).toBe(`output:${failedKey}-retry-1`);
    expect(result.find((receipt) => receipt.key === "code-reviewer")?.ok).toBe(true);
    expect(result.find((receipt) => receipt.key === "code-reviewer")?.output).toBe("output:code-reviewer");
  });

  test("retries both failed duplicate-agent passes by key", async () => {
    const failedKeys = ["code-reviewer", "code-simplifier"];
    const calls: WorkflowTask[][] = [];
    let initialFanout = true;
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        if (initialFanout) {
          initialFanout = false;
          return tasks.map(({ key }) => failedKeys.includes(key)
            ? { key, ok: false, state: "failed", error: "transient failure" }
            : { key, ok: true, state: "completed", output: `output:${key}` });
        }
        return tasks.map(({ key }) => ({ key, ok: true, state: "completed", output: `output:${key}` }));
      },
    };
    const runWorkflow = createWorkflowFunction();
    const duplicateRuntimeAgents = {
      ...runtimeAgentNames,
      "code-simplifier": runtimeAgentNames["code-reviewer"],
    };
    const result = await runWorkflow({
      ...validScopeArgs,
      runtimeAgents: duplicateRuntimeAgents,
      selectedChecklistId: "full",
      selectedRuntimeAgent: "full",
    }, runs) as WorkflowResult[];
    expect(calls).toHaveLength(3);
    expect(calls.slice(1).map(([task]) => task?.key).sort()).toEqual([
      "code-reviewer-retry-1",
      "code-simplifier-retry-1",
    ]);
    for (const [retryTask] of calls.slice(1)) {
      expect(retryTask?.agent).toBe(duplicateRuntimeAgents["code-reviewer"]);
    }
    expect(result).toHaveLength(7);
    for (const key of failedKeys) {
      expect(result.find((receipt) => receipt.key === key)).toMatchObject({ key, ok: true, state: "completed" });
      expect(result.find((receipt) => receipt.key === key)?.output).toBe(`output:${key}-retry-1`);
    }
  });

  test("rejects missing or mismatched reviewer selections before fan-out", async () => {
    const selections = [
      { selectedChecklistId: "", selectedRuntimeAgent: "" },
      { selectedChecklistId: "code-reviewer", selectedRuntimeAgent: "" },
      { selectedChecklistId: "full", selectedRuntimeAgent: runtimeAgentNames["code-reviewer"] },
      { selectedChecklistId: "code-reviewer", selectedRuntimeAgent: "wrong-runtime-agent" },
    ];

    for (const selection of selections) {
      const calls: WorkflowTask[][] = [];
      const runs: WorkflowRuns = {
        all: async (tasks) => {
          calls.push(tasks);
          return [];
        },
      };
      const runWorkflow = createWorkflowFunction();
      let error: unknown;
      try {
        await runWorkflow({
          ...validScopeArgs,
          runtimeAgents: runtimeAgentNames,
          ...selection,
        }, runs);
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("Invalid reviewer selection");
      expect(calls).toHaveLength(0);
    }
  });

  test("returns failed reviewer passes for parent-side fallback", async () => {
    const failedResult: WorkflowResult = {
      key: "code-reviewer",
      ok: false,
      state: "failed",
      output: "partial reviewer output",
      error: "provider unavailable",
      stopped: true,
      detached: true,
      terminalOutcome: { state: "timeout", reason: "reviewer deadline exceeded" },
    };
    const runs: WorkflowRuns = {
      all: async (tasks) => tasks.map(({ key }) => ({ ...failedResult, key })),
    };
    const runWorkflow = createWorkflowFunction();

    const result = await runWorkflow({
      ...validScopeArgs,
      summary: "failed pass",
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "code-reviewer",
      selectedRuntimeAgent: runtimeAgentNames["code-reviewer"],
    }, runs);

    expect(result).toEqual([failedResult]);
  });

  test("filters the fan-out to the selected reviewer", async () => {
    const calls: WorkflowTask[][] = [];
    const runs: WorkflowRuns = {
      all: async (tasks) => {
        calls.push(tasks);
        return tasks.map(({ key }) => ({
          key,
          state: "completed",
          output: `output:${key}`,
          error: undefined,
        }));
      },
    };
    const runWorkflow = createWorkflowFunction();
    await runWorkflow({
      ...validScopeArgs,
      summary: "single reviewer",
      runtimeAgents: runtimeAgentNames,
      selectedChecklistId: "silent-failure-hunter",
      selectedRuntimeAgent: runtimeAgentNames["silent-failure-hunter"],
    }, runs);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      key: "silent-failure-hunter",
      agent: runtimeAgentNames["silent-failure-hunter"],
      async: false,
    });
    expect(calls[0]?.[0]?.task).toContain("Checklist ID: silent-failure-hunter");
  });

  test("workflow requires extension-resolved reviewer states", async () => {
    // Reviewer states are single-sourced from internal/review-reviewer-config.json
    // via extension args; a missing reviewerStates arg fails fast instead of
    // silently using a stale hardcoded copy.
    const runWorkflow = createWorkflowFunction();
    let error: unknown;
    try {
      await runWorkflow({
        ...validScopeArgs,
        reviewerStates: undefined,
        summary: "state probe",
        runtimeAgents: runtimeAgentNames,
        selectedChecklistId: "code-reviewer",
        selectedRuntimeAgent: runtimeAgentNames["code-reviewer"],
      }, {
        all: async (tasks) => tasks.map(({ key }) => ({ key, state: "completed" })),
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("reviewerStates");
  });

  test("reviewer outcome matches the canonical classifier", async () => {
    // The workflow script cannot import modules, so it mirrors
    // classifyReviewerReceipt inline. This pins every verdict of the mirror
    // against the canonical module, including whitespace-tolerant states
    // and corrupt conflicting ok/success pairs.
    const failureStates = new Set(reviewerConfig.failureStates);
    const successStates = new Set(reviewerConfig.successStates);
    expect(classifyReviewerReceipt({ state: "completed" }, failureStates, successStates)).toBe(true);
    expect(classifyReviewerReceipt({ state: " Completed " }, failureStates, successStates)).toBe(true);
    expect(classifyReviewerReceipt({ state: "failed" }, failureStates, successStates)).toBe(false);
    // A conflicting ok/success pair with no corroborating signal is
    // unknown to the classifier; the workflow projects unknown as not-ok.
    expect(classifyReviewerReceipt({ ok: true, success: false }, failureStates, successStates)).toBeUndefined();
    expect(classifyReviewerReceipt({ state: "mystery" }, failureStates, successStates)).toBeUndefined();
    const runWorkflow = createWorkflowFunction();
    const receipts: WorkflowResult[] = [
      { state: "completed" },
      { state: " Completed " },
      { state: "FAILED" },
      { state: "failed", ok: true },
      { ok: true },
      { ok: false },
      { success: true },
      { success: false },
      { ok: true, success: false },
      { ok: false, success: true },
      { exitCode: 0 },
      { exitCode: 1 },
      { exitCode: 0, state: "failed" },
      { exitCode: 1, state: "completed" },
      { state: "mystery" },
      { stopped: true, ok: true },
      { detached: true, state: "completed" },
      {},
    ];
    for (const receipt of receipts) {
      const [projected] = (await runWorkflow(
        {
          ...validScopeArgs,
          summary: "parity probe",
          runtimeAgents: runtimeAgentNames,
          reviewerStates: { failure: [...reviewerConfig.failureStates], success: [...reviewerConfig.successStates] },
          selectedChecklistId: "code-reviewer",
          selectedRuntimeAgent: runtimeAgentNames["code-reviewer"],
        },
        { all: async (tasks) => tasks.map(({ key }) => ({ ...receipt, key })) },
      )) as WorkflowResult[];
      expect(projected?.ok).toBe(classifyReviewerReceipt(receipt, failureStates, successStates) ?? false);
    }
  });
});
