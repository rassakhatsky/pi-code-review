import { describe, expect, test } from "bun:test";
import { diagnosticText } from "../internal/review-fanout-validation.ts";

describe("review fanout diagnostics", () => {
  test("tags values JSON cannot render instead of leaking source", () => {
    expect(diagnosticText(function namedHelper() {})).toBe("[function namedHelper]");
    expect(diagnosticText(Symbol("lens"))).toBe("Symbol(lens)");
    expect(diagnosticText(10n)).toBe("10");
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(diagnosticText(circular)).toBe("[unserializable value]");
  });
});
