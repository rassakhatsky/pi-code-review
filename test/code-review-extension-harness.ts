import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import codeReviewExtension from "../extensions/code-review/index.ts";
import {
  applicableReviewAgentNames,
  createReviewTodoState,
  finalizeReviewTodoState,
  REVIEW_TODO_ENTRY,
  type ReviewTodoScope,
  type ReviewTodoState,
} from "../internal/review-todos.ts";

export type Handler = (...args: unknown[]) => unknown;

export type RegisteredTool = {
  defaultActive?: boolean;
  execute: (...args: unknown[]) => Promise<unknown>;
};

export type RegisteredCommand = {
  getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null;
  handler: (args: string, ctx: ExtensionContext) => Promise<unknown>;
};

export type WidgetUpdate = {
  key: string;
  content: string[] | undefined;
  placement?: string;
};

export type ExtensionHarnessOptions = {
  mode?: "text" | "tui";
  dropSendUserMessage?: boolean;
  fireAndForgetSendUserMessage?: boolean;
  voidReturnSendUserMessage?: boolean;
  suppressInputHook?: boolean;
  delayInputHookMs?: number;
  resolveDispatchWithoutBefore?: boolean;
  rejectSendUserMessage?: string;
  failSendUserMessage?: boolean;
  failReviewTodoPersistence?: boolean;
  failReviewTodoPersistenceCount?: number;
  failReviewTodoPersistenceAt?: number | readonly number[];
};

export type ExtensionHarness = {
  mode: "text" | "tui";
  lifecycle: Map<string, Handler>;
  commands: Map<string, RegisteredCommand>;
  tools: Map<string, RegisteredTool>;
  appendedStates: ReviewTodoState[];
  appendedEntries: Array<{ entry: string; data: unknown }>;
  notifications: Array<{ message: string; level: string }>;
  statusUpdates: Array<{ key: string; text: string | undefined }>;
  widgetUpdates: WidgetUpdate[];
  sentMessages: string[];
  activeTools: () => string[];
  abortCount: () => number;
  recordAbort: () => void;
};

export function createExtensionHarness(
  initialState: ReviewTodoState,
  initialTools: readonly string[] = ["bash"],
  options: ExtensionHarnessOptions = {},
): ExtensionHarness {
  const lifecycle = new Map<string, Handler>();
  const commands = new Map<string, RegisteredCommand>();
  const tools = new Map<string, RegisteredTool>();
  const appendedStates: ReviewTodoState[] = [];
  const appendedEntries: Array<{ entry: string; data: unknown }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
  const widgetUpdates: WidgetUpdate[] = [];
  const sentMessages: string[] = [];
  let abortCount = 0;
  let resolveDispatch: (() => void) | undefined;
  let activeTools = [...initialTools];
  let remainingReviewTodoPersistenceFailures = options.failReviewTodoPersistence
    ? Number.POSITIVE_INFINITY
    : options.failReviewTodoPersistenceCount ?? 0;
  let reviewTodoPersistenceAttempts = 0;

  const pi = {
    registerCommand(name: string, command: RegisteredCommand) {
      commands.set(name, command);
    },
    registerTool(tool: { name: string; defaultActive?: boolean; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: Handler) {
      if (event !== "before_agent_start") {
        lifecycle.set(event, handler);
        return;
      }
      lifecycle.set(event, async (...args: unknown[]) => {
        const result = await handler(...args);
        if (typeof result === "object" && result !== null && "systemPrompt" in result) {
          resolveDispatch?.();
          resolveDispatch = undefined;
        }
        return result;
      });
    },
    getThinkingLevel() {
      return "off";
    },
    sendUserMessage(message: string): Promise<void> | undefined {
      if (options.fireAndForgetSendUserMessage) return;
      if (options.dropSendUserMessage) return Promise.resolve();
      if (options.failSendUserMessage) throw new Error("Prompt dispatch unavailable");
      if (options.rejectSendUserMessage) return Promise.reject(new Error(options.rejectSendUserMessage));
      sentMessages.push(message);
      if (options.voidReturnSendUserMessage) return;
      const observeInput = () => {
        if (!options.suppressInputHook) {
          void lifecycle.get("input")?.({ type: "input", text: message, source: "extension" });
        }
      };
      if (options.delayInputHookMs !== undefined) setTimeout(observeInput, options.delayInputHookMs);
      else observeInput();
      if (options.resolveDispatchWithoutBefore) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resolveDispatch = resolve;
      });
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(nextTools: string[]) {
      activeTools = [...nextTools];
    },
    appendEntry(entry: string, data: unknown) {
      if (entry === REVIEW_TODO_ENTRY) {
        reviewTodoPersistenceAttempts += 1;
        if (
          remainingReviewTodoPersistenceFailures > 0
          || (Array.isArray(options.failReviewTodoPersistenceAt)
            ? options.failReviewTodoPersistenceAt.includes(reviewTodoPersistenceAttempts)
            : options.failReviewTodoPersistenceAt === reviewTodoPersistenceAttempts)
        ) {
          if (Number.isFinite(remainingReviewTodoPersistenceFailures)) remainingReviewTodoPersistenceFailures -= 1;
          throw new Error("Checklist persistence unavailable");
        }
      }
      appendedEntries.push({ entry, data });
      if (entry === REVIEW_TODO_ENTRY) appendedStates.push(data as ReviewTodoState);
    },
  } as unknown as ExtensionAPI;

  codeReviewExtension(pi);

  return {
    mode: options.mode ?? "text",
    lifecycle,
    commands,
    tools,
    appendedStates,
    appendedEntries,
    notifications,
    statusUpdates,
    widgetUpdates,
    sentMessages,
    activeTools: () => [...activeTools],
    abortCount: () => abortCount,
    recordAbort: () => {
      abortCount += 1;
    },
  };
}

export const testRoot = mkdtempSync(join(tmpdir(), "pi-code-review-extension-tests-"));
// Shared by every split extension test file in one bun process: per-file
// afterAll cleanup would delete the root while sibling files still run, so
// the sweep waits for process exit instead.
process.once("exit", () => {
  rmSync(testRoot, { recursive: true, force: true });
});

export const scope: ReviewTodoScope = {
  repoRoot: join(testRoot, "restored-review-assets"),
  mainSha: "main-sha",
  headSha: "head-sha",
  changedFiles: ["extensions/code-review/index.ts"],
};

export const REVIEWER_CHECKLIST_IDS = [
  "agents-compliance-reviewer",
  "code-reviewer",
  "code-simplifier",
  "comment-analyzer",
  "pr-test-analyzer",
  "silent-failure-hunter",
  "type-design-analyzer",
  "scale-lean-reviewer",
] as const;
export const WORKFLOW_SCRIPT_PATH = fileURLToPath(new URL("../internal/code-review-workflow.js", import.meta.url));
export const VALIDATION_WORKFLOW_SCRIPT_PATH = fileURLToPath(new URL("../internal/code-review-validation-workflow.js", import.meta.url));

export function successfulReviewerResults(keys: readonly string[] = REVIEWER_CHECKLIST_IDS) {
  return keys.map((key) => ({ key, ok: true, state: "completed", output: "" }));
}

export function workflowDetails(
  results: readonly unknown[],
  projectedResults: readonly unknown[] = results,
) {
  return {
    mode: "workflow",
    runId: "foreground-run",
    results: [...results],
    workflow: { value: [...projectedResults] },
  };
}

export function reviewWorkflowInput(context: ExtensionContext) {
  const state = (context.sessionManager.getEntries().at(-1) as unknown as { data?: unknown })?.data as ReviewTodoState | undefined;
  if (!state?.scope || !state.generation) throw new Error("No active review scope is available for the workflow fixture.");
  const generationKey = createHash("sha256").update(state.generation).digest("hex");
  const applicableLenses = state.mode === "single" ? undefined : new Set<string>(applicableReviewAgentNames(state));
  const runtimeAgents = Object.fromEntries(
    REVIEWER_CHECKLIST_IDS
      .filter((key) => applicableLenses === undefined || applicableLenses.has(key))
      .map((key) => [
        key,
        `pcr-${generationKey.slice(0, 32)}-${REVIEWER_CHECKLIST_IDS.indexOf(key) + 1}-${key}`,
      ]),
  );
  const selectedChecklistId = state.mode === "single" ? state.agent! : "full";
  const selectedRuntimeAgent = state.mode === "single" ? runtimeAgents[selectedChecklistId] : "full";
  return {
    workflow: WORKFLOW_SCRIPT_PATH,
    async: false,
    args: {
      branch: runGit(context.cwd, "branch", "--show-current"),
      mergeBase: runGit(context.cwd, "merge-base", "main", "HEAD"),
      head: state.scope.headSha,
      changedFiles: [...state.scope.changedFiles],
      diffDelivery: "inline",
      summary: "test summary",
      runtimeAgents,
      selectedChecklistId,
      selectedRuntimeAgent,
    },
  };
}

export async function emitSuccessfulReviewerFanout(
  harness: ExtensionHarness,
  context: ExtensionContext,
  keys: readonly string[] = REVIEWER_CHECKLIST_IDS,
) {
  const results = successfulReviewerResults(keys);
  await harness.lifecycle.get("tool_result")?.({
    type: "tool_result",
    toolName: "subagent",
    input: reviewWorkflowInput(context),
    details: workflowDetails(results),
    isError: false,
  }, context);
}

export function runGit(repoRoot: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

let reviewRepositoryTemplate: { templateRoot: string; mainSha: string } | undefined;

function getReviewRepositoryTemplate() {
  if (reviewRepositoryTemplate) return reviewRepositoryTemplate;
  const temporaryRoot = mkdtempSync(join(testRoot, "review-repo-template-"));
  runGit(temporaryRoot, "init", "-b", "main");
  const templateRoot = runGit(temporaryRoot, "rev-parse", "--show-toplevel");
  runGit(templateRoot, "config", "user.name", "Pi Code Review Test");
  runGit(templateRoot, "config", "user.email", "pi-code-review-test@example.com");
  writeFileSync(join(templateRoot, "base.txt"), "base\n");
  runGit(templateRoot, "add", "base.txt");
  runGit(templateRoot, "commit", "-m", "base");
  const mainSha = runGit(templateRoot, "rev-parse", "HEAD");

  runGit(templateRoot, "switch", "-c", "review-a");
  writeFileSync(join(templateRoot, "a.txt"), "A scope\n");
  runGit(templateRoot, "add", "a.txt");
  runGit(templateRoot, "commit", "-m", "review A change");

  runGit(templateRoot, "switch", "main");
  runGit(templateRoot, "switch", "-c", "review-b");
  writeFileSync(join(templateRoot, "b.txt"), "B scope\n");
  runGit(templateRoot, "add", "b.txt");
  runGit(templateRoot, "commit", "-m", "review B change");
  reviewRepositoryTemplate = { templateRoot, mainSha };
  return reviewRepositoryTemplate;
}

export function createReviewRepository() {
  const { templateRoot, mainSha } = getReviewRepositoryTemplate();
  const temporaryRoot = mkdtempSync(join(testRoot, "review-repo-"));
  cpSync(templateRoot, temporaryRoot, { recursive: true });
  return { repoRoot: realpathSync(temporaryRoot), mainSha };
}

export function branchScopeFiles(repoRoot: string) {
  const mainSha = runGit(repoRoot, "rev-parse", "main");
  const headSha = runGit(repoRoot, "rev-parse", "HEAD");
  const changedFiles = runGit(repoRoot, "diff", "--name-only", "-z", "main...HEAD")
    .split("\0")
    .filter((file) => file.length > 0);
  return { mainSha, headSha, changedFiles };
}

export function completedScopeState(repoRoot: string, findingsCount: number, scopeOverride?: { mainSha?: string; headSha?: string; changedFiles?: string[] }) {
  const scopeFiles = branchScopeFiles(repoRoot);
  const base = createReviewTodoState("full", undefined, { repoRoot, ...scopeFiles, ...scopeOverride }, 123);
  return finalizeReviewTodoState({
    ...base,
    findingsCount,
    items: base.items.map((item) => ({ ...item, status: "completed" as const })),
  }, 456);
}

export async function runFixCommand(harness: ExtensionHarness, context: ExtensionContext) {
  const command = harness.commands.get("code-review");
  if (!command) throw new Error("code-review was not registered.");
  await command.handler("--fix", context);
}

export function createReviewContext(
  repoRoot: string,
  harness: ExtensionHarness,
  state?: ReviewTodoState,
  isIdle: () => boolean = () => true,
  assistantMessages: string[] = [],
  branchExtras: unknown[] = [],
): ExtensionContext {
  return {
    mode: harness.mode,
    cwd: repoRoot,
    isIdle,
    abort() {
      harness.recordAbort();
    },
    sessionManager: {
      getBranch: () => state
        ? [
          ...assistantMessages.map((text) => ({ type: "message", message: { role: "assistant", content: text } })),
          ...branchExtras,
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
        ]
        : [...branchExtras],
      getEntries: () => harness.appendedEntries.map(({ entry, data }) => ({
        type: "custom",
        customType: entry,
        data,
      })),
    },
    ui: {
      theme: {
        fg(_color: string, text: string) {
          return text;
        },
      },
      notify(message: string, level: string) {
        harness.notifications.push({ message, level });
      },
      setStatus(key: string, text: string | undefined) {
        harness.statusUpdates.push({ key, text });
      },
      setWidget(key: string, content: string[] | undefined, options?: { placement?: string }) {
        harness.widgetUpdates.push({
          key,
          content: content === undefined ? undefined : [...content],
          placement: options?.placement,
        });
      },
    },
  } as unknown as ExtensionContext;
}

export async function startReviewTurn(
  harness: ExtensionHarness,
  commandName: "code-review",
  args: string,
  context: ExtensionContext,
  acknowledge = true,
) {
  const command = harness.commands.get(commandName);
  if (!command) throw new Error(`${commandName} was not registered.`);
  await command.handler(args, context);
  const prompt = harness.sentMessages.at(-1);
  if (!prompt) throw new Error("The review prompt was not dispatched.");
  if (acknowledge) {
    await harness.lifecycle.get("before_agent_start")?.({ prompt, systemPrompt: "base system" }, context);
  }
  return prompt;
}

export async function completeEveryTodo(harness: ExtensionHarness, context: ExtensionContext) {
  const tool = harness.tools.get("review_todo");
  if (!tool) throw new Error("review_todo was not registered.");
  const state = harness.appendedStates.at(-1);
  if (!state) throw new Error("No active checklist was persisted.");
  for (const item of state.items) {
    await tool.execute("tool-call", { action: "complete", id: item.id }, undefined, undefined, context);
  }
}

export async function finishReviewTurn(
  harness: ExtensionHarness,
  context: ExtensionContext,
  messages: unknown[] = [{ role: "assistant", stopReason: "stop" }],
  settle = true,
) {
  await harness.lifecycle.get("agent_end")?.({ type: "agent_end", messages }, context);
  if (settle) {
    await harness.lifecycle.get("agent_settled")?.({ type: "agent_settled" }, context);
  }
}

/** Ends the review turn and returns the checklist it settled on. */
export async function finalizeReview(harness: ExtensionHarness, context: ExtensionContext) {
  await finishReviewTurn(harness, context);
  return harness.appendedStates.at(-1);
}

/** Review repo plus a harness wired to a default full-mode checklist. */
export function startLifecycleTurn(initialState: ReviewTodoState = createReviewTodoState("full", undefined, scope, 123)) {
  const { repoRoot } = createReviewRepository();
  const harness = createExtensionHarness(initialState);
  const context = createReviewContext(repoRoot, harness);
  return { repoRoot, harness, context };
}

export function reviewCommand(harness: ExtensionHarness) {
  const command = harness.commands.get("code-review");
  if (!command) throw new Error("code-review was not registered.");
  return command;
}

/** Subagent tool result shape the reviewer fan-out validation reads. */
export function subagentResult(input: unknown, details: unknown, isError = false) {
  return { type: "tool_result", toolName: "subagent", input, details, isError };
}
