import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureGitExclude,
  GENERATED_AGENT_EXCLUDE_PATTERN,
  REVIEW_FEEDBACK_EXCLUDE_PATTERN,
  REVIEW_SETTINGS_BACKUP_EXCLUDE_PATTERN,
  REVIEW_SETTINGS_EXCLUDE_PATTERN,
} from "../internal/review-git-exclude.ts";

const testRoot = mkdtempSync(join(tmpdir(), "pi-code-review-git-exclude-tests-"));

function initRepo() {
  const dir = mkdtempSync(join(testRoot, "repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).trim();
}

describe("review git exclude", () => {
  test("sweeps only stale exclude temps and appends missing patterns once", () => {
    const repoRoot = initRepo();
    const infoDir = join(repoRoot, ".git", "info");
    const staleTemp = join(infoDir, "exclude.tmp-12345-abcdef12");
    const freshTemp = join(infoDir, "exclude.tmp-12345-12345678");
    const unrelated = join(infoDir, "other.tmp-keep");
    writeFileSync(join(infoDir, "exclude"), "# custom\n");
    writeFileSync(staleTemp, "stale");
    writeFileSync(freshTemp, "fresh");
    writeFileSync(unrelated, "unrelated");
    // Only files older than the stale age are crash litter: a concurrent
    // writer's fresh temp must never be deleted before it can rename.
    utimesSync(staleTemp, new Date(Date.now() - 10 * 60 * 1000), new Date(Date.now() - 10 * 60 * 1000));

    ensureGitExclude(repoRoot);
    ensureGitExclude(repoRoot);

    expect(existsSync(staleTemp)).toBe(false);
    expect(existsSync(freshTemp)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    const content = readFileSync(join(infoDir, "exclude"), "utf8");
    for (const pattern of [
      GENERATED_AGENT_EXCLUDE_PATTERN,
      REVIEW_FEEDBACK_EXCLUDE_PATTERN,
      REVIEW_SETTINGS_EXCLUDE_PATTERN,
      REVIEW_SETTINGS_BACKUP_EXCLUDE_PATTERN,
    ]) {
      expect(content).toContain(pattern);
      expect(content.split("\n").filter((line) => line === pattern)).toHaveLength(1);
    }
    expect(content).toContain("# custom");
  });
});
