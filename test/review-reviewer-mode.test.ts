import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReviewReviewerMode } from "../internal/review-reviewer-mode.ts";
import type { ReviewTodoState } from "../internal/review-todos.ts";

let repoTemplateRoot: string | undefined;

function getRepoTemplateRoot(): string {
  if (repoTemplateRoot) return repoTemplateRoot;
  const root = mkdtempSync(join(tmpdir(), "pi-reviewer-mode-template-"));
  process.once("exit", () => {
    rmSync(root, { recursive: true, force: true });
  });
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
  repoTemplateRoot = root;
  return root;
}

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "pi-reviewer-mode-"));
  cpSync(getRepoTemplateRoot(), root, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return { root, git };
}

function harness() {
  const notifications: Array<{ message: string; level: string }> = [];
  const sent: string[] = [];
  const pi = { sendUserMessage: (message: string) => { sent.push(message); } };
  const ctx = {
    cwd: "",
    hasUI: false,
    ui: {
      notify: (message: string, level: string) => { notifications.push({ message, level }); },
      select: async () => undefined,
      input: async () => undefined,
      confirm: async () => false,
    },
    sessionManager: { getBranch: () => [] },
  };
  return { pi, ctx, notifications, sent };
}

function completedState(scope: ReviewTodoState["scope"]): ReviewTodoState {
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
    findingsCount: 1,
  };
}

function stateWithReport(root: string, headSha: string, mainSha: string, report: string, findingsCount = 1) {
  const state = {
    ...completedState({
      repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"],
    }),
    findingsCount,
  };
  const sessionManager = {
    getBranch: () => [
      { type: "message", message: { role: "assistant", content: report } },
      { type: "custom", customType: "pi-code-review/todos", data: state },
    ],
  };
  return { state, sessionManager };
}

describe("review reviewer mode", () => {
  test("falls through to a fresh review without a completed review", async () => {
    const { pi, ctx, notifications, sent } = harness();
    expect(await runReviewReviewerMode(pi as never, ctx as never, undefined)).toBe(false);
    expect(sent).toHaveLength(0);
    expect(notifications.some((n) => n.message.includes("No completed review"))).toBe(true);
  });

  test("falls through to a fresh review when HEAD moved since review", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      writeFileSync(join(root, "extra.txt"), "extra\n");
      git("add", "extra.txt");
      git("commit", "-m", "extra");
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      expect(await runReviewReviewerMode(pi as never, ctx as never, completedState({
        repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"],
      }))).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("HEAD moved") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through to a fresh review without a published report", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      expect(await runReviewReviewerMode(pi as never, ctx as never, completedState({
        repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"],
      }))).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("No published review report") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports nothing to comment when Findings is zero", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nNo issues found.\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 0);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("nothing to comment"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("generates comments for suggestion and nitpick Findings", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. suggestion (non-blocking): polish the helper\n\n2. nitpick (non-blocking): tighten the name\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 2);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("every entry under Findings");
      expect(sent[0]).toContain("1. suggestion (non-blocking): polish the helper");
      expect(sent[0]).toContain("2. nitpick (non-blocking): tighten the name");
      expect(notifications.some((n) => n.message.includes("nothing to comment"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports when comments already exist", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n\n## Comments for the author\n#### topic.txt:L1\nLeak here.\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("already includes"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports when comments were already generated after the todo", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state } = stateWithReport(root, headSha, mainSha, report, 1);
      const sessionWithPostTodoComments = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: state },
          { type: "message", message: { role: "assistant", content: "## Comments for the author\n#### topic.txt:L1\nLeak here.\n" } },
        ],
      };
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionWithPostTodoComments;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("already includes"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dispatches when post-todo follow-up has no reviewer comments", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state } = stateWithReport(root, headSha, mainSha, report, 1);
      const sessionWithPostTodoChat = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: state },
          { type: "message", message: { role: "assistant", content: "Thanks, looking into it." } },
        ],
      };
      const { pi, ctx, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionWithPostTodoChat;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("fix the leak");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dispatches reviewer comments from the last report", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { pi, ctx, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Comments for the author");
      expect(sent[0]).toContain("fix the leak");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dispatches when scope repoRoot is undefined via cwd fallback", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const base = stateWithReport(root, headSha, mainSha, report, 1);
      const state = { ...base.state, scope: { ...base.state.scope!, repoRoot: undefined } };
      const sessionManager = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: state },
        ],
      };
      const { pi, ctx, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("fix the leak");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through when scope repoRoot is undefined outside a git repo", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const base = stateWithReport(root, headSha, mainSha, report, 1);
      const state = { ...base.state, scope: { ...base.state.scope!, repoRoot: undefined } };
      const sessionManager = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: state },
        ],
      };
      const outside = mkdtempSync(join(tmpdir(), "pi-reviewer-mode-nogit-"));
      try {
        const { pi, ctx, notifications, sent } = harness();
        ctx.cwd = outside;
        (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
        expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(false);
        expect(sent).toHaveLength(0);
        expect(notifications.some((n) => n.message.includes("fresh review"))).toBe(true);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("truncates large reports to Findings-only with comments trailer", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const findingBlock = (i: number) => `${i}. issue (blocking): fix leak ${i} in topic.txt ${"x".repeat(400)}\n`;
      let findings = "";
      for (let i = 1; i <= 30; i++) findings += findingBlock(i);
      const report = `## Findings\n${findings}`;
      expect(Array.from(report).length).toBeGreaterThan(8000);
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 30);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("left unapplied");
      expect(sent[0]).toContain("no comments generated for omitted entries");
      expect(sent[0]).toContain("fix leak 1");
      expect(sent[0]).not.toContain("fix leak 30");
      expect(sent[0].indexOf("fix leak 1")).toBeLessThan(sent[0].indexOf("fix leak 2"));
      expect(sent[0]).toContain("of 30 finding entries");
      expect(notifications.some((n) => n.message.includes("finding entries"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through when a large report has no parseable Findings count", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = `## Findings\n${"z".repeat(9000)}\n`;
      expect(Array.from(report).length).toBeGreaterThan(8000);
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("could not be parsed") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses report text when checklist count mismatches", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): first\n2. issue (blocking): second\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(notifications.some((n) => n.message.includes("mismatch") && n.message.includes("using the report text"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through when Findings count is unparsable but checklist is set", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nOnly prose without entries.\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("could not be parsed") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through when Findings count is missing everywhere", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nOnly prose without entries.\n";
      const { state } = stateWithReport(root, headSha, mainSha, report, 1);
      const unknown = { ...state, findingsCount: undefined };
      const sessionWithUnknown = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: unknown },
        ],
      };
      const { pi, ctx, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionWithUnknown;
      expect(await runReviewReviewerMode(pi as never, ctx as never, unknown)).toBe(false);
      expect(sent).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports nothing to comment when report text is zero despite a non-zero checklist count", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nNo issues found.\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("mismatch") && n.message.includes("using the report text"))).toBe(true);
      expect(notifications.some((n) => n.message.includes("nothing to comment"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dispatches when checklist says zero but report text has findings", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 0);
      const { pi, ctx, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(pi as never, ctx as never, state)).toBe(true);
      expect(sent).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through when local main moved since review", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      git("switch", "main");
      writeFileSync(join(root, "main-extra.txt"), "extra\n");
      git("add", "main-extra.txt");
      git("commit", "-m", "main extra");
      git("switch", "topic");
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      expect(await runReviewReviewerMode(pi as never, ctx as never, completedState({
        repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"],
      }))).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("Local main moved") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls through when HEAD and main cannot be verified", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-reviewer-mode-nogit-"));
    try {
      const { pi, ctx, notifications, sent } = harness();
      expect(await runReviewReviewerMode(pi as never, ctx as never, completedState({
        repoRoot: root, branch: "topic", mainSha: "aaa", headSha: "bbb", changedFiles: ["topic.txt"],
      }))).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("Could not verify") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns handled when reviewer dispatch throws synchronously", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { ctx, notifications } = harness();
      const throwingPi = { sendUserMessage: () => { throw new Error("boom"); } };
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(throwingPi as never, ctx as never, state)).toBe(true);
      expect(notifications.some((n) => n.message.includes("Unable to start reviewer comments"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("notifies when reviewer dispatch rejects asynchronously", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state, sessionManager } = stateWithReport(root, headSha, mainSha, report, 1);
      const { ctx, notifications } = harness();
      const rejectingPi = { sendUserMessage: () => Promise.reject(new Error("async boom")) };
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionManager;
      expect(await runReviewReviewerMode(rejectingPi as never, ctx as never, state)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(notifications.some((n) => n.message.includes("Reviewer comment dispatch failed"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses to comment from a truncation-incomplete review", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state } = stateWithReport(root, headSha, mainSha, report, 1);
      const truncated = {
        ...state,
        outcome: "incomplete" as const,
        items: [{ id: "validate", label: "Deduplicate and validate candidate findings", status: "blocked" as const, detail: "Partial review_diff coverage: 1 file(s) truncated before the tail was fetched (topic.txt)" }],
      };
      const sessionWithTruncated = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: truncated },
        ],
      };
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionWithTruncated;
      expect(await runReviewReviewerMode(pi as never, ctx as never, truncated)).toBe(false);
      expect(sent).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("incomplete diff coverage") && n.message.includes("fresh review"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("warns but proceeds when the review ended incomplete", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak in topic.txt\n";
      const { state } = stateWithReport(root, headSha, mainSha, report, 1);
      const incomplete = { ...state, outcome: "incomplete" as const };
      const sessionWithIncomplete = {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: report } },
          { type: "custom", customType: "pi-code-review/todos", data: incomplete },
        ],
      };
      const { pi, ctx, notifications, sent } = harness();
      ctx.cwd = root;
      (ctx as unknown as { sessionManager: unknown }).sessionManager = sessionWithIncomplete;
      expect(await runReviewReviewerMode(pi as never, ctx as never, incomplete)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(notifications.some((n) => n.message.includes("ended incomplete"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
