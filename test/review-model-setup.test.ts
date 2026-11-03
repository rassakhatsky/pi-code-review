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
          if (title.endsWith("model")) return "Session model (inherit)";
          return "low";
        },
        confirm: async () => false,
        notify: () => {},
        input: async () => undefined,
      },
    } as unknown as ExtensionContext;

    await ensureReviewModelSetup(ctx, repoRoot, ["reviewer"], undefined);

    expect(selected.length).toBeGreaterThan(0);
    const raw = readFileSync(join(repoRoot, ".pi", "code-review-settings.json"), "utf8");
    expect(raw).not.toContain("bogus-level");
    expect(JSON.parse(raw)).toEqual({ reviewer: { model: "inherit", thinking: "low" } });
    rmSync(repoRoot, { recursive: true, force: true });
  });
});
