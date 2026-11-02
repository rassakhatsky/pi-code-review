import { describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAtomicTempFile, sweepStaleTempFiles, writeAtomicFile } from "../internal/review-atomic-file.ts";

describe("review atomic file", () => {
  test("write is crash-safe and sweep keeps fresh temps", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-atomic-"));
    try {
      const target = join(dir, "asset.md");
      writeAtomicFile(target, "hello");
      expect(readFileSync(target, "utf8")).toBe("hello");
      expect(readdirSync(dir).filter(isAtomicTempFile)).toHaveLength(0);

      const stale = join(dir, "asset.md.tmp-1-abcdef12");
      writeFileSync(stale, "stale");
      utimesSync(stale, new Date(Date.now() - 10 * 60 * 1000), new Date(Date.now() - 10 * 60 * 1000));
      const fresh = join(dir, "asset.md.tmp-2-abcdef12");
      writeFileSync(fresh, "fresh");
      const link = join(dir, "asset.md.tmp-3-abcdef12");
      symlinkSync(stale, link);

      sweepStaleTempFiles(dir, "");
      const remaining = readdirSync(dir);
      expect(remaining).not.toContain("asset.md.tmp-1-abcdef12");
      expect(remaining).toContain("asset.md.tmp-2-abcdef12");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("hello");

      mkdirSync(join(dir, "sub"));
      expect(() => sweepStaleTempFiles(join(dir, "missing"), "")).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
