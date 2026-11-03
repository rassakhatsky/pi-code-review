import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureGitExcludeAsync } from "./review-git-exclude.js";
import {
  findInvalidReviewFileThinking,
  normalizeReviewThinking,
  readReviewSettingsFile,
  readReviewSettingsFileWithStatus,
  resolveReviewAgentSettings,
  reviewSettingsSource,
  reviewTierCoveredByEnv,
  writeReviewSettingsFile,
  REVIEW_SETTINGS_RELATIVE_PATH,
  REVIEW_THINKING_LEVELS,
  type ReviewAgentTier,
  type ReviewSettingsFile,
  type ReviewThinkingLevel,
} from "./review-agent-settings.js";

// Added: a follow-session thinking choice so first-run setup never pins a level the user didn't pick.
const FOLLOW_SESSION_THINKING_LABEL = "Follow session (/thinking)";

async function promptForReviewThinking(
  ctx: ExtensionContext,
  title: string,
  currentThinking: string | undefined,
): Promise<ReviewThinkingLevel | "follow" | undefined> {
  const current = normalizeReviewThinking(currentThinking);
  const levels = current === undefined
    ? [...REVIEW_THINKING_LEVELS]
    : [current, ...REVIEW_THINKING_LEVELS.filter((level) => level !== current)];
  const picked = await ctx.ui.select(title, [FOLLOW_SESSION_THINKING_LABEL, ...levels]);
  if (picked === undefined) return undefined;
  if (picked === FOLLOW_SESSION_THINKING_LABEL) return "follow";
  return normalizeReviewThinking(picked) ?? "follow";
}

export async function ensureReviewModelSetup(
  ctx: ExtensionContext,
  repoRoot: string,
  tiers: readonly ReviewAgentTier[],
  currentThinking: string | undefined,
): Promise<void> {
  const env = process.env;
  const settingsStatus = readReviewSettingsFileWithStatus(repoRoot);
  const existing = settingsStatus.file;
  if (settingsStatus.status === "unreadable" && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file ${REVIEW_SETTINGS_RELATIVE_PATH} is unreadable (corrupt or invalid); setup will re-prompt and replace the current file.`,
      "warning",
    );
  }
  const invalidThinking = findInvalidReviewFileThinking(repoRoot);
  if (invalidThinking.length > 0 && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file has an unrecognized thinking level for ${invalidThinking.join(", ")}; falling back to the session level until fixed.`,
      "warning",
    );
  }
  // A tier with an unrecognized saved thinking level counts as missing so
  // setup re-prompts and overwrites it instead of warning forever.
  const invalidSet = new Set(invalidThinking);
  const missing = tiers.filter((tier) => !reviewTierCoveredByEnv(env, tier) && (existing?.[tier] === undefined || invalidSet.has(tier)));
  if (missing.length === 0) return;
  if (!ctx.hasUI) return;
  const file: ReviewSettingsFile = {};
  if (existing?.reviewer !== undefined) file.reviewer = existing.reviewer;
  if (existing?.light !== undefined) file.light = existing.light;
  // Setup prompts for the thinking level only. The reviewer model is never
  // asked for and never saved: repo files are untrusted routing, so the model
  // always resolves from `PI_REVIEW_*` env or the session (`inherit`).
  const askTier = async (tier: ReviewAgentTier): Promise<boolean> => {
    const label = tier === "light" ? "Light lenses" : "Reviewer lenses";
    const thinking = await promptForReviewThinking(ctx, `${label} thinking level`, currentThinking);
    if (thinking === undefined) return false;
    file[tier] = thinking === "follow" ? {} : { thinking };
    return true;
  };
  if (missing.length > 1) {
    const shareOne = await ctx.ui.confirm("Review models", "Use one thinking level for all seven review lenses?");
    if (shareOne) {
      const thinking = await promptForReviewThinking(ctx, "Review thinking level", currentThinking);
      if (thinking === undefined) return;
      if (thinking === "follow") {
        file.reviewer = {};
        file.light = {};
      } else {
        file.reviewer = { thinking };
        file.light = { thinking };
      }
    } else {
      for (const tier of missing) {
        if (!(await askTier(tier))) return;
      }
    }
  } else if (missing[0] !== undefined) {
    if (!(await askTier(missing[0]))) return;
  }
  try {
    writeReviewSettingsFile(repoRoot, file);
    await ensureGitExcludeAsync(repoRoot);
  } catch (error) {
    ctx.ui.notify(
      `Unable to save review model settings: ${error instanceof Error ? error.message : String(error)}`,
      "warning",
    );
  }
}

export function reviewRoutingNotice(repoRoot: string, currentThinking: string | undefined): string {
  const file = readReviewSettingsFile(repoRoot);
  const source = reviewSettingsSource(process.env, file);
  const reviewer = resolveReviewAgentSettings(process.env, currentThinking, "reviewer", file);
  const light = resolveReviewAgentSettings(process.env, currentThinking, "light", file);
  const where = source === "env" ? "environment" : source === "repo" ? REVIEW_SETTINGS_RELATIVE_PATH : "the session";
  const detail = reviewer.model === light.model && reviewer.thinking === light.thinking
    ? `all lenses ${reviewer.model} / ${reviewer.thinking}`
    : `reviewer ${reviewer.model} / ${reviewer.thinking}, light ${light.model} / ${light.thinking}`;
  return `Review models (${where}): ${detail}.`;
}
