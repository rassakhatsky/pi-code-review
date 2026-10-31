import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const EVAL_DIR = new URL("./fixtures/evals/", import.meta.url);
const KNOWN_LENSES = [
  "code-reviewer",
  "code-simplifier",
  "comment-analyzer",
  "pr-test-analyzer",
  "silent-failure-hunter",
  "type-design-analyzer",
  "scale-lean-reviewer",
];

type EvalFixture = {
  id: string;
  title: string;
  background: string;
  lens: string;
  inject: { file: string; snippet: string };
  expected: { summary: string; mustMatch: string[] };
};

// Cheap schema check only — actually running the evals costs tokens,
// so the manual runner (scripts/eval-review.sh) stays out of CI.
describe("review-quality eval fixtures", () => {
  const files = readdirSync(EVAL_DIR).filter((f) => f.endsWith(".json")).sort();

  test("has 3-5 recorded cases", () => {
    expect(files.length).toBeGreaterThanOrEqual(3);
    expect(files.length).toBeLessThanOrEqual(5);
  });

  for (const file of files) {
    test(`${file} has a valid eval schema`, () => {
      const fixture = JSON.parse(readFileSync(join(EVAL_DIR.pathname, file), "utf8")) as EvalFixture;
      expect(fixture.id).toBe(file.replace(/\.json$/, ""));
      expect(fixture.title.length).toBeGreaterThan(0);
      expect(fixture.background.length).toBeGreaterThan(0);
      expect(KNOWN_LENSES).toContain(fixture.lens);
      expect(fixture.inject.file.length).toBeGreaterThan(0);
      expect(fixture.inject.snippet.length).toBeGreaterThan(0);
      expect(fixture.expected.summary.length).toBeGreaterThan(0);
      expect(fixture.expected.mustMatch.length).toBeGreaterThan(0);
    });
  }
});
