import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewSettingsTrackingForTest } from "../internal/review-agent-settings.ts";
import { runReviewFixMode } from "../internal/review-fix-mode.ts";
import { REVIEW_TODO_ENTRY, type ReviewTodoState } from "../internal/review-todos.ts";

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "pi-fix-zero-"));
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

function completedState(scope: ReviewTodoState["scope"], findingsCount = 0): ReviewTodoState {
  return {
    version: 1,
    active: false,
    mode: "full",
    scope: scope!,
    items: [],
    startedAt: 1,
    updatedAt: 1,
    completedAt: 1,
    outcome: "complete",
    findingsCount,
  };
}

function harness(hasUI: boolean) {
  const notifications: Array<{ message: string; level: string }> = [];
  const sent: string[] = [];
  const selects: string[] = [];
  const pi = { sendUserMessage: (message: string) => { sent.push(message); } };
  const ctx = {
    cwd: "",
    hasUI,
    ui: {
      notify: (message: string, level: string) => { notifications.push({ message, level }); },
      select: async (label: string, _choices: string[]) => {
        selects.push(label);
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

const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });
const report = "## Findings\nNo issues found.\n## Optional feedback\n1. suggestion (non-blocking): polish\n";

describe("zero findings with configured findings-only", () => {
  test("headless configured findings-only stops without selecting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness(false);
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: false, landing: "unstaged" } } },
        tracking: trusted,
      });
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("no findings"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("UI configured findings-only stops without prompting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness(true);
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: { PI_REVIEW_FIX_SCOPE: "findings" },
        fileResolution: { kind: "disk" },
        tracking: trusted,
      });
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("no findings"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("zero findings CLI includeOptional applies optional without selecting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness(false);
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: trusted,
        cli: { includeOptional: true },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("suggestion blocks under Optional feedback");
      expect(selects).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("zero findings CLI findings-only skips optional without selecting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness(false);
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: trusted,
        cli: { includeOptional: false },
      });
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("no findings"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
