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

const KITTY_KEYBINDINGS = {
  matches(data: string, action: string): boolean {
    switch (action) {
      case "tui.select.cancel":
        return data === "\x1b[27u";
      case "tui.select.confirm":
        return data === "\x1b[13u";
      case "tui.select.up":
        return data === "\x1bOA";
      case "tui.select.down":
        return data === "\x1bOB";
      case "tui.editor.deleteCharBackward":
        return data === "\x1b[127u";
      case "tui.editor.deleteToLineStart":
        return data === "\x1b[117;5u";
      default:
        return false;
    }
  },
};

function kittyKeys(text: string): string[] {
  return Array.from(text, (ch) => `\x1b[${ch.codePointAt(0)!}u`);
}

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
    const component = createModelSelectorComponent(
      "Reviewer lenses model",
      SAMPLE_MODELS,
      {},
      { requestRender: () => {} },
      (picked) => { result = picked; },
      KITTY_KEYBINDINGS,
    );

    for (const seq of kittyKeys("claude")) component.handleInput(seq);

    const rendered = component.render(80).join("\n");
    expect(rendered).toContain("Filter: claude");
    expect(rendered).toContain("(2/5 matching)");
    expect(rendered).toContain("anthropic/claude-sonnet-4-5");
    expect(rendered).toContain("anthropic/claude-opus-4-6");
    expect(rendered).not.toContain("openai/gpt-5.4");

    // Kitty-protocol backspace edits one character; Ctrl+U clears the filter.
    component.handleInput("\x1b[127u");
    expect(component.render(80).join("\n")).toContain("Filter: claud");
    component.handleInput("\x1b[117;5u");
    expect(component.render(80).join("\n")).toContain("type to filter...");

    // Bracketed paste can span chunks and appends to the filter.
    component.handleInput("\x1b[200~clau");
    component.handleInput("de\x1b[201~");
    expect(component.render(80).join("\n")).toContain("Filter: claude");

    // Paste sanitizes ANSI escapes instead of decoding bulk text as one key event.
    component.handleInput("\x1b[117;5u");
    component.handleInput("\x1b[200~\x1b[31mgpt\x1b[0m\x1b[201~");
    expect(component.render(80).join("\n")).toContain("Filter: gpt");
    expect(component.render(80).join("\n")).toContain("openai/gpt-5.4");
    component.handleInput("\x1b[117;5u");
    component.handleInput("\x1b[200~\x1b[97u\x1b[201~");
    expect(component.render(80).join("\n")).toContain("type to filter...");
    for (const seq of kittyKeys("claude")) component.handleInput(seq);

    // Move down to opus, up to sonnet, back to opus, then confirm.
    component.handleInput("\x1bOB");
    component.handleInput("\x1bOA");
    component.handleInput("\x1bOB");
    component.handleInput("\x1b[13u");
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
      KITTY_KEYBINDINGS,
    );

    component.handleInput("zzz");
    expect(component.render(80).join("\n")).toContain("No matching models");
    // Enter on zero matches does not resolve.
    component.handleInput("\x1b[13u");
    expect(result).toBe("unset");

    // Kitty-protocol backspace deletes one character; Ctrl+U clears the query.
    component.handleInput("\x1b[127u");
    expect(component.render(80).join("\n")).toContain("Filter: zz");
    component.handleInput("\x1b[117;5u");
    expect(component.render(80).join("\n")).toContain("type to filter...");

    // Kitty-protocol Escape cancels with undefined.
    component.handleInput("\x1b[27u");
    expect(result).toBeUndefined();
  });

  test("windows long model catalogues to 10 rows around the cursor", () => {
    const options = Array.from({ length: 25 }, (_, index) => `provider/model-${index + 1}`);
    const component = createModelSelectorComponent(
      "Review model",
      options,
      {},
      { requestRender: () => {} },
      () => {},
    );
    const topLines = component.render(80);
    const topModels = topLines.filter((line) => line.includes("provider/model-"));
    expect(topModels).toHaveLength(10);
    expect(topLines.some((line) => line.includes("❯ provider/model-1"))).toBe(true);
    expect(topLines.some((line) => line.includes("provider/model-10"))).toBe(true);
    expect(topLines.some((line) => line.includes("provider/model-11"))).toBe(false);
    expect(topLines.some((line) => line.includes("(1/25)"))).toBe(true);

    for (let index = 0; index < 12; index += 1) component.handleInput("\x1b[B");
    const midLines = component.render(80);
    expect(midLines.filter((line) => line.includes("provider/model-"))).toHaveLength(10);
    expect(midLines.some((line) => line.includes("❯ provider/model-13"))).toBe(true);
    expect(midLines.some((line) => line.includes("(13/25)"))).toBe(true);
  });
});

describe("promptFilterableModelSelection", () => {
  test("uses ctx.ui.custom in tui mode and falls back to ctx.ui.select otherwise", async () => {
    let customCalled = false;
    let customCall = 0;
    let selectCalled = false;

    const tuiCtx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (v: string | undefined) => void) => { handleInput(data: string): void }) =>
          new Promise<string | undefined>((resolve) => {
            customCalled = true;
            const comp = factory({ requestRender: () => {} }, {}, KITTY_KEYBINDINGS, resolve);
            if (customCall === 0) {
              comp.handleInput("gpt");
              comp.handleInput("\x1b[13u");
            } else {
              comp.handleInput("\x1b[27u");
            }
            customCall += 1;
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

    const cancelPick = await promptFilterableModelSelection(tuiCtx, "Review model", SAMPLE_MODELS);
    expect(cancelPick).toBeUndefined();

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
