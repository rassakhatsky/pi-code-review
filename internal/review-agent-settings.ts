import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sweepStaleTempFiles, writeAtomicFile } from "./review-atomic-file.js";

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
  // Keep an explicit-but-empty tier as an "asked" marker so first-run setup
  // never re-prompts for a tier whose choice was "follow the session".
  // Model pins are kept here; callers must check tracking trust before honoring them.
  return settings;
}

export function readReviewSettingsFile(repoRoot: string): ReviewSettingsFile | undefined {
  return readReviewSettingsFileWithStatus(repoRoot).file;
}

export function getReviewSettingsTracking(repoRoot: string): { tracked: boolean; uncertain: boolean } {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", REVIEW_SETTINGS_RELATIVE_PATH], {
      cwd: repoRoot,
      stdio: "ignore",
      timeout: 15_000,
    });
    return { tracked: true, uncertain: false };
  } catch (error) {
    // `ls-files --error-unmatch` exits 1 when the file is simply untracked.
    // Any other failure (missing git, permissions, transient I/O) must not
    // default to trusted, or a tracked attacker pin would be honored.
    // shortcut: fail-closed as tracked, but mark uncertain so callers can warn
    // instead of silently reporting "tracked".
    if ((error as { status?: number })?.status === 1) return { tracked: false, uncertain: false };
    // Outside a git repo the file cannot be tracked (plain tmpdirs in tests).
    if (!existsSync(join(repoRoot, ".git"))) return { tracked: false, uncertain: false };
    return { tracked: true, uncertain: true };
  }
}

export async function getReviewSettingsTrackingAsync(repoRoot: string): Promise<{ tracked: boolean; uncertain: boolean }> {
  try {
    await execFileAsync("git", ["ls-files", "--error-unmatch", REVIEW_SETTINGS_RELATIVE_PATH], {
      cwd: repoRoot,
      timeout: 15_000,
    });
    return { tracked: true, uncertain: false };
  } catch (error) {
    // Promisified execFile reports the exit code as `code`; sync reports `status`.
    const code = (error as { status?: number; code?: number })?.status
      ?? (error as { status?: number; code?: number })?.code;
    if (code === 1) return { tracked: false, uncertain: false };
    if (!existsSync(join(repoRoot, ".git"))) return { tracked: false, uncertain: false };
    return { tracked: true, uncertain: true };
  }
}

export function isReviewSettingsFileTracked(repoRoot: string): boolean {
  return getReviewSettingsTracking(repoRoot).tracked;
}

// Separate missing (no file) from unreadable (corrupt/permission) so callers can warn instead of silently re-prompting.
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
  const dir = dirname(path);
  sweepStaleTempFiles(dir, `${basename(path)}.tmp-`);
  writeAtomicFile(path, `${JSON.stringify(settings, null, 2)}\n`);
}

export function reviewSettingsSource(
  env: Readonly<Record<string, string | undefined>>,
  file: ReviewSettingsFile | undefined,
  trustedModel = false,
): ReviewSettingsSource {
  if (hasReviewEnvOverrides(env)) return "env";
  // Tracked copies ignore `model:` (see resolveReviewAgentSettings), so a
  // model-only file must not report as a repo source when untrusted.
  // Thinking and explicit asked-markers still apply, so they keep repo source.
  if (!trustedModel && file) {
    const usable = [file.reviewer, file.light].some(
      (tier) => tier !== undefined && (tier.thinking !== undefined || Object.keys(tier).length === 0),
    );
    return usable ? "repo" : "session";
  }
  // Repo file counts when it supplies anything usable: model, thinking, or
  // an explicit asked-marker. The file is intended to stay local-only (kept
  // out of git via .git/info/exclude) — never commit it. Callers pass
  // trustedModel=false for tracked copies so model-only pins report as session.
  if (file?.reviewer !== undefined || file?.light !== undefined) return "repo";
  return "session";
}

export function resolveReviewAgentSettings(
  env: Readonly<Record<string, string | undefined>>,
  currentThinking: string | undefined,
  tier: ReviewAgentTier = "reviewer",
  file?: ReviewSettingsFile,
  trustedModel = false,
): ReviewAgentSettings {
  const modelEnv = tier === "light" ? LIGHT_MODEL_ENV : REVIEWER_MODEL_ENV;
  const thinkingEnv = tier === "light" ? LIGHT_THINKING_ENV : REVIEWER_THINKING_ENV;
  const tierFile = tier === "light" ? file?.light : file?.reviewer;
  // Repo-file model applies only when the caller verified the file is not
  // tracked (isReviewSettingsFileTracked). A tracked copy in a reviewed
  // branch must not pin reviewer models. Defaults to untrusted so a caller
  // that forgets the tracking check cannot honor attacker routing. Env still wins.
  const fileModel = trustedModel && typeof tierFile?.model === "string" && tierFile.model.trim().length > 0
    ? tierFile.model.trim()
    : undefined;
  return {
    model: env[modelEnv]?.trim() || env[REVIEW_MODEL_ENV]?.trim() || fileModel || DEFAULT_REVIEW_MODEL,
    thinking: normalizeReviewThinking(env[thinkingEnv])
      ?? normalizeReviewThinking(env[REVIEW_THINKING_ENV])
      ?? (tierFile?.thinking !== undefined ? normalizeReviewThinking(tierFile.thinking) : undefined)
      ?? normalizeReviewThinking(currentThinking)
      ?? DEFAULT_REVIEW_THINKING,
  };
}

function serializeScopeGuardPath(scopeGuardPath: string) {
  if (!scopeGuardPath.includes(",") && !/[\n\r]/.test(scopeGuardPath)) return scopeGuardPath;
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
