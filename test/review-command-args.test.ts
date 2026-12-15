import { describe, expect, test } from "bun:test";
import { formatReviewCommandOptions, getReviewCommandCompletions, parseReviewCommandArgs, REVIEW_COMMAND_OPTIONS } from "../internal/review-command-args.ts";

describe("review command args", () => {
  test("parses the full review and selected-lens forms", () => {
    expect(parseReviewCommandArgs("")).toEqual(
      expect.objectContaining({ kind: "run", mode: "full" }),
    );
    expect(parseReviewCommandArgs("--quick")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["code-reviewer"] }),
    );
    expect(parseReviewCommandArgs("--only silent-failure-hunter")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["silent-failure-hunter"] }),
    );
    expect(parseReviewCommandArgs("--pr 123")).toEqual(
      expect.objectContaining({ kind: "run", prNumber: 123 }),
    );
    expect(parseReviewCommandArgs("--base develop")).toEqual(
      expect.objectContaining({ kind: "run", baseRef: "develop" }),
    );
    expect(parseReviewCommandArgs("--nits --full")).toEqual(
      expect.objectContaining({ kind: "run", nitsReview: true, fullReview: true }),
    );
  });

  test("rejects unknown flags and bad values", () => {
    expect(parseReviewCommandArgs("--bogus").kind).toBe("error");
    expect(parseReviewCommandArgs("--only").kind).toBe("error");
    expect(parseReviewCommandArgs("--only no-such-lens").kind).toBe("error");
    expect(parseReviewCommandArgs("--pr abc").kind).toBe("error");
    expect(parseReviewCommandArgs("--pr 0").kind).toBe("error");
    expect(parseReviewCommandArgs("--only code-reviewer,").kind).toBe("error");
    expect(parseReviewCommandArgs("--only code-reviewer, silent-failure-hunter").kind).toBe("error");
    expect(parseReviewCommandArgs("--only ,code-reviewer").kind).toBe("error");
    expect(parseReviewCommandArgs("--only code-reviewer,,silent-failure-hunter").kind).toBe("error");
    expect(parseReviewCommandArgs("--only code-reviewer,nope").kind).toBe("error");
    expect(parseReviewCommandArgs("--pr 1 --pr 2").kind).toBe("error");
    expect(parseReviewCommandArgs("--pr 99999999999999999999").kind).toBe("error");
    expect(parseReviewCommandArgs("--pr 9007199254740993").kind).toBe("error");
  });

  test("parses --base local refs and rejects missing, duplicate, and remote values", () => {
    for (const ref of ["develop", "v1.2.3", "HEAD~2", "a".repeat(40)]) {
      expect(parseReviewCommandArgs(`--base ${ref}`)).toEqual(
        expect.objectContaining({ kind: "run", baseRef: ref }),
      );
    }
    expect(parseReviewCommandArgs("--base").kind).toBe("error");
    expect(parseReviewCommandArgs("--base --quick").kind).toBe("error");
    expect(parseReviewCommandArgs("--base main --base develop").kind).toBe("error");
    const remote = parseReviewCommandArgs("--base refs/remotes/origin/main");
    expect(remote.kind).toBe("error");
    if (remote.kind === "error") expect(remote.message).toContain("Remote ref");
  });

  test("rejects --base with --fix or --config and accepts it with review intent flags", () => {
    for (const args of ["--fix --base main", "--config --base main"]) {
      expect(parseReviewCommandArgs(args).kind).toBe("error");
    }
    for (const args of ["--loop --base develop", "--pr 123 --base develop", "--only code-reviewer --base develop", "--loop --reviewer --base develop"]) {
      expect(parseReviewCommandArgs(args)).toEqual(
        expect.objectContaining({ kind: "run", baseRef: "develop" }),
      );
    }
    expect(parseReviewCommandArgs("--loop --reviewer").kind).toBe("error");
  });

  test("matches --only agent names case-insensitively", () => {
    expect(parseReviewCommandArgs("--only Code-Reviewer")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["code-reviewer"] }),
    );
    expect(parseReviewCommandArgs("--only SILENT-FAILURE-HUNTER")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["silent-failure-hunter"] }),
    );
    expect(parseReviewCommandArgs("--only Code-Reviewer,SILENT-FAILURE-HUNTER")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["code-reviewer", "silent-failure-hunter"] }),
    );
  });

  test("accepts comma-separated and repeated --only lenses", () => {
    expect(parseReviewCommandArgs("--only pr-test-analyzer,silent-failure-hunter")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["pr-test-analyzer", "silent-failure-hunter"] }),
    );
    expect(parseReviewCommandArgs("--only pr-test-analyzer --only silent-failure-hunter")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["pr-test-analyzer", "silent-failure-hunter"] }),
    );
    expect(parseReviewCommandArgs("--only code-reviewer,code-simplifier --only comment-analyzer,code-reviewer")).toEqual(
      expect.objectContaining({ kind: "run", mode: "single", agents: ["code-reviewer", "code-simplifier", "comment-analyzer"] }),
    );
  });

  test("parses --reviewer alone and in combination", () => {
    expect(parseReviewCommandArgs("--reviewer")).toEqual(
      expect.objectContaining({ kind: "run", reviewerReview: true }),
    );
    for (const args of ["--reviewer --quick", "--reviewer --deep", "--reviewer --full", "--reviewer --nits", "--reviewer --pr 123", "--reviewer --only code-reviewer"]) {
      expect(parseReviewCommandArgs(args)).toEqual(
        expect.objectContaining({ kind: "run", reviewerReview: true }),
      );
    }
  });

  test("rejects --fix with --reviewer and names it in errors", () => {
    expect(parseReviewCommandArgs("--fix --reviewer").kind).toBe("error");
    const fixError = parseReviewCommandArgs("--fix --reviewer");
    if (fixError.kind === "error") expect(fixError.message).toContain("--reviewer");
    const unknownError = parseReviewCommandArgs("--bogus");
    if (unknownError.kind === "error") expect(unknownError.message).toContain("--reviewer");
  });

  test("rejects incompatible flag combinations", () => {
    expect(parseReviewCommandArgs("--fix --quick").kind).toBe("error");
    expect(parseReviewCommandArgs("--fix --pr 1").kind).toBe("error");
    expect(parseReviewCommandArgs("--quick --deep").kind).toBe("error");
    expect(parseReviewCommandArgs("--quick --only code-reviewer").kind).toBe("error");
    expect(parseReviewCommandArgs("--deep --only code-reviewer").kind).toBe("error");
    expect(parseReviewCommandArgs("--full --quick").kind).toBe("error");
    expect(parseReviewCommandArgs("--full --only code-reviewer").kind).toBe("error");
    expect(parseReviewCommandArgs("--fix").kind).toBe("run");
    expect(parseReviewCommandArgs("--config").kind).toBe("run");
    expect(parseReviewCommandArgs("--config --quick").kind).toBe("error");
    expect(parseReviewCommandArgs("--config --only code-reviewer").kind).toBe("error");
    expect(parseReviewCommandArgs("--fix --config").kind).toBe("error");
  });

  test("propagates configReview and rejects every forbidden --config combination", () => {
    expect(parseReviewCommandArgs("--config")).toEqual({
      kind: "run",
      fullReview: false,
      nitsReview: false,
      reviewerReview: false,
      quickReview: false,
      deepReview: false,
      fixReview: false,
      configReview: true,
      loopReview: false,
      fixLanding: undefined,
      fixAll: false,
      noAutoFix: false,
      prNumber: undefined,
      baseRef: undefined,
      commentReview: false,
      mode: "full",
      agents: undefined,
    });
    expect(parseReviewCommandArgs("")).toEqual(expect.objectContaining({ kind: "run", configReview: false }));
    expect(parseReviewCommandArgs("--fix --config")).toMatchObject({ kind: "error" });
    for (const args of ["--config --quick", "--config --deep", "--config --full", "--config --nits", "--config --reviewer", "--config --fix", "--config --all", "--config --only code-reviewer", "--config --pr 123", "--config --comment"]) {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("--config");
    }
  });

  test("parses --loop alone and with compatible intent flags", () => {
    expect(parseReviewCommandArgs("--loop")).toEqual(
      expect.objectContaining({ kind: "run", loopReview: true }),
    );
    for (const args of ["--loop --quick", "--loop --deep", "--loop --full", "--loop --nits", "--loop --pr 123", "--loop --only code-reviewer", "--loop --reviewer --quick", "--loop --reviewer --nits"]) {
      expect(parseReviewCommandArgs(args)).toEqual(
        expect.objectContaining({ kind: "run", loopReview: true }),
      );
    }
    expect(parseReviewCommandArgs("")).toEqual(expect.objectContaining({ kind: "run", loopReview: false }));
  });

  test("rejects --loop with --fix, --config, --no-auto-fix, and bare --reviewer", () => {
    for (const args of ["--loop --fix", "--loop --config", "--loop --no-auto-fix", "--loop --reviewer"]) {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("--loop");
    }
    for (const args of ["--loop --commit", "--loop --leave-unstaged"]) {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("--fix");
    }
    // Removed split-scope flags are unknown now, not fix-scope errors.
    for (const args of ["--findings-only", "--include-optional", "--loop --findings-only", "--loop --include-optional"]) {
      const parsed = parseReviewCommandArgs(args);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.message).toContain("accepts only");
    }
    const fixError = parseReviewCommandArgs("--loop --fix");
    if (fixError.kind === "error") expect(fixError.message).toContain("--fix");
    const configError = parseReviewCommandArgs("--loop --config");
    if (configError.kind === "error") expect(configError.message).toContain("--config");
    const noAutoFixError = parseReviewCommandArgs("--loop --no-auto-fix");
    if (noAutoFixError.kind === "error") expect(noAutoFixError.message).toContain("--no-auto-fix");
    const reviewerError = parseReviewCommandArgs("--loop --reviewer");
    if (reviewerError.kind === "error") expect(reviewerError.message).toContain("--reviewer");
  });

  test("answers --help without running", () => {
    expect(parseReviewCommandArgs("--help").kind).toBe("help");
    expect(parseReviewCommandArgs("--help --quick").kind).toBe("help");
    expect(parseReviewCommandArgs("--help --bogus").kind).toBe("error");
    expect(parseReviewCommandArgs("--help --only bogus").kind).toBe("error");
  });

  test("parses --all only with --fix", () => {
    expect(parseReviewCommandArgs("--fix --all")).toEqual(
      expect.objectContaining({ kind: "run", fixReview: true, fixAll: true }),
    );
    expect(parseReviewCommandArgs("--fix --all --commit")).toEqual(
      expect.objectContaining({ kind: "run", fixReview: true, fixAll: true, fixLanding: "per-fix-commit" }),
    );
    const alone = parseReviewCommandArgs("--all");
    expect(alone.kind).toBe("error");
    if (alone.kind === "error") expect(alone.message).toContain("--fix");
    const withLoop = parseReviewCommandArgs("--loop --all");
    expect(withLoop.kind).toBe("error");
    if (withLoop.kind === "error") expect(withLoop.message).toContain("--fix");
  });

  test("parses --comment only with --pr <n> and rejects --fix", () => {
    expect(parseReviewCommandArgs("--pr 42 --comment")).toEqual(
      expect.objectContaining({ kind: "run", prNumber: 42, commentReview: true }),
    );
    expect(parseReviewCommandArgs("--comment --pr 42 --quick")).toEqual(
      expect.objectContaining({ kind: "run", prNumber: 42, commentReview: true, quickReview: true }),
    );
    expect(parseReviewCommandArgs("--pr 42")).toEqual(
      expect.objectContaining({ kind: "run", prNumber: 42, commentReview: false }),
    );

    const alone = parseReviewCommandArgs("--comment");
    expect(alone.kind).toBe("error");
    if (alone.kind === "error") expect(alone.message).toContain("--pr");

    const withFix = parseReviewCommandArgs("--fix --comment");
    expect(withFix.kind).toBe("error");
    if (withFix.kind === "error") expect(withFix.message).toContain("--fix");

    const withFixAndPr = parseReviewCommandArgs("--fix --pr 42 --comment");
    expect(withFixAndPr.kind).toBe("error");
    if (withFixAndPr.kind === "error") expect(withFixAndPr.message).toContain("--fix");

    const withLoop = parseReviewCommandArgs("--loop --pr 42 --comment");
    expect(withLoop.kind).toBe("error");
    if (withLoop.kind === "error") expect(withLoop.message).toContain("--loop");
  });

  test("keeps the help table in sync with the accepted flags", () => {
    const error = parseReviewCommandArgs("--bogus");
    if (error.kind !== "error") throw new Error("expected an unknown-flag error");
    for (const { flag } of REVIEW_COMMAND_OPTIONS) {
      // The unknown-flag error names every flag the parser accepts.
      expect(error.message).toContain(flag);
      // And every tabled flag parses: --only/--pr need their values,
      // fix-scoped overrides need --fix (except --no-auto-fix).
      const probe = flag === "--only <agent[,agent...]>" ? "--only code-reviewer" : flag === "--pr <n>" ? "--pr 1" : flag === "--base <ref>" ? "--base main" : flag === "--comment" ? "--pr 1 --comment" : flag === "--commit" || flag === "--leave-unstaged" || flag === "--all" ? `--fix ${flag}` : flag;
      expect(parseReviewCommandArgs(probe).kind).not.toBe("error");
    }
  });

  test("formats help options with spacing between every flag and its description", () => {
    const lines = formatReviewCommandOptions();
    expect(lines).toHaveLength(REVIEW_COMMAND_OPTIONS.length);
    for (const [index, { flag, help }] of REVIEW_COMMAND_OPTIONS.entries()) {
      expect(lines[index]).toMatch(new RegExp(`^  ${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}  +`));
      expect(lines[index]).toContain(help);
    }
  });
});

describe("getReviewCommandCompletions", () => {
  test("completes parser-compatible flags for an empty prefix and filters by flag prefix", () => {
    const all = getReviewCommandCompletions("");
    expect(all?.length).toBe(REVIEW_COMMAND_OPTIONS.length - 4);
    expect(all?.find((item) => item.label === "--only <agent[,agent...]>")?.value).toBe("--only ");
    expect(all?.find((item) => item.label === "--base <ref>")?.value).toBe("--base ");
    expect(all?.find((item) => item.label === "--quick")?.value).toBe("--quick ");
    expect(all?.some((item) => item.label === "--all")).toBe(false);
    expect(all?.some((item) => item.label === "--commit")).toBe(false);
    expect(all?.some((item) => item.label === "--leave-unstaged")).toBe(false);
    expect(all?.some((item) => item.label === "--comment")).toBe(false);

    const fixFlags = getReviewCommandCompletions("--fix ");
    expect(fixFlags?.map((item) => item.label)).toEqual(["--all", "--commit", "--leave-unstaged", "--no-auto-fix", "--help"]);

    const filtered = getReviewCommandCompletions("--re");
    expect(filtered).toEqual([
      expect.objectContaining({ value: "--reviewer ", label: "--reviewer" }),
    ]);

    expect(getReviewCommandCompletions("--nope")).toBeNull();
  });

  test("completes lens names after --only and omits already-used flags", () => {
    const lenses = getReviewCommandCompletions("--only ");
    expect(lenses?.length).toBe(8);
    expect(lenses?.map((item) => item.label)).toContain("code-reviewer");
    expect(lenses?.find((item) => item.label === "code-reviewer")?.value).toBe("--only code-reviewer ");

    const filteredLenses = getReviewCommandCompletions("--nits --only code-");
    expect(filteredLenses).toEqual([
      { value: "--nits --only code-reviewer ", label: "code-reviewer" },
      { value: "--nits --only code-simplifier ", label: "code-simplifier" },
    ]);

    const afterComma = getReviewCommandCompletions("--only code-reviewer,");
    expect(afterComma?.map((item) => item.label)).toEqual([
      "agents-compliance-reviewer",
      "code-simplifier",
      "comment-analyzer",
      "pr-test-analyzer",
      "silent-failure-hunter",
      "type-design-analyzer",
      "scale-lean-reviewer",
    ]);
    expect(afterComma?.find((item) => item.label === "silent-failure-hunter")?.value).toBe("--only code-reviewer,silent-failure-hunter ");

    const afterCommaPrefix = getReviewCommandCompletions("--nits --only code-reviewer,sil");
    expect(afterCommaPrefix).toEqual([
      { value: "--nits --only code-reviewer,silent-failure-hunter ", label: "silent-failure-hunter" },
    ]);

    expect(getReviewCommandCompletions("--only code-reviewer, ")).toBeNull();

    expect(getReviewCommandCompletions("--only nope")).toBeNull();
    expect(getReviewCommandCompletions("--pr ")).toBeNull();
    expect(getReviewCommandCompletions("--base ")).toBeNull();
    // Lens values go through the same parser probe as flags.
    expect(getReviewCommandCompletions("--fix --only ")).toBeNull();
    expect(getReviewCommandCompletions("--quick --only ")).toBeNull();
    expect(getReviewCommandCompletions("--only code-reviewer --only ")?.map((item) => item.label)).toContain("code-reviewer");

    const afterNits = getReviewCommandCompletions("--nits ");
    expect(afterNits?.some((item) => item.label === "--nits")).toBe(false);
    expect(afterNits?.some((item) => item.label === "--all")).toBe(false);
    expect(afterNits?.find((item) => item.label === "--full")?.value).toBe("--nits --full ");
  });

  test("completes flags after a completed --only or --pr value", () => {
    const afterOnly = getReviewCommandCompletions("--only code-reviewer ");
    expect(afterOnly?.map((item) => item.label)).toEqual(["--nits", "--reviewer", "--pr <n>", "--base <ref>", "--loop", "--no-auto-fix", "--help"]);
    expect(afterOnly?.every((item) => item.value.startsWith("--only code-reviewer "))).toBe(true);
    expect(afterOnly?.some((item) => item.label === "--quick")).toBe(false);
    expect(afterOnly?.find((item) => item.label === "--nits")?.value).toBe("--only code-reviewer --nits ");

    const filteredAfterOnly = getReviewCommandCompletions("--only code-reviewer --n");
    expect(filteredAfterOnly?.map((item) => item.label)).toEqual(["--nits", "--no-auto-fix"]);
    expect(filteredAfterOnly?.every((item) => item.value.startsWith("--only code-reviewer "))).toBe(true);

    const afterPr = getReviewCommandCompletions("--pr 1 ");
    expect(afterPr?.some((item) => item.label === "--quick")).toBe(true);
    expect(afterPr?.some((item) => item.label === "--comment")).toBe(true);
    expect(afterPr?.find((item) => item.label === "--only <agent[,agent...]>")?.value).toBe("--pr 1 --only ");
    expect(afterPr?.every((item) => item.value.startsWith("--pr 1 "))).toBe(true);
  });

  test("does not let --help in the prefix defeat the parser probe", () => {
    // Parser returns `help` before exclusion checks, so `--help` must not
    // unlock incompatible flags or lenses.
    expect(getReviewCommandCompletions("--help --fix --commit ")).toBeNull();
    expect(getReviewCommandCompletions("--help --fix --only ")).toBeNull();
    expect(getReviewCommandCompletions("--help ")).toBeNull();
    // Same combinations without --help stay parser-valid and offered.
    expect(getReviewCommandCompletions("--fix ")?.map((item) => item.label)).toContain("--leave-unstaged");
    expect(getReviewCommandCompletions("--help --fix ")).toBeNull();
    // --help itself is still offered when the probe result is `help`.
    expect(getReviewCommandCompletions("--fix ")?.map((item) => item.label)).toContain("--help");
  });
});
