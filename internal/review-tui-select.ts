import type { ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Keybinding } from "@earendil-works/pi-tui";
import { truncateTextByCodePoints } from "./review-text.js";

export type MinimalTui = {
  requestRender(): void;
};

export type MinimalTheme = {
  fg?(color: ThemeColor, text: string): string;
  bold?(text: string): string;
};

export type MinimalKeybindings = {
  matches?(data: string, action: Keybinding): boolean;
};

export const MAX_VISIBLE_ROWS = 10;

export function createStyleHelpers(theme: MinimalTheme) {
  return {
    styleFg: (color: ThemeColor, text: string): string =>
      typeof theme.fg === "function" ? theme.fg(color, text) : text,
    styleBold: (text: string): string =>
      typeof theme.bold === "function" ? theme.bold(text) : text,
  };
}

export function fitLine(line: string, width: number): string {
  if (width <= 0) return "";
  const chars = Array.from(line);
  if (chars.length <= width) return line;
  if (width === 1) return "…";
  return `${truncateTextByCodePoints(line, width - 1)}…`;
}

export function visibleRowWindow(total: number, cursor: number): { start: number; end: number } {
  const start = total > MAX_VISIBLE_ROWS
    ? Math.max(0, Math.min(cursor - Math.floor(MAX_VISIBLE_ROWS / 2), total - MAX_VISIBLE_ROWS))
    : 0;
  return { start, end: Math.min(total, start + MAX_VISIBLE_ROWS) };
}

export function matchesKeybinding(
  keybindings: MinimalKeybindings | undefined,
  data: string,
  action: Keybinding,
  fallback: () => boolean,
): boolean {
  return typeof keybindings?.matches === "function" ? keybindings.matches(data, action) : fallback();
}

export function canUseCustomTui(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.custom === "function";
}
