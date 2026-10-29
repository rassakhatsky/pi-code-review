import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  currentReviewThinking,
  renderReviewAgentMarkdown,
  resolveReviewAgentSettings,
} from "../internal/review-agent-settings.ts";

describe("review agent settings", () => {
  test("uses environment model and thinking overrides in generated frontmatter", () => {
    const settings = resolveReviewAgentSettings(
      {
        PI_REVIEW_MODEL: " github-copilot/gpt-5.6-luna ",
        PI_REVIEW_THINKING: " xhigh ",
      },
      "high",
    );

    expect(settings).toEqual({
      model: "github-copilot/gpt-5.6-luna",
      thinking: "xhigh",
    });

    const markdown = renderReviewAgentMarkdown(
      "code-reviewer",
      "Review changed code",
      "Return findings only.",
      settings,
      "/repo/internal/review-git-scope-guard.ts",
    );

    expect(markdown).toContain('model: "github-copilot/gpt-5.6-luna"');
    expect(markdown).toContain("tools: read, grep, find, ls, review_diff");
    expect(markdown).toContain('thinking: "xhigh"');
    expect(markdown).toContain('subagentOnlyExtensions: "/repo/internal/review-git-scope-guard.ts"');
  });

  test("falls back from unsupported thinking overrides", () => {
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: " unsupported " }, "high")).toEqual({
      model: "inherit",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: "max" }, "high")).toEqual({
      model: "inherit",
      thinking: "max",
    });
    expect(resolveReviewAgentSettings({ PI_REVIEW_THINKING: "unsupported" }, undefined)).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });

  test("encodes comma-containing extension paths as one file URL entry", () => {
    const scopeGuardPath = resolve("repo,with-comma", "internal", "review-git-scope-guard.ts");
    const markdown = renderReviewAgentMarkdown(
      "code-reviewer",
      "Review changed code",
      "Return findings only.",
      { model: "inherit", thinking: "off" },
      scopeGuardPath,
    );
    const serialized = markdown.match(/^subagentOnlyExtensions: (.+)$/m)?.[1];
    if (!serialized) throw new Error("Generated frontmatter has no extension path.");

    const consumerValue = serialized.slice(1, -1);
    expect(consumerValue.split(",")).toHaveLength(1);
    expect(consumerValue).toContain("%2C");
    expect(fileURLToPath(consumerValue)).toBe(scopeGuardPath);
  });

  test("uses the latest thinking level from the current session branch", () => {
    expect(currentReviewThinking([
      { type: "thinking_level_change", thinkingLevel: "low" },
      { type: "message" },
      { type: "thinking_level_change", thinkingLevel: "high" },
    ])).toBe("high");
  });

  test("prefers the live thinking level when available", () => {
    expect(currentReviewThinking([
      { type: "thinking_level_change", thinkingLevel: "low" },
    ], "high")).toBe("high");
  });

  test("inherits the current session settings when environment overrides are absent", () => {
    expect(resolveReviewAgentSettings({}, "high")).toEqual({
      model: "inherit",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings({}, "max")).toEqual({
      model: "inherit",
      thinking: "max",
    });
  });

  test("falls back safely when settings are blank or current thinking is unavailable", () => {
    expect(resolveReviewAgentSettings({
      PI_REVIEW_MODEL: "  ",
      PI_REVIEW_THINKING: "  ",
    }, undefined)).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });

  test("uses tier-specific model and thinking overrides", () => {
    const env = {
      PI_REVIEW_MODEL: "legacy/model",
      PI_REVIEW_THINKING: "low",
      PI_REVIEW_MODEL_REVIEWER: " strong/model ",
      PI_REVIEW_THINKING_REVIEWER: " xhigh ",
      PI_REVIEW_MODEL_LIGHT: " cheap/model ",
      PI_REVIEW_THINKING_LIGHT: " minimal ",
    };

    expect(resolveReviewAgentSettings(env, "high", "reviewer")).toEqual({
      model: "strong/model",
      thinking: "xhigh",
    });
    expect(resolveReviewAgentSettings(env, "high", "light")).toEqual({
      model: "cheap/model",
      thinking: "minimal",
    });
  });

  test("falls back to legacy overrides when tier-specific values are unset", () => {
    const env = {
      PI_REVIEW_MODEL: " legacy/model ",
      PI_REVIEW_THINKING: " high ",
    };

    expect(resolveReviewAgentSettings(env, "low", "reviewer")).toEqual({
      model: "legacy/model",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings(env, "low", "light")).toEqual({
      model: "legacy/model",
      thinking: "high",
    });
  });

  test("keeps legacy defaults when no tier override is set", () => {
    expect(resolveReviewAgentSettings({}, "high", "reviewer")).toEqual({
      model: "inherit",
      thinking: "high",
    });
    expect(resolveReviewAgentSettings({}, undefined, "light")).toEqual({
      model: "inherit",
      thinking: "off",
    });
  });
});
