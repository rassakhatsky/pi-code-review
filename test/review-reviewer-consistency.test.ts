import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_AGENT_SPECS } from "../extensions/code-review/index.ts";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };
import { REVIEW_AGENT_NAMES } from "../internal/review-todos.ts";

function workflowLensKeys(): string[] {
  const source = readFileSync(join(import.meta.dir, "..", "internal", "code-review-workflow.js"), "utf8");
  const block = source.match(/const reviewerLenses = \{([\s\S]*?)\};/)?.[1] ?? "";
  return [...block.matchAll(/"([a-z-]+)":/g)].map((m) => m[1]!);
}

describe("reviewer lens consistency", () => {
  test("extension specs, todo names, config keys, and workflow lenses match", () => {
    const expected = [...reviewerConfig.reviewerKeys].sort();
    expect([...REVIEW_AGENT_NAMES].sort()).toEqual(expected);
    expect(REVIEW_AGENT_SPECS.map((spec) => spec.name).sort()).toEqual(expected);
    expect(workflowLensKeys().sort()).toEqual(expected);
  });
});
