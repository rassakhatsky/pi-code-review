import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, type Keybinding } from "@earendil-works/pi-tui";
import {
  canUseCustomTui,
  createStyleHelpers,
  fitLine,
  matchesKeybinding,
  visibleRowWindow,
  MAX_VISIBLE_ROWS,
  type MinimalKeybindings,
  type MinimalTheme,
  type MinimalTui,
} from "./review-tui-select.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export function filterReviewModelOptions(options: readonly string[], query: string): string[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return [...options];
  return options.filter((option) => {
    const lower = option.toLowerCase();
    return tokens.every((token) => lower.includes(token));
  });
}

function extractPrintableInput(data: string): string {
  if (!data) return "";
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined) return decoded;
  if (data.startsWith("\x1b")) return "";
  let out = "";
  for (const ch of data) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0x20 && code !== 0x7f) {
      out += ch;
    }
  }
  return out;
}

function extractPrintablePaste(data: string): string {
  let out = "";
  for (let i = 0; i < data.length;) {
    if (data[i] === "\x1b") {
      const next = data[i + 1];
      if (next === "[") {
        i += 2;
        while (i < data.length) {
          const code = data[i]!.codePointAt(0)!;
          i += 1;
          if (code >= 0x40 && code <= 0x7e) break;
        }
      } else if (next === "]") {
        i += 2;
        while (i < data.length) {
          if (data[i] === "\x07") { i += 1; break; }
          if (data[i] === "\x1b" && data[i + 1] === "\\") { i += 2; break; }
          i += 1;
        }
      } else {
        i += next === undefined ? 1 : 2;
      }
      continue;
    }
    const code = data.codePointAt(i)!;
    const ch = String.fromCodePoint(code);
    if (code >= 0x20 && code !== 0x7f) out += ch;
    i += ch.length;
  }
  return out;
}

export function createModelSelectorComponent(
  title: string,
  options: readonly string[],
  theme: MinimalTheme,
  tui: MinimalTui,
  done: (result: string | undefined) => void,
  keybindings?: MinimalKeybindings,
) {
  let query = "";
  let cursor = 0;
  let pasteBuffer = "";
  let isPasting = false;

  const { styleFg, styleBold } = createStyleHelpers(theme);
  const getFiltered = (): string[] => filterReviewModelOptions(options, query);

  const appendQuery = (text: string): void => {
    if (!text) return;
    query += text;
    cursor = 0;
    tui.requestRender();
  };

  const processInput = (data: string): void => {
    if (!data) return;
    if (isPasting || data.includes(PASTE_START)) {
      if (!isPasting) {
        const startIndex = data.indexOf(PASTE_START);
        if (startIndex > 0) processInput(data.slice(0, startIndex));
        isPasting = true;
        data = data.slice(startIndex + PASTE_START.length);
      }
      pasteBuffer += data;
      const endIndex = pasteBuffer.indexOf(PASTE_END);
      if (endIndex === -1) return;
      const pasted = pasteBuffer.slice(0, endIndex);
      const remaining = pasteBuffer.slice(endIndex + PASTE_END.length);
      pasteBuffer = "";
      isPasting = false;
      appendQuery(extractPrintablePaste(pasted));
      if (remaining) processInput(remaining);
      return;
    }
    const matches = (action: Keybinding, fallback: () => boolean): boolean =>
      matchesKeybinding(keybindings, data, action, fallback);
    if (matches("tui.select.cancel", () => data === "\x1b") || data === "\x03") {
      done(undefined);
      return;
    }
    const filtered = getFiltered();
    if (matches("tui.select.confirm", () => data === "\r" || data === "\n")) {
      if (filtered.length > 0) {
        const safeIndex = Math.min(cursor, filtered.length - 1);
        done(filtered[safeIndex]);
      }
      return;
    }
    if (matches("tui.select.up", () => data === "\x1b[A" || data === "\x1bOA")) {
      if (filtered.length > 0) {
        cursor = (cursor - 1 + filtered.length) % filtered.length;
        tui.requestRender();
      }
      return;
    }
    if (matches("tui.select.down", () => data === "\x1b[B" || data === "\x1bOB")) {
      if (filtered.length > 0) {
        cursor = (cursor + 1) % filtered.length;
        tui.requestRender();
      }
      return;
    }
    if (matchesKeybinding(keybindings, data, "tui.editor.deleteCharBackward", () => data === "\x7f" || data === "\b")) {
      if (query.length > 0) {
        query = Array.from(query).slice(0, -1).join("");
        cursor = 0;
        tui.requestRender();
      }
      return;
    }
    if (matchesKeybinding(keybindings, data, "tui.editor.deleteToLineStart", () => data === "\x15")) {
      if (query.length > 0) {
        query = "";
        cursor = 0;
        tui.requestRender();
      }
      return;
    }
    const printable = extractPrintableInput(data);
    if (printable.length > 0) {
      query += printable;
      cursor = 0;
      tui.requestRender();
    }
  };

  return {
    render(width: number): string[] {
      const safeWidth = Math.max(10, width);
      const filtered = getFiltered();
      if (cursor >= filtered.length) {
        cursor = Math.max(0, filtered.length - 1);
      }
      const header = styleBold(fitLine(title, safeWidth));
      const filterLine = query.length > 0
        ? fitLine(`Filter: ${query}`, safeWidth)
        : `Filter: ${styleFg("muted", fitLine("type to filter...", Math.max(1, safeWidth - 8)))}`;
      const help = styleFg(
        "muted",
        fitLine("Type to filter · ↑/↓ move · Enter select · Backspace delete · Esc cancel", safeWidth),
      );
      const lines = [header, filterLine, help, ""];
      if (filtered.length === 0) {
        lines.push(styleFg("muted", fitLine("  No matching models", safeWidth)));
        return lines;
      }
      const { start, end } = visibleRowWindow(filtered.length, cursor);
      for (let index = start; index < end; index += 1) {
        const option = filtered[index]!;
        const isCursor = index === cursor;
        const prefix = isCursor ? "❯ " : "  ";
        const maxLabelWidth = Math.max(1, safeWidth - Array.from(prefix).length);
        const line = `${prefix}${fitLine(option, maxLabelWidth)}`;
        lines.push(isCursor ? styleFg("accent", line) : line);
      }
      if (filtered.length > MAX_VISIBLE_ROWS || query.trim().length > 0) {
        const suffix = query.trim().length > 0 ? ` (${filtered.length}/${options.length} matching)` : ` (${cursor + 1}/${filtered.length})`;
        lines.push(styleFg("muted", fitLine(suffix.trim(), safeWidth)));
      }
      return lines;
    },
    handleInput: processInput,
    invalidate(): void {
      // Stateless render; nothing cached.
    },
  };
}

export async function promptFilterableModelSelection(
  ctx: ExtensionContext,
  title: string,
  options: string[],
): Promise<string | undefined> {
  if (!canUseCustomTui(ctx)) {
    return ctx.ui.select(title, options);
  }
  return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) =>
    createModelSelectorComponent(
      title,
      options,
      theme,
      tui,
      done,
      keybindings,
    ),
  );
}
