import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureGitExcludeAsync,
  GENERATED_AGENT_EXCLUDE_PATTERN,
  resolveRepoRootAsync,
  REVIEW_FEEDBACK_EXCLUDE_PATTERN,
  REVIEW_SETTINGS_EXCLUDE_PATTERN,
} from "../internal/review-git-exclude.ts";
import { collectChangedFileList, collectCommittedDiff, formatIncrementalFiles, formatReviewDiffSize, resolveReviewScope, REVIEW_INLINE_DIFF_MAX_BUFFER, staleMainFailureReason, writeReviewDiffFile } from "../internal/review-scope.ts";

function errorWith(props: Record<string, unknown>, message = "git failed"): Error {
  return Object.assign(new Error(message), props);
}

describe("review scope stale-main failure", () => {
  test("shapes git failure reasons for the freshness warning", () => {
    expect(staleMainFailureReason(errorWith({ stderr: "  boom  " }))).toBe("boom");
    expect(staleMainFailureReason(errorWith({ stderr: `  ${"x".repeat(300)}  ` }))).toBe("x".repeat(200));
    expect(staleMainFailureReason(errorWith({ killed: true }))).toBe("timed out after 15000ms");
    expect(staleMainFailureReason(errorWith({ signal: "SIGTERM" }))).toBe("signal SIGTERM");
    expect(staleMainFailureReason(errorWith({ code: 128 }))).toBe("exit 128");
    expect(staleMainFailureReason(new Error("plain failure"))).toBe("plain failure");
    expect(staleMainFailureReason("not an error")).toBeUndefined();
  });

  test("falls back to origin/main when the configured upstream ref is uncountable", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      const sha0 = git("rev-parse", "HEAD");
      writeFileSync(join(root, "ahead.txt"), "ahead\n");
      git("add", "ahead.txt");
      git("commit", "-m", "ahead");
      const sha1 = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", sha1);
      git("reset", "--hard", sha0);
      git("config", "branch.main.remote", "origin");
      git("config", "branch.main.merge", "refs/heads/nonexistent");
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "b.txt"), "B scope\n");
      git("add", "b.txt");
      git("commit", "-m", "review B change");

      const scope = await resolveReviewScope(root);
      expect(scope.staleMainCommits).toBe(1);
      expect(scope.staleMainRef).toBe("origin/main");
      expect(scope.staleMainFailureReason).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("still completes PR context when stale checks fail", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "b.txt"), "B scope\n");
      git("add", "b.txt");
      git("commit", "-m", "review B change");

      const scope = await resolveReviewScope(root, 123);
      expect(scope.prNumber).toBe(123);
      expect(scope.staleMainCommits).toBeUndefined();
      expect(typeof scope.staleMainFailureReason).toBe("string");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sets the failure reason when the stale-baseline ref cannot be counted", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "b.txt"), "B scope\n");
      git("add", "b.txt");
      git("commit", "-m", "review B change");

      const scope = await resolveReviewScope(root);
      expect(scope.staleMainCommits).toBeUndefined();
      expect(typeof scope.staleMainFailureReason).toBe("string");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("degrades to per-file review when the diff exceeds the spawn buffer", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      const sha0 = git("rev-parse", "HEAD");
      writeFileSync(join(root, "large.txt"), `${"large line\n".repeat(1000)}`);
      git("add", "large.txt");
      git("commit", "-m", "large");
      const sha1 = git("rev-parse", "HEAD");
      const result = await collectCommittedDiff(root, ["diff", `${sha0}..${sha1}`], { maxBuffer: 1024 });
      expect(result.committedDiff).toBeUndefined();
      expect(result.committedDiffBytes).toBeGreaterThan(1024);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("still throws on ordinary git failures instead of silently degrading", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      let error: unknown;
      try {
        await collectCommittedDiff(root, ["diff", "deadbeef..cafef00d"]);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails the inline diff fast past the inline limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      const sha0 = git("rev-parse", "HEAD");
      writeFileSync(join(root, "large.txt"), `${"large line\n".repeat(20000)}`);
      git("add", "large.txt");
      git("commit", "-m", "large");
      const sha1 = git("rev-parse", "HEAD");
      const result = await collectCommittedDiff(root, ["diff", `${sha0}..${sha1}`], { maxBuffer: REVIEW_INLINE_DIFF_MAX_BUFFER });
      expect(result.committedDiff).toBeUndefined();
      expect(formatReviewDiffSize(result.committedDiffBytes)).toBe("over 120000 bytes");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("formats exact sizes below the inline limit", () => {
    expect(formatReviewDiffSize(0)).toBe("0 bytes");
    expect(formatReviewDiffSize(120000)).toBe("120000 bytes");
    expect(formatReviewDiffSize(120001)).toBe("over 120000 bytes");
  });

  test("keeps all changed files in scope for branches with more than 50 files", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      git("switch", "-c", "review-b");
      for (let i = 0; i < 55; i++) writeFileSync(join(root, `file-${i}.txt`), `content ${i}\n`);
      git("add", "-A");
      git("commit", "-m", "55 files");

      const scope = await resolveReviewScope(root);
      expect(scope.changedFiles).toHaveLength(55);
      expect(scope.changedFilesTruncated).toBeUndefined();
      expect(scope.diffStat).toContain("55 files changed");
      expect(scope.committedDiff).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("writeReviewDiffFile cleans up the temp file when git diff fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    const before = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith("pi-code-review-diff-")));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      let error: unknown;
      try {
        await writeReviewDiffFile(root, "nonexistent-ref...HEAD", ["a.txt"], "");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      const after = readdirSync(tmpdir()).filter((f) => f.startsWith("pi-code-review-diff-") && !before.has(f));
      expect(after).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not mislabel a non-main failure as a missing local main", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      git("switch", "--detach", "HEAD");
      const scope = await resolveReviewScope(root);
      expect(scope.branch).toBe("");
    } catch (error) {
      expect(String(error)).not.toContain("Local main branch is missing");
      throw error;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a missing local default branch instead of raw git output", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      git("switch", "-c", "review-b");
      git("update-ref", "-d", "refs/heads/main");
      let error: unknown;
      try {
        await resolveReviewScope(root);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("No local default branch found");
      expect(String(error)).toContain("--base <ref>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("review base ref resolution", () => {
  function initBaseRepo(branch: string) {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-b", branch);
    git("config", "user.name", "Pi Code Review Test");
    git("config", "user.email", "pi-code-review-test@example.com");
    writeFileSync(join(root, "base.txt"), "base\n");
    git("add", "base.txt");
    git("commit", "-m", "base");
    return { root, git };
  }

  test("auto-detects main before master and origin/HEAD", async () => {
    const { root, git } = initBaseRepo("main");
    try {
      git("branch", "master");
      git("branch", "develop");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "b.txt"), "B\n");
      git("add", "b.txt");
      git("commit", "-m", "review B");

      const scope = await resolveReviewScope(root);
      expect(scope.baseRef).toBe("main");
      expect(scope.baseBranch).toBe("main");
      expect(scope.mainSha).toBe(git("rev-parse", "main"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto-detects master when main is absent", async () => {
    const { root, git } = initBaseRepo("master");
    try {
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "b.txt"), "B\n");
      git("add", "b.txt");
      git("commit", "-m", "review B");

      const scope = await resolveReviewScope(root);
      expect(scope.baseRef).toBe("master");
      expect(scope.baseBranch).toBe("master");
      expect(scope.mainSha).toBe(git("rev-parse", "master"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto-detects the local branch matching origin/HEAD", async () => {
    const { root, git } = initBaseRepo("develop");
    try {
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "b.txt"), "B\n");
      git("add", "b.txt");
      git("commit", "-m", "review B");

      const scope = await resolveReviewScope(root);
      expect(scope.baseRef).toBe("develop");
      expect(scope.baseBranch).toBe("develop");
      expect(scope.mainSha).toBe(git("rev-parse", "develop"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolves an explicit local branch base and runs its stale-baseline check", async () => {
    const { root, git } = initBaseRepo("main");
    try {
      git("switch", "-c", "develop");
      writeFileSync(join(root, "dev.txt"), "dev\n");
      git("add", "dev.txt");
      git("commit", "-m", "develop work");
      const developSha = git("rev-parse", "HEAD");
      git("switch", "main");
      writeFileSync(join(root, "main.txt"), "main\n");
      git("add", "main.txt");
      git("commit", "-m", "main work");
      git("switch", "-c", "topic");
      writeFileSync(join(root, "topic.txt"), "topic\n");
      git("add", "topic.txt");
      git("commit", "-m", "topic work");

      git("switch", "-c", "remote-tip", "develop");
      for (const name of ["remote-1.txt", "remote-2.txt"]) {
        writeFileSync(join(root, name), `${name}\n`);
        git("add", name);
        git("commit", "-m", name);
      }
      git("update-ref", "refs/remotes/origin/develop", git("rev-parse", "HEAD"));
      git("switch", "topic");

      const scope = await resolveReviewScope(root, undefined, undefined, "develop");
      expect(scope.baseRef).toBe("develop");
      expect(scope.baseBranch).toBe("develop");
      expect(scope.mainSha).toBe(developSha);
      expect(scope.changedFiles).toEqual(["main.txt", "topic.txt"]);
      expect(scope.staleMainCommits).toBe(2);
      expect(scope.staleMainRef).toBe("origin/develop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolves tag, SHA, and HEAD~N bases and skips stale-baseline checks", async () => {
    const { root, git } = initBaseRepo("main");
    try {
      writeFileSync(join(root, "main.txt"), "main\n");
      git("add", "main.txt");
      git("commit", "-m", "main work");
      const mainSha = git("rev-parse", "main");
      git("tag", "v1");
      git("switch", "-c", "topic");
      writeFileSync(join(root, "topic.txt"), "topic\n");
      git("add", "topic.txt");
      git("commit", "-m", "topic work");

      git("switch", "-c", "remote-tip");
      for (const name of ["remote-1.txt", "remote-2.txt"]) {
        writeFileSync(join(root, name), `${name}\n`);
        git("add", name);
        git("commit", "-m", name);
      }
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
      git("switch", "topic");

      for (const ref of ["v1", mainSha, "HEAD~1"]) {
        const scope = await resolveReviewScope(root, undefined, undefined, ref);
        expect(scope.baseRef).toBe(ref);
        expect(scope.baseBranch).toBeUndefined();
        expect(scope.mainSha).toBe(mainSha);
        expect(scope.staleMainCommits).toBeUndefined();
        expect(scope.staleMainRef).toBeUndefined();
        expect(scope.staleMainFailureReason).toBeUndefined();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects remote-tracking base refs", async () => {
    const { root, git } = initBaseRepo("main");
    try {
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "main"));
      for (const ref of ["origin/main", "refs/remotes/origin/main"]) {
        let error: unknown;
        try {
          await resolveReviewScope(root, undefined, undefined, ref);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain("Remote ref");
        expect(String(error)).toContain("is not allowed for --base");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("review scope changed files", () => {
  test("lists files changed between two SHAs", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      git("switch", "-c", "review-b");
      writeFileSync(join(root, "a.txt"), "a\n");
      git("add", "a.txt");
      git("commit", "-m", "a");
      const from = git("rev-parse", "main");
      const to = git("rev-parse", "HEAD");
      expect((await collectChangedFileList(root, from, to)).files).toEqual(["a.txt"]);
      expect((await collectChangedFileList(root, from, to)).total).toBe(1);
      expect(await collectChangedFileList(root, to, to)).toEqual({ files: [], total: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("caps a huge new-commits file list instead of collecting it all", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      const from = git("rev-parse", "HEAD");
      for (let i = 0; i < 110; i++) writeFileSync(join(root, `new-${i}.txt`), `content ${i}\n`);
      git("add", "-A");
      git("commit", "-m", "110 files");
      const to = git("rev-parse", "HEAD");
      const { files, total } = await collectChangedFileList(root, from, to);
      // Prompt names 100 and counts the rest; the total keeps the true count.
      expect(files).toHaveLength(100);
      expect(total).toBe(110);
      expect(files[0]).toBe("new-0.txt");
      // Wire-through: collect output into the prompt formatter keeps +10.
      expect(formatIncrementalFiles({ files, total })).toContain("(+10 more)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("renders -diff gitattributes files as text instead of hiding them", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Pi Code Review Test");
      git("config", "user.email", "pi-code-review-test@example.com");
      writeFileSync(join(root, "base.txt"), "base\n");
      git("add", "base.txt");
      git("commit", "-m", "base");
      const sha0 = git("rev-parse", "HEAD");
      git("switch", "-c", "review-b");
      // security: attacker-controlled rendering flag, must not hide content.
      writeFileSync(join(root, ".gitattributes"), "evil.ts -diff\n");
      writeFileSync(join(root, "evil.ts"), "BACKDOOR=1\n");
      git("add", ".gitattributes", "evil.ts");
      git("commit", "-m", "evil");
      const sha1 = git("rev-parse", "HEAD");
      const result = await collectCommittedDiff(root, ["diff", `${sha0}..${sha1}`]);
      expect(result.committedDiff).toContain("BACKDOOR=1");
      expect(result.committedDiff).not.toContain("Binary files");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("review git exclude", () => {
  const excludeTestRoot = mkdtempSync(join(tmpdir(), "pi-code-review-git-exclude-tests-"));

  function initExcludeRepo() {
    const dir = mkdtempSync(join(excludeTestRoot, "repo-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: dir });
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).trim();
  }

  test("sweeps only stale exclude temps and appends missing patterns once", async () => {
    const repoRoot = initExcludeRepo();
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
    const repoRoot = initExcludeRepo();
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
    const repoRoot = initExcludeRepo();
    expect(await resolveRepoRootAsync(repoRoot)).toBe(repoRoot);
    const outside = mkdtempSync(join(tmpdir(), "pi-code-review-no-repo-"));
    expect(await resolveRepoRootAsync(outside)).toBeUndefined();
  });

  test("returns true on success and false outside a repo", async () => {
    expect((await ensureGitExcludeAsync(initExcludeRepo())).ok).toBe(true);
    const outside = await ensureGitExcludeAsync(mkdtempSync(join(tmpdir(), "pi-code-review-no-repo-")));
    expect(outside.ok).toBe(false);
    if (outside.ok) throw new Error("expected failure outside a repo");
    expect(outside.reason).toBeDefined();
  });

  test("includes a reason when exclude cannot be updated", async () => {
    const repoRoot = initExcludeRepo();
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
    const repoRoot = initExcludeRepo();
    const infoDir = join(repoRoot, ".git", "info");
    rmSync(infoDir, { recursive: true, force: true });
    writeFileSync(infoDir, "blocking file");
    const result = await ensureGitExcludeAsync(repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected write failure");
    expect(result.reason).toBeDefined();
  });

  test("ignores .pi/code-review-settings.json in a linked git worktree", async () => {
    const repoRoot = initExcludeRepo();
    execFileSync("git", ["config", "user.name", "Pi Code Review Test"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot });
    writeFileSync(join(repoRoot, "README.md"), "init\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoRoot });

    const worktreePath = join(mkdtempSync(join(excludeTestRoot, "worktree-")), "linked");
    execFileSync("git", ["worktree", "add", "-b", "linked-branch", worktreePath], { cwd: repoRoot });

    mkdirSync(join(worktreePath, ".pi"), { recursive: true });
    writeFileSync(join(worktreePath, ".pi", "code-review-settings.json"), "{}\n");
    const statusArgs = ["-c", "core.excludesFile=/dev/null", "status", "--porcelain"];
    expect(execFileSync("git", statusArgs, { cwd: worktreePath, encoding: "utf8" }).trim()).not.toBe("");

    const result = await ensureGitExcludeAsync(worktreePath);
    expect(result.ok).toBe(true);

    const status = execFileSync("git", statusArgs, { cwd: worktreePath, encoding: "utf8" }).trim();
    expect(status).toBe("");
  });
});
