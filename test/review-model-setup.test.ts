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

type Model = { id: string; provider: string; reasoning: boolean; thinkingLevelMap?: unknown };

type CtxOptions = {
  models?: Model[] | (() => Model[]);
  scopedModels?: Array<{ model: unknown }>;
  sessionModel?: Model;
  hasUI?: boolean;
  select: (title: string, options: string[]) => Promise<string | undefined>;
  confirm?: () => Promise<boolean>;
  notify?: (message: string, level: string) => void;
};

function makeCtx(options: CtxOptions): ExtensionContext {
  const ctx: Record<string, unknown> = {
    hasUI: options.hasUI ?? true,
    ui: {
      select: options.select,
      confirm: options.confirm ?? (async () => false),
      notify: options.notify ?? (() => {}),
    },
  };
  if (options.models !== undefined) {
    ctx.modelRegistry = { getAvailable: typeof options.models === "function" ? options.models : () => options.models };
  }
  if (options.scopedModels !== undefined) ctx.scopedModels = options.scopedModels;
  if (options.sessionModel !== undefined) ctx.model = options.sessionModel;
  return ctx as unknown as ExtensionContext;
}

function settingsPath(repoRoot: string) {
  return join(repoRoot, ".pi", "code-review-settings.json");
}

function readSettings(repoRoot: string): unknown {
  return JSON.parse(readFileSync(settingsPath(repoRoot), "utf8"));
}

async function withRepo(run: (repoRoot: string) => Promise<void>, settings?: unknown) {
  const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
  if (settings !== undefined) {
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(settingsPath(repoRoot), JSON.stringify(settings));
  }
  try {
    await run(repoRoot);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

describe("review model setup", () => {
  test("re-prompts a tier whose saved thinking level is unrecognized", async () => {
    await withRepo(async (repoRoot) => {
      const selected: string[] = [];
      const ctx = makeCtx({
        select: async (title) => {
          selected.push(title);
          return title.includes("model") ? "inherit" : "low";
        },
      });

      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);

      // Model first (inherit keeps the session model), then thinking.
      expect(selected).toEqual(["Reviewer lenses model", "Reviewer lenses thinking level"]);
      const raw = readFileSync(settingsPath(repoRoot), "utf8");
      expect(raw).not.toContain("bogus-level");
      expect(JSON.parse(raw)).toEqual({ reviewer: { thinking: "low" } });
    }, { reviewer: { model: "some-model", thinking: "bogus-level" } });
  });

  test("second-step cancel writes no file", async () => {
    await withRepo(async (repoRoot) => {
      const ctx = makeCtx({
        models: [],
        select: async (title) => (title.includes("model") ? "inherit" : undefined),
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
      expect(existsSync(settingsPath(repoRoot))).toBe(false);
    });
  });

  test("save-error when settings cannot be written", async () => {
    await withRepo(async (repoRoot) => {
      writeFileSync(join(repoRoot, ".pi"), "blocking file");
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [],
        select: async (title) => (title.includes("model") ? "inherit" : "Follow session (/thinking)"),
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("save-error");
      expect(warnings.some((w) => w.includes("Unable to save review model settings"))).toBe(true);
    });
  });

  test("stores a follow-session choice without re-prompting", async () => {
    await withRepo(async (repoRoot) => {
      const ctx = makeCtx({
        select: async (title) => (title.includes("model") ? "inherit" : "Follow session (/thinking)"),
      });

      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(readSettings(repoRoot)).toEqual({ reviewer: {} });

      const quiet = makeCtx({
        select: async () => { throw new Error("Setup must not prompt for a tier already asked about."); },
        confirm: async () => { throw new Error("Setup must not prompt for a tier already asked about."); },
      });
      await ensureReviewModelSetup(quiet, repoRoot, ["reviewer"], undefined);
    });
  });

  test("warns and offers inherit-only when the catalogue throws", async () => {
    await withRepo(async (repoRoot) => {
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: () => { throw new Error("registry down"); },
        select: async (title, options) => {
          if (title.includes("model")) expect(options).toEqual(["inherit"]);
          return title.includes("model") ? "inherit" : "Follow session (/thinking)";
        },
        notify: (message, level) => { warnings.push(`${level}:${message}`); },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(warnings.some((w) => w.includes("Unable to load model catalogue") && w.includes("registry down"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual({ reviewer: {} });
    });
  });

  test("re-prompts a saved thinking level the saved model does not support", async () => {
    await withRepo(async (repoRoot) => {
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "plain", provider: "acme", reasoning: false }],
        select: async (title) => (title.includes("model") ? "acme/plain" : "off"),
        notify: (message) => { warnings.push(message); },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/plain", thinking: "off" } });
    }, { reviewer: { model: "acme/plain", thinking: "high" } });
  });

  test("re-prompts an ambiguous bare-id model that collides across providers", async () => {
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const ctx = makeCtx({
        models: [
          { id: "mini", provider: "acme", reasoning: true },
          { id: "mini", provider: "other", reasoning: false },
        ],
        select: async (title) => {
          prompts++;
          return title.includes("model") ? "acme/mini" : "low";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(prompts).toBeGreaterThan(0);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/mini", thinking: "low" } });
    }, { reviewer: { model: "mini", thinking: "low" } });
  });

  test("re-prompts a 0-match typo model", async () => {
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          prompts++;
          return title.includes("model") ? "acme/strong" : "low";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(prompts).toBeGreaterThan(0);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/strong", thinking: "low" } });
    }, { reviewer: { model: "acme/does-not-exist", thinking: "low" } });
  });

  test("re-prompts a whitespace model pin", async () => {
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          prompts++;
          return title.includes("model") ? "acme/strong" : "low";
        },
        notify: (message) => { warnings.push(message); },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(prompts).toBeGreaterThan(0);
      expect(warnings.some((w) => w.includes("unrecognized model"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/strong", thinking: "low" } });
    }, { reviewer: { model: "acme / strong", thinking: "low" } });
  });

  test("heals a typo tier even when another tier is missing", async () => {
    await withRepo(async (repoRoot) => {
      const titles: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          titles.push(title);
          return title.includes("model") ? "acme/strong" : "low";
        },
      });
      // Reviewer missing, light typo: heal must add light so typo cannot persist.
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
      expect(titles).toEqual([
        "Reviewer lenses model",
        "Reviewer lenses thinking level",
        "Light lenses model",
        "Light lenses thinking level",
      ]);
      expect(readSettings(repoRoot)).toEqual({
        reviewer: { model: "acme/strong", thinking: "low" },
        light: { model: "acme/strong", thinking: "low" },
      });
    }, { light: { model: "acme/does-not-exist", thinking: "low" } });
  });

  test("prints the current routing before setup", async () => {
    await withRepo(async (repoRoot) => {
      const details = await formatReviewCurrentConfig(repoRoot, "high");
      expect(details).toContain("Review models (the session): reviewer inherit / high, light inherit / high.");
      expect(details).toContain(".pi/code-review-settings.json (missing)");
      expect(details).toContain("Precedence: PI_REVIEW_* env");
    });
  });

  test("force re-prompts tiers that already have saved thinking", async () => {
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          prompts++;
          if (title.startsWith("Review setup - current:")) return "Update values";
          if (title === "Review fix landing") return "Leave fixes unstaged";
          if (title === "Review auto-fix after review") return "Off";
          if (title === "Review --fix finding selection") return "Select findings interactively";
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
      expect(prompts).toBe(0);
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true);
      expect(prompts).toBeGreaterThan(0);
      expect(readSettings(repoRoot)).toEqual({
        reviewer: { model: "acme/strong", thinking: "high" },
        light: { model: "acme/strong", thinking: "high" },
        fix: { landing: "unstaged", autoFix: false, selection: "select" },
      });
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate keeps the current file without prompting tiers", async () => {
    await withRepo(async (repoRoot) => {
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      let tierPrompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Keep current";
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("kept");
      expect(tierPrompts).toBe(0);
      expect(readSettings(repoRoot)).toEqual(before);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate dismissal leaves the file untouched", async () => {
    await withRepo(async (repoRoot) => {
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      let tierPrompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return undefined;
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
      expect(tierPrompts).toBe(0);
      expect(readSettings(repoRoot)).toEqual(before);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate unknown value leaves the file untouched", async () => {
    await withRepo(async (repoRoot) => {
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      let tierPrompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "keep";
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
      expect(tierPrompts).toBe(0);
      expect(readSettings(repoRoot)).toEqual(before);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate Update then tier cancel leaves the file untouched", async () => {
    await withRepo(async (repoRoot) => {
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Update values";
          // Cancel at the first tier model prompt: Update must not clobber.
          return undefined;
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
      expect(readSettings(repoRoot)).toEqual(before);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate Edit one setting updates a single model tier without prompting other settings", async () => {
    await withRepo(async (repoRoot) => {
      const titles: string[] = [];
      const ctx = makeCtx({
        models: [
          { id: "strong", provider: "acme", reasoning: true },
          { id: "fast", provider: "acme", reasoning: true },
        ],
        select: async (title, options) => {
          titles.push(title);
          if (title.startsWith("Review setup - current:")) return "Edit one setting";
          if (title === "Select setting to edit") {
            return options.find((o) => o.startsWith("Light lenses"));
          }
          if (title === "Light lenses model") return "acme/strong";
          if (title === "Light lenses thinking level") return "high";
          throw new Error(`unexpected prompt: ${title}`);
        },
        confirm: async () => {
          throw new Error("must not ask shared-model confirm in single-setting edit");
        },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      expect(readSettings(repoRoot)).toEqual({
        reviewer: { model: "acme/strong", thinking: "low" },
        light: { model: "acme/strong", thinking: "high" },
        fix: { landing: "unstaged", autoFix: false, selection: "select" },
      });
      expect(titles).toEqual([
        expect.stringMatching(/^Review setup - current:/),
        "Select setting to edit",
        "Light lenses model",
        "Light lenses thinking level",
      ]);
    }, {
      reviewer: { model: "acme/strong", thinking: "low" },
      light: { model: "acme/fast", thinking: "low" },
      fix: { landing: "unstaged", autoFix: false, selection: "select" },
    });
  });

  test("--config gate Edit one setting updates a single fix setting without prompting models or other fix keys", async () => {
    await withRepo(async (repoRoot) => {
      const titles: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title, options) => {
          titles.push(title);
          if (title.startsWith("Review setup - current:")) return "Edit one setting";
          if (title === "Select setting to edit") {
            return options.find((o) => o.startsWith("Auto-fix after review"));
          }
          if (title === "Review auto-fix after review") return "On";
          throw new Error(`unexpected prompt: ${title}`);
        },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      expect(readSettings(repoRoot)).toEqual({
        reviewer: { model: "acme/strong", thinking: "low" },
        light: { thinking: "low" },
        fix: { landing: "unstaged", autoFix: true },
      });
      expect(titles).toEqual([
        expect.stringMatching(/^Review setup - current:/),
        "Select setting to edit",
        "Review auto-fix after review",
      ]);
    }, {
      reviewer: { model: "acme/strong", thinking: "low" },
      light: { thinking: "low" },
      fix: { landing: "unstaged", autoFix: false },
    });
  });

  test("--config gate Edit one setting omits env-pinned settings and returns no-change when all are env-pinned", async () => {
    await withRepo(async (repoRoot) => {
      const notifications: string[] = [];
      const env = {
        PI_REVIEW_MODEL_REVIEWER: "acme/strong",
        PI_REVIEW_MODEL_LIGHT: "acme/strong",
        PI_REVIEW_FIX_LANDING: "unstaged",
        PI_REVIEW_FIX_AUTO: "0",
        PI_REVIEW_FIX_SELECTION: "select",
      };
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Edit one setting";
          throw new Error(`unexpected prompt: ${title}`);
        },
        notify: (msg) => notifications.push(msg),
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true, env)).toBe("no-change");
      expect(notifications.some((m) => m.includes("pinned by environment variables"))).toBe(true);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate Edit one setting dismissal leaves the file untouched", async () => {
    await withRepo(async (repoRoot) => {
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Edit one setting";
          if (title === "Select setting to edit") return undefined;
          throw new Error(`unexpected prompt: ${title}`);
        },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
      expect(readSettings(repoRoot)).toEqual(before);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate with a partially env-pinned tier still offers Keep", async () => {
    await withRepo(async (repoRoot) => {
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      process.env.PI_REVIEW_MODEL_REVIEWER = "acme/strong";
      let tierPrompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Keep current";
          tierPrompts++;
          return title.includes("model") ? "acme/strong" : "high";
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("kept");
      expect(tierPrompts).toBe(0);
      expect(readSettings(repoRoot)).toEqual(before);
    }, { reviewer: { thinking: "low" }, light: { thinking: "low" } });
  });

  test("--config gate reset with a partially env-pinned tier keeps env routing", async () => {
    await withRepo(async (repoRoot) => {
      process.env.PI_REVIEW_MODEL_REVIEWER = "acme/strong";
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
          throw new Error("must not prompt tiers after reset");
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("reset");
      expect(existsSync(settingsPath(repoRoot))).toBe(false);
      expect(await formatReviewCurrentConfig(repoRoot, undefined)).toContain("acme/strong");
    }, { reviewer: { model: "acme/strong", thinking: "high" } });
  });

  test("--config gate resets to inherit by deleting the file", async () => {
    await withRepo(async (repoRoot) => {
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
          throw new Error("must not prompt tiers after reset");
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("reset");
      expect(existsSync(settingsPath(repoRoot))).toBe(false);
      expect(await formatReviewCurrentConfig(repoRoot, "high")).toContain("reviewer inherit / high");
    }, { reviewer: { model: "acme/strong", thinking: "high" } });
  });

  test("--config gate reports save-error when reset delete fails", async () => {
    await withRepo(async (repoRoot) => {
      const dir = join(repoRoot, ".pi");
      const path = settingsPath(repoRoot);
      // Readable but not writable: settings read succeeds while rmSync throws.
      chmodSync(dir, 0o555);
      const notices: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => {
          if (title.startsWith("Review setup - current:")) return "Reset to inherit (delete file)";
          throw new Error("must not prompt tiers after reset");
        },
        confirm: async () => true,
        notify: (message) => { notices.push(message); },
      });
      let result: string | undefined;
      try {
        result = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true);
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(result).toBe("save-error");
      expect(notices.some((message) => message.includes("Unable to reset review model settings"))).toBe(true);
      expect(existsSync(path)).toBe(true);
    }, { reviewer: { thinking: "low" } });
  });

  test("filters thinking levels by the chosen model", () => {
    expect(thinkingLevelsForModel(undefined)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(thinkingLevelsForModel({ id: "m", provider: "p", reasoning: false })).toEqual(["off"]);
    // xhigh and max are opt-in in Pi (require an explicit non-null thinkingLevelMap entry).
    expect(thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true })).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(
      thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: { off: null, max: null } }),
    ).toEqual(["minimal", "low", "medium", "high"]);
    expect(
      thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: {} }),
    ).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(
      thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }),
    ).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);
    expect(
      thinkingLevelsForModel({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: { max: "max", off: null } }),
    ).toEqual(["minimal", "low", "medium", "high", "max"]);
    // Degraded catalogue entry (zero usable levels): full list, not off-only.
    const degraded = { id: "m", provider: "p", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } };
    expect(thinkingLevelsForModel(degraded)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(isThinkingLevelsDegraded(degraded)).toBe(true);
    expect(isThinkingLevelsDegraded({ id: "m", provider: "p", reasoning: true, thinkingLevelMap: { off: null, max: null } })).toBe(false);
    expect(isThinkingLevelsDegraded({ id: "m", provider: "p", reasoning: false })).toBe(false);
    expect(isThinkingLevelsDegraded(undefined)).toBe(false);
  });

  test("offers only off for a non-reasoning model", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "plain", provider: "acme", reasoning: false }],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/plain" : "off";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(thinkingOptions).toEqual(["Follow session (/thinking)", "off"]);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/plain", thinking: "off" } });
    });
  });

  test("warns and offers full levels for a degraded chosen or inherited model", async () => {
    const degradedModel = { id: "broken", provider: "acme", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } };
    for (const inherit of [false, true]) {
      await withRepo(async (repoRoot) => {
        let thinkingOptions: string[] = [];
        const warnings: string[] = [];
        const ctx = makeCtx({
          ...(inherit ? { sessionModel: degradedModel } : { models: [degradedModel] }),
          select: async (title, options) => {
            if (!title.includes("model")) thinkingOptions = options;
            return title.includes("model") ? (inherit ? "inherit" : "acme/broken") : "high";
          },
          notify: (message) => { warnings.push(message); },
        });
        await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
        expect(thinkingOptions).toContain("high");
        expect(thinkingOptions).not.toEqual(["Follow session (/thinking)", "off"]);
        expect(warnings.some((w) => w.includes("no usable thinking levels"))).toBe(true);
        expect(readSettings(repoRoot)).toEqual(inherit ? { reviewer: { thinking: "high" } } : { reviewer: { model: "acme/broken", thinking: "high" } });
      });
    }
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const warnings: string[] = [];
      const ctx = makeCtx({
        sessionModel: degradedModel,
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "inherit" : "high";
        },
        confirm: async () => true,
        notify: (message) => { warnings.push(message); },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
      expect(thinkingOptions).toContain("high");
      expect(warnings.some((w) => w.includes("no usable thinking levels"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { thinking: "high" }, light: { thinking: "high" } });
    });
  });

  test("warns and keeps a saved thinking level for a degraded pinned or inherited model without re-prompting", async () => {
    const degradedModel = { id: "broken", provider: "acme", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } };
    const scenarios = [
      { savedFile: { reviewer: { model: "acme/broken", thinking: "high" as const } }, ctx: { models: [degradedModel] } },
      { savedFile: { reviewer: { thinking: "high" as const } }, ctx: { sessionModel: degradedModel } },
    ];
    for (const scenario of scenarios) {
      await withRepo(async (repoRoot) => {
        let prompts = 0;
        const warnings: string[] = [];
        const ctx = makeCtx({
          ...scenario.ctx,
          select: async () => { prompts++; return "inherit"; },
          notify: (message) => { warnings.push(message); },
        });
        expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
        expect(prompts).toBe(0);
        expect(warnings.some((w) => w.includes("no usable thinking levels"))).toBe(true);
        expect(readSettings(repoRoot)).toEqual(scenario.savedFile);
      }, scenario.savedFile);
    }
  });

  test("treats malformed thinking map values as unsupported", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "odd", provider: "acme", reasoning: true, thinkingLevelMap: { high: 123 } }],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/odd" : "low";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(thinkingOptions).not.toContain("high");
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/odd", thinking: "low" } });
    });
  });

  test("skips malformed catalogue entries and sanitizes bad maps", async () => {
    await withRepo(async (repoRoot) => {
      let modelOptions: string[] = [];
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: () => [
          { id: "good", provider: "acme", reasoning: true },
          { id: 123, provider: "acme", reasoning: true },
          { provider: "acme", reasoning: true },
          { id: "bad-reason", provider: "acme" },
          { id: "bad-map", provider: "acme", reasoning: true, thinkingLevelMap: [] },
          { id: "unknown-key", provider: "acme", reasoning: true, thinkingLevelMap: { bogus: "x", high: "y" } },
        ] as unknown as Model[],
        select: async (title, options) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/good" : "low";
        },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
      expect(modelOptions).toEqual(["inherit", "acme/bad-map", "acme/good", "acme/unknown-key"]);
      expect(warnings.some((w) => w.includes("Skipped 3 malformed"))).toBe(true);
      expect(warnings.some((w) => w.includes("Cleaned 2 models"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/good", thinking: "low" } });
    });
  });

  test("sanitizes null and primitive thinking maps without crashing", async () => {
    await withRepo(async (repoRoot) => {
      let modelOptions: string[] = [];
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: () => [
          { id: "null-map", provider: "acme", reasoning: true, thinkingLevelMap: null },
          { id: "prim-map", provider: "acme", reasoning: true, thinkingLevelMap: "high" },
        ] as unknown as Model[],
        select: async (title, options) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/null-map" : "low";
        },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
      expect(modelOptions).toEqual(["inherit", "acme/null-map", "acme/prim-map"]);
      expect(warnings.some((w) => w.includes("Cleaned 2 models"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/null-map", thinking: "low" } });
    });
  });

  test("force re-prompt skips env-pinned tiers and env-pinned fix keys", async () => {
    await withRepo(async (repoRoot) => {
      process.env.PI_REVIEW_MODEL = "env/model";
      process.env.PI_REVIEW_FIX_LANDING = "unstaged";
      process.env.PI_REVIEW_FIX_AUTO = "0";
      process.env.PI_REVIEW_FIX_SELECTION = "all";
      let prompts = 0;
      const ctx = makeCtx({
        models: [],
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => true,
      });
      const didSave = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true);
      expect(prompts).toBe(0);
      expect(didSave).toBe("no-change");
      expect(existsSync(settingsPath(repoRoot))).toBe(false);
      delete process.env.PI_REVIEW_MODEL;
      delete process.env.PI_REVIEW_FIX_LANDING;
      delete process.env.PI_REVIEW_FIX_AUTO;
      delete process.env.PI_REVIEW_FIX_SELECTION;
    });
  });

  test("env pin wins over typo file without prompting", async () => {
    const savedFile = { reviewer: { model: "acme/does-not-exist", thinking: "low" as const } };
    await withRepo(async (repoRoot) => {
      process.env.PI_REVIEW_MODEL = "env/model";
      let prompts = 0;
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async () => { prompts++; return "inherit"; },
        confirm: async () => { throw new Error("Env-pinned run must not confirm."); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
      expect(prompts).toBe(0);
      expect(readSettings(repoRoot)).toEqual(savedFile);
      delete process.env.PI_REVIEW_MODEL;
    }, savedFile);
  });

  test("force re-prompt prompts only the tier without env cover", async () => {
    await withRepo(async (repoRoot) => {
      process.env.PI_REVIEW_MODEL_REVIEWER = "env/reviewer";
      const titles: string[] = [];
      const ctx = makeCtx({
        models: [],
        select: async (title) => {
          titles.push(title);
          if (title === "Review fix landing") return "Leave fixes unstaged";
          if (title === "Review auto-fix after review") return "Off";
          if (title === "Review --fix finding selection") return "Always apply all findings";
          return title.includes("model") ? "inherit" : "Follow session (/thinking)";
        },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      // Reviewer stays env-pinned; only Light lenses and unpinned fix defaults prompt.
      expect(titles).toEqual([
        "Light lenses model",
        "Light lenses thinking level",
        "Review fix landing",
        "Review auto-fix after review",
        "Review --fix finding selection",
      ]);
      expect(readSettings(repoRoot)).toEqual({
        light: {},
        fix: { landing: "unstaged", autoFix: false, selection: "all" },
      });
      delete process.env.PI_REVIEW_MODEL_REVIEWER;
    });
  });

  test("decline-shared prompts each tier with its own model", async () => {
    await withRepo(async (repoRoot) => {
      const ctx = makeCtx({
        models: [
          { id: "strong", provider: "acme", reasoning: true },
          { id: "mini", provider: "acme", reasoning: true },
        ],
        select: async (title) => {
          if (title.includes("Reviewer lenses model")) return "acme/strong";
          if (title.includes("Light lenses model")) return "acme/mini";
          return "high";
        },
      });
      const didSave = await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined);
      expect(didSave).toBe("saved");
      expect(readSettings(repoRoot)).toEqual({
        reviewer: { model: "acme/strong", thinking: "high" },
        light: { model: "acme/mini", thinking: "high" },
      });
    });
  });

  test("does not prepend session thinking when the model cannot use it", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "plain", provider: "acme", reasoning: false }],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/plain" : "off";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "high");
      expect(thinkingOptions).toEqual(["off"]);
      expect(thinkingOptions).not.toContain("high");
      expect(thinkingOptions).not.toContain("Follow session (/thinking)");
    });
  });

  test("hides follow and session level for reasoning model with restricted map", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "narrow", provider: "acme", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: null } }],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/narrow" : "low";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "high");
      expect(thinkingOptions).not.toContain("Follow session (/thinking)");
      expect(thinkingOptions).not.toContain("high");
      // Standard levels through high are supported unless explicitly null;
      // xhigh and max are opt-in and omitted when absent from thinkingLevelMap.
      expect(thinkingOptions).toEqual(["off", "minimal", "low", "medium"]);
    });
  });

  test("prefers scoped catalogue over the registry and dedupes it", async () => {
    await withRepo(async (repoRoot) => {
      let modelOptions: string[] = [];
      const ctx = makeCtx({
        scopedModels: [
          { model: { id: "s", provider: "acme", reasoning: true } },
          { model: { id: "s", provider: "acme", reasoning: true } },
        ],
        models: () => { throw new Error("registry must not be used when scoped"); },
        select: async (title, options) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/s" : "low";
        },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);
      expect(modelOptions).toEqual(["inherit", "acme/s"]);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/s", thinking: "low" } });
    });
  });

  test("skips malformed scoped catalogue entries and sanitizes bad maps", async () => {
    await withRepo(async (repoRoot) => {
      let modelOptions: string[] = [];
      const warnings: string[] = [];
      const ctx = makeCtx({
        scopedModels: [
          { model: { id: "good", provider: "acme", reasoning: true } },
          { model: { id: 123, provider: "acme", reasoning: true } },
          { model: { provider: "acme", reasoning: true } },
          { model: { id: "bad-map", provider: "acme", reasoning: true, thinkingLevelMap: [] } },
          { model: { id: "odd", provider: "acme", reasoning: true, thinkingLevelMap: { high: 123 } } },
        ],
        models: () => { throw new Error("registry must not be used when scoped"); },
        select: async (title, options) => {
          if (title.includes("model")) modelOptions = options;
          return title.includes("model") ? "acme/good" : "low";
        },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
      expect(modelOptions).toEqual(["inherit", "acme/bad-map", "acme/good", "acme/odd"]);
      expect(warnings.some((w) => w.includes("Skipped 2 malformed"))).toBe(true);
      expect(warnings.some((w) => w.includes("Cleaned 2 models"))).toBe(true);
    });
  });

  test("formats repo, env, and unreadable configs", async () => {
    await withRepo(async (repoRoot) => {
      // Repo file branch.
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
      writeFileSync(settingsPath(repoRoot), "{not json");
      expect(await formatReviewCurrentConfig(repoRoot, "off")).toContain("(unreadable)");
    }, { reviewer: { model: "acme/strong", thinking: "high" }, light: { thinking: "low" } });
  });

  test("discloses tracked and uncertain model pins in config output", async () => {
    // Tracked copy: saved model ignored, thinking still applies.
    const trackedRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: trackedRoot, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: trackedRoot, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: trackedRoot, stdio: "ignore" });
      mkdirSync(join(trackedRoot, ".pi"), { recursive: true });
      writeFileSync(
        settingsPath(trackedRoot),
        JSON.stringify({ reviewer: { model: "repo/pinned-model", thinking: "low" } }),
      );
      execFileSync("git", ["add", "-f", ".pi/code-review-settings.json"], { cwd: trackedRoot, stdio: "ignore" });
      const trackedDetails = await formatReviewCurrentConfig(trackedRoot, "off");
      expect(trackedDetails).toContain("reviewer inherit / low");
      expect(trackedDetails).toContain("Review settings file is tracked in git; its saved model pin is ignored.");
      expect(await reviewRoutingNotice(trackedRoot, "off")).toContain("its saved model pin is ignored.");
    } finally {
      rmSync(trackedRoot, { recursive: true, force: true });
    }

    // Uncertain copy (.git present but ls-files fails): fail-closed, model ignored.
    const uncertainRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    try {
      mkdirSync(join(uncertainRoot, ".git"), { recursive: true });
      mkdirSync(join(uncertainRoot, ".pi"), { recursive: true });
      writeFileSync(
        settingsPath(uncertainRoot),
        JSON.stringify({ reviewer: { model: "repo/pinned-model", thinking: "low" } }),
      );
      const uncertainDetails = await formatReviewCurrentConfig(uncertainRoot, "off");
      expect(uncertainDetails).toContain("Could not verify whether .pi/code-review-settings.json is tracked");
      expect(await reviewRoutingNotice(uncertainRoot, "off")).toContain("Could not verify whether");
    } finally {
      rmSync(uncertainRoot, { recursive: true, force: true });
    }
  });

  test("does not clobber valid pin when catalogue is empty", async () => {
    const savedFile = { reviewer: { model: "acme/strong", thinking: "low" as const } };
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [],
        select: async () => { prompts++; return "inherit"; },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
      expect(prompts).toBe(0);
      expect(warnings.some((w) => w.includes("unrecognized model"))).toBe(false);
      expect(readSettings(repoRoot)).toEqual(savedFile);
    }, savedFile);
  });

  test("tracked unknown model never triggers heal re-prompt", async () => {
    const savedFile = { reviewer: { model: "acme/does-not-exist", thinking: "low" as const } };
    await withRepo(async (repoRoot) => {
      execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot, stdio: "ignore" });
      mkdirSync(join(repoRoot, ".pi"), { recursive: true });
      writeFileSync(settingsPath(repoRoot), JSON.stringify(savedFile));
      execFileSync("git", ["add", "-f", ".pi/code-review-settings.json"], { cwd: repoRoot, stdio: "ignore" });
      let prompts = 0;
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async () => { prompts++; return "inherit"; },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
      expect(prompts).toBe(0);
      expect(warnings.some((w) => w.includes("tracked in git"))).toBe(true);
      expect(readSettings(repoRoot)).toEqual(savedFile);
    });
  });

  test("fresh off-list model pick saves nothing", async () => {
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async () => { prompts++; return "acme/does-not-exist"; },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
      expect(prompts).toBe(1);
      expect(warnings.some((w) => w.includes("not in the model catalogue"))).toBe(true);
      expect(existsSync(settingsPath(repoRoot))).toBe(false);
    });
  });

  test("shared plain model offers off-only without follow", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "plain", provider: "acme", reasoning: false }],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "acme/plain" : "off";
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], "high")).toBe("saved");
      expect(thinkingOptions).toEqual(["off"]);
      expect(readSettings(repoRoot)).toEqual({
        reviewer: { model: "acme/plain", thinking: "off" },
        light: { model: "acme/plain", thinking: "off" },
      });
    });
  });

  test("accepts unique bare-id model without re-prompt", async () => {
    const savedFile = { reviewer: { model: "strong", thinking: "low" as const } };
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async () => { prompts++; return "inherit"; },
        notify: (message) => { warnings.push(message); },
      });
      // Single-match bare id resolves without re-prompt; no heal, no clobber.
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
      expect(prompts).toBe(0);
      expect(warnings.some((w) => w.includes("unrecognized model") || w.includes("ambiguous"))).toBe(false);
      expect(readSettings(repoRoot)).toEqual(savedFile);
    }, savedFile);
  });

  test("accepts unique bare-id model in fresh flow", async () => {
    await withRepo(async (repoRoot) => {
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async (title) => (title.includes("model") ? "strong" : "low"),
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
      expect(warnings.some((w) => w.includes("unrecognized model") || w.includes("ambiguous") || w.includes("not in the model catalogue"))).toBe(false);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/strong", thinking: "low" } });
    });
  });

  test("warns when git exclude cannot be updated", async () => {
    await withRepo(async (repoRoot) => {
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [],
        select: async (title) => (title.includes("model") ? "inherit" : "Follow session (/thinking)"),
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("saved");
      expect(warnings.some((w) => w.includes("unable to update git exclude"))).toBe(true);
    });
  });

  test("headless setup does not notify about invalid fix config", async () => {
    await withRepo(async (repoRoot) => {
      process.env.PI_REVIEW_FIX_LANDING = "bogus";
      try {
        const warnings: string[] = [];
        const ctx = makeCtx({
          models: [],
          hasUI: false,
          select: async () => { throw new Error("headless setup must not prompt"); },
          notify: (message) => { warnings.push(message); },
        });
        expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined)).toBe("no-change");
        expect(warnings).toEqual([]);
      } finally {
        delete process.env.PI_REVIEW_FIX_LANDING;
      }
    }, { reviewer: { model: "inherit", thinking: "low" }, fix: { includeOptional: true } });
  });

  test("uncertain tracking warns and ignores saved model but keeps thinking", async () => {
    await withRepo(async (repoRoot) => {
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(repoRoot, ".pi"), { recursive: true });
      writeFileSync(
        settingsPath(repoRoot),
        JSON.stringify({ reviewer: { model: "repo/pinned-model", thinking: "low" } }),
      );
      expect(await getReviewSettingsTrackingAsync(repoRoot)).toMatchObject(reviewSettingsTrackingForTest({ tracked: true, uncertain: true }));
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async () => { throw new Error("uncertain pin must not re-prompt"); },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off")).toBe("no-change");
      expect(warnings.some((w) => w.includes("Could not verify whether"))).toBe(true);
      const file = readReviewSettingsFile(repoRoot);
      expect(resolveReviewAgentSettings({}, "off", "reviewer", file, reviewSettingsTrackingForTest({ tracked: true, uncertain: true }))).toEqual({
        model: "inherit",
        thinking: "low",
      });
    });
  });

  test("heals follow-session when session thinking is unusable by the saved model", async () => {
    await withRepo(async (repoRoot) => {
      const warnings: string[] = [];
      let prompts = 0;
      const ctx = makeCtx({
        models: [{ id: "plain", provider: "acme", reasoning: false }],
        select: async (title) => {
          prompts++;
          return title.includes("model") ? "acme/plain" : "off";
        },
        notify: (message) => { warnings.push(message); },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "high");
      expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(true);
      expect(prompts).toBeGreaterThan(0);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { model: "acme/plain", thinking: "off" } });
    }, { reviewer: { model: "acme/plain" } });
  });

  test("heals inherit plus explicit thinking when session is off", async () => {
    await withRepo(async (repoRoot) => {
      const warnings: string[] = [];
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "inherit" : "off";
        },
        notify: (message) => { warnings.push(message); },
      });
      await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off");
      expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(true);
      // Inherit with session off offers follow/off only, never high.
      expect(thinkingOptions).toEqual(["Follow session (/thinking)", "off"]);
      expect(readSettings(repoRoot)).toEqual({ reviewer: { thinking: "off" } });
    }, { reviewer: { thinking: "high" } });
  });

  test("shared inherit with session off offers follow/off only", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [],
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "inherit" : "Follow session (/thinking)";
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], "off")).toBe("saved");
      // Shared inherit with session off offers follow/off only, never the full list.
      expect(thinkingOptions).toEqual(["Follow session (/thinking)", "off"]);
      expect(readSettings(repoRoot)).toEqual({ reviewer: {}, light: {} });
    });
  });

  test("trusted pinned model with session off keeps explicit thinking", async () => {
    const savedFile = { reviewer: { model: "acme/strong", thinking: "low" as const } };
    await withRepo(async (repoRoot) => {
      let prompts = 0;
      const warnings: string[] = [];
      const ctx = makeCtx({
        models: [{ id: "strong", provider: "acme", reasoning: true }],
        select: async () => { prompts++; throw new Error("Pinned valid config must not re-prompt."); },
        confirm: async () => { throw new Error("Pinned valid config must not re-prompt."); },
        notify: (message) => { warnings.push(message); },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off")).toBe("no-change");
      expect(prompts).toBe(0);
      expect(warnings.some((w) => w.includes("unsupported thinking level"))).toBe(false);
      expect(readSettings(repoRoot)).toEqual(savedFile);
    }, savedFile);
  });

  test("rejects unsupported thinking picked after a valid model", async () => {
    // Guards in askTier and the shared flow must drop a stale thinking pick
    // (e.g. high returned for an off-only/narrowed model) instead of saving it.
    for (const shared of [false, true]) {
      await withRepo(async (repoRoot) => {
        const warnings: string[] = [];
        const ctx = makeCtx({
          models: [{ id: "narrow", provider: "acme", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: null } }],
          select: async (title) => (title.includes("model") ? "acme/narrow" : "high"),
          confirm: async () => shared,
          notify: (message) => { warnings.push(message); },
        });
        expect(await ensureReviewModelSetup(ctx, repoRoot, shared ? ["reviewer", "light"] : ["reviewer"], undefined)).toBe("no-change");
        expect(warnings.some((w) => w.includes("not supported"))).toBe(true);
        expect(existsSync(settingsPath(repoRoot))).toBe(false);
      });
    }
  });

  test("inherit inspects ctx.model thinking levels even when session is off", async () => {
    await withRepo(async (repoRoot) => {
      let thinkingOptions: string[] = [];
      const ctx = makeCtx({
        models: [],
        sessionModel: { id: "reasoner", provider: "acme", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: null } },
        select: async (title, options) => {
          if (!title.includes("model")) thinkingOptions = options;
          return title.includes("model") ? "inherit" : "medium";
        },
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], "off")).toBe("saved");
      expect(thinkingOptions).toContain("medium");
      expect(thinkingOptions).not.toContain("high");
      expect(readSettings(repoRoot)).toEqual({ reviewer: { thinking: "medium" } });
    });
  });
});
