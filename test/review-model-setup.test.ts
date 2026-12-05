import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureReviewModelSetup, formatReviewCurrentConfig, isThinkingLevelsDegraded, reviewRoutingNotice, thinkingLevelsForModel } from "../internal/review-model-setup.ts";
import { getReviewSettingsTrackingAsync, readReviewSettingsFile, resolveReviewAgentSettings, reviewSettingsTrackingForTest } from "../internal/review-agent-settings.ts";

const saved: Record<string, string | undefined> = {};
for (const key of [
  "PI_REVIEW_MODEL",
  "PI_REVIEW_THINKING",
  "PI_REVIEW_MODEL_REVIEWER",
  "PI_REVIEW_MODEL_LIGHT",
  "PI_REVIEW_THINKING_REVIEWER",
  "PI_REVIEW_THINKING_LIGHT",
]) {
  saved[key] = process.env[key];
  delete process.env[key];
}
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("review model setup", () => {
  test("re-prompts a tier whose saved thinking level is unrecognized", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "some-model", thinking: "bogus-level" } }),
    );

    const selected: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        select: async (title: string, _options: string[]) => {
          selected.push(title);
          return title.includes("model") ? "inherit" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);

    // Model first (inherit keeps the session model), then thinking.
    expect(selected).toEqual(["Reviewer lenses model", "Reviewer lenses thinking level"]);
    const raw = readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8");
    expect(raw).not.toContain("bogus-level");
    expect(JSON.parse(raw)).toEqual({ reviewer: { thinking: "low" } });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("second-step cancel writes no file", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async (title: string) => (title.includes("model") ? "inherit" : undefined),
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    const result = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(result).toBe("no-change");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("save-error when settings cannot be written", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    writeFileSync(join(repoRoot, ".pi"), "blocking file");
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async (title: string) =>
          title.includes("model") ? "inherit" : "Follow session (/thinking)",
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    const result = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(result).toBe("save-error");
    expect(warnings.some((w) => w.includes("Unable to save review model settings"))).toBe(true);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("stores a follow-session choice without re-prompting", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });

    const ctx = {
      hasUI: true,
      ui: {
        select: async (title: string) =>
          title.includes("model") ? "inherit" : "Follow session (/thinking)",
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: {},
    });

    const quiet = {
      hasUI: true,
      ui: {
        select: async () => {
          throw new Error("Setup must not prompt for a tier already asked about.");
        },
        confirm: async () => {
          throw new Error("Setup must not prompt for a tier already asked about.");
        },
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(quiet, repoRoot, ["reviewer"], undefined);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("warns and offers inherit-only when the catalogue throws", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => { throw new Error("registry down"); },
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (title.includes("model")) expect(options).toEqual(["inherit"]);
          return title.includes("model") ? "inherit" : "Follow session (/thinking)";
        },
        confirm: async () => false,
        notify: (message: string, level: string) => { warnings.push(`${level}:${message}`); },
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(warnings.some((w) => w.includes("Unable to load model catalogue") && w.includes("registry down"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({ reviewer: {} });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("re-prompts a saved thinking level the saved model does not support", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme/plain", thinking: "high" } }),
    );
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "plain", provider: "acme", reasoning: false }],
      },
      ui: {
        select: async (title: string) => title.includes("model") ? "acme/plain" : "off",
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/plain", thinking: "off" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("re-prompts an ambiguous bare-id model that collides across providers", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "mini", thinking: "low" } }),
    );
    let prompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [
          { id: "mini", provider: "acme", reasoning: true },
          { id: "mini", provider: "other", reasoning: false },
        ],
      },
      ui: {
        select: async (title: string) => {
          prompts++;
          return title.includes("model") ? "acme/mini" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(prompts).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/mini", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("re-prompts a 0-match typo model", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme/does-not-exist", thinking: "low" } }),
    );
    let prompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }],
      },
      ui: {
        select: async (title: string) => {
          prompts++;
          return title.includes("model") ? "acme/strong" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(prompts).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/strong", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("re-prompts a whitespace model pin", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme / strong", thinking: "low" } }),
    );
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }],
      },
      ui: {
        select: async (title: string) => {
          prompts++;
          return title.includes("model") ? "acme/strong" : "low";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(prompts).toBeGreaterThan(0);
    expect(warnings.some((w) => w.includes("unrecognized model"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/strong", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("heals a typo tier even when another tier is missing", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ light: { model: "acme/does-not-exist", thinking: "low" } }),
    );
    const titles: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }],
      },
      ui: {
        select: async (title: string) => {
          titles.push(title);
          return title.includes("model") ? "acme/strong" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    // Reviewer missing, light typo: heal must add light so typo cannot persist.
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
    expect(titles).toEqual([
      "Reviewer lenses model",
      "Reviewer lenses thinking level",
      "Light lenses model",
      "Light lenses thinking level",
    ]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/strong", thinking: "low" },
      light: { model: "acme/strong", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("prints the current routing before setup", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const details = await formatReviewCurrentConfig(repoRoot, "high");
    expect(details).toContain("Review models (the session): reviewer inherit / high, light inherit / high.");
    expect(details).toContain(".pi/code-review-settings.json (missing)");
    expect(details).toContain("Precedence: PI_REVIEW_* env");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("force re-prompts tiers that already have saved thinking", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { thinking: "low" }, light: { thinking: "low" } }),
    );
    let prompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }],
      },
      ui: {
        select: async (title: string) => {
          prompts++;
          if (title.startsWith("Review setup - current:")) return "Update values";
          if (title === "Review fix landing") return "Leave fixes unstaged";
          if (title === "Review auto-fix after review") return "Off";
          if (title === "Review --fix finding selection") return "Select findings interactively";
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
    expect(prompts).toBe(0);
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true);
    expect(prompts).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/strong", thinking: "high" },
      light: { model: "acme/strong", thinking: "high" },
      fix: { landing: "unstaged", autoFix: false, selection: "select" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate keeps the current file without prompting tiers", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    let tierPrompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "Keep current";
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("kept");
    expect(tierPrompts).toBe(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(before);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate dismissal leaves the file untouched", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    let tierPrompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return undefined;
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
    expect(tierPrompts).toBe(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(before);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate unknown value leaves the file untouched", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    let tierPrompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "keep";
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
    expect(tierPrompts).toBe(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(before);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate Update then tier cancel leaves the file untouched", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "Update values";
          // Cancel at the first tier model prompt: Update must not clobber.
          return undefined;
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(before);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate with a partially env-pinned tier still offers Keep", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    process.env.PI_REVIEW_MODEL_REVIEWER = "acme/strong";
    let tierPrompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "Keep current";
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("kept");
    expect(tierPrompts).toBe(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(before);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate reset with a partially env-pinned tier keeps env routing", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme/strong", thinking: "high" } }),
    );
    process.env.PI_REVIEW_MODEL_REVIEWER = "acme/strong";
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
          throw new Error("must not prompt tiers after reset");
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("reset");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    expect(await formatReviewCurrentConfig(repoRoot, undefined)).toContain("acme/strong");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate resets to inherit by deleting the file", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme/strong", thinking: "high" } }),
    );
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
          throw new Error("must not prompt tiers after reset");
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("reset");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    expect(await formatReviewCurrentConfig(repoRoot, "high")).toContain("reviewer inherit / high");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate reports save-error when reset delete fails", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const dir = join(repoRoot, ".pi");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "code-review-settings.json");
    writeFileSync(path, JSON.stringify({ reviewer: { thinking: "low" } }));
    // Readable but not writable: settings read succeeds while rmSync throws.
    chmodSync(dir, 0o555);
    const notices: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => {
          if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
          throw new Error("must not prompt tiers after reset");
        },
        confirm: async () => true,
        notify: (message: string) => {
          notices.push(message);
        },
      },
    } as unknown as ExtensionContext;
    let result: string | undefined;
    try {
      result = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(result).toBe("save-error");
    expect(notices.some((message) => message.includes("Unable to reset review model settings"))).toBe(true);
    expect(existsSync(path)).toBe(true);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("filters thinking levels by the chosen model", () => {
    expect(thinkingLevelsForModel(undefined)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(thinkingLevelsForModel({ id: "m", provider: "p", reasoning: false })).toEqual(["off"]);
    expect(
      thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: { off: null, max: null } }),
    ).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect(
      thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: {} }),
    ).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    // Degraded catalogue entry (every level null): full list, not off-only.
    const degraded = { id: "m", provider: "p", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } };
    expect(thinkingLevelsForModel(degraded)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(isThinkingLevelsDegraded(degraded)).toBe(true);
    expect(isThinkingLevelsDegraded({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: { off: null, max: null } })).toBe(false);
    expect(isThinkingLevelsDegraded({ id: "m", provider: "p", reasoning: false })).toBe(false);
    expect(isThinkingLevelsDegraded(undefined)).toBe(false);
  });

  test("offers only off for a non-reasoning model", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "plain", provider: "acme", reasoning: false }],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/plain" : "off";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(thinkingOptions).toEqual(["Follow session (/thinking)", "off"]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/plain", thinking: "off" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("warns and offers full levels for a degraded catalogue entry", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    let thinkingOptions: string[] = [];
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "broken", provider: "acme", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } }],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/broken" : "high";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(thinkingOptions).toContain("high");
    expect(thinkingOptions).not.toEqual(["Follow session (/thinking)", "off"]);
    expect(warnings.some((w) => w.includes("no usable thinking levels"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/broken", thinking: "high" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("keeps a saved degraded pin without re-prompting", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const savedFile = { reviewer: { model: "acme/broken", thinking: "high" as const } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(savedFile));
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "broken", provider: "acme", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } }],
      },
      ui: {
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
    expect(prompts).toBe(0);
    expect(warnings.some((w) => w.includes("no usable thinking levels"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(savedFile);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("treats malformed thinking map values as unsupported", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "odd", provider: "acme", reasoning: true, thinkingLevelMap: { high: 123 } }],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/odd" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(thinkingOptions).not.toContain("high");
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/odd", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("skips malformed catalogue entries and sanitizes bad maps", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let modelOptions: string[] = [];
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [
          { id: "good", provider: "acme", reasoning: true },
          { id: 123, provider: "acme", reasoning: true },
          { provider: "acme", reasoning: true },
          { id: "bad-reason", provider: "acme" },
          { id: "bad-map", provider: "acme", reasoning: true, thinkingLevelMap: [] },
          { id: "unknown-key", provider: "acme", reasoning: true, thinkingLevelMap: { bogus: "x", high: "y" } },
        ],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/good" : "low";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
    expect(modelOptions).toEqual(["inherit", "acme/bad-map", "acme/good", "acme/unknown-key"]);
    expect(warnings.some((w) => w.includes("Skipped 3 malformed"))).toBe(true);
    expect(warnings.some((w) => w.includes("Cleaned 2 models"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/good", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("sanitizes null and primitive thinking maps without crashing", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let modelOptions: string[] = [];
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [
          { id: "null-map", provider: "acme", reasoning: true, thinkingLevelMap: null },
          { id: "prim-map", provider: "acme", reasoning: true, thinkingLevelMap: "high" },
        ],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/null-map" : "low";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
    expect(modelOptions).toEqual(["inherit", "acme/null-map", "acme/prim-map"]);
    expect(warnings.some((w) => w.includes("Cleaned 2 models"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/null-map", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("force re-prompt skips env-pinned tiers and env-pinned fix keys", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    process.env.PI_REVIEW_MODEL = "env/model";
    process.env.PI_REVIEW_FIX_LANDING = "unstaged";
    process.env.PI_REVIEW_FIX_AUTO = "0";
    process.env.PI_REVIEW_FIX_SELECTION = "all";
    let prompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    const didSave = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true);
    expect(prompts).toBe(0);
    expect(didSave).toBe("no-change");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    delete process.env.PI_REVIEW_MODEL;
    delete process.env.PI_REVIEW_FIX_LANDING;
    delete process.env.PI_REVIEW_FIX_AUTO;
    delete process.env.PI_REVIEW_FIX_SELECTION;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("env pin wins over typo file without prompting", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const savedFile = { reviewer: { model: "acme/does-not-exist", thinking: "low" as const } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(savedFile));
    process.env.PI_REVIEW_MODEL = "env/model";
    let prompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => { throw new Error("Env-pinned run must not confirm."); },
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
    expect(prompts).toBe(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(savedFile);
    delete process.env.PI_REVIEW_MODEL;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("force re-prompt prompts only the tier without env cover", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    process.env.PI_REVIEW_MODEL_REVIEWER = "env/reviewer";
    const titles: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async (title: string) => {
          titles.push(title);
          if (title === "Review fix landing") return "Leave fixes unstaged";
          if (title === "Review auto-fix after review") return "Off";
          if (title === "Review --fix finding selection") return "Always apply all findings";
          return title.includes("model") ? "inherit" : "Follow session (/thinking)";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
    // Reviewer stays env-pinned; only Light lenses and unpinned fix defaults prompt.
    expect(titles).toEqual([
      "Light lenses model",
      "Light lenses thinking level",
      "Review fix landing",
      "Review auto-fix after review",
      "Review --fix finding selection",
    ]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      light: {},
      fix: { landing: "unstaged", autoFix: false, selection: "all" },
    });
    delete process.env.PI_REVIEW_MODEL_REVIEWER;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("decline-shared prompts each tier with its own model", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [
          { id: "strong", provider: "acme", reasoning: true },
          { id: "mini", provider: "acme", reasoning: true },
        ],
      },
      ui: {
        select: async (title: string) => {
          if (title.includes("Reviewer lenses model")) return "acme/strong";
          if (title.includes("Light lenses model")) return "acme/mini";
          return "high";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    const didSave = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
    expect(didSave).toBe("saved");
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/strong", thinking: "high" },
      light: { model: "acme/mini", thinking: "high" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("does not prepend session thinking when the model cannot use it", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "plain", provider: "acme", reasoning: false }],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/plain" : "off";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "high");
    expect(thinkingOptions).toEqual(["off"]);
    expect(thinkingOptions).not.toContain("high");
    expect(thinkingOptions).not.toContain("Follow session (/thinking)");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("hides follow and session level for reasoning model with restricted map", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "narrow", provider: "acme", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: null } }],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/narrow" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "high");
    expect(thinkingOptions).not.toContain("Follow session (/thinking)");
    expect(thinkingOptions).not.toContain("high");
    // Partial maps are denylist: missing levels count as supported and only
    // explicit null is filtered, so this map disables high alone.
    expect(thinkingOptions).toEqual(["off", "minimal", "low", "medium", "xhigh", "max"]);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("prefers scoped catalogue over the registry and dedupes it", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let modelOptions: string[] = [];
    const ctx = {
      hasUI: true,
      scopedModels: [
        { model: { id: "s", provider: "acme", reasoning: true } },
        { model: { id: "s", provider: "acme", reasoning: true } },
      ],
      modelRegistry: {
        getAvailable: () => { throw new Error("registry must not be used when scoped"); },
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/s" : "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
    expect(modelOptions).toEqual(["inherit", "acme/s"]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/s", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("skips malformed scoped catalogue entries and sanitizes bad maps", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let modelOptions: string[] = [];
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      scopedModels: [
        { model: { id: "good", provider: "acme", reasoning: true } },
        { model: { id: 123, provider: "acme", reasoning: true } },
        { model: { provider: "acme", reasoning: true } },
        { model: { id: "bad-map", provider: "acme", reasoning: true, thinkingLevelMap: [] } },
        { model: { id: "odd", provider: "acme", reasoning: true, thinkingLevelMap: { high: 123 } } },
      ],
      modelRegistry: {
        getAvailable: () => { throw new Error("registry must not be used when scoped"); },
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/good" : "low";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
    expect(modelOptions).toEqual(["inherit", "acme/bad-map", "acme/good", "acme/odd"]);
    expect(warnings.some((w) => w.includes("Skipped 2 malformed"))).toBe(true);
    expect(warnings.some((w) => w.includes("Cleaned 2 models"))).toBe(true);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("formats repo, env, and unreadable configs", async () => {
    // Repo file branch.
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme/strong", thinking: "high" }, light: { thinking: "low" } }),
    );
    const repoDetails = await formatReviewCurrentConfig(repoRoot, "off");
    expect(repoDetails).toContain("Review models (.pi/code-review-settings.json): reviewer acme/strong / high, light inherit / low.");
    expect(repoDetails).toContain("File: .pi/code-review-settings.json (ok, reviewer acme/strong / high, light inherit / low)");
    // Env branch wins over the file.
    process.env.PI_REVIEW_MODEL = "env/model";
    const envDetails = await formatReviewCurrentConfig(repoRoot, "off");
    expect(envDetails).toContain("Review models (environment):");
    expect(envDetails).toContain("Env overrides file for:");
    delete process.env.PI_REVIEW_MODEL;
    // Unreadable branch.
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "{not json");
    expect(await formatReviewCurrentConfig(repoRoot, "off")).toContain("(unreadable)");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("discloses tracked and uncertain model pins in config output", async () => {
    // Tracked copy: saved model ignored, thinking still applies.
    const trackedRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: trackedRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: trackedRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: trackedRoot, stdio: "ignore" });
    mkdirSync(join(trackedRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(trackedRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "repo/pinned-model", thinking: "low" } }),
    );
    execFileSync("git", ["add", "-f", ".pi/code-review-settings.json"], { cwd: trackedRoot, stdio: "ignore" });
    const trackedDetails = await formatReviewCurrentConfig(trackedRoot, "off");
    expect(trackedDetails).toContain("reviewer inherit / low");
    expect(trackedDetails).toContain("Review settings file is tracked in git; its saved model pin is ignored.");
    expect(await reviewRoutingNotice(trackedRoot, "off")).toContain("its saved model pin is ignored.");
    rmSync(trackedRoot, { recursive: true, force: true });

    // Uncertain copy (.git present but ls-files fails): fail-closed, model ignored.
    const uncertainRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(uncertainRoot, ".git"), { recursive: true });
    mkdirSync(join(uncertainRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(uncertainRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "repo/pinned-model", thinking: "low" } }),
    );
    const uncertainDetails = await formatReviewCurrentConfig(uncertainRoot, "off");
    expect(uncertainDetails).toContain("Could not verify whether .pi/code-review-settings.json is tracked");
    expect(await reviewRoutingNotice(uncertainRoot, "off")).toContain("Could not verify whether");
    rmSync(uncertainRoot, { recursive: true, force: true });
  });

  test("does not clobber valid pin when catalogue is empty", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const savedFile = { reviewer: { model: "acme/strong", thinking: "low" as const } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(savedFile));
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
    expect(prompts).toBe(0);
    expect(warnings.some((w) => w.includes("unrecognized model"))).toBe(false);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(savedFile);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("tracked unknown model never triggers heal re-prompt", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot, stdio: "ignore" });
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const savedFile = { reviewer: { model: "acme/does-not-exist", thinking: "low" as const } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(savedFile));
    execFileSync("git", ["add", "-f", ".pi/code-review-settings.json"], { cwd: repoRoot, stdio: "ignore" });
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
    expect(prompts).toBe(0);
    expect(warnings.some((w) => w.includes("tracked in git"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(savedFile);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("fresh off-list model pick saves nothing", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => { prompts++; return "acme/does-not-exist"; },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
    expect(prompts).toBe(1);
    expect(warnings.some((w) => w.includes("not in the model catalogue"))).toBe(true);
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("shared plain model offers off-only without follow", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "plain", provider: "acme", reasoning: false }] },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/plain" : "off";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], "high")).toBe("saved");
    expect(thinkingOptions).toEqual(["off"]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/plain", thinking: "off" },
      light: { model: "acme/plain", thinking: "off" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("shared degraded model warns and offers full list", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let thinkingOptions: string[] = [];
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "broken", provider: "acme", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } }],
      },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/broken" : "high";
        },
        confirm: async () => true,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined)).toBe("saved");
    expect(thinkingOptions).toContain("high");
    expect(warnings.some((w) => w.includes("no usable thinking levels"))).toBe(true);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/broken", thinking: "high" },
      light: { model: "acme/broken", thinking: "high" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("shared-flow invalid model pick saves nothing", async () => {
    for (const picked of ["acme/does-not-exist", "mini"]) {
      const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
      const warnings: string[] = [];
      const ctx = {
        hasUI: true,
        modelRegistry: {
          getAvailable: () => [
            { id: "strong", provider: "acme", reasoning: true },
            { id: "mini", provider: "acme", reasoning: true },
            { id: "mini", provider: "other", reasoning: false },
          ],
        },
        ui: {
          select: async () => picked,
          confirm: async () => true,
          notify: (message: string) => { warnings.push(message); },
        },
      } as unknown as ExtensionContext;
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined)).toBe("no-change");
      expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
      // shortcut: shared guard mirrors askTier; typo warns not-in-catalogue, bare id warns ambiguous.
      expect(warnings.some((w) => w.includes("not in the model catalogue") || w.includes("ambiguous"))).toBe(true);
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("shared-flow thinking cancel saves nothing", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => (title.includes("model") ? "acme/strong" : undefined),
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined)).toBe("no-change");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("shared-flow model cancel saves nothing", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => undefined,
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined)).toBe("no-change");
    expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("accepts unique bare-id model without re-prompt", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const savedFile = { reviewer: { model: "strong", thinking: "low" as const } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(savedFile));
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    // shortcut: single-match bare id resolves without re-prompt; no heal, no clobber.
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
    expect(prompts).toBe(0);
    expect(warnings.some((w) => w.includes("unrecognized model") || w.includes("ambiguous"))).toBe(false);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(savedFile);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("accepts unique bare-id model in fresh flow", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async (title: string) => (title.includes("model") ? "strong" : "low"),
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
    expect(warnings.some((w) => w.includes("unrecognized model") || w.includes("ambiguous") || w.includes("not in the model catalogue"))).toBe(false);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/strong", thinking: "low" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("warns when git exclude cannot be updated", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async (title: string) => (title.includes("model") ? "inherit" : "Follow session (/thinking)"),
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
    expect(warnings.some((w) => w.includes("unable to update git exclude"))).toBe(true);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("uncertain tracking warns and ignores saved model but keeps thinking", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "repo/pinned-model", thinking: "low" } }),
    );
    expect(await getReviewSettingsTrackingAsync(repoRoot)).toMatchObject(reviewSettingsTrackingForTest({ tracked: true, uncertain: true }));
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => { throw new Error("uncertain pin must not re-prompt"); },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off")).toBe("no-change");
    expect(warnings.some((w) => w.includes("Could not verify whether"))).toBe(true);
    const file = readReviewSettingsFile(repoRoot);
    expect(resolveReviewAgentSettings({}, "off", "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: true }))).toEqual({
      model: "inherit",
      thinking: "low",
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("heals follow-session when session thinking is unusable by the saved model", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { model: "acme/plain" } }),
    );
    const warnings: string[] = [];
    let prompts = 0;
    const ctx = {
      hasUI: true,
      modelRegistry: {
        getAvailable: () => [{ id: "plain", provider: "acme", reasoning: false }],
      },
      ui: {
        select: async (title: string) => {
          prompts++;
          return title.includes("model") ? "acme/plain" : "off";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "high");
    expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(true);
    expect(prompts).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { model: "acme/plain", thinking: "off" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("heals inherit plus explicit thinking when session is off", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ reviewer: { thinking: "high" } }),
    );
    const warnings: string[] = [];
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "inherit" : "off";
        },
        confirm: async () => false,
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off");
    expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(true);
    // shortcut: inherit with session off offers follow/off only, never high.
    expect(thinkingOptions).toEqual(["Follow session (/thinking)", "off"]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: { thinking: "off" },
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("shared inherit with session off offers follow/off only", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    let thinkingOptions: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [] },
      ui: {
        select: async (title: string, options: string[]) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "inherit" : "Follow session (/thinking)";
        },
        confirm: async () => true,
        notify: () => {},
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], "off")).toBe("saved");
    // shortcut: shared inherit with session off offers follow/off only, never the full list.
    expect(thinkingOptions).toEqual(["Follow session (/thinking)", "off"]);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual({
      reviewer: {},
      light: {},
    });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("trusted pinned model with session off keeps explicit thinking", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const savedFile = { reviewer: { model: "acme/strong", thinking: "low" as const } };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(savedFile));
    let prompts = 0;
    const warnings: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => [{ id: "strong", provider: "acme", reasoning: true }] },
      ui: {
        select: async () => { prompts++; throw new Error("Pinned valid config must not re-prompt."); },
        confirm: async () => { throw new Error("Pinned valid config must not re-prompt."); },
        notify: (message: string) => { warnings.push(message); },
      },
    } as unknown as ExtensionContext;
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off")).toBe("no-change");
    expect(prompts).toBe(0);
    expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(false);
    expect(JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"))).toEqual(savedFile);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("rejects unsupported thinking picked after a valid model", async () => {
    // Guards in askTier and the shared flow must drop a stale thinking pick
    // (e.g. high returned for an off-only/narrowed model) instead of saving it.
    for (const shared of [false, true]) {
      const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
      const warnings: string[] = [];
      const ctx = {
        hasUI: true,
        modelRegistry: {
          getAvailable: () => [{ id: "narrow", provider: "acme", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: null } }],
        },
        ui: {
          select: async (title: string) => (title.includes("model") ? "acme/narrow" : "high"),
          confirm: async () => shared,
          notify: (message: string) => { warnings.push(message); },
        },
      } as unknown as ExtensionContext;
      expect(await ensureReviewModelSetup(ctx, repoRoot, shared ? ["reviewer", "light"] : ["reviewer"], undefined)).toBe("no-change");
      expect(warnings.some((w) => w.includes("not supported"))).toBe(true);
      expect(existsSync(join(repoRoot, ".pi", "code-review-settings.json"))).toBe(false);
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
