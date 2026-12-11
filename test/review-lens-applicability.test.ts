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
      changedFiles: ["package.json", "config/settings.yml"],
      committedDiff: diffFor([
        { path: "package.json", added: ['  "version": "0.2.3",'] },
        { path: "config/settings.yml", added: ["  timeout: 30"] },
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

  test("detects comments in hash, dash, semicolon, markup-script, Terraform, and GraphQL files", () => {
    const cases = [
      { path: "src/app.py", added: ["# explain retry behavior"] },
      { path: "src/Main.hs", added: ["-- keep invariant"] },
      { path: "src/Block.hs", added: ["{- block comment -}"] },
      { path: "src/core.clj", added: ["; note on ordering"] },
      { path: "src/worker.erl", added: ["% erlang comment"] },
      { path: "src/types.ml", added: ["(* ocaml comment *)"] },
      { path: "src/view.ejs", added: ["<%# ejs comment %>"] },
      { path: "src/view.hbs", added: ["{{! hbs comment }}"] },
      { path: "src/App.vue", added: ["// script block comment"] },
      { path: "infra/main.tf", added: ["# terraform hash comment"] },
      { path: "schema/api.graphql", added: ["# graphql schema comment"] },
      { path: ".github/workflows/ci.yml", added: ["# workflow comment"] },
    ];
    for (const { path, added } of cases) {
      const selection = selectApplicableReviewLenses({
        changedFiles: [path],
        committedDiff: diffFor([{ path, added }]),
      });
      expect(selection.applicable).toContain("comment-analyzer");
      expect(skippedAgents(selection)).not.toContain("comment-analyzer");
    }
  });

  test("treats Protobuf and GraphQL schema field edits as typed source", () => {
    for (const { path, added } of [
      { path: "proto/user.proto", added: ["  string email = 3;"] },
      { path: "schema/user.graphql", added: ["  email: String"] },
    ]) {
      const selection = selectApplicableReviewLenses({
        changedFiles: [path],
        committedDiff: diffFor([{ path, added }]),
      });
      expect(selection.applicable).toContain("type-design-analyzer");
      expect(skippedAgents(selection)).not.toContain("type-design-analyzer");
    }
  });

  test("detects raise/NoError error idioms and record/typealias definitions in test-only diffs", () => {
    const errorCases = [
      "with pytest.raises(ValueError):",
      "expect { work }.to raise_error(StandardError)",
      "require.NoError(t, err)",
    ];
    for (const line of errorCases) {
      const selection = selectApplicableReviewLenses({
        changedFiles: ["test/api.test.ts"],
        committedDiff: diffFor([{ path: "test/api.test.ts", added: [line] }]),
      });
      expect(selection.applicable).toContain("silent-failure-hunter");
    }

    for (const line of ["record User(String id) {}", "typealias UserId = String"]) {
      const selection = selectApplicableReviewLenses({
        changedFiles: ["test/types.test.ts"],
        committedDiff: diffFor([{ path: "test/types.test.ts", added: [line] }]),
      });
      expect(selection.applicable).toContain("type-design-analyzer");
    }
  });

  test("classifies docs under test/ as docs rather than test code", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: ["test/README.md"],
      committedDiff: diffFor([{ path: "test/README.md", added: ["# Test guide"] }]),
    });

    expect(selection.applicable).toEqual(["agents-compliance-reviewer", "code-reviewer", "comment-analyzer"]);
    expect(skippedAgents(selection)).not.toContain("comment-analyzer");
  });

  test("treats GitHub Actions workflow YAML as code so silent-failure-hunter runs", () => {
    const selection = selectApplicableReviewLenses({
      changedFiles: [".github/workflows/ci.yml"],
      committedDiff: diffFor([{ path: ".github/workflows/ci.yml", added: ["        continue-on-error: true"] }]),
    });

    expect(selection.applicable).toContain("silent-failure-hunter");
    expect(skippedAgents(selection)).not.toContain("silent-failure-hunter");
  });

  test("treats unknown shell dotfiles conservatively instead of config-only", () => {
    for (const dotfile of [".zshrc", ".bashrc", ".envrc"]) {
      const selection = selectApplicableReviewLenses({
        changedFiles: [dotfile],
        committedDiff: diffFor([{ path: dotfile, added: ["export PATH=\"$HOME/bin:$PATH\""] }]),
      });

      expect(selection.skipped).toEqual([]);
      expect(selection.applicable).toHaveLength(8);
    }
  });

  test("ignores header-shaped removed lines inside hunks when scanning signals", () => {
    const diff = [
      "diff --git a/src/query.sql b/src/query.sql",
      "--- a/src/query.sql",
      "+++ b/src/query.sql",
      "@@ -1,3 +1,3 @@",
      "--- a/b invariant",
      "+-- keeps comment signal after header-shaped removal",
    ].join("\n");
    const selection = selectApplicableReviewLenses({
      changedFiles: ["src/query.sql"],
      committedDiff: diff,
    });

    expect(selection.applicable).toContain("comment-analyzer");
  });

  test("detects comments in plain YAML files", () => {
    const mixed = selectApplicableReviewLenses({
      changedFiles: ["internal/review-scope.ts", "config/settings.yml"],
      committedDiff: diffFor([
        { path: "internal/review-scope.ts", added: ["const value = 1;"] },
        { path: "config/settings.yml", added: ["# timeout in seconds", "timeout: 30"] },
      ]),
    });
    expect(mixed.applicable).toContain("comment-analyzer");
    expect(skippedAgents(mixed)).not.toContain("comment-analyzer");

    const yamlOnly = selectApplicableReviewLenses({
      changedFiles: ["config/settings.yaml"],
      committedDiff: diffFor([
        { path: "config/settings.yaml", added: ["# explain fallback", "retries: 2"] },
      ]),
    });
    expect(yamlOnly.applicable).toContain("comment-analyzer");
    expect(skippedAgents(yamlOnly)).not.toContain("comment-analyzer");
  });

  test("detects dropped-promise idioms in test-only diffs", () => {
    for (const line of ["void saveFixture();", "task.then(onOk, () => {});"]) {
      const selection = selectApplicableReviewLenses({
        changedFiles: ["test/review-scope.test.ts"],
        committedDiff: diffFor([{ path: "test/review-scope.test.ts", added: [line] }]),
      });
      expect(selection.applicable).toContain("silent-failure-hunter");
      expect(skippedAgents(selection)).not.toContain("silent-failure-hunter");
    }
  });
});
