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

  test("tolerates a concurrent mkdir race losing with EEXIST", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const agentDir = join(repoRoot, ".pi", "agents", "pi-code-review", "race");
      let mkdirCalls = 0;
      ensureReviewAgentDirectory(repoRoot, agentDir, {
        lstat: ((path: string) => {
          // First segment check sees ENOENT, then the loser races mkdir.
          if (path === join(repoRoot, ".pi") && mkdirCalls === 0) {
            const error = new Error("ENOENT") as NodeJS.ErrnoException;
            error.code = "ENOENT";
            throw error;
          }
          return lstatSync(path);
        }) as typeof lstatSync,
        mkdir: ((path: string) => {
          mkdirCalls += 1;
          if (mkdirCalls === 1) {
            // Simulate the winner creating the dir first: loser sees EEXIST.
            mkdirSync(path);
            const error = new Error("EEXIST") as NodeJS.ErrnoException;
            error.code = "EEXIST";
            throw error;
          }
          return mkdirSync(path);
        }) as typeof mkdirSync,
      });
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
      expect(mkdirCalls).toBeGreaterThan(0);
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
