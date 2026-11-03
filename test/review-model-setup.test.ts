import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureReviewModelSetup } from "../internal/review-model-setup.ts";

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
          return "low";
        },
        confirm: async () => false,
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);

    // Setup asks for the thinking level only; the model is never prompted for.
    expect(selected).toEqual(["Reviewer lenses thinking level"]);
    const raw = readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8");
    expect(raw).not.toContain("bogus-level");
    expect(JSON.parse(raw)).toEqual({ reviewer: { thinking: "low" } });
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("stores a follow-session choice without re-prompting", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-model-setup-"));
    mkdirSync(join(repoRoot, ".pi"), { recursive: true });

    const ctx = {
      hasUI: true,
      ui: {
        select: async () => "Follow session (/thinking)",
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
});
