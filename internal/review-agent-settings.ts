import { pathToFileURL } from "node:url";

export const REVIEW_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReviewThinkingLevel = (typeof REVIEW_THINKING_LEVELS)[number];

export type ReviewAgentSettings = {
  model: string;
  thinking: ReviewThinkingLevel;
};

export type ReviewAgentTier = "reviewer" | "light";

const REVIEW_MODEL_ENV = "PI_REVIEW_MODEL";
const REVIEW_THINKING_ENV = "PI_REVIEW_THINKING";
const REVIEWER_MODEL_ENV = "PI_REVIEW_MODEL_REVIEWER";
const LIGHT_MODEL_ENV = "PI_REVIEW_MODEL_LIGHT";
const REVIEWER_THINKING_ENV = "PI_REVIEW_THINKING_REVIEWER";
const LIGHT_THINKING_ENV = "PI_REVIEW_THINKING_LIGHT";
const DEFAULT_REVIEW_MODEL = "inherit";
const DEFAULT_REVIEW_THINKING: ReviewThinkingLevel = "off";

type SessionEntryLike = {
  type: string;
  thinkingLevel?: string;
};

export function currentReviewThinking(
  entries: readonly SessionEntryLike[],
  liveThinking?: string,
) {
  const liveLevel = liveThinking?.trim();
  if (liveLevel) return liveLevel;

  const thinkingEntry = [...entries]
    .reverse()
    .find((entry) => entry.type === "thinking_level_change");
  return thinkingEntry?.type === "thinking_level_change" ? thinkingEntry.thinkingLevel : undefined;
}

export function normalizeReviewThinking(value: string | undefined): ReviewThinkingLevel | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return (REVIEW_THINKING_LEVELS as readonly string[]).includes(normalized)
    ? normalized as ReviewThinkingLevel
    : undefined;
}

export function resolveReviewAgentSettings(
  env: Readonly<Record<string, string | undefined>>,
  currentThinking: string | undefined,
  tier: ReviewAgentTier = "reviewer",
): ReviewAgentSettings {
  const modelEnv = tier === "light" ? LIGHT_MODEL_ENV : REVIEWER_MODEL_ENV;
  const thinkingEnv = tier === "light" ? LIGHT_THINKING_ENV : REVIEWER_THINKING_ENV;
  return {
    model: env[modelEnv]?.trim() || env[REVIEW_MODEL_ENV]?.trim() || DEFAULT_REVIEW_MODEL,
    thinking: normalizeReviewThinking(env[thinkingEnv])
      ?? normalizeReviewThinking(env[REVIEW_THINKING_ENV])
      ?? normalizeReviewThinking(currentThinking)
      ?? DEFAULT_REVIEW_THINKING,
  };
}

function serializeScopeGuardPath(scopeGuardPath: string) {
  if (!scopeGuardPath.includes(",")) return scopeGuardPath;
  return pathToFileURL(scopeGuardPath).href.replaceAll(",", "%2C");
}

export function renderReviewAgentMarkdown(
  name: string,
  description: string,
  body: string,
  settings: ReviewAgentSettings,
  scopeGuardPath: string,
) {
  return `---\nname: ${name}\ndescription: ${description}\ndefaultContext: fresh\ntools: read, grep, find, ls, review_diff\nmodel: ${JSON.stringify(settings.model)}\nthinking: ${JSON.stringify(settings.thinking)}\nsubagentOnlyExtensions: ${JSON.stringify(serializeScopeGuardPath(scopeGuardPath))}\n---\n\n${body.trim()}\n`;
}
