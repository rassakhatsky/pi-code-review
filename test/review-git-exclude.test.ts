import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureGitExcludeAsync,
  GENERATED_AGENT_EXCLUDE_PATTERN,
  resolveRepoRootAsync,
  REVIEW_FEEDBACK_EXCLUDE_PATTERN,
  REVIEW_SETTINGS_EXCLUDE_PATTERN,
} from "../internal/review-git-exclude.ts";

const testRoot = mkdtempSync(join(tmpdir(), "pi-code-review-git-exclude-tests-"));

function initRepo() {
  const dir = mkdtempSync(join(testRoot, "repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).trim();
}

describe("review git exclude", () => {
  test("sweeps only stale exclude temps and appends missing patterns once", async () => {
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

    await ensureGitExcludeAsync(repoRoot);
    await ensureGitExcludeAsync(repoRoot);

    expect(existsSync(staleTemp)).toBe(false);
    expect(existsSync(freshTemp)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    const content = readFileSync(join(infoDir, "exclude"), "utf8");
    for (const pattern of [
      GENERATED_AGENT_EXCLUDE_PATTERN,
      REVIEW_FEEDBACK_EXCLUDE_PATTERN,
      REVIEW_SETTINGS_EXCLUDE_PATTERN,
    ]) {
      expect(content).toContain(pattern);
      expect(content.split("\n").filter((line) => line === pattern)).toHaveLength(1);
    }
    expect(content).toContain("# custom");
  });

  test("leaves a symlinked exclude file alone", async () => {
    const repoRoot = initRepo();
    const infoDir = join(repoRoot, ".git", "info");
    const target = join(infoDir, "global-ignore");
    writeFileSync(target, "# global\n");
    const excludePath = join(infoDir, "exclude");
    rmSync(excludePath, { force: true });
    symlinkSync(target, excludePath);

    expect((await ensureGitExcludeAsync(repoRoot)).ok).toBe(false);
    expect((await ensureGitExcludeAsync(repoRoot)).ok).toBe(false);

    // The user's link must survive: no replacement, no writes through it.
    expect(lstatSync(excludePath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("# global\n");
    expect(readdirSync(infoDir).filter((file) => file.startsWith("exclude.tmp-"))).toHaveLength(0);
  });

  test("resolves the repo root without blocking", async () => {
    const repoRoot = initRepo();
    expect(await resolveRepoRootAsync(repoRoot)).toBe(repoRoot);
    const outside = mkdtempSync(join(tmpdir(), "pi-code-review-no-repo-"));
    expect(await resolveRepoRootAsync(outside)).toBeUndefined();
  });

  test("returns true on success and false outside a repo", async () => {
    expect((await ensureGitExcludeAsync(initRepo())).ok).toBe(true);
    const outside = await ensureGitExcludeAsync(mkdtempSync(join(tmpdir(), "pi-code-review-no-repo-")));
    expect(outside.ok).toBe(false);
    if (outside.ok) throw new Error("expected failure outside a repo");
    expect(outside.reason).toBeDefined();
  });

  test("includes a reason when exclude cannot be updated", async () => {
    const repoRoot = initRepo();
    const infoDir = join(repoRoot, ".git", "info");
    const target = join(infoDir, "global-ignore");
    writeFileSync(target, "# global\n");
    const excludePath = join(infoDir, "exclude");
    rmSync(excludePath, { force: true });
    symlinkSync(target, excludePath);
    const result = await ensureGitExcludeAsync(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected symlink failure");
    expect(result.reason).toContain("symlink");
  });

  test("returns ok false when the info dir cannot be written", async () => {
    const repoRoot = initRepo();
    const infoDir = join(repoRoot, ".git", "info");
    rmSync(infoDir, { recursive: true, force: true });
    writeFileSync(infoDir, "blocking file");
    const result = await ensureGitExcludeAsync(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected write failure");
    expect(result.reason).toBeDefined();
  });
});
