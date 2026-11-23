import { describe, expect, test, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureReviewModelSetup, formatReviewCurrentConfig } from "../internal/review-model-setup.ts";

const savedFixEnv: Record<string, string | undefined> = {};
for (const key of ["PI_REVIEW_FIX_SCOPE", "PI_REVIEW_FIX_LANDING", "PI_REVIEW_FIX_AUTO"]) {
  savedFixEnv[key] = process.env[key];
  delete process.env[key];
}
afterEach(() => {
  for (const [key, value] of Object.entries(savedFixEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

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

describe("config fix display and gate", () => {
  test("config output shows fix values from the repo file", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({
        reviewer: { thinking: "low" },
        light: { thinking: "low" },
        fix: { includeOptional: true, landing: "per-fix-commit", autoFix: true },
      }),
    );
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (.pi/code-review-settings.json):");
    expect(details).toContain("scope findings+optional");
    expect(details).toContain("landing per-fix-commit");
    expect(details).toContain("auto-fix on");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows safe defaults when no fix is stored", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (safe defaults):");
    expect(details).toContain("scope findings");
    expect(details).toContain("landing unstaged");
    expect(details).toContain("auto-fix off");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows mixed sources when only one fix key is env-pinned", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { includeOptional: false, landing: "unstaged", autoFix: false } }),
    );
    process.env.PI_REVIEW_FIX_SCOPE = "findings-optional";
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (mixed sources (see pins below)):");
    expect(details).toContain("scope findings+optional");
    expect(details).toContain("Fix env overrides file for: scope.");
    delete process.env.PI_REVIEW_FIX_SCOPE;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("config output shows environment source only when every fix key is env-pinned", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pi", "code-review-settings.json"),
      JSON.stringify({ fix: { includeOptional: false, landing: "unstaged", autoFix: false } }),
    );
    process.env.PI_REVIEW_FIX_SCOPE = "findings-optional";
    process.env.PI_REVIEW_FIX_LANDING = "per-fix-commit";
    process.env.PI_REVIEW_FIX_AUTO = "1";
    const details = await formatReviewCurrentConfig(repoRoot, "off");
    expect(details).toContain("Fix defaults (environment):");
    expect(details).toContain("Fix env overrides file for: scope, landing, auto-fix.");
    delete process.env.PI_REVIEW_FIX_SCOPE;
    delete process.env.PI_REVIEW_FIX_LANDING;
    delete process.env.PI_REVIEW_FIX_AUTO;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config gate Keep preserves fix keys", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });
    const before = {
      reviewer: { thinking: "low" },
      light: { thinking: "low" },
      fix: { includeOptional: true, landing: "per-fix-commit", autoFix: true },
    };
    writeFileSync(join(repoRoot, ".pi", "code-review-settings.json"), JSON.stringify(before));
    const ctx = makeCtx({
      select: async (title) => {
        if (title.startsWith("Review setup - current:")) {
          expect(title).toContain("fix findings+optional / per-fix-commit / auto-fix on");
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
        fix: { includeOptional: true, landing: "per-fix-commit", autoFix: true },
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
        if (title === "Review fix scope") return "Findings + optional";
        if (title === "Review fix landing") return "Commit each fix as you go";
        if (title === "Review auto-fix after review") return "On";
        if (title.includes("model")) return "acme/strong";
        return "high";
      },
      confirm: async () => true,
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
    const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
    expect(saved.fix).toEqual({ includeOptional: true, landing: "per-fix-commit", autoFix: true });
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
    process.env.PI_REVIEW_FIX_SCOPE = "findings";
    const seen: string[] = [];
    const ctx = makeCtx({
      select: async (title) => {
        seen.push(title);
        if (title.startsWith("Review setup - current:")) return "Update values";
        if (title === "Review fix landing") return "Leave fixes unstaged";
        if (title === "Review auto-fix after review") return "Off";
        if (title.includes("model")) return "acme/strong";
        return "high";
      },
      confirm: async () => true,
    });
    expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
    expect(seen).not.toContain("Review fix scope");
    const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
    expect(saved.fix.includeOptional).toBeUndefined();
    expect(saved.fix.landing).toBe("unstaged");
    expect(saved.fix.autoFix).toBe(false);
    delete process.env.PI_REVIEW_FIX_SCOPE;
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
          if (title === "Review fix scope") return "Findings + optional";
          if (title === "Review fix landing") return "Leave fixes unstaged";
          if (title === "Review auto-fix after review") return "Off";
          throw new Error(`must not prompt tiers when env-pinned: ${title}`);
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      expect(seen).toContain("Review fix scope");
      const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
      expect(saved.fix).toEqual({ includeOptional: true, landing: "unstaged", autoFix: false });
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
      JSON.stringify({ fix: { includeOptional: true, landing: "per-fix-commit", autoFix: false } }),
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
    expect(seen).not.toContain("Review fix scope");
    expect(seen).not.toContain("Review fix landing");
    expect(seen).not.toContain("Review auto-fix after review");
    const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
    expect(saved.fix).toEqual({ includeOptional: true, landing: "per-fix-commit", autoFix: false });
    expect(saved.reviewer).toBeDefined();
    expect(saved.light).toBeDefined();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("--config Update cancel at each fix prompt leaves the file unchanged", async () => {
    for (const cancelAt of ["Review fix scope", "Review fix landing", "Review auto-fix after review"] as const) {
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
              if (title === "Review fix scope") return "Findings only";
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

  test("--config Update cancel at landing with env-pinned scope leaves the file unchanged", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-config-fix-"));
    try {
      mkdirSync(join(repoRoot, ".pi"), { recursive: true });
      const before = { reviewer: { thinking: "low" }, light: { thinking: "low" } };
      const path = join(repoRoot, ".pi", "code-review-settings.json");
      writeFileSync(path, JSON.stringify(before));
      const savedModelEnv = process.env.PI_REVIEW_MODEL;
      const savedScopeEnv = process.env.PI_REVIEW_FIX_SCOPE;
      process.env.PI_REVIEW_MODEL = "acme/strong";
      process.env.PI_REVIEW_FIX_SCOPE = "findings";
      const seen: string[] = [];
      try {
        const ctx = makeCtx({
          select: async (title) => {
            seen.push(title);
            if (title.startsWith("Review setup - current:")) return "Update values";
            if (title === "Review fix landing") return undefined;
            if (title === "Review auto-fix after review") return "Off";
            throw new Error(`unexpected prompt: ${title}`);
          },
          confirm: async () => true,
        });
        expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("no-change");
        expect(seen).not.toContain("Review fix scope");
        expect(readFileSync(path, "utf8")).toBe(JSON.stringify(before));
      } finally {
        if (savedModelEnv === undefined) delete process.env.PI_REVIEW_MODEL;
        else process.env.PI_REVIEW_MODEL = savedModelEnv;
        if (savedScopeEnv === undefined) delete process.env.PI_REVIEW_FIX_SCOPE;
        else process.env.PI_REVIEW_FIX_SCOPE = savedScopeEnv;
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
          if (title === "Review fix scope") return "Findings + optional";
          if (title === "Review fix landing") return "Commit each fix as you go";
          if (title === "Review auto-fix after review") return "On";
          throw new Error(`unexpected prompt: ${title}`);
        },
        confirm: async () => true,
      });
      expect(await ensureReviewModelSetup(ctx, repoRoot, ["reviewer", "light"], undefined, true)).toBe("saved");
      expect(seen).toEqual(["Review fix scope", "Review fix landing", "Review auto-fix after review"]);
      const saved = JSON.parse(readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8"));
      expect(saved).toEqual({
        fix: { includeOptional: true, landing: "per-fix-commit", autoFix: true },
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
    process.env.PI_REVIEW_FIX_SCOPE = "findings";
    process.env.PI_REVIEW_FIX_LANDING = "unstaged";
    process.env.PI_REVIEW_FIX_AUTO = "0";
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
