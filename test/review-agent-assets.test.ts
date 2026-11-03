import { describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertReviewAgentPath, ensureReviewAgentDirectory } from "../internal/review-agent-assets.ts";

describe("review agent assets", () => {
  test("creates nested agent dirs and stays idempotent", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const agentDir = join(repoRoot, ".pi", "agents", "pi-code-review", "abc123");
      ensureReviewAgentDirectory(repoRoot, agentDir);
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
      ensureReviewAgentDirectory(repoRoot, agentDir);
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("refuses a file in the way of the agent dir", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const blocker = join(repoRoot, ".pi");
      mkdirSync(blocker, { recursive: true });
      writeFileSync(join(blocker, "agents"), "not a dir");
      expect(() => ensureReviewAgentDirectory(repoRoot, join(blocker, "agents", "x"))).toThrow();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("refuses symlinked agent paths and bad asset names", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const real = join(repoRoot, "real");
      mkdirSync(real);
      symlinkSync(real, join(repoRoot, "linked"));
      expect(() => ensureReviewAgentDirectory(repoRoot, join(repoRoot, "linked", "x"))).toThrow();
      expect(() => assertReviewAgentPath(real, "../escape")).toThrow();
      expect(() => assertReviewAgentPath(real, "a/b")).toThrow();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
