import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  collectInvalidReviewFixEnvWarnings,
  normalizeReviewFixAutoEnv,
  normalizeReviewFixLandingEnv,
  resolveReviewFixDefaults,
  reviewSettingsTrackingForTest,
  writeReviewSettingsFile,
} from "../internal/review-agent-settings.ts";
import { parseReviewCommandArgs, REVIEW_COMMAND_OPTIONS } from "../internal/review-command-args.ts";
import { ensureGitExcludeAsync } from "../internal/review-git-exclude.ts";
import { runReviewFixMode, shouldAutoFixAfterReview } from "../internal/review-fix-mode.ts";
import { ensureReviewModelSetup, formatReviewCurrentConfig } from "../internal/review-model-setup.ts";
import { REVIEW_TODO_ENTRY, type ReviewTodoState } from "../internal/review-todos.ts";

const FIX_ENV_KEYS = ["PI_REVIEW_FIX_LANDING", "PI_REVIEW_FIX_AUTO", "PI_REVIEW_FIX_SELECTION"] as const;
const savedFixEnv: Record<string, string | undefined> = {};
for (const key of FIX_ENV_KEYS) {
  savedFixEnv[key] = process.env[key];
  delete process.env[key];
}
afterEach(() => {
  for (const [key, value] of Object.entries(savedFixEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "pi-fix-config-"));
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

function makeCtx(overrides: {
  select?: (title: string, options: string[]) => Promise<string | undefined>;
  confirm?: () => Promise<boolean>;
  notify?: (message: string) => void;
  models?: { id: string; provider: string; reasoning: boolean }[];
}): ExtensionContext {
  return {
    hasUI: true,
    modelRegistry: {
      getAvailable: () => overrides.models ?? [{ id: "strong", provider: "acme", reasoning: true }],
    },
    ui: {
      select: overrides.select ?? (async () => undefined),
      confirm: overrides.confirm ?? (async () => false),
      notify: overrides.notify ?? (() => {}),
    },
  } as unknown as ExtensionContext;
}

describe("fix override flags parser", () => {
  test("accepts --fix with a landing override", () => {
    const parsed = parseReviewCommandArgs("--fix --commit");
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.fixReview).toBe(true);
    expect(parsed.fixLanding).toBe("per-fix-commit");
  });

  test("accepts --fix --leave-unstaged and --no-auto-fix", () => {
    const parsed = parseReviewCommandArgs("--fix --leave-unstaged --no-auto-fix");
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.fixLanding).toBe("unstaged");
    expect(parsed.noAutoFix).toBe(true);
  });

  test("allows --no-auto-fix without --fix to skip auto-fix once", () => {
    const parsed = parseReviewCommandArgs("--no-auto-fix");
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.noAutoFix).toBe(true);
    expect(parsed.fixReview).toBe(false);
  });

  test.each(["--commit", "--leave-unstaged"])("rejects %s without --fix", (args) => {
    const parsed = parseReviewCommandArgs(args);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") expect(parsed.message).toContain("--fix");
  });

  test.each([
    "--findings-only",
    "--include-optional",
    "--fix --findings-only",
    "--fix --include-optional",
  ])("rejects removed split-scope flag in %s as unknown", (args) => {
    const parsed = parseReviewCommandArgs(args);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") expect(parsed.message).toContain("accepts only");
  });

  test.each(["--config --commit", "--config --leave-unstaged", "--config --no-auto-fix"])(
    "rejects %s",
    (args) => {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("--config");
    },
  );

  test("rejects mutually exclusive landing pairs", () => {
    expect(parseReviewCommandArgs("--fix --commit --leave-unstaged").kind).toBe("error");
  });

  test.each(["--fix --commit --quick", "--fix --leave-unstaged --pr 1"])(
    "keeps --fix-alone rule for review flags in %s",
    (args) => {
      expect(parseReviewCommandArgs(args).kind).toBe("error");
    },
  );

  test("unknown-flag error and help table include the new flags", () => {
    const error = parseReviewCommandArgs("--bogus");
    if (error.kind !== "error") throw new Error("expected an error");
    for (const flag of ["--commit", "--leave-unstaged", "--no-auto-fix"]) {
      expect(error.message).toContain(flag);
    }
    const flags: readonly string[] = REVIEW_COMMAND_OPTIONS.map(({ flag }) => flag);
    for (const flag of ["--commit", "--leave-unstaged", "--no-auto-fix"]) {
      expect(flags).toContain(flag);
    }
    for (const flag of ["--findings-only", "--include-optional"]) {
      expect(flags).not.toContain(flag);
    }
  });
});

describe("collectInvalidReviewFixEnvWarnings", () => {
  test("empty and valid values stay silent", () => {
    expect(collectInvalidReviewFixEnvWarnings({})).toEqual([]);
    expect(collectInvalidReviewFixEnvWarnings({
      PI_REVIEW_FIX_LANDING: "unstaged",
      PI_REVIEW_FIX_AUTO: "1",
    })).toEqual([]);
    expect(collectInvalidReviewFixEnvWarnings({
      PI_REVIEW_FIX_LANDING: " per-fix-commit ",
      PI_REVIEW_FIX_AUTO: " 0 ",
    })).toEqual([]);
    expect(collectInvalidReviewFixEnvWarnings({ PI_REVIEW_FIX_LANDING: "  " })).toEqual([]);
  });

  test("invalid values warn with the expected text", () => {
    const warnings = collectInvalidReviewFixEnvWarnings({
      PI_REVIEW_FIX_LANDING: "commit",
      PI_REVIEW_FIX_AUTO: "yes",
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("PI_REVIEW_FIX_LANDING");
    expect(warnings[1]).toContain("PI_REVIEW_FIX_AUTO");
  });
});

describe("resolveReviewFixDefaults precedence", () => {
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

  test("env wins over file for both keys", () => {
    const file = { fix: { landing: "unstaged" as const, autoFix: false } };
    const env = {
      PI_REVIEW_FIX_LANDING: "per-fix-commit",
      PI_REVIEW_FIX_AUTO: "1",
    };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      landing: "per-fix-commit",
      autoFix: true,
      landingConfigured: true,
    });
  });

  test("invalid env is ignored and falls back to file then session defaults", () => {
    expect(normalizeReviewFixLandingEnv("bogus")).toBeUndefined();
    expect(normalizeReviewFixAutoEnv("yes")).toBeUndefined();
    expect(normalizeReviewFixLandingEnv("  per-fix-commit  ")).toBe("per-fix-commit");
    expect(normalizeReviewFixAutoEnv("1")).toBe(true);
    expect(normalizeReviewFixAutoEnv("0")).toBe(false);

    const file = { fix: { landing: "per-fix-commit" as const, autoFix: true } };
    const env = {
      PI_REVIEW_FIX_LANDING: "bogus",
      PI_REVIEW_FIX_AUTO: "bogus",
    };
    expect(resolveReviewFixDefaults(env, file, trusted)).toMatchObject({
      landing: "per-fix-commit",
      autoFix: true,
      landingConfigured: true,
    });
    expect(resolveReviewFixDefaults(env, undefined, trusted)).toMatchObject({
      landing: "unstaged",
      autoFix: false,
      landingConfigured: false,
    });
  });

  test("mixed sources resolve per key without suppressing the file", () => {
    const file = { fix: { landing: "per-fix-commit" as const, autoFix: true } };
    expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_LANDING: "unstaged" }, file, trusted)).toMatchObject({
      landing: "unstaged",
      autoFix: true,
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

describe("fix-mode resolution and dispatch", () => {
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
        tracking: trusted,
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
        tracking: trusted,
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
        tracking: trusted,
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
        tracking: trusted,
      });
      expect(sent).toHaveLength(1);
      expect(calls).toEqual([false]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("headless without config keeps unstaged and never selects", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = "## Findings\n1. issue (blocking): fix the leak\n";
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({ hasUI: false });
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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
        env: { PI_REVIEW_FIX_LANDING: "bogus" },
        fileResolution: { kind: "snapshot", file: { fix: { landing: "per-fix-commit" } } },
        tracking: trusted,
      });
      expect(sent).toHaveLength(1);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("PI_REVIEW_FIX_LANDING"))).toBe(true);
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      expect(resolveReviewFixDefaults({ PI_REVIEW_FIX_AUTO: "1" }, undefined, trusted).autoFix).toBe(true);
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "unstaged" as const } } },
        tracking: trusted,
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "bogus" as never } } },
        tracking: trusted,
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: { PI_REVIEW_FIX_LANDING: "per-fix-commit", PI_REVIEW_FIX_AUTO: "1" },
        fileResolution: { kind: "absent" },
        tracking: trusted,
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
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, notifications, sent, selects } = harness({ hasUI: false });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
      await runReviewFixMode(pi as never, ctx as never, state);
      expect(sent).toHaveLength(0);
      expect(selects).toEqual([]);
      expect(notifications.some((n) => n.message.includes("unrelated changes"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["suggestion (non-blocking): polish the helper"],
    ["nitpick (non-blocking): tighten the name"],
  ])("%s Findings dispatch as fixes", async (entry) => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const report = `## Findings\n1. ${entry}\n`;
      const state = { ...completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] }), findingsCount: 1 };
      const { pi, ctx, selects, sent } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, report);
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        fileResolution: { kind: "snapshot", file: { fix: { landing: "unstaged" } } },
        tracking: trusted,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(`1. ${entry}`);
      expect(selects).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI landing beats file and env without prompting", async () => {
    const { root, git } = initRepo();
    try {
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent, selects } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
      const calls: boolean[] = [];
      await runReviewFixMode(pi as never, ctx as never, state, (unstaged) => { calls.push(unstaged); }, {
        env: { PI_REVIEW_FIX_LANDING: "unstaged" },
        fileResolution: { kind: "snapshot", file: { fix: { landing: "unstaged" } } },
        tracking: trusted,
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
      writeReviewSettingsFile(root, { fix: { landing: "unstaged" } });
      const before = readFileSync(join(root, ".pi", "code-review-settings.json"), "utf8");
      const headSha = git("rev-parse", "HEAD");
      const mainSha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
      const state = completedState({ repoRoot: root, branch: "topic", mainSha, headSha, changedFiles: ["topic.txt"] });
      const { pi, ctx, sent } = harness({ hasUI: true });
      ctx.cwd = root;
      withReport(ctx, state, "## Findings\n1. issue (blocking): fix the leak\n");
      await runReviewFixMode(pi as never, ctx as never, state, undefined, {
        env: {},
        tracking: trusted,
        cli: { landing: "per-fix-commit" },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Commit each Finding as you fix it");
      expect(readFileSync(join(root, ".pi", "code-review-settings.json"), "utf8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("config fix display and gate", () => {
  test("config output shows fix values from the repo file", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({
        reviewer: { thinking: "low" },
        light: { thinking: "low" },
        fix: { landing: "per-fix-commit", autoFix: true, selection: "all" },
      }),
    );
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (.pi/code-review-settings.json):");
    expect(details).not.toContain("scope");
    expect(details).toContain("landing per-fix-commit");
    expect(details).toContain("auto-fix on");
    expect(details).toContain("selection all");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows safe defaults when no fix is stored", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (safe defaults):");
    expect(details).not.toContain("scope");
    expect(details).toContain("landing unstaged");
    expect(details).toContain("auto-fix off");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows mixed sources when only one fix key is env-pinned", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { landing: "unstaged", autoFix: false } }),
    );
    process.env.PI_REVIEW_FIX_LANDING = "per-fix-commit";
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (mixed sources (see pins below)):");
    expect(details).toContain("landing per-fix-commit");
    expect(details).toContain("Fix env overrides file for: landing.");
    delete process.env.PI_REVIEW_FIX_LANDING;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows mixed sources without pins when no fix key is env-pinned", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { landing: "per-fix-commit", autoFix: true } }),
    );
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (mixed sources):");
    expect(details).not.toContain("see pins below");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows environment source only when every fix key is env-pinned", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { landing: "unstaged", autoFix: false } }),
    );
    process.env.PI_REVIEW_FIX_LANDING = "per-fix-commit";
    process.env.PI_REVIEW_FIX_AUTO = "1";
    process.env.PI_REVIEW_FIX_SELECTION = "all";
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (environment):");
    expect(details).toContain("Fix env overrides file for: landing, auto-fix, selection.");
    delete process.env.PI_REVIEW_FIX_LANDING;
    delete process.env.PI_REVIEW_FIX_AUTO;
    delete process.env.PI_REVIEW_FIX_SELECTION;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate Keep preserves fix keys", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = {
      reviewer: { thinking: "low" },
      light: { thinking: "low" },
      fix: { landing: "per-fix-commit", autoFix: true },
    };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    const ctx = makeCtx({
      select: async (title) => {
        if (title.startsWith("Review setup - current:")) {
          expect(title).toContain("fix per-fix-commit / auto-fix on");
          return "Keep current";
        }
        throw new Error("must not prompt tiers after Keep");
      },
      confirm: async () => true,
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("kept");
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(before);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate Reset clears fix keys by deleting the file", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({
        reviewer: { thinking: "low" },
        fix: { landing: "per-fix-commit", autoFix: true },
      }),
    );
    const ctx = makeCtx({
      select: async (title) => {
        if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
        throw new Error("must not prompt tiers after reset");
      },
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("reset");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    expect(await formatReviewCurrentConfig(repoRoot, "off")).toContain("Fix defaults (safe defaults):");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config Update prompts tiers and fix keys", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { thinking: "low" }, light: { thinking: "low" } }),
    );
    const ctx = makeCtx({
      select: async (title) => {
        if (title.startsWith("Review setup - current:")) return "Update values";
        if (title === "Review fix landing") return "Commit each fix as you go";
        if (title === "Review auto-fix after review") return "On";
        if (title === "Review --fix finding selection") return "Always apply all findings";
        if (title.includes("model")) return "acme/strong";
        return "high";
      },
      confirm: async () => true,
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
    const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
    expect(saved.fix).toEqual({ landing: "per-fix-commit", autoFix: true, selection: "all" });
    expect(saved.reviewer.model).toBe("acme/strong");
    expect(saved.light.model).toBe("acme/strong");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config Update skips env-pinned fix keys", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { thinking: "low" }, light: { thinking: "low" } }),
    );
    process.env.PI_REVIEW_FIX_LANDING = "unstaged";
    const seen: string[] = [];
    const ctx = makeCtx({
      select: async (title) => {
        seen.push(title);
        if (title.startsWith("Review setup - current:")) return "Update values";
        if (title === "Review auto-fix after review") return "Off";
        if (title === "Review --fix finding selection") return "Select findings interactively";
        if (title.includes("model")) return "acme/strong";
        return "high";
      },
      confirm: async () => true,
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
    expect(seen).not.toContain("Review fix landing");
    const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
    expect(saved.fix.landing).toBeUndefined();
    expect(saved.fix.autoFix).toBe(false);
    delete process.env.PI_REVIEW_FIX_LANDING;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate stays available when all model tiers are env-pinned", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { thinking: "low" }, light: { thinking: "low" } }),
    );
    const savedModelEnv = process.env.PI_REVIEW_MODEL;
    process.env.PI_REVIEW_MODEL = "acme/strong";
    try {
      const seen: string[] = [];
      const ctx = makeCtx({
        select: async (title) => {
          seen.push(title);
          if (title.startsWith("Review setup - current:")) return "Update values";
          if (title === "Review fix landing") return "Leave fixes unstaged";
          if (title === "Review auto-fix after review") return "Off";
          if (title === "Review --fix finding selection") return "Select findings interactively";
          throw new Error(`must not prompt tiers when env-pinned: ${title}`);
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      expect(seen).toContain("Review fix landing");
      const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
      expect(saved.fix).toEqual({ landing: "unstaged", autoFix: false, selection: "select" });
      expect(saved.reviewer).toEqual({ thinking: "low" });
    } finally {
      if (savedModelEnv === undefined) delete process.env.PI_REVIEW_MODEL;
      else process.env.PI_REVIEW_MODEL = savedModelEnv;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("tier setup preserves existing fix keys without prompting fix", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { landing: "per-fix-commit", autoFix: false } }),
    );
    const seen: string[] = [];
    const ctx = makeCtx({
      select: async (title) => {
        seen.push(title);
        if (title.includes("model")) return "acme/strong";
        return "low";
      },
      confirm: async () => false,
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined)).toBe("saved");
    expect(seen).not.toContain("Review fix landing");
    expect(seen).not.toContain("Review auto-fix after review");
    const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
    expect(saved.fix).toEqual({ landing: "per-fix-commit", autoFix: false });
    expect(saved.reviewer).toBeDefined();
    expect(saved.light).toBeDefined();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config Update cancel at each fix prompt leaves the file unchanged", async () => {
    for (const cancelAt of ["Review fix landing", "Review auto-fix after review"] as const) {
      const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
      try {
        mkdirSync(join(repoRoot, ".pi"), { recursive: true });
        const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
        const path = join(repoRoot, ".pi", "code-review-settings.json");
        writeFileSync(path, JSON.stringify(before));
        const savedModelEnv = process.env.PI_REVIEW_MODEL;
        process.env.PI_REVIEW_MODEL = "acme/strong";
        try {
          const ctx = makeCtx({
            select: async (title) => {
              if (title.startsWith("Review setup - current:")) return "Update values";
              if (title === cancelAt) return undefined;
              if (title === "Review fix landing") return "Leave fixes unstaged";
              if (title === "Review auto-fix after review") return "Off";
              throw new Error(`unexpected prompt: ${title}`);
            },
            confirm: async () => true,
          });
          expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
          expect(readFileSync(path, "utf8")).toBe(JSON.stringify(before));
        } finally {
          if (savedModelEnv === undefined) delete process.env.PI_REVIEW_MODEL;
          else process.env.PI_REVIEW_MODEL = savedModelEnv;
        }
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    }
  });

  test("--config Update cancel at auto-fix with env-pinned landing leaves the file unchanged", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    try {
      mkdirSync(join(repoRoot, ".pi"), { recursive: true });
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      const path = join(repoRoot, ".pi", "code-review-settings.json");
      writeFileSync(path, JSON.stringify(before));
      const savedModelEnv = process.env.PI_REVIEW_MODEL;
      const savedLandingEnv = process.env.PI_REVIEW_FIX_LANDING;
      process.env.PI_REVIEW_MODEL = "acme/strong";
      process.env.PI_REVIEW_FIX_LANDING = "per-fix-commit";
      const seen: string[] = [];
      try {
        const ctx = makeCtx({
          select: async (title) => {
            seen.push(title);
            if (title.startsWith("Review setup - current:")) return "Update values";
            if (title === "Review auto-fix after review") return undefined;
            throw new Error(`unexpected prompt: ${title}`);
          },
          confirm: async () => true,
        });
        expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
        expect(seen).not.toContain("Review fix landing");
        expect(readFileSync(path, "utf8")).toBe(JSON.stringify(before));
      } finally {
        if (savedModelEnv === undefined) delete process.env.PI_REVIEW_MODEL;
        else process.env.PI_REVIEW_MODEL = savedModelEnv;
        if (savedLandingEnv === undefined) delete process.env.PI_REVIEW_FIX_LANDING;
        else process.env.PI_REVIEW_FIX_LANDING = savedLandingEnv;
      }
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("--config on a fresh repo with env-pinned tiers still configures and saves fix defaults", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    const savedModelEnv = process.env.PI_REVIEW_MODEL;
    process.env.PI_REVIEW_MODEL = "acme/strong";
    try {
      const seen: string[] = [];
      const ctx = makeCtx({
        select: async (title) => {
          seen.push(title);
          if (title === "Review fix landing") return "Commit each fix as you go";
          if (title === "Review auto-fix after review") return "On";
          if (title === "Review --fix finding selection") return "Always apply all findings";
          throw new Error(`unexpected prompt: ${title}`);
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      expect(seen).toEqual(["Review fix landing", "Review auto-fix after review", "Review --fix finding selection"]);
      const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
      expect(saved).toEqual({
        fix: { landing: "per-fix-commit", autoFix: true, selection: "all" },
      });
    } finally {
      if (savedModelEnv === undefined) delete process.env.PI_REVIEW_MODEL;
      else process.env.PI_REVIEW_MODEL = savedModelEnv;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("--config Update on invalid-fix-only file with all keys env-pinned does not write unreadable {}", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    const savedModelEnv = process.env.PI_REVIEW_MODEL;
    process.env.PI_REVIEW_MODEL = "acme/strong";
    process.env.PI_REVIEW_FIX_LANDING = "unstaged";
    process.env.PI_REVIEW_FIX_AUTO = "0";
    process.env.PI_REVIEW_FIX_SELECTION = "all";
    try {
      mkdirSync(join(repoRoot, ".pi"), { recursive: true });
      const raw = JSON.stringify({ fix: { landing: "bogus" } });
      const path = join(repoRoot, ".pi", "code-review-settings.json");
      writeFileSync(path, raw);
      const ctx = makeCtx({
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Update values";
          throw new Error(`unexpected prompt: ${title}`);
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
      expect(readFileSync(path, "utf8")).toBe(raw);
    } finally {
      if (savedModelEnv === undefined) delete process.env.PI_REVIEW_MODEL;
      else process.env.PI_REVIEW_MODEL = savedModelEnv;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
