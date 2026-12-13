import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPrReviewPayload,
  CLEAN_PR_REVIEW_COMMENT,
  defaultGhRunner,
  fetchExistingPrReviewComments,
  formatBlobPermalink,
  parsePrFindingsFromReport,
  postPrReviewComments,
  resolvePrRepoTarget,
  type GhCommandRunner,
} from "../internal/review-pr-comment.ts";

const TARGET = { owner: "acme", repo: "widgets", prNumber: 42 };
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

describe("parsePrFindingsFromReport", () => {
  test("parses single-line, multi-line, and suggestion-block findings", () => {
    const report = [
      "1. **Code overview**",
      "   - Updated config loader.",
      "",
      "2. **Checks performed**",
      "   - code-reviewer: issues found",
      "",
      "3. **Findings**",
      "",
      "1. issue (blocking): Rejecting an empty value breaks valid configuration",
      "   `src/config.ts:L12-L15` · bug · confidence 96",
      "",
      "   The changed branch treats an empty string as missing.",
      "",
      "   ```suggestion",
      "   if (value === undefined) return defaultValue;",
      "   ```",
      "",
      "2. suggestion (non-blocking): Guard against missing header",
      "   `./src/http.ts:L40` · reliability · confidence 85",
      "",
      "   Add a fallback when the header is absent.",
    ].join("\n");

    const { findings, skippedUnlocated } = parsePrFindingsFromReport(report);
    expect(skippedUnlocated).toBe(0);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toEqual({
      header: "issue (blocking): Rejecting an empty value breaks valid configuration",
      path: "src/config.ts",
      startLine: 12,
      endLine: 15,
      body: "The changed branch treats an empty string as missing.\n\n```suggestion\nif (value === undefined) return defaultValue;\n```",
    });
    expect(findings[1]).toEqual({
      header: "suggestion (non-blocking): Guard against missing header",
      path: "src/http.ts",
      startLine: 40,
      endLine: 40,
      body: "Add a fallback when the header is absent.",
    });
  });

  test("counts findings without file/line locations as skippedUnlocated", () => {
    const report = [
      "## 3. Findings",
      "1. issue (blocking): Missing migration notes",
      "   No file location provided.",
    ].join("\n");

    const { findings, skippedUnlocated } = parsePrFindingsFromReport(report);
    expect(findings).toEqual([]);
    expect(skippedUnlocated).toBe(1);
  });

  test("ignores backticked file/line references in body prose when location line is malformed", () => {
    const report = [
      "## 3. Findings",
      "1. issue (blocking): Malformed location line",
      "   src/a.ts (line 10)",
      "",
      "   Compare with `src/b.ts:L5` for the expected behavior.",
    ].join("\n");

    const { findings, skippedUnlocated } = parsePrFindingsFromReport(report);
    expect(findings).toEqual([]);
    expect(skippedUnlocated).toBe(1);
  });
});

describe("formatBlobPermalink", () => {
  test("formats full-SHA single-line and multi-line blob permalinks", () => {
    expect(formatBlobPermalink(TARGET, HEAD_SHA, "src/a b.ts", 10, 10)).toBe(
      `https://github.com/acme/widgets/blob/${HEAD_SHA}/src/a%20b.ts#L10`,
    );
    expect(formatBlobPermalink(TARGET, HEAD_SHA, "src/config.ts", 10, 14)).toBe(
      `https://github.com/acme/widgets/blob/${HEAD_SHA}/src/config.ts#L10-L14`,
    );
  });
});

describe("buildPrReviewPayload", () => {
  test("returns clean summary payload when report has zero findings", () => {
    const report = [
      "1. **Code overview**",
      "   - Clean change.",
      "3. **Findings**",
      CLEAN_PR_REVIEW_COMMENT,
    ].join("\n");

    const built = buildPrReviewPayload({ reportText: report, headSha: HEAD_SHA, target: TARGET });
    expect(built).toEqual({ kind: "clean", body: CLEAN_PR_REVIEW_COMMENT });
  });

  test("builds inline review payload with line ranges, permalinks, and deduplication", () => {
    const report = [
      "3. **Findings**",
      "1. issue (blocking): Null dereference on empty input",
      "   `src/parser.ts:L20-L24` · bug · confidence 95",
      "",
      "   Check for null before reading `.length`.",
      "",
      "2. issue (blocking): Duplicate already on PR",
      "   `src/other.ts:L7` · bug · confidence 90",
      "",
      "   Already commented.",
      "",
      "3. issue (blocking): Null dereference on empty input",
      "   `src/parser.ts:L20-L24` · bug · confidence 95",
      "",
      "   Check for null before reading `.length`.",
    ].join("\n");

    const built = buildPrReviewPayload({
      reportText: report,
      headSha: HEAD_SHA,
      target: TARGET,
      existingComments: [
        {
          path: "src/other.ts",
          line: 7,
          body: "**issue (blocking): Duplicate already on PR**\nAlready commented.",
        },
      ],
    });

    expect(built.kind).toBe("review");
    if (built.kind !== "review") throw new Error("expected review payload");
    // 1 duplicate against existing PR comments + 1 within-batch repeat of finding 1.
    expect(built.skippedDuplicates).toBe(2);
    expect(built.skippedUnlocated).toBe(0);
    expect(built.payload.commit_id).toBe(HEAD_SHA);
    expect(built.payload.event).toBe("COMMENT");
    expect(built.payload.comments).toEqual([
      {
        path: "src/parser.ts",
        start_line: 20,
        start_side: "RIGHT",
        line: 24,
        side: "RIGHT",
        body: [
          "**issue (blocking): Null dereference on empty input**",
          `[src/parser.ts:L20-L24](https://github.com/acme/widgets/blob/${HEAD_SHA}/src/parser.ts#L20-L24)`,
          "",
          "Check for null before reading `.length`.",
        ].join("\n"),
      },
    ]);
  });

  test("returns empty when all findings are duplicates", () => {
    const report = [
      "3. **Findings**",
      "1. issue (blocking): Already posted",
      "   `src/a.ts:L5` · bug · confidence 90",
    ].join("\n");

    const built = buildPrReviewPayload({
      reportText: report,
      headSha: HEAD_SHA,
      target: TARGET,
      existingComments: [{ path: "src/a.ts", original_line: 5, body: "**issue (blocking): Already posted**" }],
    });
    expect(built).toEqual({ kind: "empty", skippedDuplicates: 1, skippedUnlocated: 0 });
  });
});

describe("gh wrapper functions", () => {
  test("resolvePrRepoTarget parses owner and repo name", async () => {
    const runner: GhCommandRunner = async (args) => {
      expect(args).toEqual(["repo", "view", "--json", "owner,name"]);
      return { stdout: JSON.stringify({ owner: { login: "acme" }, name: "widgets" }), stderr: "" };
    };
    const result = await resolvePrRepoTarget("/tmp/repo", 42, runner);
    expect(result).toEqual({ target: TARGET });
  });

  test("resolvePrRepoTarget reports gh auth/exec failures cleanly", async () => {
    const runner: GhCommandRunner = async () => {
      const err = new Error("gh failed") as Error & { stderr?: string };
      err.stderr = "To get started with GitHub CLI, please run: gh auth login";
      throw err;
    };
    const result = await resolvePrRepoTarget("/tmp/repo", 42, runner);
    expect(result.target).toBeUndefined();
    expect(result.error).toContain("gh auth login");
  });

  test("fetchExistingPrReviewComments parses array response", async () => {
    const requested: string[] = [];
    const runner: GhCommandRunner = async (args) => {
      requested.push(args[1]!);
      if (args[1]?.includes("page=2")) {
        return { stdout: JSON.stringify([{ path: "src/b.ts", line: 2, body: "second page" }]), stderr: "" };
      }
      return {
        stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ path: "src/a.ts", line: i + 1, body: "hi" }))),
        stderr: "",
      };
    };
    const result = await fetchExistingPrReviewComments("/tmp/repo", TARGET, runner);
    expect(result.comments).toHaveLength(101);
    expect(requested).toEqual([
      "repos/acme/widgets/pulls/42/comments?per_page=100&page=1",
      "repos/acme/widgets/pulls/42/comments?per_page=100&page=2",
    ]);

    // Existing-comments fetch errors and non-array payloads fail closed with zero POSTs.
    const report = [
      "3. **Findings**",
      "1. issue (blocking): Bug here",
      "   `src/app.ts:L10` · bug · confidence 95",
    ].join("\n");
    for (const badRunner of [
      (async () => {
        throw new Error("HTTP 500 Internal Server Error");
      }) as GhCommandRunner,
      (async () => ({ stdout: JSON.stringify({ message: "unexpected object" }), stderr: "" })) as GhCommandRunner,
      (async () => ({ stdout: JSON.stringify([null]), stderr: "" })) as GhCommandRunner,
      (async () => ({ stdout: JSON.stringify([{ path: 123, line: 1, body: "bad" }]), stderr: "" })) as GhCommandRunner,
    ]) {
      const fetchRes = await fetchExistingPrReviewComments("/tmp/repo", TARGET, badRunner);
      expect(fetchRes.error).toBeDefined();
      expect(fetchRes.comments).toBeUndefined();

      let postCalls = 0;
      const guardedRunner: GhCommandRunner = async (args, options) => {
        if (args.includes("--method")) postCalls++;
        return badRunner(args, options);
      };
      const postRes = await postPrReviewComments({
        repoRoot: "/tmp/repo",
        target: TARGET,
        headSha: HEAD_SHA,
        reportText: report,
        runner: guardedRunner,
      });
      expect(postRes.ok).toBe(false);
      expect(postCalls).toBe(0);
    }
  });

  test("postPrReviewComments posts review payload via gh api", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const runner: GhCommandRunner = async (args, options) => {
      calls.push({ args, stdin: options.stdin });
      if (args[0] === "api" && args[1]?.includes("/comments")) {
        return { stdout: "[]", stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };
    const report = [
      "3. **Findings**",
      "1. issue (blocking): Bug here",
      "   `src/app.ts:L10` · bug · confidence 95",
      "",
      "   Fix this.",
    ].join("\n");

    const result = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: report,
      runner,
    });

    expect(result).toEqual({
      ok: true,
      kind: "review",
      postedCount: 1,
      skippedDuplicates: 0,
      skippedUnlocated: 0,
      message: "Posted 1 inline comment to PR #42.",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual([
      "api",
      "repos/acme/widgets/pulls/42/reviews",
      "--method",
      "POST",
      "--input",
      "-",
    ]);
    const sent = JSON.parse(calls[1]!.stdin!);
    expect(sent.commit_id).toBe(HEAD_SHA);
    expect(sent.event).toBe("COMMENT");
    expect(sent.comments).toHaveLength(1);

    // One out-of-diff target must not sink the whole batch: the batch POST
    // is rejected, then each comment is retried alone and the valid one lands.
    const fallbackCalls: Array<{ paths: string; body: string }> = [];
    const rejectingRunner: GhCommandRunner = async (_args, runOptions) => {
      const payload = JSON.parse(runOptions.stdin!) as { body: string; comments: Array<{ path: string }> };
      fallbackCalls.push({ paths: payload.comments.map((comment) => comment.path).join(","), body: payload.body });
      if (payload.comments.length > 1 || payload.comments[0]?.path === "src/bad.ts") {
        throw new Error("422 line is not part of the diff");
      }
      return { stdout: "{}", stderr: "" };
    };
    const mixedReport = [
      "3. **Findings**",
      "1. issue (blocking): Good finding",
      "   `src/app.ts:L10` · bug · confidence 95",
      "",
      "   Fix this.",
      "",
      "2. issue (blocking): Stale finding",
      "   `src/bad.ts:L99` · bug · confidence 90",
      "",
      "   Line moved.",
    ].join("\n");
    const fallback = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: mixedReport,
      existingComments: [],
      runner: rejectingRunner,
    });
    expect(fallback).toMatchObject({ ok: true, kind: "review", postedCount: 1, partial: true });
    if (fallback.ok && fallback.kind === "review") {
      expect(fallback.message).toContain("1 failed: src/bad.ts:L99 (422 line is not part of the diff)");
    }
    expect(fallbackCalls).toEqual([
      { paths: "src/app.ts,src/bad.ts", body: "Code review found 2 issues." },
      { paths: "src/app.ts", body: "Code review found 1 issue." },
      { paths: "src/bad.ts", body: "Code review found 1 issue." },
    ]);

    // Ambiguous errors (5xx/network) must NOT fall back per-comment.
    let serverErrorCalls = 0;
    const serverErrorRunner: GhCommandRunner = async () => {
      serverErrorCalls++;
      throw new Error("HTTP 502 Bad Gateway");
    };
    const serverErr = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: mixedReport,
      existingComments: [],
      runner: serverErrorRunner,
    });
    expect(serverErr.ok).toBe(false);
    expect(serverErrorCalls).toBe(1);

    // Per-comment timeout inside the fallback loop stops further retries,
    // marks the timed-out comment as "may have posted", and reports remaining
    // comments as not attempted instead of failed.
    const threeFindingsReport = [
      mixedReport,
      "",
      "3. issue (blocking): Third finding",
      "   `src/third.ts:L30` · bug · confidence 90",
      "",
      "   Never reached.",
    ].join("\n");
    let perCommentCalls = 0;
    const perCommentTimeoutRunner: GhCommandRunner = async (_args, runOptions) => {
      perCommentCalls++;
      const payload = JSON.parse(runOptions.stdin!) as { comments: Array<{ path: string }> };
      if (payload.comments.length > 1) throw new Error("422 line is not part of the diff");
      if (payload.comments[0]?.path === "src/app.ts") return { stdout: "{}", stderr: "" };
      const err = new Error("gh timed out") as Error & { killed?: boolean };
      err.killed = true;
      throw err;
    };
    const perCommentTimedOut = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: threeFindingsReport,
      existingComments: [],
      runner: perCommentTimeoutRunner,
    });
    expect(perCommentTimedOut).toMatchObject({ ok: true, kind: "review", postedCount: 1, partial: true });
    if (perCommentTimedOut.ok && perCommentTimedOut.kind === "review") {
      expect(perCommentTimedOut.message).toContain("1 failed: src/bad.ts:L99 (timed out (may have posted)); 1 not attempted");
    }
    expect(perCommentCalls).toBe(4);

    // Bisect posts a valid multi-comment half in one call, and marks every
    // comment in a timed-out or non-422 sub-batch as failed while stopping
    // before the remaining half.
    const fourFindingsReport = [
      threeFindingsReport,
      "",
      "4. issue (blocking): Fourth finding",
      "   `src/fourth.ts:L40` · bug · confidence 90",
      "",
      "   Valid fourth finding.",
    ].join("\n");
    const bisectBatchSizes: number[] = [];
    const bisectSuccessRunner: GhCommandRunner = async (_args, runOptions) => {
      const payload = JSON.parse(runOptions.stdin!) as { comments: Array<{ path: string }> };
      bisectBatchSizes.push(payload.comments.length);
      if (payload.comments.some((c) => c.path === "src/bad.ts")) {
        throw new Error("422 line is not part of the diff");
      }
      return { stdout: "{}", stderr: "" };
    };
    const bisectSuccess = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: fourFindingsReport,
      existingComments: [],
      runner: bisectSuccessRunner,
    });
    expect(bisectSuccess).toMatchObject({ ok: true, kind: "review", postedCount: 3, partial: true });
    // [4] -> 422, left [2] -> 422, [1] ok, [1] 422, right [2] -> ok in one call
    expect(bisectBatchSizes).toEqual([4, 2, 1, 1, 2]);

    let subBatchTimeoutCalls = 0;
    const subBatchTimeoutRunner: GhCommandRunner = async (_args, runOptions) => {
      subBatchTimeoutCalls++;
      const payload = JSON.parse(runOptions.stdin!) as { comments: Array<{ path: string }> };
      if (payload.comments.length === 4) throw new Error("422 line is not part of the diff");
      const err = new Error("gh timed out") as Error & { killed?: boolean };
      err.killed = true;
      throw err;
    };
    const subBatchTimedOut = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: fourFindingsReport,
      existingComments: [],
      runner: subBatchTimeoutRunner,
    });
    expect(subBatchTimedOut.ok).toBe(false);
    if (!subBatchTimedOut.ok) {
      expect(subBatchTimedOut.error).toContain("src/app.ts:L10 (timed out (may have posted))");
      expect(subBatchTimedOut.error).toContain("src/bad.ts:L99 (timed out (may have posted))");
      expect(subBatchTimedOut.error).toContain("2 not attempted");
    }
    expect(subBatchTimeoutCalls).toBe(2);

    let subBatch500Calls = 0;
    const subBatch500Runner: GhCommandRunner = async (_args, runOptions) => {
      subBatch500Calls++;
      const payload = JSON.parse(runOptions.stdin!) as { comments: Array<{ path: string }> };
      if (payload.comments.length === 4) throw new Error("422 line is not part of the diff");
      throw new Error("HTTP 500 Internal Server Error");
    };
    const subBatch500 = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: fourFindingsReport,
      existingComments: [],
      runner: subBatch500Runner,
    });
    expect(subBatch500.ok).toBe(false);
    if (!subBatch500.ok) {
      expect(subBatch500.error).toContain("2 not attempted");
    }
    expect(subBatch500Calls).toBe(2);

    // Subject line backticked path:line must not shadow the authoritative location on line 1.
    const subjectRefReport = [
      "3. **Findings**",
      "1. issue (blocking): Caller in `src/b.ts:L5` passes stale token",
      "   `src/a.ts:L10` · bug · confidence 90",
      "",
      "   Actual body.",
    ].join("\n");
    const subjectRefParsed = parsePrFindingsFromReport(subjectRefReport);
    expect(subjectRefParsed.findings).toEqual([
      {
        header: "issue (blocking): Caller in `src/b.ts:L5` passes stale token",
        path: "src/a.ts",
        startLine: 10,
        endLine: 10,
        body: "Actual body.",
      },
    ]);

    // Pagination fails closed when aggregate deadline is exceeded between pages.
    let paginatedCalls = 0;
    const slowPaginatedRunner: GhCommandRunner = async () => {
      paginatedCalls++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const fullPage = Array.from({ length: 100 }, (_, i) => ({ path: "a.ts", line: i + 1, body: "x" }));
      return { stdout: JSON.stringify(fullPage), stderr: "" };
    };
    const deadlineExceeded = await fetchExistingPrReviewComments("/tmp/repo", TARGET, slowPaginatedRunner, 20);
    expect(deadlineExceeded.error).toContain("pagination exceeded 20ms deadline");
    expect(paginatedCalls).toBe(1);

    // A timed-out batch POST (killed: true) must NOT retry per-comment because
    // the batch may already have landed on GitHub, and discloses that caveat.
    let timeoutPostCalls = 0;
    const timeoutRunner: GhCommandRunner = async () => {
      timeoutPostCalls++;
      const err = new Error("gh timed out after 15000ms") as Error & { killed?: boolean };
      err.killed = true;
      throw err;
    };
    const timedOut = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: mixedReport,
      existingComments: [],
      runner: timeoutRunner,
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.error).toContain("(may have posted)");
    expect(timeoutPostCalls).toBe(1);

    // Findings without a usable location are disclosed, not silently dropped.
    const partialReport = [
      "3. **Findings**",
      "1. issue (blocking): Good finding",
      "   `src/app.ts:L10` · bug · confidence 95",
      "",
      "   Fix this.",
      "",
      "2. issue (blocking): Unlocated finding",
      "   No file location provided.",
    ].join("\n");
    const partial = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: partialReport,
      existingComments: [],
      runner,
    });
    expect(partial).toMatchObject({ ok: true, kind: "review", postedCount: 1, skippedUnlocated: 1 });
    if (partial.ok && partial.kind === "review") {
      expect(partial.message).toContain("Skipped 0 duplicate and 1 without file/line");
    }
  });

  test("defaultGhRunner waits for child close after timeout and rejects early gh exit on stdin", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "fake-gh-"));
    const ghPath = join(binDir, "gh");
    const originalPath = process.env.PATH;
    const writeGh = (script: string) => {
      writeFileSync(ghPath, script);
      chmodSync(ghPath, 0o755);
    };
    process.env.PATH = `${binDir}:${originalPath ?? ""}`;
    try {
      // SIGTERM handler lingers, then exits 0: rejection must wait for close.
      writeGh([
        "#!/usr/bin/env python3",
        "import signal, sys, time",
        "def on_term(_sig, _frm):",
        "    time.sleep(0.3)",
        "    sys.exit(0)",
        "signal.signal(signal.SIGTERM, on_term)",
        "while True: time.sleep(0.05)",
        "",
      ].join("\n"));
      const startedAt = Date.now();
      let timeoutError: Error | undefined;
      try {
        await defaultGhRunner(["api", "x"], { cwd: binDir, stdin: "{}", timeoutMs: 1_500 });
      } catch (error) {
        timeoutError = error as Error;
      }
      expect(timeoutError?.message).toContain("timed out");
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_650);

      // Non-stdin call ignoring SIGTERM must escalate to SIGKILL instead of hanging.
      writeGh([
        "#!/usr/bin/env python3",
        "import signal, time",
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "while True: time.sleep(0.05)",
        "",
      ].join("\n"));
      let nonStdinTimeoutError: Error | undefined;
      try {
        await defaultGhRunner(["api", "x"], { cwd: binDir, timeoutMs: 200 });
      } catch (error) {
        nonStdinTimeoutError = error as Error;
      }
      expect(nonStdinTimeoutError?.message).toContain("timed out");

      // gh exits at once while a large payload is written: EPIPE on stdin
      // rejects instead of throwing uncaught.
      writeGh("#!/bin/sh\nexit 42\n");
      let pipeError: Error | undefined;
      try {
        await defaultGhRunner(["api", "x"], { cwd: binDir, stdin: "x".repeat(2_000_000), timeoutMs: 5_000 });
      } catch (error) {
        pipeError = error as Error;
      }
      expect(pipeError).toBeInstanceOf(Error);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test("postPrReviewComments posts clean comment via gh pr comment", async () => {
    const calls: string[][] = [];
    let alreadyPosted = false;
    const runner: GhCommandRunner = async (args) => {
      calls.push(args);
      if (args[0] === "api") {
        return { stdout: alreadyPosted ? JSON.stringify([{ body: CLEAN_PR_REVIEW_COMMENT }]) : "[]", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const report = ["3. **Findings**", CLEAN_PR_REVIEW_COMMENT].join("\n");
    const result = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: report,
      runner,
    });
    expect(result).toEqual({
      ok: true,
      kind: "clean",
      message: "Posted clean review summary comment to PR #42.",
    });
    expect(calls[1]).toEqual(["pr", "comment", "42", "--body", CLEAN_PR_REVIEW_COMMENT]);

    // A rerun finds the prior clean summary on page 1 without fetching page 2.
    alreadyPosted = true;
    const callCount = calls.length;
    const pagedRunner: GhCommandRunner = async (args) => {
      calls.push(args);
      if (args[0] === "api") {
        return {
          stdout: JSON.stringify(
            Array.from({ length: 100 }, (_, i) => ({
              body: i === 0 ? CLEAN_PR_REVIEW_COMMENT : `comment ${i}`,
            })),
          ),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const duplicate = await postPrReviewComments({
      repoRoot: "/tmp/repo",
      target: TARGET,
      headSha: HEAD_SHA,
      reportText: report,
      runner: pagedRunner,
    });
    expect(duplicate.ok).toBe(true);
    if (duplicate.ok && duplicate.kind === "clean") expect(duplicate.message).toContain("already posted");
    expect(calls.slice(callCount)).toEqual([["api", "repos/acme/widgets/issues/42/comments?per_page=100&page=1"]]);
  });

  test("fails closed on missing or prose-only Findings sections", async () => {
    const noHeader = "Everything looks fine overall.";
    const proseOnly = ["3. **Findings**", "Some prose without numbered or bulleted findings."].join("\n");
    for (const reportText of [noHeader, proseOnly]) {
      const built = buildPrReviewPayload({ reportText, headSha: HEAD_SHA, target: TARGET });
      expect(built.kind).toBe("unparsable");
      let called = false;
      const posted = await postPrReviewComments({
        repoRoot: "/tmp/repo",
        target: TARGET,
        headSha: HEAD_SHA,
        reportText,
        runner: async () => {
          called = true;
          return { stdout: "[]", stderr: "" };
        },
      });
      expect(posted.ok).toBe(false);
      expect(called).toBe(false);
    }
  });

  test("strips grouping subheaders from previous finding body before dedenting", () => {
    const grouped = [
      "3. **Findings**",
      "# Blocking",
      "1. issue (blocking): First issue",
      "   `src/a.ts:L10` · bug · confidence 95",
      "",
      "   Fix this line.",
      "",
      "**Non-blocking**",
      "2. suggestion (non-blocking): Second issue",
      "   `src/b.ts:L20` · style · confidence 85",
      "",
      "   Consider renaming.",
      "",
      "### Non-blocking",
      "3. nitpick (non-blocking): Third issue",
      "   `src/c.ts:L30` · style · confidence 80",
      "",
      "   Trim whitespace.",
    ].join("\n");
    const parsed = parsePrFindingsFromReport(grouped);
    expect(parsed.findings).toHaveLength(3);
    expect(parsed.findings[0]?.body).toBe("Fix this line.");
    expect(parsed.findings[1]?.body).toBe("Consider renaming.");
    expect(parsed.findings[2]?.body).toBe("Trim whitespace.");
  });
});
