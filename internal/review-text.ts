// Shared code-point safe truncation for prompt builders and diagnostics.
// Single source so todos, scope, fanout, fix-mode, and the extension stay identical.
export function truncateTextByCodePoints(text: string, maxChars: number): string {
  return Array.from(text).slice(0, maxChars).join("");
}

/**
 * Code-point safe truncation with an ellipsis. Backs up to a separator when
 * the head stays at least minHeadChars, so a dropped SHA or path stays whole
 * instead of leaving a halved token.
 */
export function truncateWithSeparatorBackup(text: string, maxChars: number, minHeadChars: number): string {
  if (Array.from(text).length <= maxChars) return text;
  const raw = truncateTextByCodePoints(text, maxChars - 1);
  const head = raw.replace(/[\s;]+[^\s;]*$/, "");
  return `${Array.from(head).length >= minHeadChars ? head : raw}…`;
}

/**
 * Render attacker-controlled path names safe for prompt structure.
 * Git permits newlines in filenames; NUL-split transport preserves them.
 * Collapse newlines/controls to a visible replacement so a hostile name
 * cannot forge prompt section markers. Code-point safe, capped at 200.
 * shortcut: allowlisted display only; tool calls keep the raw path.
 */
export function sanitizeReviewPathForPrompt(path: string): string {
  // eslint-disable-next-line no-control-regex -- intentional: collapse hostile controls to U+FFFD.
  const replaced = path.replace(/[\r\n\x00-\x1F\x7F]+/g, "\uFFFD");
  return truncateTextByCodePoints(replaced, 200);
}

/**
 * Multi-line command output for prompt display (git diff --stat). Newlines
 * become spaces so a hostile filename cannot inject forged prompt lines via
 * its own line breaks; other controls become a visible replacement.
 * Uncapped: a 50-file stat exceeds the 200-char per-path cap.
 */
export function sanitizeDiffStatForPrompt(text: string): string {
  // eslint-disable-next-line no-control-regex -- intentional: single-line breakout guard, see above.
  const single = text.replace(/[\r\n]+/g, " ").replace(/[\x00-\x1F\x7F]+/g, "\uFFFD");
  return single.replace(/ {2,}/g, " ").trim();
}

/**
 * Single-line untrusted fields (PR titles, subjects). Newlines become spaces
 * so `Title: a\nBody:` breakout cannot forge a second prompt line.
 */
export function sanitizePromptSingleLine(text: string, maxChars = 300): string {
  // eslint-disable-next-line no-control-regex -- intentional: single-line breakout guard.
  const single = text.replace(/[\r\n]+/g, " ").replace(/[\x00-\x1F\x7F]+/g, "\uFFFD");
  const collapsed = single.replace(/ {2,}/g, " ").trim();
  return truncateTextByCodePoints(collapsed, maxChars);
}

/**
 * Multi-line untrusted prose (PR bodies). Preserves newlines for readability
 * but strips carriage returns and other C0 controls that enable terminal or
 * structure smuggling. Pair with data-only framing at the sink.
 */
export function sanitizePromptMultiline(text: string): string {
  // eslint-disable-next-line no-control-regex -- intentional: strip smuggling-prone C0 controls.
  return text.replace(/\r/g, "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, "\uFFFD");
}
