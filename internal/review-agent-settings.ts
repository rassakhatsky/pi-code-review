import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

export const REVIEW_SETTINGS_RELATIVE_PATH = ".pi/code-review-settings.json";

// Temp files younger than this are left alone: they may belong to a
// concurrent writer that has not renamed yet. Older files are crash litter.
const STALE_SETTINGS_TEMP_AGE_MS = 5 * 60 * 1000;

export type ReviewTierFileSettings = {
  model?: string;
  thinking?: ReviewThinkingLevel;
};

export type ReviewSettingsFile = {
  reviewer?: ReviewTierFileSettings;
  light?: ReviewTierFileSettings;
};

export type ReviewSettingsSource = "env" | "repo" | "session";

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

export function hasReviewEnvOverrides(env: Readonly<Record<string, string | undefined>>): boolean {
  return [REVIEW_MODEL_ENV, REVIEW_THINKING_ENV, REVIEWER_MODEL_ENV, LIGHT_MODEL_ENV, REVIEWER_THINKING_ENV, LIGHT_THINKING_ENV]
    .some((key) => (env[key]?.trim() ?? "").length > 0);
}

export function reviewTierCoveredByEnv(
  env: Readonly<Record<string, string | undefined>>,
  tier: ReviewAgentTier,
): boolean {
  const modelEnv = tier === "light" ? LIGHT_MODEL_ENV : REVIEWER_MODEL_ENV;
  const thinkingEnv = tier === "light" ? LIGHT_THINKING_ENV : REVIEWER_THINKING_ENV;
  return Boolean(
    env[modelEnv]?.trim() || env[thinkingEnv]?.trim()
    || env[REVIEW_MODEL_ENV]?.trim() || env[REVIEW_THINKING_ENV]?.trim(),
  );
}

function normalizeFileTierSettings(value: unknown): ReviewTierFileSettings | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const settings: ReviewTierFileSettings = {};
  if (typeof record.model === "string" && record.model.trim().length > 0) {
    settings.model = record.model.trim();
  }
  if (typeof record.thinking === "string") {
    const thinking = normalizeReviewThinking(record.thinking);
    if (thinking) settings.thinking = thinking;
  }
  return settings.model !== undefined || settings.thinking !== undefined ? settings : undefined;
}

export function readReviewSettingsFile(repoRoot: string): ReviewSettingsFile | undefined {
  return readReviewSettingsFileWithStatus(repoRoot).file;
}

// shortcut: separate missing (no file) from unreadable (corrupt/permission) so callers can warn instead of silently re-prompting.
export function readReviewSettingsFileWithStatus(repoRoot: string): {
  status: "missing" | "ok" | "unreadable";
  file?: ReviewSettingsFile;
  raw?: string;
} {
  const path = join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return existsSync(path) ? { status: "unreadable" } : { status: "missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "unreadable", raw };
  }
  if (typeof parsed !== "object" || parsed === null) return { status: "unreadable", raw };
  const record = parsed as Record<string, unknown>;
  const file: ReviewSettingsFile = {};
  const reviewer = normalizeFileTierSettings(record.reviewer);
  const light = normalizeFileTierSettings(record.light);
  if (reviewer) file.reviewer = reviewer;
  if (light) file.light = light;
  if (file.reviewer === undefined && file.light === undefined) return { status: "unreadable", raw };
  return { status: "ok", file, raw };
}

/** Tier names whose saved thinking value is a non-empty string no level normalizes. */
export function findInvalidReviewFileThinking(repoRoot: string): string[] {
  const path = join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const invalid: string[] = [];
  for (const tier of ["reviewer", "light"] as const) {
    const entry = (parsed as Record<string, unknown>)[tier];
    if (typeof entry !== "object" || entry === null) continue;
    const thinking = (entry as Record<string, unknown>).thinking;
    if (typeof thinking === "string" && thinking.trim().length > 0 && !normalizeReviewThinking(thinking)) {
      invalid.push(tier);
    }
  }
  return invalid;
}

export function writeReviewSettingsFile(repoRoot: string, settings: ReviewSettingsFile): void {
  const path = join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  // Sweep crash leftovers: temp files are only removed on rename failure,
  // so a kill between write and rename would otherwise litter .pi forever.
  // Only sweep files older than the stale age: a concurrent writer's fresh
  // temp file must never be deleted before it can rename.
  try {
    const dir = dirname(path);
    const prefix = `${basename(path)}.tmp-`;
    const cutoff = Date.now() - STALE_SETTINGS_TEMP_AGE_MS;
    for (const file of readdirSync(dir)) {
      if (!file.startsWith(prefix)) continue;
      try {
        if (statSync(join(dir, file)).mtimeMs > cutoff) continue;
        rmSync(join(dir, file), { force: true });
      } catch {
        continue;
      }
    }
  } catch {
    // Best-effort: stale temp files must never block saving settings.
  }
  // Atomic temp-file + rename: a crash between truncate and write must never
  // leave an empty settings file behind.
  const tempPath = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    renameSync(tempPath, path);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failures so the original error is preserved.
    }
    throw error;
  }
}

export function reviewSettingsSource(
  env: Readonly<Record<string, string | undefined>>,
  file: ReviewSettingsFile | undefined,
): ReviewSettingsSource {
  if (hasReviewEnvOverrides(env)) return "env";
  if (file?.reviewer !== undefined || file?.light !== undefined) return "repo";
  return "session";
}

export function resolveReviewAgentSettings(
  env: Readonly<Record<string, string | undefined>>,
  currentThinking: string | undefined,
  tier: ReviewAgentTier = "reviewer",
  file?: ReviewSettingsFile,
): ReviewAgentSettings {
  const modelEnv = tier === "light" ? LIGHT_MODEL_ENV : REVIEWER_MODEL_ENV;
  const thinkingEnv = tier === "light" ? LIGHT_THINKING_ENV : REVIEWER_THINKING_ENV;
  const tierFile = tier === "light" ? file?.light : file?.reviewer;
  return {
    model: env[modelEnv]?.trim() || env[REVIEW_MODEL_ENV]?.trim() || tierFile?.model?.trim() || DEFAULT_REVIEW_MODEL,
    thinking: normalizeReviewThinking(env[thinkingEnv])
      ?? normalizeReviewThinking(env[REVIEW_THINKING_ENV])
      ?? (tierFile?.thinking !== undefined ? normalizeReviewThinking(tierFile.thinking) : undefined)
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
  // Bash stays available so bounded `git log main..HEAD` lookups for deep
  // mode and validation can run; the scope-guard bridge still blocks
  // unscoped diffs, remote refs, and repository mutations in children.
  return `---\nname: ${name}\ndescription: ${description}\ndefaultContext: fresh\ntools: read, grep, find, ls, bash, review_diff\nmodel: ${JSON.stringify(settings.model)}\nthinking: ${JSON.stringify(settings.thinking)}\nsubagentOnlyExtensions: ${JSON.stringify(serializeScopeGuardPath(scopeGuardPath))}\n---\n\n${body.trim()}\n`;
}
