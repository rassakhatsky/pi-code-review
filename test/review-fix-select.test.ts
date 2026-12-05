import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createFixSelectionComponent, parseFixFindingEntries, type ReviewFixFindingEntry } from "../internal/review-fix-select.js";
import { runReviewFixMode } from "../internal/review-fix-mode.js";
import { reviewSettingsTrackingForTest } from "../internal/review-agent-settings.js";
import { REVIEW_TODO_ENTRY, type ReviewTodoState } from "../internal/review-todos.js";

const LARGE_FINDING_FILLER = `  Check: ${"verify whole entries survive the cap; ".repeat(40)}`;
const LARGE_REPORT = [
  "## Code overview",
  "Large report.",
  "",
  "## Findings (12)",
  ...Array.from({ length: 12 }, (_, index) => `- **issue (blocking):** Finding ${index}\n  File: \`src/large.ts:${index}\`\n${LARGE_FINDING_FILLER}`),
].join("\n");

const SAMPLE_REPORT = [
  "## Code overview",
  "Adds helper functions for parsing review reports.",
  "",
  "## Findings (3)",
  "- **issue (blocking):** Guard against empty input in parser",
  "  File: `src/parser.ts:12`",
  "  Check: pass empty string.",
  "- **todo (blocking):** Return typed error on invalid JSON",
  "  File: `src/parser.ts:40`",
  "- **nitpick (non-blocking):** Rename `tmp` variable to `buffer`",
  "  File: `src/parser.ts:55`",
].join("\n");

function makeGitRepo(): { repoRoot: string; headSha: string; mainSha: string } {
  const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-fix-select-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(repoRoot, "a.ts"), "export const a = 1;\n");
  git(["add", "a.ts"]);
  git(["commit", "-m", "init"]);
  const mainSha = git(["rev-parse", "HEAD"]);
  git(["checkout", "-b", "topic"]);
  writeFileSync(join(repoRoot, "a.ts"), "export const a = 2;\n");
  git(["add", "a.ts"]);
  git(["commit", "-m", "topic"]);
  const headSha = git(["rev-parse", "HEAD"]);
  return { repoRoot, headSha, mainSha };
}

function makeCompletedState(repoRoot: string, headSha: string, mainSha: string, findingsCount = 3): ReviewTodoState {
  return {
    active: false,
    mode: "full",
    outcome: "complete",
    findingsCount,
    scope: {
      repoRoot,
      branch: "topic",
      headSha,
      mainSha,
      changedFiles: ["a.ts"],
      changedFilesTruncated: 0,
    },
    items: [],
  } as unknown as ReviewTodoState;
}

describe("parseFixFindingEntries", () => {
  test("extracts each finding entry with a clean single-line label", () => {
    const entries = parseFixFindingEntries(SAMPLE_REPORT);
    expect(entries).toHaveLength(3);
    expect(entries[0]?.label).toBe("issue (blocking): Guard against empty input in parser");
    expect(entries[1]?.label).toBe("todo (blocking): Return typed error on invalid JSON");
    expect(entries[2]?.label).toBe("nitpick (non-blocking): Rename `tmp` variable to `buffer`");
  });

  test("returns empty array when report has no parseable findings", () => {
    expect(parseFixFindingEntries("## Findings\nNo structured entries here.")).toEqual([]);
  });
});

describe("createFixSelectionComponent", () => {
  test("starts with all entries checked and toggles with Space, arrows, and a", () => {
    const entries = parseFixFindingEntries(SAMPLE_REPORT);
    let renders = 0;
    let resolved: ReviewFixFindingEntry[] | undefined;
    const comp = createFixSelectionComponent(
      entries,
      {},
      { requestRender: () => { renders += 1; } },
      (result) => { resolved = result; },
    );

    const initial = comp.render(80);
    expect(initial[0]).toContain("3/3 selected");
    expect(initial[3]).toContain("❯ [x] issue (blocking):");

    // Uncheck first item, move down, uncheck second item -> only 3rd remains.
    comp.handleInput(" ");
    comp.handleInput("\x1b[B");
    comp.handleInput(" ");
    expect(renders).toBe(3);
    expect(comp.render(80)[0]).toContain("1/3 selected");

    // Pressing 'a' when partially selected selects all; pressing 'a' again clears all.
    comp.handleInput("a");
    expect(comp.render(80)[0]).toContain("3/3 selected");
    comp.handleInput("a");
    expect(comp.render(80)[0]).toContain("0/3 selected");

    // Select item at cursor (index 1) and confirm with Enter.
    comp.handleInput(" ");
    comp.handleInput("\r");
    expect(resolved).toBeDefined();
    expect(resolved).toHaveLength(1);
    expect((resolved as unknown as ReviewFixFindingEntry[])[0]?.index).toBe(1);
  });

  test("cancels on Escape and returns undefined", () => {
    const entries = parseFixFindingEntries(SAMPLE_REPORT);
    let resolved: typeof entries | undefined = entries;
    const comp = createFixSelectionComponent(
      entries,
      {},
      { requestRender: () => {} },
      (result) => { resolved = result; },
    );
    comp.handleInput("\x1b");
    expect(resolved).toBeUndefined();
  });
});

describe("runReviewFixMode interactive selection", () => {
  const trusted = reviewSettingsTrackingForTest({ tracked: false, uncertain: false });

  test("filters dispatched report when user selects a subset of findings", async () => {
    const { repoRoot, headSha, mainSha } = makeGitRepo();
    const state = makeCompletedState(repoRoot, headSha, mainSha, 3);
    const dispatched: string[] = [];
    const pi = {
      sendUserMessage: (msg: string) => { dispatched.push(msg); },
    } as unknown as ExtensionAPI;

    let customCalls = 0;
    let selectCalls = 0;
    const ctx = {
      cwd: repoRoot,
      hasUI: true,
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: SAMPLE_REPORT } },
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
        ],
      },
      ui: {
        notify: () => {},
        select: async () => {
          selectCalls += 1;
          return "Leave fixes unstaged";
        },
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { handleInput(d: string): void }) => {
          customCalls += 1;
          return await new Promise((resolve) => {
            const comp = factory({ requestRender: () => {} }, {}, {}, resolve);
            // Uncheck item 0 and item 2, keep only item 1.
            comp.handleInput(" ");
            comp.handleInput("\x1b[B");
            comp.handleInput("\x1b[B");
            comp.handleInput(" ");
            comp.handleInput("\r");
          });
        },
      },
    } as unknown as ExtensionContext;

    const ok = await runReviewFixMode(pi, ctx, state, undefined, {
      env: {},
      fileResolution: { kind: "absent" },
      tracking: trusted,
    });
    expect(ok).toBe(true);
    expect(customCalls).toBe(1);
    expect(selectCalls).toBe(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toContain("Return typed error on invalid JSON");
    expect(dispatched[0]).not.toContain("Guard against empty input in parser");
    expect(dispatched[0]).not.toContain("Rename `tmp` variable to `buffer`");
    expect(dispatched[0]).toContain("Apply ONLY the selected validated findings");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("keeps entry-capped truncation when the selected subset exceeds the fix report cap", async () => {
    const { repoRoot, headSha, mainSha } = makeGitRepo();
    const state = makeCompletedState(repoRoot, headSha, mainSha, 12);
    const dispatched: string[] = [];
    const pi = { sendUserMessage: (msg: string) => { dispatched.push(msg); } } as unknown as ExtensionAPI;
    const ctx = {
      cwd: repoRoot,
      hasUI: true,
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: LARGE_REPORT } },
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
        ],
      },
      ui: {
        notify: () => {},
        select: async () => "Leave fixes unstaged",
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { handleInput(d: string): void }) => {
          return await new Promise((resolve) => {
            const comp = factory({ requestRender: () => {} }, {}, {}, resolve);
            // Uncheck Finding 0; the remaining 11 blocks still exceed the 8k cap.
            comp.handleInput(" ");
            comp.handleInput("\r");
          });
        },
      },
    } as unknown as ExtensionContext;

    const ok = await runReviewFixMode(pi, ctx, state, undefined, {
      env: {},
      fileResolution: { kind: "absent" },
      tracking: trusted,
    });
    expect(ok).toBe(true);
    expect(dispatched).toHaveLength(1);
    const prompt = dispatched[0]!;
    expect(prompt).not.toContain("could not be parsed");
    expect(prompt).not.toContain("selected of");
    const omitted = /\((\d+) of (\d+) entries omitted for length/.exec(prompt);
    expect(omitted).not.toBeNull();
    const omittedCount = Number(omitted![1]);
    const selectedCount = Number(omitted![2]);
    expect(selectedCount).toBe(11);
    expect(omittedCount).toBeGreaterThan(0);
    expect(selectedCount - omittedCount).toBeGreaterThan(0);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("cancelling selection stops before landing prompt", async () => {
    const { repoRoot, headSha, mainSha } = makeGitRepo();
    const state = makeCompletedState(repoRoot, headSha, mainSha, 3);
    let dispatched = 0;
    let selectCalls = 0;
    const pi = { sendUserMessage: () => { dispatched += 1; } } as unknown as ExtensionAPI;
    const ctx = {
      cwd: repoRoot,
      hasUI: true,
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: SAMPLE_REPORT } },
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
        ],
      },
      ui: {
        notify: () => {},
        select: async () => {
          selectCalls += 1;
          return "Leave fixes unstaged";
        },
        custom: async () => undefined,
      },
    } as unknown as ExtensionContext;

    const ok = await runReviewFixMode(pi, ctx, state, undefined, {
      env: {},
      fileResolution: { kind: "absent" },
      tracking: trusted,
    });
    expect(ok).toBe(false);
    expect(selectCalls).toBe(0);
    expect(dispatched).toBe(0);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  test("skips selection menu when cli selection is all or config sets selection: all", async () => {
    const { repoRoot, headSha, mainSha } = makeGitRepo();
    const state = makeCompletedState(repoRoot, headSha, mainSha, 3);
    const dispatched: string[] = [];
    let customCalls = 0;
    const pi = { sendUserMessage: (msg: string) => { dispatched.push(msg); } } as unknown as ExtensionAPI;
    const ctx = {
      cwd: repoRoot,
      hasUI: true,
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: SAMPLE_REPORT } },
          { type: "custom", customType: REVIEW_TODO_ENTRY, data: state },
        ],
      },
      ui: {
        notify: () => {},
        select: async () => "Leave fixes unstaged",
        custom: async () => {
          customCalls += 1;
          return undefined;
        },
      },
    } as unknown as ExtensionContext;

    expect(await runReviewFixMode(pi, ctx, state, undefined, {
      env: {},
      fileResolution: { kind: "absent" },
      tracking: trusted,
      cli: { selection: "all" },
    })).toBe(true);
    expect(await runReviewFixMode(pi, ctx, state, undefined, {
      env: {},
      fileResolution: { kind: "snapshot", file: { fix: { selection: "all" } } },
      tracking: trusted,
    })).toBe(true);
    expect(customCalls).toBe(0);
    expect(dispatched).toHaveLength(2);
    rmSync(repoRoot, { recursive: true, force: true });
  });
});
