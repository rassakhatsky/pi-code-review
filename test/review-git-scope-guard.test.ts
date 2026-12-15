import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  clearReviewDiffCache,
  clearReviewDiffCoverage,
  formatReviewDiffTruncatedDiagnostic,
  getReviewDiffIncompleteFiles,
  normalizeReviewDiffPath,
  registerReviewGitScopeGuard,
  reviewBashScopeViolation,
  reviewDiffCacheStats,
  reviewFixCommitViolation,
  reviewGitScopeViolation,
  reviewShellInspectionViolation,
  reviewSubagentArtifactViolation,
  type ReviewDiffScope,
} from "../internal/review-git-scope-guard.ts";
import { paginateReviewDiffRawEntry, REVIEW_DIFF_RETURN_MAX_CHARS, setReviewDiffCachePage, setReviewDiffRawEntry } from "../internal/review-diff-cache.ts";

const DYNAMIC_EXECUTABLE_REASON = "Blocked unresolved shell executable";
const OPAQUE_SHELL_REASON = "Blocked opaque shell wrapper or command substitution";

type ReviewDiffTool = { execute: (...args: unknown[]) => Promise<unknown> };
type Page = { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; offset: number; totalChars: number } };

function registerGuard(isActive: () => boolean, scope: () => ReviewDiffScope): ReviewDiffTool {
  let reviewDiff: ReviewDiffTool | undefined;
  const pi = {
    registerTool(tool: ReviewDiffTool & { name: string }) {
      if (tool.name === "review_diff") reviewDiff = tool;
    },
    on() {},
  } as unknown as ExtensionAPI;
  registerReviewGitScopeGuard(pi, isActive, scope);
  if (!reviewDiff) throw new Error("review_diff was not registered");
  return reviewDiff;
}

function createDiffRepository(mainFiles: Record<string, string>, featureFiles: Record<string, string>) {
  const repository = mkdtempSync(join(tmpdir(), "pi-code-review-guard-"));
  const runGit = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
  const writeFiles = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), content);
    }
  };
  runGit("init", "-b", "main");
  runGit("config", "user.email", "test@example.com");
  runGit("config", "user.name", "Test User");
  writeFiles(mainFiles);
  runGit("add", ".");
  runGit("commit", "-m", "main");
  const mainSha = runGit("rev-parse", "HEAD");
  runGit("checkout", "-b", "feature");
  writeFiles(featureFiles);
  runGit("commit", "-am", "feature");
  const headSha = runGit("rev-parse", "HEAD");
  return { repository, runGit, mainSha, headSha };
}

async function withDiffRepository(
  mainFiles: Record<string, string>,
  featureFiles: Record<string, string>,
  run: (repo: ReturnType<typeof createDiffRepository>) => Promise<void>,
) {
  const repo = createDiffRepository(mainFiles, featureFiles);
  try {
    await run(repo);
  } finally {
    rmSync(repo.repository, { recursive: true, force: true });
  }
}

function expectGuardError(run: () => Promise<unknown>): Promise<string> {
  return run().then(
    () => { throw new Error("expected review_diff to reject"); },
    (error: unknown) => String(error),
  );
}

describe("review Git scope guard", () => {
  test.each([
    "subagent-artifacts/file",
    "subagent-artifacts\\file",
    ".pi/agent/sessions/file",
    ".pi\\agent\\sessions\\file",
  ])("matches internal subagent artifact path component %s", (path) => {
    expect(reviewSubagentArtifactViolation(path)).toEqual(expect.stringContaining("internal subagent artifacts"));
  });

  test.each(["docs/subagent-artifacts.md", "docs\\subagent-artifacts.md"])(
    "allows artifact-like name %s",
    (path) => {
      expect(reviewSubagentArtifactViolation(path)).toBeUndefined();
    },
  );

  test.each([
    "G=git; $G diff main...HEAD",
    "G=git; ${G} status",
    "DIR=/usr/bin; $DIR/git log main..HEAD",
    "env G=git $G diff main...HEAD",
  ])("blocks variable-based executable command %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining(DYNAMIC_EXECUTABLE_REASON));
  });

  test.each([
    'sh -c "git status"',
    'X=$(git status)',
    'python -c "git status"',
    'bun -e "git status"',
    'nodejs -e "git status"',
    'git log main..HEAD -- "$(git status)"',
    "sudo git status",
    "time git log main..HEAD",
    "nice git diff main...HEAD",
    "source ./review.sh",
    "env -S 'git status'",
    "env -S'git status'",
  ])("blocks shell wrapper or command substitution %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining(OPAQUE_SHELL_REASON));
  });

  test("shares one tokenization for the combined Bash scope check", () => {
    expect(reviewBashScopeViolation('sh -c "git status"')).toEqual(expect.stringContaining(OPAQUE_SHELL_REASON));
    expect(reviewBashScopeViolation("G=git; $G diff main...HEAD")).toEqual(expect.stringContaining(DYNAMIC_EXECUTABLE_REASON));
    expect(reviewBashScopeViolation("bun test && bun run typecheck")).toEqual(expect.stringContaining("multiple shell commands"));
    expect(reviewBashScopeViolation("bun run typecheck")).toBeUndefined();
    for (const command of [
      'sh -c "git status"',
      "G=git; $G diff main...HEAD",
      "bun test && bun run typecheck",
      "git log main..HEAD | head",
      "bun run typecheck",
    ]) {
      expect(reviewBashScopeViolation(command)).toBe(reviewGitScopeViolation(command) ?? reviewShellInspectionViolation(command));
    }
  });

  test.each([
    "bun test",
    "bun run typecheck",
    "node scripts/check.mjs",
    "python -m pytest",
  ])("allows ordinary runtime validation command %s", (command) => {
    expect(reviewGitScopeViolation(command)).toBeUndefined();
  });

  test.each([
    "bun test && bun run typecheck",
    "git log main..HEAD | head",
    "bun test; bun run typecheck",
    "bun test\nbun run typecheck",
  ])("blocks multiple shell commands in one Bash call: %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("multiple shell commands"));
  });

  test.each([
    "git log --tags main..HEAD -- file.ts",
    "git log --tags=release-* main..HEAD -- file.ts",
    "git log --glob=refs/remotes/* main..HEAD",
    "git log --glob refs/remotes/* main..HEAD",
    "git log main..HEAD --exclude=refs/remotes/*",
    "git log main..HEAD --stdin",
    "git log main..HEAD --not other",
    "git log main..HEAD --exclude-hidden=fetch -- file.ts",
  ])("blocks revision-set expansion in bounded history: %s", (command) => {
    expect(reviewGitScopeViolation(command)).not.toBeUndefined();
  });

  test.each([
    "git log main..HEAD --output review.log",
    "git log main..HEAD --output=review.log",
    "git log --output review.log main..HEAD",
    "git log --output=review.log main..HEAD",
  ])("blocks history output destination %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("history output"));
  });

  test.each([
    "git log main..HEAD --oneline -S'term' -- file.ts",
    "git log --format=%H main..HEAD -- file.ts",
    "git log --grep=term --max-count=5 main..HEAD -- file.ts",
    "git log main..HEAD --boundary -- file.ts",
    "git log main..HEAD --ancestry-path=HEAD -- file.ts",
    "git log main..HEAD -- --stdin",
    "git log --decorate-refs refs/heads/* main..HEAD -- file.ts",
    "exec -a --chdir git log main..HEAD",
  ])("allows bounded history filter %s", (command) => {
    expect(reviewGitScopeViolation(command)).toBeUndefined();
  });

  test.each([
    ["git log main..HEAD -- --all", undefined],
    ["git log main..HEAD -- --git-dir=/tmp", undefined],
    ["git log main..HEAD -- --work-tree=/tmp", undefined],
    ["git log main..HEAD --all", "scope expansion"],
    ["git log main..HEAD --all -- file.ts", "scope expansion"],
    ["git log main..HEAD --git-dir=/tmp", "alternate Git repository"],
    ["git log main..HEAD --git-dir=/tmp -- file.ts", "alternate Git repository"],
  ])("treats option-like pathspec only after --: %s", (command, reason) => {
    if (reason === undefined) expect(reviewGitScopeViolation(command)).toBeUndefined();
    else expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining(reason));
  });

  test.each([
    "git --namespace review log main..HEAD --oneline",
    "git --namespace=review log main..HEAD --oneline",
  ])("blocks CLI Git namespace selector %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("alternate Git repository"));
  });

  test.each([
    "git log main..HEAD -p -- file.ts",
    "git log main..HEAD -s -- file.ts",
    "git log main..HEAD --stat -- file.ts",
    "git log main..HEAD -1 -- file.ts",
    "git log main..HEAD -S term -- file.ts",
    "git shortlog -sne main..HEAD",
    "git log main..HEAD --name-only -- file.ts",
    "git log main..HEAD --name-status -- file.ts",
    "git log main..HEAD --diff-filter=AM -- file.ts",
    "git log main..HEAD --diff-filter AM -- file.ts",
    "git log main..HEAD --decorate --no-patch -- file.ts",
    "git log main..HEAD --no-decorate -- file.ts",
    "git log main..HEAD --decorate=short -- file.ts",
    "git log main..HEAD --no-walk --oneline -- file.ts",
    "git log main..HEAD --no-walk=sorted -- file.ts",
    "git log main..HEAD --no-walk=unsorted -- file.ts",
    "git log main..HEAD --ancestry-path --oneline -- file.ts",
    "git log main..HEAD --ancestry-path --no-walk -- file.ts",
  ])("allows safe bounded history option form %s", (command) => {
    expect(reviewGitScopeViolation(command)).toBeUndefined();
  });

  test.each([
    "git log main..HEAD --grep origin/main -- file.ts",
    "git log main..HEAD -- file.ts",
    "git log main..HEAD -- origin/main",
  ])("does not treat history option value or pathspec as a remote ref: %s", (command) => {
    expect(reviewGitScopeViolation(command)).toBeUndefined();
  });

  test.each([
    "env -u GIT_DIR git status",
    "env --unset GIT_DIR git status",
    "env -uGIT_DIR git status",
    "env --unset=GIT_DIR git status",
    "exec -a reviewer git status",
    "exec -areviewer git status",
    "exec -a=reviewer git status",
    "exec -a reviewer env -u GIT_DIR git status",
  ])("consumes shell-wrapper option operands before classifying Git: %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("working-tree inspection"));
  });

  test.each([
    "env -C /tmp git log main..HEAD",
    "env --chdir /tmp git log main..HEAD",
    "env -C/tmp git log main..HEAD",
    "env --chdir=/tmp git log main..HEAD",
  ])("blocks wrapper chdir into an alternate repository: %s", (command) => {
    expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("alternate Git repository"));
  });

  test.each([
    "git status",
    "git diff -- file.ts",
    "git show HEAD",
    "git reset --hard",
  ])("keeps high-confidence Git scope check active for %s", (command) => {
    expect(reviewGitScopeViolation(command)).not.toBeUndefined();
  });

  test.each([
    "git diff main...HEAD -- file.ts",
    "git rev-parse HEAD",
    "git branch --show-current",
  ])("allows reviewed read command %s", (command) => {
    expect(reviewGitScopeViolation(command)).toBeUndefined();
  });

  test.each([
    "git diff main...HEAD path/to/file.ts",
    "git diff main...HEAD path/to/file.ts other.ts",
    "git diff main...HEAD -- path/to/file.ts",
  ])("allows unambiguous pathspec after a scoped diff range: %s", (command) => {
    const reviewScope: Pick<ReviewDiffScope, "changedFiles"> = { changedFiles: ["path/to/file.ts", "other.ts"] };
    expect(reviewGitScopeViolation(command, reviewScope)).toBeUndefined();
  });

  test("allows only the resolved base ref range, not the legacy main range", () => {
    const reviewScope: Pick<ReviewDiffScope, "changedFiles" | "baseRef"> = { changedFiles: ["file.ts"], baseRef: "develop" };
    expect(reviewGitScopeViolation("git diff develop...HEAD -- file.ts", reviewScope)).toBeUndefined();
    expect(reviewGitScopeViolation("git log develop..HEAD --oneline -- file.ts", reviewScope)).toBeUndefined();
    expect(reviewGitScopeViolation("git diff main...HEAD -- file.ts", reviewScope)).toEqual(
      expect.stringContaining("develop...HEAD"),
    );
    expect(reviewGitScopeViolation("git log main..HEAD --oneline -- file.ts", reviewScope)).toEqual(
      expect.stringContaining("develop..HEAD"),
    );
    expect(reviewGitScopeViolation("git diff HEAD~2...HEAD -- file.ts", reviewScope)).toEqual(
      expect.stringContaining("develop...HEAD"),
    );
  });

  test.each([
    "git diff main...HEAD HEAD",
    "git diff main...HEAD main",
    "git diff main...HEAD main...HEAD",
  ])("blocks a ref where a pathspec is expected: %s", (command) => {
    const reviewScope: Pick<ReviewDiffScope, "changedFiles"> = { changedFiles: ["path/to/file.ts", "other.ts"] };
    expect(reviewGitScopeViolation(command, reviewScope)).toEqual(expect.stringContaining("unscoped Git diff"));
  });

  test("rejects review_diff execution outside an active review", async () => {
    const reviewDiff = registerGuard(() => false, () => ({
      repoRoot: process.cwd(),
      mainSha: "main-sha",
      headSha: "head-sha",
      changedFiles: ["allowed.txt"],
    }));

    const error = await expectGuardError(() =>
      reviewDiff.execute("tool-call", { path: "allowed.txt" }, undefined, undefined, { cwd: process.cwd() }));
    expect(error).toContain("review_diff is available only during an active code review.");
  });

  test("rejects review_diff paths outside the resolved changed-file allowlist", async () => {
    const reviewDiff = registerGuard(() => true, () => ({
      repoRoot: process.cwd(),
      mainSha: "main-sha",
      headSha: "head-sha",
      changedFiles: ["allowed.txt"],
    }));

    const error = await expectGuardError(() =>
      reviewDiff.execute("tool-call", { path: "missing.txt" }, undefined, undefined, { cwd: process.cwd() }));
    expect(error).toContain("Path is not part of the resolved review scope: missing.txt");
  });

  test("runs review_diff from the retained repository root", async () => {
    const changedPath = "nested/changed.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: "feature\n" },
      async ({ repository, runGit, mainSha, headSha }) => {
        const reviewDiff = registerGuard(() => true, () => ({
          repoRoot: repository,
          mainSha,
          headSha,
          changedFiles: [changedPath],
        }));

        writeFileSync(join(repository, changedPath), "post-capture\n");
        runGit("commit", "-am", "post-capture");
        expect(runGit("rev-parse", "HEAD")).not.toBe(headSha);

        const result = await reviewDiff.execute(
          "tool-call",
          { path: changedPath },
          undefined,
          undefined,
          { cwd: join(repository, "nested") },
        ) as Page;
        expect(result.content[0]?.text).toContain("-main");
        expect(result.content[0]?.text).toContain("+feature");
        expect(result.content[0]?.text).not.toContain("post-capture");
      },
    );
  });

  test("accepts equivalent review_diff path spellings", () => {
    expect(normalizeReviewDiffPath("./allowed.txt")).toBe("allowed.txt");
    expect(normalizeReviewDiffPath("nested//file.ts")).toBe("nested/file.ts");
    expect(normalizeReviewDiffPath("a/./b.txt")).toBe("a/b.txt");
    expect(normalizeReviewDiffPath("  allowed.txt  ")).toBe("allowed.txt");
    expect(normalizeReviewDiffPath("../outside.txt")).toBeUndefined();
    expect(normalizeReviewDiffPath("/absolute.txt")).toBeUndefined();
    expect(normalizeReviewDiffPath("")).toBeUndefined();
    expect(normalizeReviewDiffPath(42)).toBeUndefined();
  });

  test("serves review_diff through spelling variants and caches repeats", async () => {
    const changedPath = "changed.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: "feature\n" },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        const reviewDiff = registerGuard(() => true, () => ({
          repoRoot: repository,
          mainSha,
          headSha,
          changedFiles: [changedPath],
        }));

        const first = await reviewDiff.execute(
          "tool-call",
          { path: `./${changedPath}` },
          undefined,
          undefined,
          { cwd: repository },
        ) as Page & { details: { path: string } };
        expect(first.content[0]?.text).toContain("+feature");
        expect(first.details.path).toBe(changedPath);
        expect(first.details.truncated).toBe(false);

        // Second fetch for the same file is served without failing.
        const second = await reviewDiff.execute(
          "tool-call",
          { path: changedPath },
          undefined,
          undefined,
          { cwd: repository },
        ) as Page;
        expect(second.content[0]?.text).toBe(first.content[0]?.text);
        expect(second.details.truncated).toBe(false);

        const error = await expectGuardError(() =>
          reviewDiff.execute("tool-call", { path: "../escape.txt" }, undefined, undefined, { cwd: repository }));
        expect(error).toContain("Path is not part of the resolved review scope");
      },
    );
  });

  test("isolates review_diff cache by baseline", async () => {
    const changedPath = "changed.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: "feature\n" },
      async ({ repository, runGit, mainSha, headSha }) => {
        clearReviewDiffCache();
        let currentScope: ReviewDiffScope = { repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] };
        const reviewDiff = registerGuard(() => true, () => currentScope);

        const first = await reviewDiff.execute(
          "tool-call",
          { path: changedPath },
          undefined,
          undefined,
          { cwd: repository },
        ) as Page;
        expect(first.content[0]?.text).toContain("+feature");

        writeFileSync(join(repository, changedPath), "feature2\n");
        runGit("commit", "-am", "feature2");
        const headSha2 = runGit("rev-parse", "HEAD");
        currentScope = { repoRoot: repository, mainSha, headSha: headSha2, changedFiles: [changedPath] };

        const second = await reviewDiff.execute(
          "tool-call",
          { path: changedPath },
          undefined,
          undefined,
          { cwd: repository },
        ) as Page;
        expect(second.content[0]?.text).toContain("+feature2");
        expect(second.content[0]?.text).not.toBe(first.content[0]?.text);
      },
    );
  });

  test("caps returned review_diff text with a truncation note", async () => {
    // One generation fans out to 7 lenses that each fetch every file, so an
    // uncapped per-file bundle multiplies in every lens prompt.
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        const reviewDiff = registerGuard(() => true, () => ({
          repoRoot: repository,
          mainSha,
          headSha,
          changedFiles: [changedPath],
        }));

        const first = await reviewDiff.execute(
          "tool-call",
          { path: changedPath },
          undefined,
          undefined,
          { cwd: repository },
        ) as Page;
        const text = first.content[0]?.text ?? "";
        expect(text).toContain("…truncated,");
        expect(text).toContain("bytes total");
        expect(Array.from(text).length).toBeLessThanOrEqual(31_000);
        expect(first.details.truncated).toBe(true);

        const second = await reviewDiff.execute(
          "tool-call",
          { path: changedPath },
          undefined,
          undefined,
          { cwd: repository },
        ) as Page;
        expect(second.content[0]?.text).toBe(text);
        expect(second.details.truncated).toBe(true);
      },
    );
  });

  test("does not double-count replaced diff cache entries", () => {
    clearReviewDiffCache();
    setReviewDiffCachePage("page-key", { text: "alpha", truncated: false, totalChars: 5 });
    setReviewDiffCachePage("page-key", { text: "bravo", truncated: false, totalChars: 5 });
    expect(reviewDiffCacheStats()).toEqual({ entries: 1, chars: 5, rawEntries: 0, rawChars: 0 });

    setReviewDiffRawEntry("raw-key", "alpha");
    setReviewDiffRawEntry("raw-key", "bravo");
    const stats = reviewDiffCacheStats();
    expect(stats.rawEntries).toBe(1);
    expect(stats.rawChars).toBe(5);
  });

  test("spills oversize raw diffs to disk and paginates without holding them in memory", () => {
    clearReviewDiffCache();
    const oversize = "a".repeat(REVIEW_DIFF_RETURN_MAX_CHARS) + "b".repeat(12);
    const entry = setReviewDiffRawEntry("oversize-key", oversize, 100);
    expect(entry.kind).toBe("disk");
    if (entry.kind !== "disk") throw new Error("expected disk-backed entry");
    expect(existsSync(entry.filePath)).toBe(true);
    expect(reviewDiffCacheStats().rawChars).toBe(0);

    const head = paginateReviewDiffRawEntry(entry, 0, "(empty)");
    expect(head.truncated).toBe(true);
    expect(head.nextOffset).toBe(REVIEW_DIFF_RETURN_MAX_CHARS);
    expect(head.totalChars).toBe(oversize.length);

    const tail = paginateReviewDiffRawEntry(entry, head.nextOffset!, "(empty)");
    expect(tail.truncated).toBe(false);
    expect(tail.text).toContain("bbbbbbbbbbbb");

    clearReviewDiffCache();
    expect(existsSync(entry.filePath)).toBe(false);
  });

  test("bounds review_diff cache by entries and total bytes", async () => {
    // 200 truncated entries would otherwise hold ~6MB across reviews;
    // LRU refresh plus the 5MB total cap keeps hot paths while evicting.
    const fileCount = 205;
    const changedFiles = Array.from({ length: fileCount }, (_, index) => `file-${index}.txt`);
    const hotFile = "file-5.txt";
    const largeContent = `${"x".repeat(72)}\n`.repeat(1000);
    const contents = (pick: (file: string) => string) => Object.fromEntries(changedFiles.map((file) => [file, pick(file)]));
    await withDiffRepository(
      contents(() => "main\n"),
      contents((file) => (file === hotFile ? largeContent : "feature\n")),
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        const reviewDiff = registerGuard(() => true, () => ({
          repoRoot: repository,
          mainSha,
          headSha,
          changedFiles,
        }));

        for (const file of changedFiles) {
          await reviewDiff.execute("tool-call", { path: file }, undefined, undefined, { cwd: repository });
        }
        const stats = reviewDiffCacheStats();
        expect(stats.entries).toBeLessThanOrEqual(200);
        expect(stats.chars).toBeLessThanOrEqual(5_000_000);
        // Hot file is the oldest surviving entry (0-4 evicted) with a truncated
        // 30KB body; the rest are tiny, so evicting it drops chars visibly.
        expect(stats.chars).toBeGreaterThan(25_000);

        // A repeat hit on the oldest (not MRU) refreshes LRU order without
        // growing retained bytes; FIFO would also pass here, so the next step
        // proves the refresh stuck.
        const before = reviewDiffCacheStats();
        await reviewDiff.execute("tool-call", { path: hotFile }, undefined, undefined, { cwd: repository });
        expect(reviewDiffCacheStats()).toEqual(before);

        // Fetch an evicted tiny file to force one eviction. LRU evicts file-6
        // (tiny-for-tiny, chars unchanged); FIFO without refresh evicts the hot
        // large entry and chars drops by ~30KB.
        await reviewDiff.execute("tool-call", { path: changedFiles[0]! }, undefined, undefined, { cwd: repository });
        const afterEvict = reviewDiffCacheStats();
        expect(afterEvict.entries).toBeLessThanOrEqual(200);
        expect(afterEvict.chars).toBe(before.chars);

        // Hot entry survived the eviction: re-hitting it is a hit with no growth.
        // If FIFO had evicted it above, this re-fetch would be a miss that swaps
        // a tiny for a 30KB body and chars would jump.
        await reviewDiff.execute("tool-call", { path: hotFile }, undefined, undefined, { cwd: repository });
        expect(reviewDiffCacheStats()).toEqual(afterEvict);
      },
    );
  });

  test("evicts oldest-first when total bytes exceed the cap", async () => {
    // 170 truncated 30KB bodies exceed the 5MB total cap; the cache must shed
    // oldest-first and keep chars bounded, not just entries.
    const fileCount = 170;
    const changedFiles = Array.from({ length: fileCount }, (_, index) => `big-${index}.txt`);
    const largeContent = `${"x".repeat(72)}\n`.repeat(800);
    const contents = (content: string) => Object.fromEntries(changedFiles.map((file) => [file, content]));
    await withDiffRepository(
      contents("main\n"),
      contents(largeContent),
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        const reviewDiff = registerGuard(() => true, () => ({
          repoRoot: repository,
          mainSha,
          headSha,
          changedFiles,
        }));

        for (const file of changedFiles) {
          await reviewDiff.execute("tool-call", { path: file }, undefined, undefined, { cwd: repository });
        }
        const stats = reviewDiffCacheStats();
        expect(stats.chars).toBeLessThanOrEqual(5_000_000);
        // Byte cap binds before the entry cap with 30KB bodies: 170 bodies
        // cannot all fit in 5MB, so some oldest entries must have been shed.
        expect(stats.entries).toBeLessThan(fileCount);
      },
    );
  });

  test("paginates truncated review_diff via offset until complete", async () => {
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));

        const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(first.details.truncated).toBe(true);
        expect(first.details.nextOffset).toBe(30_000);
        expect(first.details.offset).toBe(0);
        expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
        let current = first;
        let combined = first.content[0]?.text ?? "";
        const pageTexts: string[] = [first.content[0]?.text ?? ""];
        const pageOffsets: number[] = [first.details.offset];
        let pages = 1;
        while (current.details.truncated) {
          const nextOffset = current.details.nextOffset;
          if (nextOffset === undefined) throw new Error("truncated page is missing nextOffset");
          const next = await reviewDiff.execute("tool-call", { path: changedPath, offset: nextOffset }, undefined, undefined, { cwd: repository }) as Page;
          pages += 1;
          combined += next.content[0]?.text ?? "";
          pageTexts.push(next.content[0]?.text ?? "");
          pageOffsets.push(next.details.offset);
          current = next;
          expect(pages).toBeLessThanOrEqual(5);
        }
        expect(pages).toBe(3);
        expect(current.details.truncated).toBe(false);
        expect(getReviewDiffIncompleteFiles()).not.toContain(changedPath);
        expect(combined.length).toBeGreaterThan(30_000);
        const rawDiff = execFileSync("git", ["diff", "--text", "--no-ext-diff", "--no-textconv", `${mainSha}...${headSha}`, "--", changedPath], { cwd: repository, encoding: "utf8" }) as unknown as string;
        const stripPage = (page: string) =>
          page
            .replace(/^…continued from char \d+ of \d+ — /, "")
            .replace(/\n…truncated, \d+ bytes total — partial coverage: fetch next page with offset \d+$/, "");
        expect(pageTexts.map(stripPage).join("")).toBe(rawDiff);
        expect(current.details.totalChars).toBe(Array.from(rawDiff).length);
        expect(pageOffsets).toEqual([0, 30_000, 60_000]);
      },
    );
  });

  test("keeps review_diff coverage cursor across parallel head re-fetches", async () => {
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const head = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(head.details.truncated).toBe(true);
        expect(head.details.nextOffset).toBe(30_000);
        const second = await reviewDiff.execute("tool-call", { path: changedPath, offset: 30_000 }, undefined, undefined, { cwd: repository }) as Page;
        expect(second.details.truncated).toBe(true);
        expect(second.details.nextOffset).toBe(60_000);
        // Parallel lens re-fetches the head while another lens is mid-chain.
        const headRefetch = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(headRefetch.details.truncated).toBe(true);
        const tail = await reviewDiff.execute("tool-call", { path: changedPath, offset: 60_000 }, undefined, undefined, { cwd: repository }) as Page;
        expect(tail.details.truncated).toBe(false);
        expect(getReviewDiffIncompleteFiles()).not.toContain(changedPath);
      },
    );
  });

  test("keeps completed coverage after a post-complete head re-fetch", async () => {
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const head = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(head.details.truncated).toBe(true);
        const second = await reviewDiff.execute("tool-call", { path: changedPath, offset: 30_000 }, undefined, undefined, { cwd: repository }) as Page;
        expect(second.details.truncated).toBe(true);
        const tail = await reviewDiff.execute("tool-call", { path: changedPath, offset: 60_000 }, undefined, undefined, { cwd: repository }) as Page;
        expect(tail.details.truncated).toBe(false);
        expect(getReviewDiffIncompleteFiles()).not.toContain(changedPath);
        // A late fanout lens re-fetches the head after completion (page-cache hit).
        const lateHead = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(lateHead.details.truncated).toBe(true);
        expect(getReviewDiffIncompleteFiles()).not.toContain(changedPath);
      },
    );
  });

  test("rejects tail-only review_diff fetch before the head is fetched", async () => {
    const changedPath = "med.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"y".repeat(72)}\n`.repeat(600) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const error = await expectGuardError(() =>
          reviewDiff.execute("tool-call", { path: changedPath, offset: 30_000 }, undefined, undefined, { cwd: repository }));
        expect(error).toContain("Invalid review_diff offset: expected 0");
        expect(getReviewDiffIncompleteFiles()).toEqual([]);
      },
    );
  });

  test("leaves overshoot review_diff offsets incomplete", async () => {
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(first.details.truncated).toBe(true);
        const error = await expectGuardError(() =>
          reviewDiff.execute("tool-call", { path: changedPath, offset: first.details.totalChars }, undefined, undefined, { cwd: repository }));
        expect(error).toContain(`Invalid review_diff offset: expected ${first.details.nextOffset ?? 30_000}`);
        expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
      },
    );
  });

  test("rejects a skipped intermediate review_diff page", async () => {
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(first.details.truncated).toBe(true);
        expect(first.details.nextOffset).toBe(30_000);
        // Skipping the middle page (offset 30000) straight to 60000 must fail
        // closed instead of silently dropping the middle 30KB.
        const error = await expectGuardError(() =>
          reviewDiff.execute("tool-call", { path: changedPath, offset: 60_000 }, undefined, undefined, { cwd: repository }));
        expect(error).toContain("Invalid review_diff offset: expected 30000");
        expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
        // The expected middle page still completes the chain afterwards.
        const middle = await reviewDiff.execute("tool-call", { path: changedPath, offset: 30_000 }, undefined, undefined, { cwd: repository }) as Page;
        expect(middle.details.truncated).toBe(true);
        const tail = await reviewDiff.execute("tool-call", { path: changedPath, offset: middle.details.nextOffset }, undefined, undefined, { cwd: repository }) as Page;
        expect(tail.details.truncated).toBe(false);
        expect(getReviewDiffIncompleteFiles()).not.toContain(changedPath);
      },
    );
  });

  test("formats the truncated review_diff settlement diagnostic", () => {
    expect(formatReviewDiffTruncatedDiagnostic([])).toBeUndefined();
    expect(formatReviewDiffTruncatedDiagnostic(["big.txt"])).toContain("Partial review_diff coverage: 1 file(s)");
    expect(formatReviewDiffTruncatedDiagnostic(["big.txt"])).toContain("big.txt");
    expect(formatReviewDiffTruncatedDiagnostic(["big.txt"])).toContain("offset/nextOffset");
    const many = ["a", "b", "c", "d", "e", "f"];
    expect(formatReviewDiffTruncatedDiagnostic(many)).toContain("6 file(s)");
    expect(formatReviewDiffTruncatedDiagnostic(many)).toContain("…");
  });

  test("clears truncated review_diff coverage on reset", async () => {
    const changedPath = "big.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"x".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository });
        expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
        expect(formatReviewDiffTruncatedDiagnostic(getReviewDiffIncompleteFiles())).toContain(changedPath);
        clearReviewDiffCoverage();
        expect(getReviewDiffIncompleteFiles()).toEqual([]);
        expect(formatReviewDiffTruncatedDiagnostic(getReviewDiffIncompleteFiles())).toBeUndefined();
      },
    );
  });

  test("rejects negative review_diff offsets", async () => {
    clearReviewDiffCache();
    const reviewDiff = registerGuard(() => true, () => ({
      repoRoot: process.cwd(),
      mainSha: "main-sha",
      headSha: "head-sha",
      changedFiles: ["allowed.txt"],
    }));
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "30000", null]) {
      const error = await expectGuardError(() =>
        reviewDiff.execute("tool-call", { path: "allowed.txt", offset }, undefined, undefined, { cwd: process.cwd() }));
      expect(error).toContain("Invalid review_diff offset");
    }
  });

  test("keeps single-page review_diff coverage complete", async () => {
    const changedPath = "small.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: "feature small\n" },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        expect(first.details.truncated).toBe(false);
        expect(first.details.offset).toBe(0);
        expect(getReviewDiffIncompleteFiles()).toEqual([]);
      },
    );
  });

  test("isolates truncated review_diff coverage per file", async () => {
    const firstPath = "a.txt";
    const secondPath = "b.txt";
    await withDiffRepository(
      { [firstPath]: "main\n", [secondPath]: "main\n" },
      { [firstPath]: `${"x".repeat(72)}\n`.repeat(1000), [secondPath]: `${"y".repeat(72)}\n`.repeat(1000) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [firstPath, secondPath] }));
        await reviewDiff.execute("tool-call", { path: firstPath }, undefined, undefined, { cwd: repository });
        await reviewDiff.execute("tool-call", { path: secondPath }, undefined, undefined, { cwd: repository });
        expect(getReviewDiffIncompleteFiles().sort()).toEqual([firstPath, secondPath]);
        let current = await reviewDiff.execute("tool-call", { path: firstPath }, undefined, undefined, { cwd: repository }) as Page;
        let pages = 1;
        while (current.details.truncated) {
          const nextOffset = current.details.nextOffset;
          if (nextOffset === undefined) throw new Error("truncated page is missing nextOffset");
          current = await reviewDiff.execute("tool-call", { path: firstPath, offset: nextOffset }, undefined, undefined, { cwd: repository }) as Page;
          pages += 1;
          expect(pages).toBeLessThanOrEqual(5);
        }
        expect(getReviewDiffIncompleteFiles()).toEqual([secondPath]);
        expect(formatReviewDiffTruncatedDiagnostic(getReviewDiffIncompleteFiles())).toContain(secondPath);
      },
    );
  });

  test("raw-cache hit refreshes recency", async () => {
    // Raw cache is LRU: a raw hit via an uncached tail page must protect
    // the hot entry from entry-cap eviction. Page hits return early and do
    // not touch the raw cache, so the refresh has to go through a page miss.
    const fileCount = 205;
    const changedFiles = Array.from({ length: fileCount }, (_, index) => `file-${index}.txt`);
    const hotFile = "file-5.txt";
    const largeContent = `${"x".repeat(72)}\n`.repeat(1000);
    const contents = (pick: (file: string) => string) => Object.fromEntries(changedFiles.map((file) => [file, pick(file)]));
    await withDiffRepository(
      contents(() => "main\n"),
      contents((file) => (file === hotFile ? largeContent : "feature\n")),
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles }));

        let hotHead: Page | undefined;
        for (const file of changedFiles) {
          const page = await reviewDiff.execute("tool-call", { path: file }, undefined, undefined, { cwd: repository }) as Page;
          if (file === hotFile) hotHead = page;
        }
        if (!hotHead?.details.truncated || hotHead.details.nextOffset === undefined) {
          throw new Error("hot file fixture must be truncated with a tail page");
        }
        expect(reviewDiffCacheStats().rawEntries).toBeLessThanOrEqual(200);

        // Tail page misses the page cache but hits the raw cache, refreshing
        // raw recency without changing retained counts.
        const afterFillRaw = reviewDiffCacheStats().rawChars;
        const hotTail = await reviewDiff.execute("tool-call", { path: hotFile, offset: hotHead.details.nextOffset }, undefined, undefined, { cwd: repository }) as Page;
        expect(reviewDiffCacheStats().rawChars).toBe(afterFillRaw);
        expect(reviewDiffCacheStats().rawEntries).toBeLessThanOrEqual(200);
        if (!hotTail.details.truncated || hotTail.details.nextOffset === undefined) {
          throw new Error("hot file fixture must have a second tail page");
        }

        // Fetch an evicted tiny file to force one eviction per cache. LRU keeps
        // the hot large raw (tiny-for-tiny swap, rawChars unchanged); FIFO
        // without refresh evicts the hot large raw and rawChars drops.
        const beforeEvict = reviewDiffCacheStats();
        await reviewDiff.execute("tool-call", { path: changedFiles[0]! }, undefined, undefined, { cwd: repository });
        const afterEvict = reviewDiffCacheStats();
        expect(afterEvict.rawEntries).toBeLessThanOrEqual(200);
        expect(afterEvict.rawChars).toBe(beforeEvict.rawChars);

        // Hot raw survived: its next tail page is a raw hit with no growth.
        // A FIFO eviction above would make this a miss that re-inserts the
        // large raw and jumps rawChars.
        await reviewDiff.execute("tool-call", { path: hotFile, offset: hotTail.details.nextOffset }, undefined, undefined, { cwd: repository });
        expect(reviewDiffCacheStats().rawChars).toBe(afterEvict.rawChars);
      },
    );
  });

  test("review_diff cache accounting counts code points", async () => {
    // Astral-plane characters are two UTF-16 code units but one code point;
    // the 5M cap and stats must use code points so emoji-heavy diffs stay honest.
    const changedPath = "emoji.txt";
    await withDiffRepository(
      { [changedPath]: "main\n" },
      { [changedPath]: `${"feature \u{1F600}\u{1F389}\n"}`.repeat(200) },
      async ({ repository, mainSha, headSha }) => {
        clearReviewDiffCache();
        clearReviewDiffCoverage();
        const reviewDiff = registerGuard(() => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
        const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as Page;
        const pageText = first.content[0]?.text ?? "";
        const expectedChars = Array.from(pageText).length;
        // Fixture guard: astral chars must make code units and points differ,
        // otherwise the test cannot catch a .length regression.
        expect(pageText.length).toBeGreaterThan(expectedChars);
        const rawDiff = execFileSync("git", ["diff", "--text", "--no-ext-diff", "--no-textconv", `${mainSha}...${headSha}`, "--", changedPath], { cwd: repository, encoding: "utf8" }) as unknown as string;
        const expectedRawChars = Array.from(rawDiff).length;
        expect(rawDiff.length).toBeGreaterThan(expectedRawChars);
        const stats = reviewDiffCacheStats();
        expect(stats.chars).toBe(expectedChars);
        expect(stats.rawChars).toBe(expectedRawChars);
        clearReviewDiffCache();
        expect(reviewDiffCacheStats()).toEqual({ entries: 0, chars: 0, rawEntries: 0, rawChars: 0 });
      },
    );
  });

  test("blocks only git commit for unstaged fix runs", () => {
    for (const command of [
      "git commit -m fix",
      "git commit --amend --no-edit",
      "git -c user.name=test commit -m fix",
      "git commit -a -m fix",
    ]) {
      expect(reviewFixCommitViolation(command)).toEqual(expect.stringContaining("unstaged"));
    }

    // Commit-only by design: the fixer still needs diff, log, and status to
    // verify its work, and other mutations stay the prompt's business.
    for (const command of [
      "git diff main...HEAD --stat",
      "git log main..HEAD --oneline",
      "git status",
      "git push",
      "bun run typecheck",
    ]) {
      expect(reviewFixCommitViolation(command)).toBeUndefined();
    }
  });
});
