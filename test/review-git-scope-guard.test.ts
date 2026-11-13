import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const DYNAMIC_EXECUTABLE_REASON = "Blocked unresolved shell executable";
const OPAQUE_SHELL_REASON = "Blocked opaque shell wrapper or command substitution";

describe("review Git scope guard", () => {
  test("matches internal subagent artifact path components", () => {
    for (const path of [
      "subagent-artifacts/file",
      "subagent-artifacts\\file",
      ".pi/agent/sessions/file",
      ".pi\\agent\\sessions\\file",
    ]) {
      expect(reviewSubagentArtifactViolation(path)).toEqual(expect.stringContaining("internal subagent artifacts"));
    }

    for (const path of ["docs/subagent-artifacts.md", "docs\\subagent-artifacts.md"]) {
      expect(reviewSubagentArtifactViolation(path)).toBeUndefined();
    }
  });

  test("blocks variable-based executable commands", () => {
    for (const command of [
      "G=git; $G diff main...HEAD",
      "G=git; ${G} status",
      "DIR=/usr/bin; $DIR/git log main..HEAD",
      "env G=git $G diff main...HEAD",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining(DYNAMIC_EXECUTABLE_REASON));
    }
  });

  test("blocks shell wrappers and command substitutions", () => {
    for (const command of [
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
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining(OPAQUE_SHELL_REASON));
    }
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

  test("allows ordinary runtime validation commands", () => {
    for (const command of [
      "bun test",
      "bun run typecheck",
      "node scripts/check.mjs",
      "python -m pytest",
    ]) {
      expect(reviewGitScopeViolation(command)).toBeUndefined();
    }
  });

  test("blocks multiple shell commands in one Bash call", () => {
    for (const command of [
      "bun test && bun run typecheck",
      "git log main..HEAD | head",
      "bun test; bun run typecheck",
      "bun test\nbun run typecheck",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("multiple shell commands"));
    }
  });

  test("blocks revision-set expansion options in bounded history commands", () => {
    for (const command of [
      "git log --tags main..HEAD -- file.ts",
      "git log --tags=release-* main..HEAD -- file.ts",
      "git log --glob=refs/remotes/* main..HEAD",
      "git log --glob refs/remotes/* main..HEAD",
      "git log main..HEAD --exclude=refs/remotes/*",
      "git log main..HEAD --stdin",
      "git log main..HEAD --not other",
      "git log main..HEAD --exclude-hidden=fetch -- file.ts",
    ]) {
      expect(reviewGitScopeViolation(command)).not.toBeUndefined();
    }
  });

  test("blocks history output destinations", () => {
    for (const command of [
      "git log main..HEAD --output review.log",
      "git log main..HEAD --output=review.log",
      "git log --output review.log main..HEAD",
      "git log --output=review.log main..HEAD",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("history output"));
    }
  });

  test("allows bounded history filters", () => {
    for (const command of [
      "git log main..HEAD --oneline -S'term' -- file.ts",
      "git log --format=%H main..HEAD -- file.ts",
      "git log --grep=term --max-count=5 main..HEAD -- file.ts",
      "git log main..HEAD --boundary -- file.ts",
      "git log main..HEAD --ancestry-path=HEAD -- file.ts",
      "git log main..HEAD -- --stdin",
      "git log --decorate-refs refs/heads/* main..HEAD -- file.ts",
      "exec -a --chdir git log main..HEAD",
    ]) {
      expect(reviewGitScopeViolation(command)).toBeUndefined();
    }
  });

  test("treats option-like pathspecs as pathspecs after -- only", () => {
    for (const command of [
      "git log main..HEAD -- --all",
      "git log main..HEAD -- --git-dir=/tmp",
      "git log main..HEAD -- --work-tree=/tmp",
    ]) {
      expect(reviewGitScopeViolation(command)).toBeUndefined();
    }

    for (const command of [
      "git log main..HEAD --all",
      "git log main..HEAD --all -- file.ts",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("scope expansion"));
    }

    for (const command of [
      "git log main..HEAD --git-dir=/tmp",
      "git log main..HEAD --git-dir=/tmp -- file.ts",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("alternate Git repository"));
    }
  });

  test("blocks CLI Git namespace selectors", () => {
    for (const command of [
      "git --namespace review log main..HEAD --oneline",
      "git --namespace=review log main..HEAD --oneline",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("alternate Git repository"));
    }
  });

  test("allows safe bounded history option forms", () => {
    for (const command of [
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
    ]) {
      expect(reviewGitScopeViolation(command)).toBeUndefined();
    }
  });

  test("does not treat history option values or pathspecs as remote refs", () => {
    for (const command of [
      "git log main..HEAD --grep origin/main -- file.ts",
      "git log main..HEAD -- file.ts",
      "git log main..HEAD -- origin/main",
    ]) {
      expect(reviewGitScopeViolation(command)).toBeUndefined();
    }
  });

  test("consumes shell-wrapper option operands before classifying Git", () => {
    for (const command of [
      "env -u GIT_DIR git status",
      "env --unset GIT_DIR git status",
      "env -uGIT_DIR git status",
      "env --unset=GIT_DIR git status",
      "exec -a reviewer git status",
      "exec -areviewer git status",
      "exec -a=reviewer git status",
      "exec -a reviewer env -u GIT_DIR git status",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("working-tree inspection"));
    }

    for (const command of [
      "env -C /tmp git log main..HEAD",
      "env --chdir /tmp git log main..HEAD",
      "env -C/tmp git log main..HEAD",
      "env --chdir=/tmp git log main..HEAD",
    ]) {
      expect(reviewGitScopeViolation(command)).toEqual(expect.stringContaining("alternate Git repository"));
    }
  });

  test("keeps high-confidence Git scope checks active without allowlisting every read command", () => {
    for (const command of [
      "git status",
      "git diff -- file.ts",
      "git show HEAD",
      "git reset --hard",
    ]) {
      expect(reviewGitScopeViolation(command)).not.toBeUndefined();
    }

    for (const command of [
      "git diff main...HEAD -- file.ts",
      "git rev-parse HEAD",
      "git branch --show-current",
    ]) {
      expect(reviewGitScopeViolation(command)).toBeUndefined();
    }
  });

  test("allows unambiguous pathspecs after a scoped diff range", () => {
    const reviewScope: Pick<ReviewDiffScope, "changedFiles"> = {
      changedFiles: ["path/to/file.ts", "other.ts"],
    };

    for (const command of [
      "git diff main...HEAD path/to/file.ts",
      "git diff main...HEAD path/to/file.ts other.ts",
      "git diff main...HEAD -- path/to/file.ts",
    ]) {
      expect(reviewGitScopeViolation(command, reviewScope)).toBeUndefined();
    }

    for (const command of [
      "git diff main...HEAD HEAD",
      "git diff main...HEAD main",
      "git diff main...HEAD main...HEAD",
    ]) {
      expect(reviewGitScopeViolation(command, reviewScope)).toEqual(expect.stringContaining("unscoped Git diff"));
    }
  });

  test("rejects review_diff execution outside an active review", async () => {
    let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    const pi = {
      registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
        if (tool.name === "review_diff") reviewDiff = tool;
      },
      on() {},
    } as unknown as ExtensionAPI;
    const scope: ReviewDiffScope = {
      repoRoot: process.cwd(),
      mainSha: "main-sha",
      headSha: "head-sha",
      changedFiles: ["allowed.txt"],
    };
    registerReviewGitScopeGuard(pi, () => false, () => scope);
    if (!reviewDiff) throw new Error("review_diff was not registered");

    let error: unknown;
    try {
      await reviewDiff.execute("tool-call", { path: "allowed.txt" }, undefined, undefined, { cwd: process.cwd() });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("review_diff is available only during an active code review.");
  });

  test("rejects review_diff paths outside the resolved changed-file allowlist", async () => {
    let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    const pi = {
      registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
        if (tool.name === "review_diff") reviewDiff = tool;
      },
      on() {},
    } as unknown as ExtensionAPI;
    const scope: ReviewDiffScope = {
      repoRoot: process.cwd(),
      mainSha: "main-sha",
      headSha: "head-sha",
      changedFiles: ["allowed.txt"],
    };
    registerReviewGitScopeGuard(pi, () => true, () => scope);
    if (!reviewDiff) throw new Error("review_diff was not registered");

    let error: unknown;
    try {
      await reviewDiff.execute("tool-call", { path: "missing.txt" }, undefined, undefined, { cwd: process.cwd() });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("Path is not part of the resolved review scope: missing.txt");
  });

  test("runs review_diff from the retained repository root", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-scope-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "nested/changed.txt";

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      mkdirSync(join(repository, "nested"));
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), "feature\n");
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);

      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = {
        repoRoot: repository,
        mainSha,
        headSha,
        changedFiles: [changedPath],
      };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

      writeFileSync(join(repository, changedPath), "post-capture\n");
      runGit(["commit", "-am", "post-capture"]);
      expect(runGit(["rev-parse", "HEAD"])).not.toBe(headSha);

      const result = await reviewDiff.execute(
        "tool-call",
        { path: changedPath },
        undefined,
        undefined,
        { cwd: join(repository, "nested") },
      ) as { content: Array<{ text: string }> };
      expect(result.content[0]?.text).toContain("-main");
      expect(result.content[0]?.text).toContain("+feature");
      expect(result.content[0]?.text).not.toContain("post-capture");
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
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
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-spelling-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "changed.txt";

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), "feature\n");
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);

      clearReviewDiffCache();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = {
        repoRoot: repository,
        mainSha,
        headSha,
        changedFiles: [changedPath],
      };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

      const first = await reviewDiff.execute(
        "tool-call",
        { path: `./${changedPath}` },
        undefined,
        undefined,
        { cwd: repository },
      ) as { content: Array<{ text: string }>; details: { path: string; truncated: boolean } };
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
      ) as { content: Array<{ text: string }>; details: { truncated: boolean } };
      expect(second.content[0]?.text).toBe(first.content[0]?.text);
      expect(second.details.truncated).toBe(false);

      let error: unknown;
      try {
        await reviewDiff.execute("tool-call", { path: "../escape.txt" }, undefined, undefined, { cwd: repository });
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toContain("Path is not part of the resolved review scope");
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("isolates review_diff cache by baseline", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-baseline-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "changed.txt";

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), "feature\n");
      runGit(["commit", "-am", "feature"]);
      const headSha1 = runGit(["rev-parse", "HEAD"]);

      clearReviewDiffCache();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      let currentScope: ReviewDiffScope = {
        repoRoot: repository,
        mainSha,
        headSha: headSha1,
        changedFiles: [changedPath],
      };
      registerReviewGitScopeGuard(pi, () => true, () => currentScope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

      const first = await reviewDiff.execute(
        "tool-call",
        { path: changedPath },
        undefined,
        undefined,
        { cwd: repository },
      ) as { content: Array<{ text: string }> };
      expect(first.content[0]?.text).toContain("+feature");

      writeFileSync(join(repository, changedPath), "feature2\n");
      runGit(["commit", "-am", "feature2"]);
      const headSha2 = runGit(["rev-parse", "HEAD"]);
      currentScope = { repoRoot: repository, mainSha, headSha: headSha2, changedFiles: [changedPath] };

      const second = await reviewDiff.execute(
        "tool-call",
        { path: changedPath },
        undefined,
        undefined,
        { cwd: repository },
      ) as { content: Array<{ text: string }> };
      expect(second.content[0]?.text).toContain("+feature2");
      expect(second.content[0]?.text).not.toBe(first.content[0]?.text);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("caps returned review_diff text with a truncation note", async () => {
    // One generation fans out to 7 lenses that each fetch every file, so an
    // uncapped per-file bundle multiplies in every lens prompt.
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-diffcap-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);

      clearReviewDiffCache();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = {
        repoRoot: repository,
        mainSha,
        headSha,
        changedFiles: [changedPath],
      };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

      const first = await reviewDiff.execute(
        "tool-call",
        { path: changedPath },
        undefined,
        undefined,
        { cwd: repository },
      ) as { content: Array<{ text: string }>; details: { truncated: boolean } };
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
      ) as { content: Array<{ text: string }>; details: { truncated: boolean } };
      expect(second.content[0]?.text).toBe(text);
      expect(second.details.truncated).toBe(true);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("bounds review_diff cache by entries and total bytes", async () => {
    // 200 truncated entries would otherwise hold ~6MB across reviews;
    // LRU refresh plus the 5MB total cap keeps hot paths while evicting.
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-cachebound-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const fileCount = 205;
    const changedFiles = Array.from({ length: fileCount }, (_, index) => `file-${index}.txt`);
    const hotFile = "file-5.txt";
    const largeContent = `${"x".repeat(72)}\n`.repeat(1000);

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      for (const file of changedFiles) writeFileSync(join(repository, file), "main\n");
      runGit(["add", "."]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      for (const file of changedFiles) {
        writeFileSync(join(repository, file), file === hotFile ? largeContent : "feature\n");
      }
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);

      clearReviewDiffCache();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = { repoRoot: repository, mainSha, headSha, changedFiles };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("evicts oldest-first when total bytes exceed the cap", async () => {
    // 170 truncated 30KB bodies exceed the 5MB total cap; the cache must shed
    // oldest-first and keep chars bounded, not just entries.
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-cachebytes-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const fileCount = 170;
    const changedFiles = Array.from({ length: fileCount }, (_, index) => `big-${index}.txt`);
    const largeContent = `${"x".repeat(72)}\n`.repeat(800);

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      for (const file of changedFiles) writeFileSync(join(repository, file), "main\n");
      runGit(["add", "."]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      for (const file of changedFiles) writeFileSync(join(repository, file), largeContent);
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);

      clearReviewDiffCache();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = { repoRoot: repository, mainSha, headSha, changedFiles };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

      for (const file of changedFiles) {
        await reviewDiff.execute("tool-call", { path: file }, undefined, undefined, { cwd: repository });
      }
      const stats = reviewDiffCacheStats();
      expect(stats.chars).toBeLessThanOrEqual(5_000_000);
      // Byte cap binds before the entry cap with 30KB bodies: 170 bodies
      // cannot all fit in 5MB, so some oldest entries must have been shed.
      expect(stats.entries).toBeLessThan(fileCount);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("paginates truncated review_diff via offset until complete", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-diffoffset-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = { repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");
      const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; totalChars: number; offset: number } };
      expect(first.details.truncated).toBe(true);
      expect(first.details.nextOffset).toBe(30_000);
      expect(first.details.offset).toBe(0);
      expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
      let current = first as { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; totalChars: number; offset: number } };
      let combined = first.content[0]?.text ?? "";
      const pageTexts: string[] = [first.content[0]?.text ?? ""];
      const pageOffsets: number[] = [first.details.offset];
      let pages = 1;
      while (current.details.truncated) {
        const nextOffset = current.details.nextOffset;
        if (nextOffset === undefined) throw new Error("truncated page is missing nextOffset");
        const next = await reviewDiff.execute("tool-call", { path: changedPath, offset: nextOffset }, undefined, undefined, { cwd: repository }) as { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; totalChars: number; offset: number } };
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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("keeps review_diff coverage cursor across parallel head re-fetches", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-headrefetch-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      type Page = { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; totalChars: number; offset: number } };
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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("keeps completed coverage after a post-complete head re-fetch", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-headcomplete-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      type Page = { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; totalChars: number; offset: number } };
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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("rejects tail-only review_diff fetch before the head is fetched", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-tailonly-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "med.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"y".repeat(72)}\n`.repeat(600));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      let tailError: unknown;
      try {
        await reviewDiff.execute("tool-call", { path: changedPath, offset: 30_000 }, undefined, undefined, { cwd: repository });
      } catch (caught) {
        tailError = caught;
      }
      expect(String(tailError)).toContain("Invalid review_diff offset: expected 0");
      expect(getReviewDiffIncompleteFiles()).toEqual([]);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("leaves overshoot review_diff offsets incomplete", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-overshoot-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as { details: { truncated: boolean; totalChars: number; nextOffset?: number } };
      expect(first.details.truncated).toBe(true);
      let overshootError: unknown;
      try {
        await reviewDiff.execute("tool-call", { path: changedPath, offset: first.details.totalChars }, undefined, undefined, { cwd: repository });
      } catch (caught) {
        overshootError = caught;
      }
      expect(String(overshootError)).toContain(`Invalid review_diff offset: expected ${first.details.nextOffset ?? 30_000}`);
      expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("rejects a skipped intermediate review_diff page", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-pageskip-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as { details: { truncated: boolean; nextOffset?: number } };
      expect(first.details.truncated).toBe(true);
      expect(first.details.nextOffset).toBe(30_000);
      // Skipping the middle page (offset 30000) straight to 60000 must fail
      // closed instead of silently dropping the middle 30KB.
      let gapError: unknown;
      try {
        await reviewDiff.execute("tool-call", { path: changedPath, offset: 60_000 }, undefined, undefined, { cwd: repository });
      } catch (caught) {
        gapError = caught;
      }
      expect(String(gapError)).toContain("Invalid review_diff offset: expected 30000");
      expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
      // The expected middle page still completes the chain afterwards.
      const middle = await reviewDiff.execute("tool-call", { path: changedPath, offset: 30_000 }, undefined, undefined, { cwd: repository }) as { details: { truncated: boolean; nextOffset?: number } };
      expect(middle.details.truncated).toBe(true);
      const tail = await reviewDiff.execute("tool-call", { path: changedPath, offset: middle.details.nextOffset }, undefined, undefined, { cwd: repository }) as { details: { truncated: boolean } };
      expect(tail.details.truncated).toBe(false);
      expect(getReviewDiffIncompleteFiles()).not.toContain(changedPath);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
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
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-clear-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "big.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"x".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository });
      expect(getReviewDiffIncompleteFiles()).toContain(changedPath);
      expect(formatReviewDiffTruncatedDiagnostic(getReviewDiffIncompleteFiles())).toContain(changedPath);
      clearReviewDiffCoverage();
      expect(getReviewDiffIncompleteFiles()).toEqual([]);
      expect(formatReviewDiffTruncatedDiagnostic(getReviewDiffIncompleteFiles())).toBeUndefined();
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("rejects negative review_diff offsets", async () => {
    clearReviewDiffCache();
    let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    const pi = {
      registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
        if (tool.name === "review_diff") reviewDiff = tool;
      },
      on() {},
    } as unknown as ExtensionAPI;
    const scope: ReviewDiffScope = { repoRoot: process.cwd(), mainSha: "main-sha", headSha: "head-sha", changedFiles: ["allowed.txt"] };
    registerReviewGitScopeGuard(pi, () => true, () => scope);
    if (!reviewDiff) throw new Error("review_diff was not registered");
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "30000", null]) {
      let error: unknown;
      try {
        await reviewDiff.execute("tool-call", { path: "allowed.txt", offset }, undefined, undefined, { cwd: process.cwd() });
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toContain("Invalid review_diff offset");
    }
  });

  test("keeps single-page review_diff coverage complete", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-singlepage-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "small.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), "feature small\n");
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as { content: Array<{ text: string }>; details: { truncated: boolean; offset: number } };
      expect(first.details.truncated).toBe(false);
      expect(first.details.offset).toBe(0);
      expect(getReviewDiffIncompleteFiles()).toEqual([]);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("isolates truncated review_diff coverage per file", async () => {
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-multifile-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const firstPath = "a.txt";
    const secondPath = "b.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, firstPath), "main\n");
      writeFileSync(join(repository, secondPath), "main\n");
      runGit(["add", "."]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, firstPath), `${"x".repeat(72)}\n`.repeat(1000));
      writeFileSync(join(repository, secondPath), `${"y".repeat(72)}\n`.repeat(1000));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [firstPath, secondPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      type Page = { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; offset: number } };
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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("raw-cache hit refreshes recency", async () => {
    // Raw cache is LRU: a raw hit via an uncached tail page must protect
    // the hot entry from entry-cap eviction. Page hits return early and do
    // not touch the raw cache, so the refresh has to go through a page miss.
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-rawlru-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const fileCount = 205;
    const changedFiles = Array.from({ length: fileCount }, (_, index) => `file-${index}.txt`);
    const hotFile = "file-5.txt";
    const largeContent = `${"x".repeat(72)}\n`.repeat(1000);

    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      for (const file of changedFiles) writeFileSync(join(repository, file), "main\n");
      runGit(["add", "."]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      for (const file of changedFiles) {
        writeFileSync(join(repository, file), file === hotFile ? largeContent : "feature\n");
      }
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);

      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      const scope: ReviewDiffScope = { repoRoot: repository, mainSha, headSha, changedFiles };
      registerReviewGitScopeGuard(pi, () => true, () => scope);
      if (!reviewDiff) throw new Error("review_diff was not registered");

      type Page = { content: Array<{ text: string }>; details: { truncated: boolean; nextOffset?: number; offset: number } };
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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  test("review_diff cache accounting counts code points", async () => {
    // Astral-plane characters are two UTF-16 code units but one code point;
    // the 5M cap and stats must use code points so emoji-heavy diffs stay honest.
    const repository = mkdtempSync(join(tmpdir(), "pi-code-review-codepoints-"));
    const runGit = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    const changedPath = "emoji.txt";
    try {
      runGit(["init", "-b", "main"]);
      runGit(["config", "user.email", "test@example.com"]);
      runGit(["config", "user.name", "Test User"]);
      writeFileSync(join(repository, changedPath), "main\n");
      runGit(["add", changedPath]);
      runGit(["commit", "-m", "main"]);
      const mainSha = runGit(["rev-parse", "HEAD"]);
      runGit(["checkout", "-b", "feature"]);
      writeFileSync(join(repository, changedPath), `${"feature \u{1F600}\u{1F389}\n"}`.repeat(200));
      runGit(["commit", "-am", "feature"]);
      const headSha = runGit(["rev-parse", "HEAD"]);
      clearReviewDiffCache();
      clearReviewDiffCoverage();
      let reviewDiff: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
      const pi = {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
          if (tool.name === "review_diff") reviewDiff = tool;
        },
        on() {},
      } as unknown as ExtensionAPI;
      registerReviewGitScopeGuard(pi, () => true, () => ({ repoRoot: repository, mainSha, headSha, changedFiles: [changedPath] }));
      if (!reviewDiff) throw new Error("review_diff was not registered");
      const first = await reviewDiff.execute("tool-call", { path: changedPath }, undefined, undefined, { cwd: repository }) as { content: Array<{ text: string }> };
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
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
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
