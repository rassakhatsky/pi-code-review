import { describe, expect, test } from "bun:test";
import { selectApplicableReviewLenses, type ReviewLensSelection } from "../internal/review-lens-applicability.ts";
import { REVIEW_AGENT_NAMES } from "../internal/review-todos.ts";

const ALL_LENSES = [...REVIEW_AGENT_NAMES];

interface DiffFile {
  path: string;
  added?: readonly string[];
  removed?: readonly string[];
}

function diffFor(files: readonly DiffFile[]): string {
  return files.flatMap(({ path, added = [], removed = [] }) => [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,1 +1,${Math.max(1, added.length)} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ]).join("\n");
}

function skippedAgents(selection: ReviewLensSelection): string[] {
  return selection.skipped.map(({ agent }) => agent);
}

describe("review lens applicability", () => {
  test("keeps always-on lenses and comment docs on a docs-only diff", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["README.md", "docs/guide.mdx"],
      committedDiff: diffFor([
        { path: "README.md", added: ["Updated usage."] },
        { path: "docs/guide.mdx", added: ["More detail."] },
      ]),
    });

    expect(selection.applicable).toEqual(["agents-compliance-reviewer", "code-reviewer", "comment-analyzer"]);
    expect(skippedAgents(selection)).toEqual([
      "code-simplifier",
      "pr-test-analyzer",
      "silent-failure-hunter",
      "type-design-analyzer",
      "scale-lean-reviewer",
    ]);
    expect(selection.skipped.every(({ reason }) => reason === "docs-only diff")).toBe(true);
  });

  test("skips code-focused lenses on a config-only diff", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["package.json", ".github/workflows/ci.yml"],
      committedDiff: diffFor([
        { path: "package.json", added: ['  "version": "0.2.3",'] },
        { path: ".github/workflows/ci.yml", added: ["  runs-on: ubuntu-latest"] },
      ]),
    });

    expect(selection.applicable).toEqual(["agents-compliance-reviewer", "code-reviewer"]);
    expect(skippedAgents(selection)).toEqual([
      "code-simplifier",
      "comment-analyzer",
      "pr-test-analyzer",
      "silent-failure-hunter",
      "type-design-analyzer",
      "scale-lean-reviewer",
    ]);
    expect(selection.skipped.every(({ reason }) => reason === "config-only diff")).toBe(true);
  });

  test("keeps test coverage and general code lenses on a test-only diff", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["test/review-scope.test.ts"],
      committedDiff: diffFor([
        { path: "test/review-scope.test.ts", added: ["expect(value).toBe(true);"] },
      ]),
    });

    expect(selection.applicable).toEqual([
      "agents-compliance-reviewer",
      "code-reviewer",
      "code-simplifier",
      "pr-test-analyzer",
      "scale-lean-reviewer",
    ]);
    expect(selection.skipped).toEqual([
      { agent: "comment-analyzer", reason: "no comments or docs touched" },
      { agent: "silent-failure-hunter", reason: "no source or error-handling changes" },
      { agent: "type-design-analyzer", reason: "no typed source or type definitions changed" },
    ]);
  });

  test("runs every lens when code adds comments, type definitions, and error handling", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["internal/review-scope.ts"],
      committedDiff: diffFor([
        {
          path: "internal/review-scope.ts",
          added: [
            "export interface ReviewScope { id: string }",
            "// Keep the scope local to main.",
            'throw new Error("boom");',
          ],
        },
      ]),
    });

    expect(selection.applicable).toEqual(ALL_LENSES);
    expect(selection.skipped).toEqual([]);
  });

  test("detects capitalized error-handling constructs in added lines", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["test/review-scope.test.ts"],
      committedDiff: diffFor([
        { path: "test/review-scope.test.ts", added: ['await Promise.reject(new Error("boom"));'] },
      ]),
    });

    expect(selection.applicable).toContain("silent-failure-hunter");
    expect(skippedAgents(selection)).not.toContain("silent-failure-hunter");

    const idiom = selectApplicableReviewLenses({
      changedFiles: ["test/review-scope.test.ts"],
      committedDiff: diffFor([
        { path: "test/review-scope.test.ts", added: ['await expect(run()).rejects.toThrow("boom");'] },
      ]),
    });
    expect(idiom.applicable).toContain("silent-failure-hunter");

    const deletion = selectApplicableReviewLenses({
      changedFiles: ["test/review-scope.test.ts"],
      committedDiff: diffFor([
        {
          path: "test/review-scope.test.ts",
          removed: ['await expect(run()).rejects.toThrow("boom");'],
          added: ["await run();"],
        },
      ]),
    });
    expect(deletion.applicable).toContain("silent-failure-hunter");
  });

  test("skips comment analysis when code adds no comments or docs", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["internal/review-scope.ts"],
      committedDiff: diffFor([
        { path: "internal/review-scope.ts", added: ["const value = 1;"] },
      ]),
    });

    expect(selection.skipped).toEqual([
      { agent: "comment-analyzer", reason: "no comments or docs touched" },
    ]);

    const trailing = selectApplicableReviewLenses({
      changedFiles: ["internal/review-scope.ts"],
      committedDiff: diffFor([
        { path: "internal/review-scope.ts", added: ["const value = 1; // keep the literal"] },
      ]),
    });
    expect(trailing.applicable).toContain("comment-analyzer");
    expect(skippedAgents(trailing)).not.toContain("comment-analyzer");

    const deletion = selectApplicableReviewLenses({
      changedFiles: ["internal/review-scope.ts"],
      committedDiff: diffFor([
        {
          path: "internal/review-scope.ts",
          removed: ["// Keep the scope local to main."],
          added: ["const value = 2;"],
        },
      ]),
    });
    expect(deletion.applicable).toContain("comment-analyzer");
  });

  test("keeps added ++ lines as content when scanning signals", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["test/review-scope.test.ts"],
      committedDiff: diffFor([
        { path: "test/review-scope.test.ts", added: ["++ value;", "// explain the increment"] },
      ]),
    });

    expect(selection.applicable).toContain("comment-analyzer");
  });

  test("stays conservative when the diff is too large to inline", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["internal/review-scope.ts"],
      committedDiff: undefined,
    });

    expect(selection.applicable).toEqual(ALL_LENSES);
    expect(selection.skipped).toEqual([]);
  });

  test("still skips clearly inapplicable lenses on a large docs-only diff", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["README.md"],
      committedDiff: undefined,
    });

    expect(selection.applicable).toEqual(["agents-compliance-reviewer", "code-reviewer", "comment-analyzer"]);
    expect(skippedAgents(selection)).not.toContain("comment-analyzer");
  });

  test("treats unknown file types conservatively", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["notes.txt"],
      committedDiff: diffFor([{ path: "notes.txt", added: ["data"] }]),
    });

    expect(selection.applicable).toEqual(ALL_LENSES);
    expect(selection.skipped).toEqual([]);
  });

  test("runs every lens when --full overrides auto-skipping", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["README.md"],
      committedDiff: diffFor([{ path: "README.md", added: ["Updated usage."] }]),
    }, { full: true });

    expect(selection.applicable).toEqual(ALL_LENSES);
    expect(selection.skipped).toEqual([]);
  });
});
