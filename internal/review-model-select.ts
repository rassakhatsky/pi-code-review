import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateTextByCodePoints } from "./review-text.js";

type MinimalTui = {
  requestRender(): void;
};

type MinimalTheme = {
  fg?(color: string, text: string): string;
  bold?(text: string): string;
};

type MinimalKeybindings = {
  matches?(data: string, action: string): boolean;
};

const MAX_VISIBLE_ROWS = 10;

export function filterReviewModelOptions(options: readonly string[], query: string): string[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return [...options];
  return options.filter((option) => {
    const lower = option.toLowerCase();
    return tokens.every((token) => lower.includes(token));
  });
}

function extractPrintableInput(data: string): string {
  if (!data || data.startsWith("\x1b")) return "";
  let out = "";
  for (const ch of data) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0x20 && code !== 0x7f) {
      out += ch;
    }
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

  const styleFg = (color: string, text: string): string =>
    typeof theme.fg === "function" ? theme.fg(color, text) : text;
  const styleBold = (text: string): string =>
    typeof theme.bold === "function" ? theme.bold(text) : text;

  const fitLine = (line: string, width: number): string => {
    if (width <= 0) return "";
    const chars = Array.from(line);
    if (chars.length <= width) return line;
    if (width === 1) return "…";
    return `${truncateTextByCodePoints(line, width - 1)}…`;
  };

  const getFiltered = (): string[] => filterReviewModelOptions(options, query);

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
      const start = filtered.length > MAX_VISIBLE_ROWS
        ? Math.max(0, Math.min(cursor - Math.floor(MAX_VISIBLE_ROWS / 2), filtered.length - MAX_VISIBLE_ROWS))
        : 0;
      const end = Math.min(filtered.length, start + MAX_VISIBLE_ROWS);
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
    handleInput(data: string): void {
      const matches = (action: string, fallback: () => boolean): boolean =>
        typeof keybindings?.matches === "function" ? keybindings.matches(data, action) : fallback();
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
      if (data === "\x7f" || data === "\b") {
        if (query.length > 0) {
          query = Array.from(query).slice(0, -1).join("");
          cursor = 0;
          tui.requestRender();
        }
        return;
      }
      if (data === "\x15") {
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
    },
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
  if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.custom !== "function") {
    return ctx.ui.select(title, options);
  }
  return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) =>
    createModelSelectorComponent(
      title,
      options,
      theme as unknown as MinimalTheme,
      tui as unknown as MinimalTui,
      done,
      keybindings as unknown as MinimalKeybindings,
    ),
  );
}
