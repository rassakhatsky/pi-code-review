import { describe, expect, test } from "bun:test";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };
import { boundReviewFailureDetail, diagnosticText, reviewWorkflowScopeDiagnostic } from "../internal/review-fanout-validation.ts";
import {
  completeEveryTodo,
  emitSuccessfulReviewerFanout,
  finishReviewTurn,
  reviewWorkflowInput,
  startLifecycleTurn,
  startReviewTurn,
  subagentResult,
  VALIDATION_WORKFLOW_SCRIPT_PATH,
  workflowDetails,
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
});

const validationFindings = [
  { id: "finding-1", checklistId: "code-reviewer", title: "First", location: "src/a.ts:1", description: "First candidate", evidence: "First evidence" },
  { id: "finding-2", checklistId: "type-design-analyzer", title: "Second", location: "src/a.ts:2", description: "Second candidate", evidence: "Second evidence" },
];

function validationInput(primary: ReturnType<typeof reviewWorkflowInput>) {
  return {
    workflow: VALIDATION_WORKFLOW_SCRIPT_PATH,
    async: false,
    args: {
      branch: primary.args.branch,
      mergeBase: primary.args.mergeBase,
      head: primary.args.head,
      changedFiles: [...primary.args.changedFiles],
      diffDelivery: primary.args.diffDelivery,
      summary: primary.args.summary,
      runtimeAgents: { ...primary.args.runtimeAgents },
      reviewerStates: { failure: [...reviewerConfig.failureStates], success: [...reviewerConfig.successStates] },
      findings: validationFindings,
    },
  };
}

function validationDetails(failedIds: readonly string[] = []) {
  return workflowDetails(validationFindings.map(({ id }) => (failedIds.includes(id)
    ? { key: id, ok: false, state: "failed", error: "provider unavailable" }
    : { key: id, ok: true, state: "completed", output: "VERDICT: confirmed\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: direct evidence" })));
}

function validationToolResult(input: unknown, details: unknown, isError = false) {
  return {
    ...subagentResult(input, details, isError),
    content: [{ type: "text", text: "validation child output" }],
  };
}

function appendedDiagnostic(patch: unknown): string {
  const content = (patch as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  return content?.map((item) => item.text ?? "").join("\n") ?? "";
}

describe("validation workflow tool_result handling", () => {
  test("accepts a complete validation fan-out without touching primary state", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const patch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(validationInput(reviewWorkflowInput(context)), validationDetails()),
      context,
    );
    expect(patch).toBeUndefined();

    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
    // No primary retry was armed by the second top-level fan-out.
    expect(harness.sentMessages).toHaveLength(1);
  });

  test("surfaces a non-fatal diagnostic for partial receipts and never blocks the review", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const patch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(validationInput(reviewWorkflowInput(context)), validationDetails(["finding-2"])),
      context,
    );
    const diagnostic = appendedDiagnostic(patch);
    expect(diagnostic).toContain("finding-2: provider unavailable");
    expect(diagnostic).toContain("validate those findings manually");

    // An ok receipt whose output carries no VERDICT is likewise unverified.
    const proseDetails = workflowDetails(validationFindings.map(({ id }) => (id === "finding-2"
      ? { key: id, ok: true, state: "completed", output: "looks fine to me" }
      : { key: id, ok: true, state: "completed", output: "VERDICT: confirmed\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: direct evidence" })));
    const prosePatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(validationInput(reviewWorkflowInput(context)), proseDetails),
      context,
    );
    const proseDiagnostic = appendedDiagnostic(prosePatch);
    expect(proseDiagnostic).toContain("finding-2");
    expect(proseDiagnostic).toContain("validate those findings manually");

    // A bare or echoed-template verdict without the full structured block is
    // likewise unverified, not a verified verdict.
    for (const output of ["VERDICT: confirmed", "VERDICT: confirmed | rejected"]) {
      const weakDetails = workflowDetails(validationFindings.map(({ id }) => (id === "finding-2"
        ? { key: id, ok: true, state: "completed", output }
        : { key: id, ok: true, state: "completed", output: "VERDICT: confirmed\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: direct evidence" })));
      const weakPatch = await harness.lifecycle.get("tool_result")?.(
        validationToolResult(validationInput(reviewWorkflowInput(context)), weakDetails),
        context,
      );
      const weakDiagnostic = appendedDiagnostic(weakPatch);
      expect(weakDiagnostic).toContain("finding-2");
      expect(weakDiagnostic).toContain("validate those findings manually");
    }

    // Conflicting duplicate verdicts for one finding are unverified even
    // when every receipt is individually ok with a full verdict block.
    const confirmedBlock = "VERDICT: confirmed\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: direct evidence";
    const rejectedBlock = "VERDICT: rejected\nCONFIDENCE: 90\nLABEL: (none)\nEVIDENCE: direct evidence";
    const conflictDetails = workflowDetails([
      { key: "finding-1", ok: true, state: "completed", output: confirmedBlock },
      { key: "finding-2", ok: true, state: "completed", output: confirmedBlock },
      { key: "finding-2", ok: true, state: "completed", output: rejectedBlock },
    ]);
    const conflictPatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(validationInput(reviewWorkflowInput(context)), conflictDetails),
      context,
    );
    const conflictDiagnostic = appendedDiagnostic(conflictPatch);
    expect(conflictDiagnostic).toContain("finding-2");
    expect(conflictDiagnostic).toContain("validate those findings manually");

    // Multi-block or out-of-range confidence in one field must fail closed even
    // when another field on the same receipt carries a clean verdict block.
    const badConfidenceBlock = "VERDICT: confirmed\nCONFIDENCE: 101\nLABEL: issue (blocking)\nEVIDENCE: over 100";
    for (const badOutput of [`${confirmedBlock}\n\n${rejectedBlock}`, badConfidenceBlock]) {
      const malformedCrossFieldDetails = workflowDetails([
        { key: "finding-1", ok: true, state: "completed", output: confirmedBlock },
        { key: "finding-2", ok: true, state: "completed", output: badOutput, text: confirmedBlock },
      ]);
      const malformedPatch = await harness.lifecycle.get("tool_result")?.(
        validationToolResult(validationInput(reviewWorkflowInput(context)), malformedCrossFieldDetails),
        context,
      );
      const malformedDiagnostic = appendedDiagnostic(malformedPatch);
      expect(malformedDiagnostic).toContain("finding-2");
      expect(malformedDiagnostic).toContain("validate those findings manually");
    }

    // Duplicate or >20 finding IDs must fail closed like the JS workflow,
    // even when every ID carries an ok verdict receipt.
    const duplicateInput = validationInput(reviewWorkflowInput(context));
    duplicateInput.args.findings = [validationFindings[0]!, validationFindings[0]!];
    const duplicatePatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(duplicateInput, validationDetails()),
      context,
    );
    expect(appendedDiagnostic(duplicatePatch)).toContain("duplicate candidate finding ID");
    expect(appendedDiagnostic(duplicatePatch)).toContain("validate every candidate finding manually");

    const oversizedInput = validationInput(reviewWorkflowInput(context));
    oversizedInput.args.findings = Array.from({ length: 21 }, (_, index) => ({
      ...validationFindings[0]!,
      id: `finding-${index + 1}`,
    }));
    const oversizedPatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(oversizedInput, workflowDetails(oversizedInput.args.findings.map(({ id }) => ({
        key: id, ok: true, state: "completed", output: confirmedBlock,
      })))),
      context,
    );
    expect(appendedDiagnostic(oversizedPatch)).toContain("exceeded the maximum of 20 candidate findings");
    expect(appendedDiagnostic(oversizedPatch)).toContain("validate every candidate finding manually");

    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    // Validation gaps stay non-fatal: the parent fills them in manually.
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
    expect(harness.sentMessages).toHaveLength(1);
  });

  test("rejects a validation call before the primary fan-out settles without clobbering it", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);

    const patch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(validationInput(reviewWorkflowInput(context)), validationDetails()),
      context,
    );
    expect(appendedDiagnostic(patch)).toContain("before the reviewer fan-out settled");

    // The later primary fan-out still validates normally and needs no retry.
    await emitSuccessfulReviewerFanout(harness, context);
    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
    expect(harness.sentMessages).toHaveLength(1);
  });

  test("rejects detached or unmapped validation fan-outs with a manual fallback note", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);
    const primary = reviewWorkflowInput(context);

    const detached = { ...validationInput(primary), async: true };
    const detachedPatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(detached, validationDetails()),
      context,
    );
    expect(appendedDiagnostic(detachedPatch)).toContain("async: false");

    const mismatched = validationInput(primary);
    mismatched.args.runtimeAgents = { ...mismatched.args.runtimeAgents, "code-reviewer": "foreign-agent" };
    const mismatchedPatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(mismatched, validationDetails()),
      context,
    );
    expect(appendedDiagnostic(mismatchedPatch)).toContain("did not match the active generation");
    expect(appendedDiagnostic(mismatchedPatch)).toContain("Validate finding(s) finding-1, finding-2 manually.");

    const wrongScope = validationInput(primary);
    wrongScope.args.branch = "wrong-branch";
    const wrongScopePatch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(wrongScope, validationDetails()),
      context,
    );
    expect(appendedDiagnostic(wrongScopePatch)).toContain("did not match the frozen review scope");
    expect(appendedDiagnostic(wrongScopePatch)).toContain("Validate the affected findings manually.");

    // Malformed args the JS workflow rejects must fail closed in TS too,
    // even when every ID carries an ok verdict receipt.
    const malformedCases: Array<{ mutate: (input: ReturnType<typeof validationInput>) => void; diagnostic: string }> = [
      { mutate: (input) => { input.args.summary = ""; }, diagnostic: "required diffDelivery/summary" },
      { mutate: (input) => { input.args.diffDelivery = ""; }, diagnostic: "required diffDelivery/summary" },
      { mutate: (input) => { input.args.findings = [{ ...validationFindings[0]!, title: "" }, validationFindings[1]!]; }, diagnostic: "title must be a non-empty string" },
      { mutate: (input) => { input.args.findings = [{ ...validationFindings[0]!, checklistId: 42 as unknown as string }, validationFindings[1]!]; }, diagnostic: "checklistId must be a non-empty string" },
      { mutate: (input) => { input.args.findings = [{ ...validationFindings[0]!, checklistId: "no-such-lens" }, validationFindings[1]!]; }, diagnostic: "has no mapped runtime agent" },
    ];
    for (const { mutate, diagnostic } of malformedCases) {
      const malformed = validationInput(primary);
      mutate(malformed);
      const malformedPatch = await harness.lifecycle.get("tool_result")?.(
        validationToolResult(malformed, validationDetails()),
        context,
      );
      expect(appendedDiagnostic(malformedPatch)).toContain(diagnostic);
      expect(appendedDiagnostic(malformedPatch)).toContain("validate every candidate finding manually");
    }

    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
    expect(harness.sentMessages).toHaveLength(1);
  });

  test("reports a failed validation launch as a non-fatal diagnostic", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const patch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(validationInput(reviewWorkflowInput(context)), { mode: "workflow", results: [] }, true),
      context,
    );
    const diagnostic = appendedDiagnostic(patch);
    expect(diagnostic).toContain("Validation workflow failed");
    expect(diagnostic).toContain("Validate the affected findings manually.");

    await completeEveryTodo(harness, context);
    await finishReviewTurn(harness, context);
    expect(harness.appendedStates.at(-1)).toMatchObject({ active: false, outcome: "complete" });
  });

  test("fails closed on cross-field verdict conflicts in a single receipt", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const input = validationInput(reviewWorkflowInput(context));
    const confirmed = "VERDICT: confirmed\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: a";
    const rejected = "VERDICT: rejected\nCONFIDENCE: 90\nLABEL: issue (blocking)\nEVIDENCE: b";
    const patch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(input, {
        mode: "workflow",
        results: [
          { key: "finding-1", ok: true, state: "completed", output: confirmed, text: rejected },
          { key: "finding-2", ok: true, state: "completed", output: confirmed },
        ],
      }),
      context,
    );
    const diagnostic = appendedDiagnostic(patch);
    expect(diagnostic).toContain("finding-1");
    expect(diagnostic).toContain("validate those findings manually");
  });

  test("preserves every unverified finding ID when mass failure reasons exceed the diagnostic cap", async () => {
    const { harness, context } = startLifecycleTurn();
    await startReviewTurn(harness, "code-review", "", context);
    await emitSuccessfulReviewerFanout(harness, context);

    const input = validationInput(reviewWorkflowInput(context));
    const twentyFindings = Array.from({ length: 20 }, (_, index) => ({
      id: `finding-${index + 1}`,
      checklistId: "code-reviewer",
      title: `Finding ${index + 1}`,
      location: `src/file-${index + 1}.ts:1`,
      description: "desc",
      evidence: "ev",
    }));
    input.args.findings = twentyFindings;

    const longReason = "provider rate limit exceeded while validating candidate finding with extended diagnostic payload";
    const patch = await harness.lifecycle.get("tool_result")?.(
      validationToolResult(input, {
        mode: "workflow",
        results: twentyFindings.map(({ id }) => ({
          key: id,
          ok: false,
          state: "failed",
          error: longReason,
        })),
      }),
      context,
    );
    const diagnostic = appendedDiagnostic(patch);
    for (const { id } of twentyFindings) {
      expect(diagnostic).toContain(id);
    }
    expect(diagnostic).toContain("validate those findings manually");
  });
});
