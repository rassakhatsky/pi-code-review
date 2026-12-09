// Shared by /code-review and /code-review-feedback argument completion so
// prefix tokenization cannot diverge between the two commands.
export function splitCompletionPrefix(prefix: string): { priorTokens: string[]; currentToken: string } {
  const trimmedStart = prefix.trimStart();
  const endsWithSpace = /\s$/.test(prefix);
  let priorTokens: string[];
  let currentToken: string;
  if (trimmedStart.length === 0) {
    priorTokens = [];
    currentToken = "";
  } else if (endsWithSpace) {
    priorTokens = trimmedStart.trimEnd().split(/\s+/);
    currentToken = "";
  } else {
    const parts = trimmedStart.split(/\s+/);
    priorTokens = parts.slice(0, -1);
    currentToken = parts[parts.length - 1] ?? "";
  }
  return { priorTokens, currentToken };
}
