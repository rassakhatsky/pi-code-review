import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeReviewFixAutoEnv,
  normalizeReviewFixLandingEnv,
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

  test("defaults to unstaged no auto-fix with interactive selection", () => {
    expect(resolveReviewFixDefaults({}, undefined, trusted)).toEqual({
      landing: "unstaged",
      landingConfigured: false,
      autoFix: false,
      selection: "select",
    });
  });

  test("file and env control selection default", () => {
    const file = { fix: { selection: "all" as const } };
    expect(resolveReviewFixDefaults({}, file, trusted).selection).toBe("all");
    expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_SELECTION: "select" }, file, trusted).selection).toBe("select");
    expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_SELECTION: "all" }, undefined, trusted).selection).toBe("all");
    expect(resolveReviewFixDefaults({}, file, tracked).selection).toBe("select");
  });

  test("file supplies landing", () => {
    const file = { fix: { landing: "per-fix-commit" as const } };
    expect(resolveReviewFixDefaults({}, file, trusted)).toMatchObject({
      landing: "per-fix-commit",
      landingConfigured: true,
    });
  });

  test("env wins over file", () => {
    const file = { fix: { landing: "per-fix-commit" as const } };
    const env = { PI_REVIEW_FIX_LANDING: "unstaged" };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      landing: "unstaged",
      landingConfigured: true,
    });
  });

  test("invalid env ignored, file applies", () => {
    expect(normalizeReviewFixLandingEnv("bogus")).toBeUndefined();
    expect(normalizeReviewFixAutoEnv("yes")).toBeUndefined();
    expect(normalizeReviewFixLandingEnv("  per-fix-commit  ")).toBe("per-fix-commit");
    expect(normalizeReviewFixAutoEnv("1")).toBe(true);
    expect(normalizeReviewFixAutoEnv("0")).toBe(false);
    const file = { fix: { landing: "per-fix-commit" as const } };
    const env = { PI_REVIEW_FIX_LANDING: "bogus" };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      landing: "per-fix-commit",
      landingConfigured: true,
    });
  });

  test("tracked file ignored", () => {
    const file = { fix: { landing: "per-fix-commit" as const } };
    expect(resolveReviewFixDefaults({}, file, tracked)).toMatchObject({
      landing: "unstaged",
      landingConfigured: false,
    });
  });
});

describe("fix-mode skips configured prompts", () => {
  test("applies every Findings entry without a scope prompt", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. suggestion (non-blocking): polish the helper\n\n2. nitpick (non-blocking): tighten the name\n";
      const state = { ...completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] }), findingsCount: 2 };
      const { pi, ctx, sent, selects } = harness({
        hasUI: true,
        selectImpl: async (label) => (label.includes("land") ? "Leave fixes unstaged" : undefined),
      });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "unstaged" } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("every entry under Findings");
      expect(sent[0]).toContain("1. suggestion (non-blocking): polish the helper");
      expect(selects.some((label) => label.includes("What should review fixes cover"))).toBe(false);
      expect(selects).toEqual([]);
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

  test("zero findings stops without dispatching fixes", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\nNo issues found.\n";
      const state = { ...completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] }), findingsCount: 0 };
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("reported no findings to fix"))).toBe(true);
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

  test("headless without config keeps unstaged", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "disk" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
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
      writeReviewSettingsFile(root, { fix: { landing: "per-fix-commit" } });
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Commit each Finding as you fix it");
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
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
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
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "per-fix-commit" as const } } },
        tracking: reviewSettingsTrackingForTest({ tracked: true, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Keep fixes unstaged");
      expect(calls).toEqual([true]);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("tracked in git"))).toBe(true);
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
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "unstaged" as const } } },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("every entry under Findings");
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
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("absent skips disk I/O, resolves env, and never warns unreadable", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, report);
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: { PI_REVIEW_FIX_LANDING: "per-fix-commit", PI_REVIEW_FIX_AUTO: "1" },
        fileResolution: { kind: "absent" },
        tracking: reviewSettingsTrackingForTest({ tracked: false, uncertain: false }),
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("every entry under Findings");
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
      writeReviewSettingsFile(root, { fix: { landing: "per-fix-commit" } });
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
