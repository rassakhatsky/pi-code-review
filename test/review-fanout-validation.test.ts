import { describe, expect, test } from "bun:test";
import { boundReviewFailureDetail, diagnosticText, expectedReviewReviewerKeys, reviewWorkflowScopeDiagnostic } from "../internal/review-fanout-validation.ts";
import { createReviewTodoState } from "../internal/review-todos.ts";
import {
  completeEveryTodo,
  emitSuccessfulReviewerFanout,
  finishReviewTurn,
  startLifecycleTurn,
  startReviewTurn,
  subagentResult,
} from "./code-review-extension-harness.ts";

describe("review fanout diagnostics", () => {
  test("tags values JSON cannot render instead of leaking source", () => {
    expect(diagnosticText(function namedHelper() {})).toBe("[function namedHelper]");
    expect(diagnosticText(Symbol("lens"))).toBe("Symbol(lens)");
    expect(diagnosticText(10n)).toBe("10");
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(diagnosticText(circular)).toBe("[unserializable value]");
  });

  test("accepts a reordered changed-file list and never throws on odd shapes", () => {
    const scope = {
      repoRoot: "/repo",
      branch: "topic",
      mergeBase: "base",
      mainSha: "base",
      headSha: "head",
      changedFiles: ["b.ts", "a.ts"],
    };
    const shuffled = {
      args: { branch: "topic", mergeBase: "base", head: "head", changedFiles: ["a.ts", "b.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(shuffled, scope)).toBeUndefined();

    const circular: { self?: unknown } = {};
    circular.self = circular;
    const hostile = {
      args: { branch: "topic", mergeBase: "base", head: "head", changedFiles: [10n, circular] },
    };
    expect(() => reviewWorkflowScopeDiagnostic(hostile, scope)).not.toThrow();
    expect(reviewWorkflowScopeDiagnostic(hostile, scope)).toContain("did not match");
  });

  test("tolerates a single duplicated SHA digit from model-copied args", () => {
    const scope = {
      repoRoot: "/repo",
      branch: "feat/multi-turn-path",
      mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c",
      mainSha: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c",
      headSha: "cc6358cbffa214bd971062484897e5e6a6ee015a",
      changedFiles: ["a.ts"],
    };
    const typo = {
      // Duplicated "6": 41 chars sharing a 34-char prefix with the frozen head.
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa214bd971062484897e5e6a66ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(typo, scope)).toBeUndefined();

    // Deleted-digit (39-char) typo binds to the same commit.
    const deletion = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa14bd971062484897e5e6a6ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(deletion, scope)).toBeUndefined();

    // Over-long extension is drift, not a typo, and must fail closed.
    const extension = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa214bd971062484897e5e6a6ee015aabcde", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(extension, scope)).toContain("did not match");

    // Short-hash prefix of the frozen head binds to the same commit.
    const shortHash = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358c", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(shortHash, scope)).toBeUndefined();

    // Short non-prefix hash must fail closed, even with valid hex length.
    const shortNonPrefix = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "deadbee", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(shortNonPrefix, scope)).toContain("did not match");

    // Surrounding whitespace and uppercase hex bind to the same commit.
    const paddedCase = {
      args: { branch: "feat/multi-turn-path", mergeBase: "  0BD17483A9724A2D229FA5AA92352B9B9FDAF48C\n", head: "  CC6358CBFFA214BD971062484897E5E6A6EE015A\n", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(paddedCase, scope)).toBeUndefined();

    const drift = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "ffffffffffffffffffffffffffffffffffffffff", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(drift, scope)).toContain("did not match");

    // Near-miss sharing only 11 prefix chars is still drift, not a typo.
    const nearMiss = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa314bd971062484897e5e6a6ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(nearMiss, scope)).toContain("did not match");

    // Twelve shared prefix chars with a diverged suffix is drift, not a typo.
    const boundary = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa200000000000000000000000000000", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(boundary, scope)).toContain("did not match");

    // Tail corruption (dropped + swapped end digits, 39 chars sharing a
    // 37-char prefix) binds: seen live as 575dbf9...ff7f6c copied as
    // 575dbf9...ff7c6, which triggered a full retry + incomplete report.
    const tailCorruption = {
      args: { branch: "tmpd", mergeBase: "f21905d27cc0c23fc9c1d6cd9d7dbfad4184ce29", head: "575dbf9f92a6133011d07c250cb4bbaf72ff7c6", changedFiles: ["a.ts"] },
    };
    const tailScope = {
      repoRoot: "/repo",
      branch: "tmpd",
      mergeBase: "f21905d27cc0c23fc9c1d6cd9d7dbfad4184ce29",
      mainSha: "f21905d27cc0c23fc9c1d6cd9d7dbfad4184ce29",
      headSha: "575dbf9f92a6133011d07c250cb4bbaf72ff7f6c",
      changedFiles: ["a.ts"],
    };
    expect(reviewWorkflowScopeDiagnostic(tailCorruption, tailScope)).toBeUndefined();

    // mergeBase tolerates the same typo forms; drift still fails.
    const mergeTypo = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48cc", head: "cc6358cbffa214bd971062484897e5e6a6ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(mergeTypo, scope)).toBeUndefined();
    const mergeDeletion = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd1483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa214bd971062484897e5e6a6ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(mergeDeletion, scope)).toBeUndefined();
    const mergeShort = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd1748", head: "cc6358cbffa214bd971062484897e5e6a6ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(mergeShort, scope)).toBeUndefined();
    const mergeDrift = {
      args: { branch: "feat/multi-turn-path", mergeBase: "ffffffffffffffffffffffffffffffffffffffff", head: "cc6358cbffa214bd971062484897e5e6a6ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(mergeDrift, scope)).toContain("did not match");

    // Sub-7-char prefix is too short to bind, even when it matches.
    const tooShort = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(tooShort, scope)).toContain("did not match");

    const nonHex = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(nonHex, scope)).toContain("did not match");

    // Binding SHA typo must not bypass branch / changedFiles checks.
    const typoWrongBranch = {
      args: { branch: "other-branch", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa214bd971062484897e5e6a66ee015a", changedFiles: ["a.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(typoWrongBranch, scope)).toContain("did not match");
    const typoWrongFiles = {
      args: { branch: "feat/multi-turn-path", mergeBase: "0bd17483a9724a2d229fa5aa92352b9b9fdaf48c", head: "cc6358cbffa214bd971062484897e5e6a66ee015a", changedFiles: ["b.ts"] },
    };
    expect(reviewWorkflowScopeDiagnostic(typoWrongFiles, scope)).toContain("did not match");
  });

  test("reports the exact number of omitted chars when bounding a failure detail", () => {
    const bounded = boundReviewFailureDetail("z".repeat(500));
    const head = bounded.slice(0, bounded.indexOf("…"));
    const omitted = Number(/\[\+(\d+) chars\]/.exec(bounded)?.[1]);
    expect(head).toBe("z".repeat(220));
    expect(omitted).toBe(500 - head.length - 200);
  });

  test("expects only the selected multi-lens subset in the reviewer fan-out", () => {
    const state = createReviewTodoState(
      "single",
      ["pr-test-analyzer", "silent-failure-hunter"],
      { mainSha: "main", headSha: "head", changedFiles: ["a.ts"] },
      123,
    );
    expect(expectedReviewReviewerKeys(state)).toEqual(["pr-test-analyzer", "silent-failure-hunter"]);
    expect(expectedReviewReviewerKeys(undefined)).toHaveLength(8);
  });
});

function appendedDiagnostic(patch: unknown): string {
  const content = (patch as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  return content?.map((item) => item.text ?? "").join("\n") ?? "";
}

describe("single-subagent validation tool_result handling", () => {
  test("accepts a foreground validation subagent after primary fan-out without touching primary state", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const patch = await harness.lifecycle.get("tool_result")?.(
      {
        ...subagentResult({ agent: "code-reviewer", task: "Validate candidates", context: "fresh", async: false }, { ok: true }),
        content: [{ type: "text", text: "ID: f1\nVERDICT: confirmed\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: direct" }],
      },
      context,
    );
    expect(patch).toBeUndefined();

    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
    expect(harness.sentMessages).toHaveLength(1);
  });

  test("appends a non-fatal manual fallback diagnostic when the validation subagent fails or is detached", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const errorPatch = await harness.lifecycle.get("tool_result")?.(
      {
        ...subagentResult({ agent: "code-reviewer", task: "Validate candidates", context: "fresh", async: false }, { error: "provider down" }, true),
        content: [{ type: "text", text: "provider down" }],
      },
      context,
    );
    expect(appendedDiagnostic(errorPatch)).toContain("Validation subagent failed");
    expect(appendedDiagnostic(errorPatch)).toContain("Validate the candidate findings manually.");

    const detachedPatch = await harness.lifecycle.get("tool_result")?.(
      {
        ...subagentResult({ agent: "code-reviewer", task: "Validate candidates", context: "fresh", async: true }, { mode: "async", asyncId: "val-1" }),
        content: [{ type: "text", text: "started async" }],
      },
      context,
    );
    expect(appendedDiagnostic(detachedPatch)).toContain("Detached validation subagent runs are unsupported");
    expect(appendedDiagnostic(detachedPatch)).toContain("validate the candidate findings manually.");

    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
  });
});
