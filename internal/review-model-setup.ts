import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureGitExclude } from "./review-git-exclude.js";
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

function currentSessionModelRef(ctx: ExtensionContext): string | undefined {
  const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  if (typeof model?.provider === "string" && typeof model?.id === "string" && model.id.length > 0) {
    return `${model.provider}/${model.id}`;
  }
  return undefined;
}

// Added: a follow-session thinking choice so first-run setup never pins a level the user didn't pick.
const FOLLOW_SESSION_THINKING_LABEL = "Follow session (/thinking)";

async function promptForReviewModel(ctx: ExtensionContext, title: string): Promise<string | undefined> {
  const inheritLabel = "Session model (inherit)";
  const customLabel = "Type a model id…";
  const options = [inheritLabel];
  const values: Array<string | undefined> = ["inherit"];
  const seen = new Set(values);
  const current = currentSessionModelRef(ctx);
  const scoped = (ctx.scopedModels ?? []).map((entry) => `${entry.model.provider}/${entry.model.id}`);
  for (const candidate of [...(current ? [current] : []), ...scoped]) {
    if (options.length >= 30) break;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    // Reserved labels must stay unique: a model id equal to one would make
    // indexOf resolve the wrong value.
    const label = candidate === inheritLabel || candidate === customLabel
      ? `${candidate} (model)`
      : current !== undefined && candidate === current ? `${candidate} (current session model)` : candidate;
    options.push(label);
    values.push(candidate);
  }
  options.push(customLabel);
  values.push(undefined);
  const picked = await ctx.ui.select(title, options);
  if (picked === undefined) return undefined;
  if (picked === customLabel) {
    const typed = await ctx.ui.input(title, "provider/model-id");
    const trimmed = typed?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return values[options.indexOf(picked)] ?? "inherit";
}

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
      `Review settings file ${REVIEW_SETTINGS_RELATIVE_PATH} is unreadable (corrupt or invalid); setup will re-prompt and the current file is kept as a backup.`,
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
  const missing = tiers.filter((tier) => !reviewTierCoveredByEnv(env, tier) && existing?.[tier] === undefined);
  if (missing.length === 0) return;
  if (!ctx.hasUI) return;
  const file: ReviewSettingsFile = {};
  if (existing?.reviewer !== undefined) file.reviewer = existing.reviewer;
  if (existing?.light !== undefined) file.light = existing.light;
  const askTier = async (tier: ReviewAgentTier): Promise<boolean> => {
    const label = tier === "light" ? "Light lenses" : "Reviewer lenses";
    const model = await promptForReviewModel(ctx, `${label} model`);
    if (model === undefined) return false;
    const thinking = await promptForReviewThinking(ctx, `${label} thinking level`, currentThinking);
    if (thinking === undefined) return false;
    file[tier] = thinking === "follow" ? { model } : { model, thinking };
    return true;
  };
  if (missing.length > 1) {
    const shareOne = await ctx.ui.confirm("Review models", "Use one model and thinking level for all seven review lenses?");
    if (shareOne) {
      const model = await promptForReviewModel(ctx, "Review model");
      if (model === undefined) return;
      const thinking = await promptForReviewThinking(ctx, "Review thinking level", currentThinking);
      if (thinking === undefined) return;
      const settings = thinking === "follow" ? { model } : { model, thinking };
      file.reviewer = { ...settings };
      file.light = { ...settings };
    } else {
      for (const tier of missing) {
        if (!(await askTier(tier))) return;
      }
    }
  } else if (missing[0] !== undefined) {
    if (!(await askTier(missing[0]))) return;
  }
  try {
    if (settingsStatus.status === "unreadable" && settingsStatus.raw !== undefined) {
      // Keep the first backup: repeated corrupt setups must not destroy the original evidence.
      const backupPath = join(repoRoot, ".pi", "code-review-settings.bak.json");
      if (!existsSync(backupPath)) writeFileSync(backupPath, settingsStatus.raw, "utf8");
    }
    writeReviewSettingsFile(repoRoot, file);
    ensureGitExclude(repoRoot);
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
