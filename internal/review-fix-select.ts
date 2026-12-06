import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  extractPublishedReviewFindingsSection,
  PUBLISHED_FINDINGS_ENTRY_PATTERN,
  splitReviewEntryBlocks,
} from "./review-report-parse.js";
import { truncateTextByCodePoints } from "./review-text.js";

export type ReviewFixFindingEntry = {
  label: string;
  block: string;
};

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

function formatFindingLabel(block: string): string {
  const firstLine = block.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const stripped = firstLine
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/\*\*/g, "")
    .trim();
  return stripped || "(finding)";
}

export function parseFixFindingEntries(report: string): ReviewFixFindingEntry[] {
  const findings = extractPublishedReviewFindingsSection(report);
  if (findings === undefined) return [];
  const blocks = splitReviewEntryBlocks(findings, PUBLISHED_FINDINGS_ENTRY_PATTERN)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  return blocks.map((block) => ({
    label: formatFindingLabel(block),
    block,
  }));
}

export function createFixSelectionComponent(
  entries: readonly ReviewFixFindingEntry[],
  theme: MinimalTheme,
  tui: MinimalTui,
  done: (result: ReviewFixFindingEntry[] | undefined) => void,
  keybindings?: MinimalKeybindings,
) {
  let cursor = 0;
  const selected = new Set<number>(entries.map((_, index) => index));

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

  return {
    render(width: number): string[] {
      const safeWidth = Math.max(10, width);
      const header = styleBold(
        fitLine(`Select findings to fix (${selected.size}/${entries.length} selected)`, safeWidth),
      );
      const help = styleFg(
        "muted",
        fitLine("↑/↓ move · Space toggle · a all/none · Enter apply · Esc cancel", safeWidth),
      );
      const start = entries.length > MAX_VISIBLE_ROWS
        ? Math.max(0, Math.min(cursor - Math.floor(MAX_VISIBLE_ROWS / 2), entries.length - MAX_VISIBLE_ROWS))
        : 0;
      const end = Math.min(entries.length, start + MAX_VISIBLE_ROWS);
      const rows = entries.slice(start, end).map((entry, offset) => {
        const index = start + offset;
        const isCursor = index === cursor;
        const isChecked = selected.has(index);
        const prefix = `${isCursor ? "❯" : " "} [${isChecked ? "x" : " "}] `;
        const maxLabelWidth = Math.max(1, safeWidth - Array.from(prefix).length);
        const label = fitLine(entry.label, maxLabelWidth);
        const line = `${prefix}${label}`;
        if (isCursor) return styleFg("accent", line);
        return isChecked ? line : styleFg("dim", line);
      });
      const lines = [header, help, "", ...rows];
      if (entries.length > MAX_VISIBLE_ROWS) {
        lines.push(styleFg("muted", fitLine(`(${cursor + 1}/${entries.length})`, safeWidth)));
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
      if (matches("tui.select.confirm", () => data === "\r" || data === "\n")) {
        const picked = entries.filter((_, index) => selected.has(index));
        done(picked);
        return;
      }
      if (entries.length === 0) return;
      if (matches("tui.select.up", () => data === "\x1b[A" || data === "\x1bOA") || data === "k") {
        cursor = (cursor - 1 + entries.length) % entries.length;
        tui.requestRender();
        return;
      }
      if (matches("tui.select.down", () => data === "\x1b[B" || data === "\x1bOB") || data === "j") {
        cursor = (cursor + 1) % entries.length;
        tui.requestRender();
        return;
      }
      if (data === " ") {
        if (selected.has(cursor)) {
          selected.delete(cursor);
        } else {
          selected.add(cursor);
        }
        tui.requestRender();
        return;
      }
      if (data === "a" || data === "A") {
        if (selected.size === entries.length) {
          selected.clear();
        } else {
          for (let index = 0; index < entries.length; index += 1) {
            selected.add(index);
          }
        }
        tui.requestRender();
      }
    },
    invalidate(): void {
      // Stateless render; nothing cached.
    },
  };
}

export async function promptReviewFixSelection(
  ctx: ExtensionContext,
  entries: readonly ReviewFixFindingEntry[],
): Promise<ReviewFixFindingEntry[] | undefined> {
  if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.custom !== "function") {
    if (ctx.mode === "tui") {
      ctx.ui.notify("Finding selection unavailable; applying all findings from the report.", "warning");
    }
    return [...entries];
  }
  return ctx.ui.custom<ReviewFixFindingEntry[] | undefined>((tui, theme, keybindings, done) =>
    createFixSelectionComponent(
      entries,
      theme as unknown as MinimalTheme,
      tui as unknown as MinimalTui,
      done,
      keybindings as unknown as MinimalKeybindings,
    ),
  );
}
