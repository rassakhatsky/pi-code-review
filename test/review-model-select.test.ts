import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createModelSelectorComponent,
  filterReviewModelOptions,
  promptFilterableModelSelection,
} from "../internal/review-model-select.js";

const SAMPLE_MODELS = [
  "inherit",
  "anthropic/claude-sonnet-4-5",
  "anthropic/claude-opus-4-6",
  "openai/gpt-5.4",
  "google/gemini-2.5-pro",
];

describe("filterReviewModelOptions", () => {
  test("matches case-insensitively across space-separated tokens in original order", () => {
    expect(filterReviewModelOptions(SAMPLE_MODELS, "")).toEqual(SAMPLE_MODELS);
    expect(filterReviewModelOptions(SAMPLE_MODELS, "ANTHROPIC opus")).toEqual([
      "anthropic/claude-opus-4-6",
    ]);
    expect(filterReviewModelOptions(SAMPLE_MODELS, "claude")).toEqual([
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-opus-4-6",
    ]);
    expect(filterReviewModelOptions(SAMPLE_MODELS, "nonexistent")).toEqual([]);
  });
});

describe("createModelSelectorComponent", () => {
  test("filters options as the user types and confirms the selected match", () => {
    let result: string | undefined = "unset";
    let renders = 0;
    const component = createModelSelectorComponent(
      "Reviewer lenses model",
      SAMPLE_MODELS,
      {},
      { requestRender: () => { renders += 1; } },
      (picked) => { result = picked; },
    );

    component.handleInput("c");
    component.handleInput("l");
    component.handleInput("a");
    component.handleInput("u");
    component.handleInput("d");
    component.handleInput("e");
    expect(renders).toBe(6);

    const rendered = component.render(80).join("\n");
    expect(rendered).toContain("Filter: claude");
    expect(rendered).toContain("anthropic/claude-sonnet-4-5");
    expect(rendered).toContain("anthropic/claude-opus-4-6");
    expect(rendered).not.toContain("openai/gpt-5.4");

    // Move down to opus, then confirm.
    component.handleInput("\x1b[B");
    component.handleInput("\r");
    expect(result).toBe("anthropic/claude-opus-4-6");
  });

  test("supports backspace, ctrl+u clear, empty-match guard, and cancel", () => {
    let result: string | undefined = "unset";
    const component = createModelSelectorComponent(
      "Review model",
      SAMPLE_MODELS,
      {},
      { requestRender: () => {} },
      (picked) => { result = picked; },
    );

    component.handleInput("zzz");
    expect(component.render(80).join("\n")).toContain("No matching models");
    // Enter on zero matches does not resolve.
    component.handleInput("\r");
    expect(result).toBe("unset");

    // Backspace deletes one character; Ctrl+U clears the query.
    component.handleInput("\x7f");
    expect(component.render(80).join("\n")).toContain("Filter: zz");
    component.handleInput("\x15");
    expect(component.render(80).join("\n")).toContain("type to filter...");

    // Esc cancels with undefined.
    component.handleInput("\x1b");
    expect(result).toBeUndefined();
  });
});

describe("promptFilterableModelSelection", () => {
  test("uses ctx.ui.custom in tui mode and falls back to ctx.ui.select otherwise", async () => {
    let customCalled = false;
    let selectCalled = false;

    const tuiCtx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (v: string | undefined) => void) => { handleInput(data: string): void }) =>
          new Promise<string | undefined>((resolve) => {
            customCalled = true;
            const comp = factory({ requestRender: () => {} }, {}, undefined, resolve);
            comp.handleInput("gpt");
            comp.handleInput("\r");
          }),
        select: async () => {
          selectCalled = true;
          return "inherit";
        },
      },
    } as unknown as ExtensionContext;

    const tuiPick = await promptFilterableModelSelection(tuiCtx, "Review model", SAMPLE_MODELS);
    expect(customCalled).toBe(true);
    expect(selectCalled).toBe(false);
    expect(tuiPick).toBe("openai/gpt-5.4");

    const rpcCtx = {
      mode: "rpc",
      hasUI: true,
      ui: {
        select: async () => {
          selectCalled = true;
          return "inherit";
        },
      },
    } as unknown as ExtensionContext;

    const rpcPick = await promptFilterableModelSelection(rpcCtx, "Review model", SAMPLE_MODELS);
    expect(selectCalled).toBe(true);
    expect(rpcPick).toBe("inherit");
  });
});
