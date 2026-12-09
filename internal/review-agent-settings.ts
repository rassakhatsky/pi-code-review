import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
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

export const REVIEW_FIX_LANDINGS = ["unstaged", "per-fix-commit"] as const;
export type ReviewFixLanding = (typeof REVIEW_FIX_LANDINGS)[number];

export const REVIEW_FIX_SELECTIONS = ["select", "all"] as const;
export type ReviewFixSelection = (typeof REVIEW_FIX_SELECTIONS)[number];

export type ReviewFixSettings = {
  landing?: ReviewFixLanding;
  autoFix?: boolean;
  selection?: ReviewFixSelection;
};

export type ReviewSettingsFile = {
  reviewer?: ReviewTierFileSettings;
  light?: ReviewTierFileSettings;
  fix?: ReviewFixSettings;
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

function normalizeReviewModelPin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  // Model ids are bare ids or provider/model with no whitespace; anything
  // else is a hand-edit error, so drop it like an unrecognized thinking
  // level. Catalogue membership (typos, ambiguous bare ids) is validated at
  // setup/heal time, not here, so offline and empty-catalogue runs keep
  // working and the resolver stays pure.
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeFileTierSettings(value: unknown): ReviewTierFileSettings | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const settings: ReviewTierFileSettings = {};
  const pin = normalizeReviewModelPin(record.model);
  if (pin) settings.model = pin;
  if (typeof record.thinking === "string") {
    const thinking = normalizeReviewThinking(record.thinking);
    if (thinking) settings.thinking = thinking;
  }
  // Keep an explicit-but-empty tier as an "asked" marker so first-run setup
  // never re-prompts for a tier whose choice was "follow the session".
  // Model pins are kept here; callers must check tracking trust before honoring them.
  return settings;
}

export function normalizeReviewFixLanding(value: unknown): ReviewFixLanding | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return (REVIEW_FIX_LANDINGS as readonly string[]).includes(trimmed)
    ? trimmed as ReviewFixLanding
    : undefined;
}

export function normalizeReviewFixSelection(value: unknown): ReviewFixSelection | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return (REVIEW_FIX_SELECTIONS as readonly string[]).includes(trimmed)
    ? trimmed as ReviewFixSelection
    : undefined;
}

export function normalizeReviewFixSettings(value: unknown): ReviewFixSettings | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const settings: ReviewFixSettings = {};
  const landing = normalizeReviewFixLanding(record.landing);
  if (landing) settings.landing = landing;
  if (typeof record.autoFix === "boolean") settings.autoFix = record.autoFix;
  const selection = normalizeReviewFixSelection(record.selection);
  if (selection) settings.selection = selection;
  // Empty fix normalizes to {} but resolves as absent (safe defaults);
  // unlike tiers it does not suppress prompts, only keeps status ok.
  return settings;
}

export function readReviewSettingsFile(repoRoot: string): ReviewSettingsFile | undefined {
  return readReviewSettingsFileWithStatus(repoRoot).file;
}

const reviewTrackingBrand: unique symbol = Symbol("review-settings-tracking");

export type ReviewSettingsTracking =
  | { tracked: true; uncertain: true; reason?: string; readonly [reviewTrackingBrand]: true }
  | { tracked: true; uncertain: false; readonly [reviewTrackingBrand]: true }
  | { tracked: false; uncertain: false; readonly [reviewTrackingBrand]: true };

// Mint a tracking value in tests only; production must use
// getReviewSettingsTrackingAsync so a stale or hardcoded trusted token
// cannot silently honor a tracked model pin.
export function reviewSettingsTrackingForTest(
  tracking:
    | { tracked: true; uncertain: true; reason?: string }
    | { tracked: true; uncertain: false }
    | { tracked: false; uncertain: false },
): ReviewSettingsTracking {
  return { ...tracking, [reviewTrackingBrand]: true as const };
}

export function isTrustedReviewModel(tracking: ReviewSettingsTracking): boolean {
  return !tracking.tracked;
}

export function reviewTrackedModelWarning(
  tracking: ReviewSettingsTracking,
  file: ReviewSettingsFile | undefined,
): string | undefined {
  if (!(file?.reviewer?.model ?? file?.light?.model)) return undefined;
  if (tracking.uncertain) {
    const detail = tracking.reason ? ` (${tracking.reason})` : "";
    return `Could not verify whether ${REVIEW_SETTINGS_RELATIVE_PATH} is tracked in git; ignoring any saved model pin.${detail}`;
  }
  if (tracking.tracked) {
    return "Review settings file is tracked in git; its saved model pin is ignored. Untrack it to use a local model pin.";
  }
  return undefined;
}

export function reviewTrackedFixWarning(
  tracking: ReviewSettingsTracking,
  file: ReviewSettingsFile | undefined,
): string | undefined {
  if (!file?.fix || Object.keys(file.fix).length === 0) return undefined;
  if (tracking.uncertain) {
    const detail = tracking.reason ? ` (${tracking.reason})` : "";
    return `Could not verify whether ${REVIEW_SETTINGS_RELATIVE_PATH} is tracked in git; ignoring any saved fix defaults.${detail}`;
  }
  if (tracking.tracked) {
    return "Review settings file is tracked in git; its saved fix defaults are ignored. Untrack it to use local fix defaults.";
  }
  return undefined;
}

export function resolveReviewFixSettings(
  file: ReviewSettingsFile | undefined,
  tracking: ReviewSettingsTracking,
): ReviewFixSettings | undefined {
  if (!isTrustedReviewModel(tracking)) return undefined;
  if (!file?.fix) return undefined;
  const normalized = normalizeReviewFixSettings(file.fix);
  if (!normalized || Object.keys(normalized).length === 0) return undefined;
  return normalized;
}

export const REVIEW_FIX_LANDING_ENV = "PI_REVIEW_FIX_LANDING";
export const REVIEW_FIX_AUTO_ENV = "PI_REVIEW_FIX_AUTO";
export const REVIEW_FIX_SELECTION_ENV = "PI_REVIEW_FIX_SELECTION";

export function normalizeReviewFixLandingEnv(value: string | undefined): ReviewFixLanding | undefined {
  return normalizeReviewFixLanding(value?.trim().toLowerCase());
}

export function normalizeReviewFixAutoEnv(value: string | undefined): boolean | undefined {
  const normalized = value?.trim();
  if (normalized === "1") return true;
  if (normalized === "0") return false;
  return undefined;
}

export function normalizeReviewFixSelectionEnv(value: string | undefined): ReviewFixSelection | undefined {
  return normalizeReviewFixSelection(value?.trim().toLowerCase());
}

export function collectInvalidReviewFixEnvWarnings(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const warnings: string[] = [];
  const rawLanding = env[REVIEW_FIX_LANDING_ENV];
  if (rawLanding?.trim() && normalizeReviewFixLandingEnv(rawLanding) === undefined) {
    warnings.push(`Ignoring invalid ${REVIEW_FIX_LANDING_ENV}="${rawLanding.trim()}" (expected "unstaged" or "per-fix-commit").`);
  }
  const rawAuto = env[REVIEW_FIX_AUTO_ENV];
  if (rawAuto?.trim() && normalizeReviewFixAutoEnv(rawAuto) === undefined) {
    warnings.push(`Ignoring invalid ${REVIEW_FIX_AUTO_ENV}="${rawAuto.trim()}" (expected "0" or "1").`);
  }
  const rawSelection = env[REVIEW_FIX_SELECTION_ENV];
  if (rawSelection?.trim() && normalizeReviewFixSelectionEnv(rawSelection) === undefined) {
    warnings.push(`Ignoring invalid ${REVIEW_FIX_SELECTION_ENV}="${rawSelection.trim()}" (expected "select" or "all").`);
  }
  return warnings;
}

export type ReviewFixDefaults = {
  landing: ReviewFixLanding;
  landingConfigured: boolean;
  autoFix: boolean;
  selection: ReviewFixSelection;
};

export function resolveReviewFixDefaults(
  env: Readonly<Record<string, string | undefined>>,
  file: ReviewSettingsFile | undefined,
  tracking: ReviewSettingsTracking,
): ReviewFixDefaults {
  const envLanding = normalizeReviewFixLandingEnv(env[REVIEW_FIX_LANDING_ENV]);
  const envAuto = normalizeReviewFixAutoEnv(env[REVIEW_FIX_AUTO_ENV]);
  const envSelection = normalizeReviewFixSelectionEnv(env[REVIEW_FIX_SELECTION_ENV]);
  const fileFix = resolveReviewFixSettings(file, tracking);
  const landing = envLanding ?? fileFix?.landing ?? "unstaged";
  const autoFix = envAuto ?? fileFix?.autoFix ?? false;
  const selection = envSelection ?? fileFix?.selection ?? "select";
  return {
    landing,
    landingConfigured: envLanding !== undefined || fileFix?.landing !== undefined,
    autoFix,
    selection,
  };
}

// Per-key provenance for the fix answers. A single label cannot
// represent env-pinned landing with a file-backed auto-fix, so mixed origins
// report as "mixed" instead of claiming one source for all.
export type ReviewFixSource = "environment" | "repo" | "session" | "mixed";

export function reviewFixSource(
  env: Readonly<Record<string, string | undefined>>,
  file: ReviewSettingsFile | undefined,
  tracking: ReviewSettingsTracking,
): ReviewFixSource {
  const fileFix = resolveReviewFixSettings(file, tracking);
  const sources = [
    normalizeReviewFixLandingEnv(env[REVIEW_FIX_LANDING_ENV]) !== undefined ? "environment" : fileFix?.landing !== undefined ? "repo" : "session",
    normalizeReviewFixAutoEnv(env[REVIEW_FIX_AUTO_ENV]) !== undefined ? "environment" : fileFix?.autoFix !== undefined ? "repo" : "session",
    normalizeReviewFixSelectionEnv(env[REVIEW_FIX_SELECTION_ENV]) !== undefined ? "environment" : fileFix?.selection !== undefined ? "repo" : "session",
  ] as const;
  if (sources.every((source) => source === "environment")) return "environment";
  if (sources.every((source) => source === "repo")) return "repo";
  if (sources.every((source) => source === "session")) return "session";
  return "mixed";
}

export function reviewFixEnvCoverage(env: Readonly<Record<string, string | undefined>>): {
  landing: boolean;
  auto: boolean;
  selection: boolean;
} {
  return {
    landing: normalizeReviewFixLandingEnv(env[REVIEW_FIX_LANDING_ENV]) !== undefined,
    auto: normalizeReviewFixAutoEnv(env[REVIEW_FIX_AUTO_ENV]) !== undefined,
    selection: normalizeReviewFixSelectionEnv(env[REVIEW_FIX_SELECTION_ENV]) !== undefined,
  };
}

export async function getReviewSettingsTrackingAsync(repoRoot: string): Promise<ReviewSettingsTracking> {
  try {
    await execFileAsync("git", ["ls-files", "--error-unmatch", REVIEW_SETTINGS_RELATIVE_PATH], {
      cwd: repoRoot,
      timeout: 15_000,
    });
    return { tracked: true, uncertain: false, [reviewTrackingBrand]: true as const };
  } catch (error) {
    // Promisified execFile reports the exit code as `code`; sync reports `status`.
    const code = (error as { status?: number | string; code?: number | string })?.status
      ?? (error as { status?: number | string; code?: number | string })?.code;
    if (code === 1) return { tracked: false, uncertain: false, [reviewTrackingBrand]: true as const };
    if (!existsSync(join(repoRoot, ".git"))) return { tracked: false, uncertain: false, [reviewTrackingBrand]: true as const };
    const reason = error instanceof Error ? error.message : String(error);
    return { tracked: true, uncertain: true, reason, [reviewTrackingBrand]: true as const };
  }
}

// Separate missing (no file) from unreadable (corrupt/permission) so callers can warn instead of silently re-prompting.
export function readReviewSettingsFileWithStatus(repoRoot: string): {
  status: "missing" | "ok" | "unreadable";
  file?: ReviewSettingsFile;
  record?: Record<string, unknown>;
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
    return { status: "unreadable" };
  }
  if (typeof parsed !== "object" || parsed === null) return { status: "unreadable" };
  const record = parsed as Record<string, unknown>;
  const file: ReviewSettingsFile = {};
  const reviewer = normalizeFileTierSettings(record.reviewer);
  const light = normalizeFileTierSettings(record.light);
  const fix = normalizeReviewFixSettings(record.fix);
  if (reviewer) file.reviewer = reviewer;
  if (light) file.light = light;
  if (fix) file.fix = fix;
  if (file.reviewer === undefined && file.light === undefined && file.fix === undefined) return { status: "unreadable", record };
  return { status: "ok", file, record };
}

function findInvalidReviewTierField(
  record: Readonly<Record<string, unknown>> | undefined,
  field: "model" | "thinking",
  isValid: (value: string) => boolean,
): string[] {
  if (record === undefined) return [];
  const invalid: string[] = [];
  for (const tier of ["reviewer", "light"] as const) {
    const entry = record[tier];
    if (typeof entry !== "object" || entry === null) continue;
    const value = (entry as Record<string, unknown>)[field];
    if (typeof value === "string" && value.trim().length > 0 && !isValid(value)) {
      invalid.push(tier);
    }
  }
  return invalid;
}

/** Invalid model, thinking, and fix values from one parsed settings record. */
export function findInvalidReviewFields(record: Readonly<Record<string, unknown>> | undefined): {
  thinking: string[];
  model: string[];
  fix: string[];
} {
  return {
    thinking: findInvalidReviewTierField(record, "thinking", (value) => normalizeReviewThinking(value) !== undefined),
    model: findInvalidReviewTierField(record, "model", (value) => normalizeReviewModelPin(value) !== undefined),
    fix: findInvalidReviewFixFields(record?.fix),
  };
}

function readReviewSettingsRecord(repoRoot: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH), "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Tier names whose saved model value is a non-empty string no pin normalizes. */
export function findInvalidReviewFileModel(repoRoot: string): string[] {
  return findInvalidReviewTierField(readReviewSettingsRecord(repoRoot), "model", (value) => normalizeReviewModelPin(value) !== undefined);
}

/** Tier names whose saved thinking value is a non-empty string no level normalizes. */
export function findInvalidReviewFileThinking(repoRoot: string): string[] {
  return findInvalidReviewTierField(readReviewSettingsRecord(repoRoot), "thinking", (value) => normalizeReviewThinking(value) !== undefined);
}

/** Fix field names whose saved value no fix normalizer accepts. */
export function findInvalidReviewFixFields(fixValue: unknown): string[] {
  if (fixValue === undefined) return [];
  if (typeof fixValue !== "object" || fixValue === null || Array.isArray(fixValue)) return ["fix"];
  const record = fixValue as Record<string, unknown>;
  const invalid: string[] = [];
  if ("autoFix" in record && typeof record.autoFix !== "boolean") invalid.push("autoFix");
  if ("landing" in record && normalizeReviewFixLanding(record.landing) === undefined) invalid.push("landing");
  if ("selection" in record && normalizeReviewFixSelection(record.selection) === undefined) invalid.push("selection");
  for (const key of Object.keys(record)) {
    if (key !== "autoFix" && key !== "landing" && key !== "selection") invalid.push(key);
  }
  return invalid;
}

/** Fix field names with malformed saved values in the repo file. */
export function findInvalidReviewFileFix(repoRoot: string): string[] {
  return findInvalidReviewFixFields(readReviewSettingsRecord(repoRoot)?.fix);
}

export function writeReviewSettingsFile(repoRoot: string, settings: ReviewSettingsFile): void {
  const path = join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  const dir = dirname(path);
  sweepStaleTempFiles(dir, `${basename(path)}.tmp-`);
  writeAtomicFile(path, `${JSON.stringify(settings, null, 2)}\n`);
}

export function deleteReviewSettingsFile(repoRoot: string): boolean {
  const path = join(repoRoot, REVIEW_SETTINGS_RELATIVE_PATH);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function reviewSettingsSource(
  env: Readonly<Record<string, string | undefined>>,
  file: ReviewSettingsFile | undefined,
  tracking: ReviewSettingsTracking,
): ReviewSettingsSource {
  if (hasReviewEnvOverrides(env)) return "env";
  const trustedModel = isTrustedReviewModel(tracking);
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
  // out of git via .git/info/exclude) — never commit it. Callers must pass
  // the tracking result from getReviewSettingsTrackingAsync (untrusted when
  // tracked) so model-only pins report as session.
  if (file?.reviewer !== undefined || file?.light !== undefined) return "repo";
  return "session";
}

export function resolveReviewAgentSettings(
  env: Readonly<Record<string, string | undefined>>,
  currentThinking: string | undefined,
  tier: ReviewAgentTier = "reviewer",
  file: ReviewSettingsFile | undefined,
  tracking: ReviewSettingsTracking,
): ReviewAgentSettings {
  const modelEnv = tier === "light" ? LIGHT_MODEL_ENV : REVIEWER_MODEL_ENV;
  const thinkingEnv = tier === "light" ? LIGHT_THINKING_ENV : REVIEWER_THINKING_ENV;
  const tierFile = tier === "light" ? file?.light : file?.reviewer;
  // Repo-file model applies only when tracking shows the file is not
  // tracked (getReviewSettingsTrackingAsync). A tracked copy in a reviewed
  // branch must not pin reviewer models. Taking the tracking object (not a
  // boolean) keeps the trust check from drifting from its provenance. Env still wins.
  // Shape alone is normalized here; catalogue membership is validated at
  // setup/heal time so offline and empty-catalogue runs keep working.
  const trustedModel = isTrustedReviewModel(tracking);
  const fileModel = trustedModel ? normalizeReviewModelPin(tierFile?.model) : undefined;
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
