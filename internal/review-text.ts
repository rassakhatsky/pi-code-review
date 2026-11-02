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
