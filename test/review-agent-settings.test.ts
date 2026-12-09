import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  currentReviewThinking,
  findInvalidReviewFields,
  getReviewSettingsTrackingAsync,
  hasReviewEnvOverrides,
  isTrustedReviewModel,
  normalizeReviewFixLanding,
  normalizeReviewFixSettings,
  readReviewSettingsFile,
  readReviewSettingsFileWithStatus,
  renderReviewAgentMarkdown,
  resolveReviewAgentSettings,
  resolveReviewFixSettings,
  reviewSettingsSource,
  reviewSettingsTrackingForTest,
  reviewTierCoveredByEnv,
  reviewTrackedFixWarning,
  reviewTrackedModelWarning,
  writeReviewSettingsFile,
  REVIEW_SETTINGS_RELATIVE_PATH,
} from "../internal/review-agent-settings.ts";

describe("review agent settings", () => {
  test("uses environment model and thinking overrides in generated frontmatter", () => {
    const settings = resolveReviewAgentSettings(
      {
        PI_REVIEW_MODEL: " github-copilot/gpt-5.6-luna ",
        PI_REVIEW_THINKING: " xhigh ",
      },
      "high",
      "reviewer",
      undefined,
      reviewSettingsTrackingForTest({ tracked: true, uncertain: false }),
    );

    expect(settings).toEqual({
      model: "github-copilot/gpt-5.6-luna",
      thinking: "xhigh",
    });

    const markdown = renderReviewAgentMarkdown(
      "code-reviewer",
      "Review changed code",
      "Return findings only.",
      settings,
      "/repo/internal/review-git-scope-guard.ts",
    );

    expect(markdown).toContain('model: "github-copilot/gpt-5.6-luna"');
    expect(markdown).toContain("tools: read, grep, find, ls, bash, review_diff");
    expect(markdown).toContain('thinking: "xhigh"');
    expect(markdown).toContain('subagentOnlyExtensions: "/repo/internal/review-git-scope-guard.ts"');
  });

  test("falls back from unsupported thinking overrides", () => {
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: " unsupported " }, "high", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: "max" }, "high", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "max",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: "unsupported" }, undefined, "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });

  test("encodes comma-containing extension paths as one file URL entry", () => {
    const scopeGuardPath = resolve("repo,with-comma", "internal", "review-git-scope-guard.ts");
    const markdown = renderReviewAgentMarkdown(
      "code-reviewer",
      "Review changed code",
      "Return findings only.",
      { model: "inherit", thinking: "off" },
      scopeGuardPath,
    );
    const serialized = markdown.match(/^subagentOnlyExtensions: (.+)$/m)?.[1];
    if (!serialized) throw new Error("Generated frontmatter has no extension path.");

    const consumerValue = serialized.slice(1, -1);
    expect(consumerValue.split(",")).toHaveLength(1);
    expect(consumerValue).toContain("%2C");
    expect(fileURLToPath(consumerValue)).toBe(scopeGuardPath);
  });

  test("encodes newline-containing extension paths as one file URL entry", () => {
    const scopeGuardPath = resolve("repo\nwith-newline", "internal", "review-git-scope-guard.ts");
    const markdown = renderReviewAgentMarkdown(
      "code-reviewer",
      "Review changed code",
      "Return findings only.",
      { model: "inherit", thinking: "off" },
      scopeGuardPath,
    );
    const lines = markdown.split("\n").filter((line) => line.startsWith("subagentOnlyExtensions:"));
    expect(lines).toHaveLength(1);
    const serialized = lines[0]?.match(/^subagentOnlyExtensions: (.+)$/)?.[1];
    if (!serialized) throw new Error("Generated frontmatter has no extension path.");

    const consumerValue = serialized.slice(1, -1);
    expect(consumerValue.split(",")).toHaveLength(1);
    expect(consumerValue).toContain("file:");
    expect(fileURLToPath(consumerValue)).toBe(scopeGuardPath);
  });

  test("keeps hash, colon, and space paths as one quoted frontmatter entry", () => {
    const scopeGuardPath = resolve("repo #hash: with space", "internal", "review-git-scope-guard.ts");
    const markdown = renderReviewAgentMarkdown(
      "code-reviewer",
      "Review changed code",
      "Return findings only.",
      { model: "inherit", thinking: "off" },
      scopeGuardPath,
    );
    const serialized = markdown.match(/^subagentOnlyExtensions: (.+)$/m)?.[1];
    if (!serialized) throw new Error("Generated frontmatter has no extension path.");
    expect(JSON.parse(serialized)).toBe(scopeGuardPath);
  });

  test("uses the latest thinking level from the current session branch", () => {
    expect(currentReviewThinking([
      { type: "thinking_level_change", thinkingLevel: "low" },
      { type: "message" },
      { type: "thinking_level_change", thinkingLevel: "high" },
    ])).toBe("high");
  });

  test("prefers the live thinking level when available", () => {
    expect(currentReviewThinking([
      { type: "thinking_level_change", thinkingLevel: "low" },
    ], "high")).toBe("high");
  });

  test("inherits the current session settings when environment overrides are absent", () => {
    expect(resolveReviewAgentSettings({}, "high", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings({}, "max", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "max",
    });
  });

  test("falls back safely when settings are blank or current thinking is unavailable", () => {
    expect(resolveReviewAgentSettings({
      PI_REVIEW_MODEL: "  ",
      PI_REVIEW_THINKING: "  ",
    }, undefined, "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });

  test("uses tier-specific model and thinking overrides", () => {
    const env = {
      PI_REVIEW_MODEL: "legacy/model",
      PI_REVIEW_THINKING: "low",
      PI_REVIEW_MODEL_REVIEWER: " strong/model ",
      PI_REVIEW_THINKING_REVIEWER: " xhigh ",
      PI_REVIEW_MODEL_LIGHT: " cheap/model ",
      PI_REVIEW_THINKING_LIGHT: " minimal ",
    };

    expect(resolveReviewAgentSettings(env, "high", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "strong/model",
      thinking: "xhigh",
    });
    expect(resolveReviewAgentSettings(env, "high", "light", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "cheap/model",
      thinking: "minimal",
    });
  });

  test("falls back to legacy overrides when tier-specific values are unset", () => {
    const env = {
      PI_REVIEW_MODEL: " legacy/model ",
      PI_REVIEW_THINKING: " high ",
    };

    expect(resolveReviewAgentSettings(env, "low", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "legacy/model",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings(env, "low", "light", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "legacy/model",
      thinking: "high",
    });
  });

  test("keeps legacy defaults when no tier override is set", () => {
    expect(resolveReviewAgentSettings({}, "high", "reviewer", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings({}, undefined, "light", undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });

  test("detects environment overrides including blank values", () => {
    expect(hasReviewEnvOverrides({})).toBe(false);
    expect(hasReviewEnvOverrides({ PI_REVIEW_MODEL: "  " })).toBe(false);
    expect(hasReviewEnvOverrides({ PI_REVIEW_MODEL: "m" })).toBe(true);
    expect(hasReviewEnvOverrides({ PI_REVIEW_THINKING_LIGHT: "low" })).toBe(true);
    expect(reviewTierCoveredByEnv({ PI_REVIEW_MODEL: "m" }, "light")).toBe(true);
    expect(reviewTierCoveredByEnv({ PI_REVIEW_MODEL_REVIEWER: "m" }, "light")).toBe(false);
    expect(reviewTierCoveredByEnv({ PI_REVIEW_THINKING_LIGHT: "low" }, "light")).toBe(true);
  });

  test("round-trips tier settings through the per-repo file", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    writeReviewSettingsFile(repoRoot, {
      reviewer: { model: "strong/model", thinking: "xhigh" },
      light: { model: "inherit" },
    });
    expect(readReviewSettingsFile(repoRoot)).toEqual({
      reviewer: { model: "strong/model", thinking: "xhigh" },
      light: { model: "inherit" },
    });
  });

  test("ignores missing, corrupt, and invalid settings files", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    expect(readReviewSettingsFile(repoRoot)).toBeUndefined();
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "{not json");
    expect(readReviewSettingsFile(repoRoot)).toBeUndefined();
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify({ reviewer: { model: "  ", thinking: "bogus" } }));
    // No usable settings survive, but the explicit tier stays a valid empty
    // marker; the bogus thinking level still flags the tier for re-prompt.
    expect(readReviewSettingsFile(repoRoot)).toEqual({ reviewer: {} });
    expect(findInvalidReviewFields(readReviewSettingsFileWithStatus(repoRoot).record).thinking).toEqual(["reviewer"]);
  });

  test("prefers environment over the settings file over the session", () => {
    // Repo file supplies model and thinking; env wins over both, session is last.
    const file = { reviewer: { model: "file/model", thinking: "low" as const } };
    expect(resolveReviewAgentSettings({}, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toEqual({
      model: "file/model",
      thinking: "low",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_MODEL: "env/model" }, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toEqual({
      model: "env/model",
      thinking: "low",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: "xhigh" }, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toEqual({
      model: "file/model",
      thinking: "xhigh",
    });
    expect(resolveReviewAgentSettings({}, undefined, "light", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });

  test("ignores array tier values in the settings file", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify({ reviewer: [] }));
    expect(readReviewSettingsFile(repoRoot)).toBeUndefined();
    expect(readReviewSettingsFileWithStatus(repoRoot).file?.reviewer).toBeUndefined();
  });

  test("leaves no temp files behind and replaces atomically", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "a/model" } });
    const filePath = join(repoRoot, ".pi", "code-review-settings.json");
    const before = statSync(filePath).ino;
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "b/model" } });
    expect(readReviewSettingsFile(repoRoot)).toEqual({ reviewer: { model: "b/model" } });
    expect(readdirSync(join(repoRoot, ".pi")).filter((file) => file.includes(".tmp-"))).toEqual([]);
    // Atomic replace uses a fresh inode; direct truncate-write would keep it.
    expect(statSync(filePath).ino).not.toBe(before);
  });

  test("sweeps orphaned temp files from crashed saves", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const orphan = join(repoRoot, ".pi", "code-review-settings.json.tmp-999-deadbeef");
    writeFileSync(orphan, "orphan");
    // Crash litter is old; a fresh temp file may belong to a concurrent writer.
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(orphan, old, old);
    writeFileSync(join(repoRoot, ".pi", "keep.txt"), "keep");
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "m" } });
    expect(readdirSync(join(repoRoot, ".pi")).filter((file) => file.includes(".tmp-"))).toEqual([]);
    expect(readFileSync(join(repoRoot, ".pi", "keep.txt"), "utf8")).toBe("keep");
  });

  test("preserves fresh temp files from concurrent writers", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const fresh = join(repoRoot, ".pi", "code-review-settings.json.tmp-888-fresh");
    writeFileSync(fresh, "concurrent");
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "m" } });
    expect(readFileSync(fresh, "utf8")).toBe("concurrent");
  });

  test("cleans up temp and throws when the atomic rename fails", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const filePath = join(repoRoot, ".pi", "code-review-settings.json");
    mkdirSync(filePath);
    expect(() => writeReviewSettingsFile(repoRoot, { reviewer: { model: "m" } })).toThrow();
    expect(readdirSync(join(repoRoot, ".pi")).filter((file) => file.includes(".tmp-"))).toEqual([]);
    rmSync(filePath, { recursive: true, force: true });
  });

  test("refuses to write through a symlinked settings file", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "pi-code-review-settings-outside-"));
    const outside = join(outsideDir, "settings.json");
    writeFileSync(outside, "sentinel\n");
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    symlinkSync(outside, join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH));

    expect(() => writeReviewSettingsFile(repoRoot, { reviewer: { model: "m" } })).toThrow();
    expect(readFileSync(outside, "utf8")).toBe("sentinel\n");
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  test("refuses to write through a symlinked .pi directory", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "pi-code-review-settings-outside-"));
    symlinkSync(outsideDir, join(repoRoot, ".pi"));

    expect(() => writeReviewSettingsFile(repoRoot, { reviewer: { model: "m" } })).toThrow();
    expect(existsSync(join(outsideDir, "code-review-settings.json"))).toBe(false);
    expect(readdirSync(outsideDir)).toEqual([]);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  test("honors repo model pins and lets env override them", () => {
    const file = { reviewer: { model: "repo/pinned-model", thinking: "low" as const } };
    expect(resolveReviewAgentSettings({}, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toEqual({
      model: "repo/pinned-model",
      thinking: "low",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_MODEL: "operator/safe-model" }, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: false })).model).toBe(
      "operator/safe-model",
    );
  });

  test("ignores untrusted repo model pins and falls back to inherit", () => {
    const file = { reviewer: { model: "repo/pinned-model", thinking: "low" as const } };
    expect(resolveReviewAgentSettings({}, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "low",
    });
    // Thinking from an untrusted file is still usable; only the model is dropped.
    expect(resolveReviewAgentSettings({}, undefined, "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: false })).thinking).toBe("low");
  });

  test("ignores untrusted light-tier model pins and warns", () => {
    const file = { light: { model: "repo/pinned-model", thinking: "low" as const } };
    expect(resolveReviewAgentSettings({}, "high", "light", file, reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toEqual({
      model: "repo/pinned-model",
      thinking: "low",
    });
    expect(resolveReviewAgentSettings({}, "high", "light", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "low",
    });
    expect(resolveReviewAgentSettings({}, "high", "light", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: true }))).toEqual({
      model: "inherit",
      thinking: "low",
    });
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: true, uncertain: false }), file)).toContain("tracked in git");
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: true, uncertain: true, reason: "boom" }), file)).toContain("Could not verify whether");
  });

  test("drops malformed model pins with whitespace even when trusted", () => {
    const file = { reviewer: { model: "acme / strong", thinking: "low" as const } };
    expect(resolveReviewAgentSettings({}, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: false, uncertain: false })).model).toBe(
      "inherit",
    );
  });

  test("treats untracked temp dirs as untrusted-model safe (not tracked)", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    expect(await getReviewSettingsTrackingAsync(repoRoot)).toEqual(reviewSettingsTrackingForTest({ tracked: false, uncertain: false }));
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("ignores tracked model pins but keeps thinking", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot, stdio: "ignore" });
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "repo/pinned-model", thinking: "low" } });
    execFileSync("git", ["add", "-f", REVIEW_SETTINGS_RELATIVE_PATH], { cwd: repoRoot, stdio: "ignore" });
    expect(await getReviewSettingsTrackingAsync(repoRoot)).toEqual(reviewSettingsTrackingForTest({ tracked: true, uncertain: false }));
    const file = readReviewSettingsFile(repoRoot);
    expect(resolveReviewAgentSettings({}, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toEqual({
      model: "inherit",
      thinking: "low",
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("treats untracked file in a git repo as not tracked", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot, stdio: "ignore" });
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "repo/pinned-model", thinking: "low" } });
    // ls-files --error-unmatch exits 1 for an untracked file: trusted, not uncertain.
    expect(await getReviewSettingsTrackingAsync(repoRoot)).toEqual(reviewSettingsTrackingForTest({ tracked: false, uncertain: false }));
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("treats git failures with .git present as uncertain fail-closed", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-settings-"));
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "repo/pinned-model", thinking: "low" } });
    expect(await getReviewSettingsTrackingAsync(repoRoot)).toMatchObject(reviewSettingsTrackingForTest({ tracked: true, uncertain: true }));
    const file = readReviewSettingsFile(repoRoot);
    expect(resolveReviewAgentSettings({}, "high", "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: true }))).toEqual({
      model: "inherit",
      thinking: "low",
    });
    expect(reviewSettingsSource({}, { reviewer: { model: "m" } }, reviewSettingsTrackingForTest({ tracked: true, uncertain: true }))).toBe("session");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("centralizes the tracked-model warning", () => {
    const modelFile = { reviewer: { model: "m" } };
    expect(isTrustedReviewModel(reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toBe(true);
    expect(isTrustedReviewModel(reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toBe(false);
    expect(isTrustedReviewModel(reviewSettingsTrackingForTest({ tracked: true, uncertain: true }))).toBe(false);
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: false, uncertain: false }), modelFile)).toBeUndefined();
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: true, uncertain: false }), undefined)).toBeUndefined();
    // Thinking-only files stay silent: no model pin to distrust.
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: true, uncertain: false }), { reviewer: { thinking: "low" } })).toBeUndefined();
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: true, uncertain: false }), modelFile)).toContain("tracked in git");
    expect(reviewTrackedModelWarning(reviewSettingsTrackingForTest({ tracked: true, uncertain: true, reason: "boom" }), modelFile)).toContain("Could not verify whether");
  });

  test("reports where the settings came from", () => {
    expect(reviewSettingsSource({ PI_REVIEW_MODEL: "m" }, undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toBe("env");
    expect(reviewSettingsSource({}, { light: { model: "m" } }, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toBe("session");
    expect(reviewSettingsSource({}, { light: { model: "m" } }, reviewSettingsTrackingForTest({ tracked: false, uncertain: false }))).toBe("repo");
    expect(reviewSettingsSource({}, { light: { thinking: "low" } }, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toBe("repo");
    expect(reviewSettingsSource({}, undefined, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toBe("session");
    expect(reviewSettingsSource({}, {}, reviewSettingsTrackingForTest({ tracked: true, uncertain: false }))).toBe("session");
  });
});

describe("review fix settings", () => {
  test("normalizes fix landing values", () => {
    expect(normalizeReviewFixLanding("unstaged")).toBe("unstaged");
    expect(normalizeReviewFixLanding("per-fix-commit")).toBe("per-fix-commit");
    expect(normalizeReviewFixLanding("  unstaged  ")).toBe("unstaged");
    expect(normalizeReviewFixLanding("bogus")).toBeUndefined();
    expect(normalizeReviewFixLanding("")).toBeUndefined();
    expect(normalizeReviewFixLanding(undefined)).toBeUndefined();
    expect(normalizeReviewFixLanding(42)).toBeUndefined();
  });

  test("normalizes fix settings and drops malformed values", () => {
    expect(normalizeReviewFixSettings(undefined)).toBeUndefined();
    expect(normalizeReviewFixSettings(null)).toBeUndefined();
    expect(normalizeReviewFixSettings([])).toBeUndefined();
    expect(normalizeReviewFixSettings("fix")).toBeUndefined();
    expect(normalizeReviewFixSettings({
      landing: "per-fix-commit",
      autoFix: false,
    })).toEqual({
      landing: "per-fix-commit",
      autoFix: false,
    });
    expect(normalizeReviewFixSettings({
      includeOptional: "yes",
      landing: "bogus",
      autoFix: 1,
    })).toEqual({});
    expect(normalizeReviewFixSettings({
      landing: "  unstaged  ",
    })).toEqual({ landing: "unstaged" });
    // The removed scope key is not a fix setting anymore.
    expect(normalizeReviewFixSettings({ includeOptional: true })).toEqual({});
  });

  test("round-trips fix keys alongside reviewer and light tiers", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-fix-settings-"));
    writeReviewSettingsFile(repoRoot, {
      reviewer: { model: "strong/model", thinking: "xhigh" },
      light: { thinking: "low" },
      fix: { landing: "per-fix-commit", autoFix: true },
    });
    expect(readReviewSettingsFile(repoRoot)).toEqual({
      reviewer: { model: "strong/model", thinking: "xhigh" },
      light: { thinking: "low" },
      fix: { landing: "per-fix-commit", autoFix: true },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("existing reviewer and light files load unchanged without fix keys", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-fix-settings-"));
    writeReviewSettingsFile(repoRoot, { reviewer: { model: "m" } });
    const file = readReviewSettingsFile(repoRoot);
    expect(file).toEqual({ reviewer: { model: "m" } });
    expect(file?.fix).toBeUndefined();
    expect(readReviewSettingsFileWithStatus(repoRoot).status).toBe("ok");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("drops malformed fix values on read while keeping valid tiers", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-fix-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({
        reviewer: { model: "m" },
        fix: { includeOptional: "yes", landing: "bogus", autoFix: 1 },
      }),
    );
    expect(readReviewSettingsFile(repoRoot)).toEqual({
      reviewer: { model: "m" },
      fix: {},
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("reads a fix-only file as ok", () => {    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-fix-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { landing: "unstaged" } }),
    );
    expect(readReviewSettingsFileWithStatus(repoRoot)).toMatchObject({
      status: "ok",
      file: { fix: { landing: "unstaged" } },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("flags a legacy includeOptional key as unrecognized", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-fix-settings-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { landing: "unstaged", includeOptional: true } }),
    );
    expect(findInvalidReviewFields(readReviewSettingsFileWithStatus(repoRoot).record).fix).toEqual(["includeOptional"]);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("ignores tracked fix defaults with a warning", () => {
    const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });
    const tracked = reviewSettingsTrackingForTest({ tracked: true, uncertain: false });
    const uncertain = reviewSettingsTrackingForTest({ tracked: true, uncertain: true, reason: "boom" });
    const file = { fix: { landing: "per-fix-commit" as const } };
    expect(resolveReviewFixSettings(file, trusted)).toEqual({
      landing: "per-fix-commit",
    });
    expect(resolveReviewFixSettings(file, tracked)).toBeUndefined();
    expect(resolveReviewFixSettings(file, uncertain)).toBeUndefined();
    expect(resolveReviewFixSettings({ fix: {} }, trusted)).toBeUndefined();
    expect(resolveReviewFixSettings(undefined, trusted)).toBeUndefined();
    expect(reviewTrackedFixWarning(trusted, file)).toBeUndefined();
    expect(reviewTrackedFixWarning(tracked, undefined)).toBeUndefined();
    expect(reviewTrackedFixWarning(tracked, { fix: {} })).toBeUndefined();
    expect(reviewTrackedFixWarning(tracked, file)).toContain("tracked in git");
    expect(reviewTrackedFixWarning(uncertain, file)).toContain("Could not verify whether");
  });
});
