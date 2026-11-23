import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeReviewFixAutoEnv,
  normalizeReviewFixLandingEnv,
  normalizeReviewFixScopeEnv,
  resolveReviewFixDefaults,
  reviewSettingsTrackingForTest,
  writeReviewSettingsFile,
} from "../internal/review-agent-settings.ts";
import { ensureGitExcludeAsync } from "../internal/review-git-exclude.ts";
import { runReviewFixMode } from "../internal/review-fix-mode.ts";
import { REVIEW_TODO_ENTRY, type ReviewTodoState } from "../internal/review-todos.ts";

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "pi-fix-defaults-"));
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

describe("resolveReviewFixDefaults precedence", () => {
  const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });
  const tracked = reviewSettingsTrackingForTest({ tracked: true, uncertain: false });

  test("defaults to findings-only unstaged no auto-fix", () => {
    expect(resolveReviewFixDefaults({}, undefined, trusted)).toEqual({
      includeOptional: false,
      landing: "unstaged",
      scopeConfigured: false,
      landingConfigured: false,
      autoFix: false,
    });
  });

  test("file supplies scope and landing", () => {
    const file = { fix: { includeOptional: true, landing: "per-fix-commit" as const } };
    expect(resolveReviewFixDefaults({}, file, trusted)).toMatchObject({
      includeOptional: true,
      landing: "per-fix-commit",
      scopeConfigured: true,
      landingConfigured: true,
    });
  });

  test("env wins over file", () => {
    const file = { fix: { includeOptional: true, landing: "per-fix-commit" as const } };
    const env = { PI_REVIEW_FIX_SCOPE: "findings", PI_REVIEW_FIX_LANDING: "unstaged" };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      includeOptional: false,
      landing: "unstaged",
      scopeConfigured: true,
      landingConfigured: true,
    });
  });

  test("invalid env ignored, file applies", () => {
    expect(normalizeReviewFixScopeEnv("bogus")).toBeUndefined();
    expect(normalizeReviewFixLandingEnv("bogus")).toBeUndefined();
    expect(normalizeReviewFixAutoEnv("yes")).toBeUndefined();
    expect(normalizeReviewFixScopeEnv("  FINDINGS-OPTIONAL  ")).toBe(true);
    expect(normalizeReviewFixLandingEnv("  per-fix-commit  ")).toBe("per-fix-commit");
    expect(normalizeReviewFixAutoEnv("1")).toBe(true);
    expect(normalizeReviewFixAutoEnv("0")).toBe(false);
    const file = { fix: { includeOptional: true } };
    const env = { PI_REVIEW_FIX_SCOPE: "bogus" };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      includeOptional: true,
      scopeConfigured: true,
    });
  });

  test("tracked file ignored", () => {
    const file = { fix: { includeOptional: true, landing: "per-fix-commit" as const } };
    expect(resolveReviewFixDefaults({}, file, tracked)).toMatchObject({
      includeOptional: false,
      landing: "unstaged",
      scopeConfigured: false,
      landingConfigured: false,
    });
  });
});

describe("fix-mode skips configured prompts", () => {
  test("skips scope prompt when file configures findings-only", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({
        hasUI: true,
        selectImpl: async (label) => (label.includes("land") ? "Leave fixes unstaged" : "Findings only"),
      });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: false } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("suggestion blocks under Optional");
      expect(selects.some((label) => label.includes("What should review fixes cover"))).toBe(false);
      expect(selects.some((label) => label.includes("land"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips landing prompt when file configures per-fix-commit", async () => {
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
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "per-fix-commit" } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Commit each Finding as you fix it");
      expect(calls).toEqual([false]);
      expect(selects).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("zero findings with configured includeOptional applies without prompting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nNo issues found.\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = { ...completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] }), findingsCount: 0 };
      const { pi, ctx, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: { PI_REVIEW_FIX_SCOPE: "findings-optional", PI_REVIEW_FIX_LANDING: "unstaged" },
        fileResolution: { kind: "disk" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("suggestion blocks under Optional feedback");
      expect(selects).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("headless uses configured landing without prompts", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: { PI_REVIEW_FIX_LANDING: "per-fix-commit" },
        fileResolution: { kind: "disk" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(calls).toEqual([false]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("headless without config keeps unstaged and skip notice", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
      expect(notifications.some((n) => n.message.includes("optional suggestions skipped"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads defaults from the repo file without overrides", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      expect((await ensureGitExcludeAsync(root)).ok).toBe(true);
      writeReviewSettingsFile(root, { fix: { includeOptional: true, landing: "per-fix-commit" } });
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Findings and the suggestion blocks under Optional feedback");
      expect(selects).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("corrupt settings file warns unreadable and falls back to safe defaults", async () => {
    const { root, git } = initRepo();
    try {
      mkdirSync(join(root, ".pi"), { recursive: true });
      writeFileSync(join(root, ".pi", "code-review-settings.json"), "{not json");
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
      expect(notifications.some((n) => n.message.includes("unreadable"))).toBe(true);
      expect(calls).toEqual([true]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("corrupt settings file with env auto-fix still resolves and dispatches", async () => {
    const { root, git } = initRepo();
    try {
      mkdirSync(join(root, ".pi"), { recursive: true });
      writeFileSync(join(root, ".pi", "code-review-settings.json"), "{not json");
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const tracking = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });
      expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_AUTO: "1" }, undefined, tracking).autoFix).toBe(true);
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, { env: { PI_REVIEW_FIX_AUTO: "1" } });
      expect(sent).toHaveLength(1);
      expect(notifications.some((n) => n.message.includes("unreadable"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("configured unstaged landing reports unstaged dispatch via callback", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });
      const variants = [
        { env: {}, fileResolution: { kind: "snapshot" as const, file: { fix: { landing: "unstaged" as const } } }, cli: undefined },
        { env: { PI_REVIEW_FIX_LANDING: "unstaged" }, fileResolution: { kind: "disk" as const }, cli: undefined },
        { env: {}, fileResolution: { kind: "snapshot" as const, file: { fix: { landing: "per-fix-commit" as const } } }, cli: { landing: "unstaged" as const } },
      ];
      for (const variant of variants) {
        const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
        const { pi, ctx, sent } = harness({ hasUI: false });
        ctx.cwd = root;
        withReport(ctx, state, report);
        const calls: boolean[] = [];
        await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
          env: variant.env,
          fileResolution: variant.fileResolution,
          tracking: trusted,
          ...(variant.cli ? { cli: variant.cli } : {}),
        });
        expect(calls).toEqual([true]);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain("Keep fixes unstaged");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tracked fix defaults fall back to safe defaults with warning in live flow", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: true, landing: "per-fix-commit" as const } } },
        tracking: reviewSettingsTrackingForTest({ tracked: true, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
      expect(calls).toEqual([true]);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("tracked in git"))).toBe(true);
      expect(notifications.some((n) => n.message.includes("optional suggestions skipped"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("snapshot override validates snapshot and ignores corrupt disk", async () => {
    const { root, git } = initRepo();
    try {
      mkdirSync(join(root, ".pi"), { recursive: true });
      writeFileSync(join(root, ".pi", "code-review-settings.json"), "{not json");
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { includeOptional: true, landing: "unstaged" as const } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Optional feedback");
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("unreadable"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("snapshot override trusts the settlement-validated snapshot and stays quiet", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "bogus" as never } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
      // Raw disk problems warn once at settlement; the trusted snapshot
      // itself stays quiet and falls back to safe defaults.
      expect(notifications.filter((n) => n.message.includes("unrecognized fix defaults"))).toHaveLength(0);
      expect(notifications.some((n) => n.message.includes("optional suggestions skipped"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("absent skips disk I/O, resolves env, and never warns unreadable", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n## Optional feedback\n1. suggestion (non-blocking): polish\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: { PI_REVIEW_FIX_SCOPE: "findings-optional", PI_REVIEW_FIX_LANDING: "per-fix-commit", PI_REVIEW_FIX_AUTO: "1" },
        fileResolution: { kind: "absent" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Optional feedback");
      expect(calls).toEqual([false]);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("unreadable"))).toBe(false);
      expect(notifications.some((n) => n.message.includes("unrecognized fix defaults"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("configured per-fix-commit landing refuses a dirty tree without prompting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      expect((await ensureGitExcludeAsync(root)).ok).toBe(true);
      writeReviewSettingsFile(root, { fix: { includeOptional: false, landing: "per-fix-commit" } });
      writeFileSync(join(root, "unrelated.txt"), "unrelated\n");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state);
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("unrelated changes"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
