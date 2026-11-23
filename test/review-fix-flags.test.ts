import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReviewCommandArgs, REVIEW_COMMAND_OPTIONS } from "../internal/review-command-args.ts";
import { writeReviewSettingsFile } from "../internal/review-agent-settings.ts";
import { ensureGitExcludeAsync } from "../internal/review-git-exclude.ts";
import { runReviewFixMode, shouldAutoFixAfterReview } from "../internal/review-fix-mode.ts";
import { reviewSettingsTrackingForTest } from "../internal/review-agent-settings.ts";
import { REVIEW_TODO_ENTRY, type ReviewTodoState } from "../internal/review-todos.ts";

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "pi-fix-flags-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Pi Code Review Test");
  git("config", "user.email", "pi-code-review-test@example.com");
  writeFileSync(join(root, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "-m", "base");
  git("switch", "-c", "topic");
  writeFileSync(join(root, "topic.txt"), "topic\n");
  git("add", "topic.txt");
  git("commit", "-m", "topic");
  return { root, git };
}

function completedState(scope: ReviewTodoState["scope"], outcome: ReviewTodoState["outcome"] = "complete"): ReviewTodoState {
  return {
    version: 1,
    active: false,
    mode: "full",
    scope: scope!,
    items: [],
    startedAt: 1,
    updatedAt: 1,
    completedAt: 1,
    outcome,
    findingsCount: 1,
  };
}

function harness(options?: { hasUI?: boolean; selectImpl?: (label: string, choices: string[]) => Promise<string | undefined> }) {
  const notifications: Array<{ message: string; level: string }> = [];
  const sent: string[] = [];
  const selects: string[] = [];
  const pi = { sendUserMessage: (message: string) => { sent.push(message); } };
  const ctx = {
    cwd: "",
    hasUI: options?.hasUI ?? false,
    ui: {
      notify: (message: string, level: string) => { notifications.push({ message, level }); },
      select: async (label: string, choices: string[]) => {
        selects.push(label);
        if (options?.selectImpl) return options.selectImpl(label, choices);
        return undefined;
      },
      input: async () => undefined,
      confirm: async () => false,
    },
    sessionManager: { getBranch: () => [] },
  };
  return { pi, ctx, notifications, sent, selects };
}

function withReport(ctx: unknown, state: ReviewTodoState, report: string) {
  (ctx as unknown as { sessionManager: unknown }).sessionManager = {
    getBranch: () => [
      { type: "message", message: { role: "assistant", content: report } },
      { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
    ],
  };
}

describe("fix override flags parser", () => {
  test("accepts --fix with one scope and one landing override", () => {
    const parsed = parseReviewCommandArgs("--fix --include-optional --commit");
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.fixReview).toBe(true);
    expect(parsed.fixScope).toBe("findings-optional");
    expect(parsed.fixLanding).toBe("per-fix-commit");
  });

  test("accepts --fix --findings-only --leave-unstaged and --no-auto-fix", () => {
    const parsed = parseReviewCommandArgs("--fix --findings-only --leave-unstaged --no-auto-fix");
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.fixScope).toBe("findings-only");
    expect(parsed.fixLanding).toBe("unstaged");
    expect(parsed.noAutoFix).toBe(true);
  });

  test("rejects scope and landing overrides without --fix", () => {
    for (const args of ["--findings-only", "--include-optional", "--commit", "--leave-unstaged"]) {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("--fix");
    }
  });

  test("allows --no-auto-fix without --fix to skip auto-fix once", () => {
    const parsed = parseReviewCommandArgs("--no-auto-fix");
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.noAutoFix).toBe(true);
    expect(parsed.fixReview).toBe(false);
  });

  test("rejects mutually exclusive scope and landing pairs", () => {
    const scope = parseReviewCommandArgs("--fix --findings-only --include-optional");
    expect(scope.kind).toBe("error");
    const landing = parseReviewCommandArgs("--fix --commit --leave-unstaged");
    expect(landing.kind).toBe("error");
  });

  test("rejects new flags with --config", () => {
    for (const args of ["--config --commit", "--config --findings-only", "--config --no-auto-fix"]) {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("--config");
    }
  });

  test("keeps --fix-alone rule for review flags with new flags present", () => {
    expect(parseReviewCommandArgs("--fix --commit --quick").kind).toBe("error");
    expect(parseReviewCommandArgs("--fix --include-optional --pr 1").kind).toBe("error");
  });

  test("unknown-flag error and help table include the new flags", () => {
    const error = parseReviewCommandArgs("--bogus");
    if (error.kind !== "error") throw new Error("expected an error");
    for (const flag of ["--findings-only", "--include-optional", "--commit", "--leave-unstaged", "--no-auto-fix"]) {
      expect(error.message).toContain(flag);
    }
    const flags: readonly string[] = REVIEW_COMMAND_OPTIONS.map(({ flag }) => flag);
    for (const flag of ["--findings-only", "--include-optional", "--commit", "--leave-unstaged", "--no-auto-fix"]) {
      expect(flags).toContain(flag);
    }
  });
});

describe("fix-mode CLI overrides win once", () => {
  test("CLI scope true beats configured false without prompting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: false, landing: "unstaged" } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
        cli: { includeOptional: true },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Findings and the suggestion blocks under Optional feedback");
      expect(selects.some((label) => label.includes("What should review fixes cover"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI scope false beats configured true", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent } = harness({ hasUI: true, selectImpl: async (label) => (label.includes("land") ? "Leave fixes unstaged" : "Findings only") });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: true } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
        cli: { includeOptional: false },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("Findings and the suggestion blocks under Optional feedback");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI landing beats file and env without prompting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: { PI_REVIEW_FIX_LANDING: "unstaged" },
        fileResolution: { kind: "snapshot", file: { fix: { landing: "unstaged" } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
        cli: { landing: "per-fix-commit" },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Commit each Finding as you fix it");
      expect(calls).toEqual([false]);
      expect(selects).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI overrides never persist to the settings file", async () => {
    const { root, git } = initRepo();
    try {
      expect((await ensureGitExcludeAsync(root)).ok).toBe(true);
      writeReviewSettingsFile(root, { fix: { includeOptional: false, landing: "unstaged" } });
      const before = readFileSync(join(root, ".pi", "code-review-settings.json"), "utf8");
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
        cli: { includeOptional: true, landing: "per-fix-commit" },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Findings and the suggestion blocks under Optional feedback");
      expect(readFileSync(join(root, ".pi", "code-review-settings.json"), "utf8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("auto-fix on/off paths", () => {
  const scope = { repoRoot: "/tmp/fake", branch: "topic", mainSha: "m", headSha: "h", changedFiles: ["a.txt"] } as const;

  test("triggers only when enabled, complete, and not skipped", () => {
    const complete = completedState(scope as never, "complete");
    expect(shouldAutoFixAfterReview(complete, { autoFix: true }, false)).toBe(true);
    expect(shouldAutoFixAfterReview(complete, { autoFix: true }, true)).toBe(false);
    expect(shouldAutoFixAfterReview(complete, { autoFix: false }, false)).toBe(false);
    expect(shouldAutoFixAfterReview(undefined, { autoFix: true }, false)).toBe(false);
    expect(shouldAutoFixAfterReview({ ...complete, active: true }, { autoFix: true }, false)).toBe(false);
    expect(shouldAutoFixAfterReview({ ...complete, outcome: "incomplete" }, { autoFix: true }, false)).toBe(false);
  });

  test("one-shot skip does not stick for the next review", () => {
    const complete = completedState(scope as never, "complete");
    expect(shouldAutoFixAfterReview(complete, { autoFix: true }, true)).toBe(false);
    expect(shouldAutoFixAfterReview(complete, { autoFix: true }, false)).toBe(true);
  });
});
