import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectInvalidReviewFixEnvWarnings,
  resolveReviewFixDefaults,
  reviewSettingsTrackingForTest,
} from "../internal/review-agent-settings.ts";
import { runReviewFixMode } from "../internal/review-fix-mode.ts";
import { REVIEW_TODO_ENTRY, type ReviewTodoState } from "../internal/review-todos.ts";

const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "pi-fix-env-"));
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

function harness(options?: { hasUI?: boolean }) {
  const notifications: Array<{ message: string; level: string }> = [];
  const sent: string[] = [];
  const selects: string[] = [];
  const pi = { sendUserMessage: (message: string) => { sent.push(message); } };
  const ctx = {
    cwd: "",
    hasUI: options?.hasUI ?? false,
    ui: {
      notify: (message: string, level: string) => { notifications.push({ message, level }); },
      select: async (label: string, _choices: string[]) => {
        selects.push(label);
        return undefined;
      },
      input: async () => undefined,
      confirm: async () => false,
    },
    sessionManager: { getBranch: () => [] as unknown[] },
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

describe("collectInvalidReviewFixEnvWarnings", () => {
  test("empty and valid values stay silent", () => {
    expect(collectInvalidReviewFixEnvWarnings({})).toEqual([]);
    expect(collectInvalidReviewFixEnvWarnings({
      PI_REVIEW_FIX_SCOPE: "findings",
      PI_REVIEW_FIX_LANDING: "unstaged",
      PI_REVIEW_FIX_AUTO: "1",
    })).toEqual([]);
    expect(collectInvalidReviewFixEnvWarnings({
      PI_REVIEW_FIX_SCOPE: "  FINDINGS-OPTIONAL  ",
      PI_REVIEW_FIX_LANDING: " per-fix-commit ",
      PI_REVIEW_FIX_AUTO: " 0 ",
    })).toEqual([]);
    expect(collectInvalidReviewFixEnvWarnings({ PI_REVIEW_FIX_SCOPE: "  " })).toEqual([]);
  });

  test("invalid values warn with the expected text", () => {
    const warnings = collectInvalidReviewFixEnvWarnings({
      PI_REVIEW_FIX_SCOPE: "bogus",
      PI_REVIEW_FIX_LANDING: "commit",
      PI_REVIEW_FIX_AUTO: "yes",
    });
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("PI_REVIEW_FIX_SCOPE");
    expect(warnings[1]).toContain("PI_REVIEW_FIX_LANDING");
    expect(warnings[2]).toContain("PI_REVIEW_FIX_AUTO");
  });
});

describe("fix env precedence over file over session", () => {
  test("env wins over file for all three keys", () => {
    const file = { fix: { includeOptional: false, landing: "unstaged" as const, autoFix: false } };
    const env = {
      PI_REVIEW_FIX_SCOPE: "findings-optional",
      PI_REVIEW_FIX_LANDING: "per-fix-commit",
      PI_REVIEW_FIX_AUTO: "1",
    };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      includeOptional: true,
      landing: "per-fix-commit",
      autoFix: true,
      scopeConfigured: true,
      landingConfigured: true,
    });
  });

  test("invalid env falls back to file then session defaults", () => {
    const file = { fix: { includeOptional: true, landing: "per-fix-commit" as const, autoFix: true } };
    const env = {
      PI_REVIEW_FIX_SCOPE: "bogus",
      PI_REVIEW_FIX_LANDING: "bogus",
      PI_REVIEW_FIX_AUTO: "bogus",
    };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      includeOptional: true,
      landing: "per-fix-commit",
      autoFix: true,
      scopeConfigured: true,
      landingConfigured: true,
    });
    expect(resolveReviewFixDefaults(env, undefined, trusted)).toMatchObject({
      includeOptional: false,
      landing: "unstaged",
      autoFix: false,
      scopeConfigured: false,
      landingConfigured: false,
    });
  });
  test("mixed sources resolve per key without suppressing the file", () => {
    const file = { fix: { includeOptional: false, landing: "per-fix-commit" as const, autoFix: true } };
    expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_SCOPE: "findings-optional" }, file, trusted)).toMatchObject({
      includeOptional: true,
      landing: "per-fix-commit",
      autoFix: true,
      scopeConfigured: true,
      landingConfigured: true,
    });
    const scopeFile = { fix: { includeOptional: true, landing: "unstaged" as const } };
    expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_LANDING: "per-fix-commit" }, scopeFile, trusted)).toMatchObject({
      includeOptional: true,
      landing: "per-fix-commit",
      scopeConfigured: true,
      landingConfigured: true,
    });
  });
});

describe("fix headless stays prompt-free", () => {
  test("headless with invalid env warns, falls back to file, and never selects", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: { PI_REVIEW_FIX_SCOPE: "bogus", PI_REVIEW_FIX_LANDING: "bogus" },
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: true, landing: "per-fix-commit" } } },
        tracking: trusted,
      });
      expect(sent).toHaveLength(1);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("PI_REVIEW_FIX_SCOPE"))).toBe(true);
      expect(notifications.some((n) => n.message.includes("PI_REVIEW_FIX_LANDING"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("headless unconfigured never selects and keeps unstaged", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: trusted,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("optional suggestions skipped"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("headless zero-findings without scope configured notifies without selecting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nNo issues found.\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = { ...completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] }), findingsCount: 0 };
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: trusted,
      });
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("Rerun with UI"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
