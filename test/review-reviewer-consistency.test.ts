import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_AGENT_SPECS } from "../extensions/code-review/index.ts";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };
import { REVIEW_AGENT_NAMES } from "../internal/review-todos.ts";
import { parseReviewCommandArgs } from "../internal/review-command-args.ts";

function workflowScriptSource(): string {
  return readFileSync(join(import.meta.dir, "..", "internal", "code-review-workflow.js"), "utf8");
}

describe("reviewer lens consistency", () => {
  test("extension specs, todo names, and config keys match", () => {
    const expected = [...reviewerConfig.reviewerKeys].sort();
    expect<string[]>([...REVIEW_AGENT_NAMES].sort()).toEqual(expected);
    expect<string[]>(REVIEW_AGENT_SPECS.map((spec) => spec.name).sort()).toEqual(expected);
    // The extension always passes reviewerLenses in args, so the workflow
    // script holds no fallback copy that could drift from these specs.
    expect(workflowScriptSource()).not.toContain("reviewerLensesFallback");
    // The extracted arg parser shares the todo lens list; every lens must
    // parse under --only, or it would reject a valid agent.
    for (const lens of expected) {
      expect(parseReviewCommandArgs(`--only ${lens}`).kind).toBe("run");
    }
  });

  test("the workflow script requires parent-provided lens wording", () => {
    // One wording serves --help, agent descriptions, and reviewer tasks;
    // the script fails fast on missing lenses instead of keeping a second copy.
    const script = workflowScriptSource();
    expect(script).toContain("reviewerLenses");
    expect(script).toContain("missing non-empty lens");
  });
});
