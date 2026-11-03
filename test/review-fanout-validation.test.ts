import { describe, expect, test } from "bun:test";
import { diagnosticText, reviewWorkflowScopeDiagnostic } from "../internal/review-fanout-validation.ts";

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
});
