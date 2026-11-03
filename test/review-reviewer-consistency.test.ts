import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_AGENT_SPECS } from "../extensions/code-review/index.ts";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };
import { REVIEW_AGENT_NAMES } from "../internal/review-todos.ts";
import { parseReviewCommandArgs } from "../internal/review-command-args.ts";

function workflowLenses(): Record<string, string> {
  const source = readFileSync(join(import.meta.dir, "..", "internal", "code-review-workflow.js"), "utf8");
  // The extension passes reviewerLenses in args as the single source of
  // truth; the script keeps a fallback copy for older callers.
  const block = source.match(/const reviewerLensesFallback = \{([\s\S]*?)\};/)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/"([a-z-]+)": "([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
}

function workflowLensKeys(): string[] {
  return Object.keys(workflowLenses());
}

describe("reviewer lens consistency", () => {
  test("extension specs, todo names, config keys, and workflow lenses match", () => {
    const expected = [...reviewerConfig.reviewerKeys].sort();
    expect<string[]>([...REVIEW_AGENT_NAMES].sort()).toEqual(expected);
    expect<string[]>(REVIEW_AGENT_SPECS.map((spec) => spec.name).sort()).toEqual(expected);
    expect(workflowLensKeys().sort()).toEqual(expected);
    // The extracted arg parser shares the todo lens list; every lens must
    // parse under --only, or it would reject a valid agent.
    for (const lens of expected) {
      expect(parseReviewCommandArgs(`--only ${lens}`).kind).toBe("run");
    }
  });

  test("extension spec descriptions match the workflow lens wording", () => {
    // One wording serves --help, agent descriptions, and reviewer tasks;
    // two copies must change together, so the test keeps them identical.
    const lenses = workflowLenses();
    for (const spec of REVIEW_AGENT_SPECS) {
      expect(lenses[spec.name]).toBe(spec.description);
    }
  });
});
