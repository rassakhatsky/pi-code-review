import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureGitExcludeAsync } from "./review-git-exclude.js";
import { promptFilterableModelSelection } from "./review-model-select.js";
import {
  collectInvalidReviewFixEnvWarnings,
  deleteReviewSettingsFile,
  findInvalidReviewFields,
  getReviewSettingsTrackingAsync,
  isTrustedReviewModel,
  normalizeReviewThinking,
  readReviewSettingsFile,
  readReviewSettingsFileWithStatus,
  resolveReviewAgentSettings,
  resolveReviewFixDefaults,
  reviewFixEnvCoverage,
  reviewFixSource,
  reviewSettingsSource,
  reviewTierCoveredByEnv,
  reviewTrackedFixWarning,
  reviewTrackedModelWarning,
  writeReviewSettingsFile,
  REVIEW_SETTINGS_RELATIVE_PATH,
  REVIEW_THINKING_LEVELS,
  type ReviewAgentTier,
  type ReviewFixLanding,
  type ReviewFixSelection,
  type ReviewSettingsFile,
  type ReviewThinkingLevel,
} from "./review-agent-settings.js";

// Added: a follow-session thinking choice so first-run setup never pins a level the user didn't pick.
const FOLLOW_SESSION_THINKING_LABEL = "Follow session (/thinking)";

export const REVIEW_MODEL_INHERIT_ID = "inherit";

export const REVIEW_SETUP_GATE_CHOICES = [
  "Keep current",
  "Edit one setting",
  "Update values",
  "Reset to inherit (delete file)",
] as const;

export const REVIEW_FIX_LANDING_OPTIONS = ["Leave fixes unstaged", "Commit each fix as you go"] as const;
export const REVIEW_FIX_AUTO_OPTIONS = ["Off", "On"] as const;
export const REVIEW_FIX_SELECTION_OPTIONS = ["Select findings interactively", "Always apply all findings"] as const;

export type ReviewModelSetupResult = "saved" | "reset" | "kept" | "no-change" | "save-error";

// Minimal structural view of a catalogue entry: only what setup needs to
// offer models and their supported thinking levels.
export type ReviewModelLike = {
  id: string;
  provider: string;
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<ReviewThinkingLevel, string | null>>;
};

function reviewModelLabel(model: ReviewModelLike): string {
  return `${model.provider}/${model.id}`;
}

function isThinkingLevelSupported(model: ReviewModelLike, level: ReviewThinkingLevel): boolean {
  const mapped = model.thinkingLevelMap?.[level];
  if (mapped === null) return false;
  if (level === "xhigh" || level === "max") return mapped !== undefined;
  return true;
}

export function thinkingLevelsForModel(model?: ReviewModelLike): ReviewThinkingLevel[] {
  if (!model) return [...REVIEW_THINKING_LEVELS];
  if (!model.reasoning) return ["off"];
  const levels = REVIEW_THINKING_LEVELS.filter((level) => isThinkingLevelSupported(model, level));
  // Degraded catalogue entry (zero usable levels, e.g. upstream bug or
  // sanitized malformed values): offer the full list instead of silently
  // degrading to off-only. Callers warn via ctx.ui when prompting.
  if (levels.length > 0) return levels;
  return [...REVIEW_THINKING_LEVELS];
}

/** True when a reasoning model reports zero usable thinking levels (broken catalogue entry). */
export function isThinkingLevelsDegraded(model?: ReviewModelLike): boolean {
  return !!model && model.reasoning && REVIEW_THINKING_LEVELS.every((level) => !isThinkingLevelSupported(model, level));
}

function sanitizeReviewModelCandidate(candidate: unknown): { model: ReviewModelLike; sanitized: boolean } | undefined {
  const model = candidate as Partial<ReviewModelLike> | null | undefined;
  if (!model || typeof model.id !== "string" || typeof model.provider !== "string" || typeof model.reasoning !== "boolean") {
    return undefined;
  }
  let entry: ReviewModelLike = {
    id: model.id,
    provider: model.provider,
    reasoning: model.reasoning,
    ...(model.thinkingLevelMap !== undefined ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
  };
  let sanitized = false;
  const map = model.thinkingLevelMap;
  if (map !== undefined) {
    if (typeof map !== "object" || map === null || Array.isArray(map)) {
      entry = { ...entry, thinkingLevelMap: undefined };
      sanitized = true;
    } else {
      const clean: Partial<Record<ReviewThinkingLevel, string | null>> = {};
      let dirty = false;
      for (const [key, value] of Object.entries(map)) {
        if (!(REVIEW_THINKING_LEVELS as readonly string[]).includes(key)) {
          dirty = true;
          continue;
        }
        if (typeof value === "string" || value === null) {
          (clean as Record<string, string | null>)[key] = value;
        } else {
          dirty = true;
          (clean as Record<string, string | null>)[key] = null;
        }
      }
      if (dirty) {
        entry = { ...entry, thinkingLevelMap: clean };
        sanitized = true;
      }
    }
  }
  return { model: entry, sanitized };
}

// Same catalogue `/models` shows: scoped set when the session narrows it,
// else every available model. Sorted for a stable prompt order. Pure: collects
// load warnings for the caller to emit on the prompt path, so no-op runs stay silent.
function listReviewModelOptions(ctx: ExtensionContext): { ids: string[]; byId: Map<string, ReviewModelLike>; warnings: string[] } {
  const byId = new Map<string, ReviewModelLike>();
  const warnings: string[] = [];
  const scoped = ctx.scopedModels ?? [];
  let loadWarned = false;
  let skipped = 0;
  let sanitized = 0;
  const models: readonly unknown[] = scoped.length > 0
    ? scoped.map((entry) => (entry as { model?: unknown }).model)
    : (() => {
      try {
        return (ctx.modelRegistry?.getAvailable() ?? []) as readonly unknown[];
      } catch (error) {
        loadWarned = true;
        warnings.push(`Unable to load model catalogue (${error instanceof Error ? error.message : String(error)}); offering inherit only.`);
        return [];
      }
    })();
  for (const candidate of models) {
    const cleaned = sanitizeReviewModelCandidate(candidate);
    if (!cleaned) {
      skipped += 1;
      continue;
    }
    if (cleaned.sanitized) sanitized += 1;
    const entry = cleaned.model;
    const label = reviewModelLabel(entry);
    if (!byId.has(label) && !byId.has(entry.id)) byId.set(label, entry);
  }
  const ids = [REVIEW_MODEL_INHERIT_ID, ...[...byId.keys()].sort()];
  if (skipped > 0) {
    warnings.push(`Skipped ${skipped} malformed model catalogue entries; offering the remaining models only.`);
  }
  if (sanitized > 0) {
    warnings.push(`Cleaned ${sanitized} models with invalid thinking-level entries; malformed levels are ignored or treated as unsupported.`);
  }
  if (byId.size === 0 && !loadWarned) {
    warnings.push(`Model catalogue empty or no usable entries; offering inherit only.`);
  }
  return { ids, byId, warnings };
}

function notifyReviewCatalogueWarnings(ctx: ExtensionContext, catalogue: { warnings: string[] }): void {
  if (!ctx.hasUI) return;
  for (const warning of catalogue.warnings) ctx.ui.notify(warning, "warning");
}

type ReviewModelLookup = { kind: "found"; model: ReviewModelLike } | { kind: "ambiguous" } | { kind: "unknown" };

function lookupReviewModel(byId: Map<string, ReviewModelLike>, id: string): ReviewModelLookup {
  const direct = byId.get(id);
  if (direct) return { kind: "found", model: direct };
  const matches = [...byId.values()].filter((model) => model.id === id);
  // Ambiguous bare ids must not silently pick one provider: require the
  // qualified provider/model id instead.
  if (matches.length === 1 && matches[0]) return { kind: "found", model: matches[0] };
  return matches.length > 1 ? { kind: "ambiguous" } : { kind: "unknown" };
}

// Shared fresh-save guard mirrors askTier; centralize so one path
// cannot drift to persist an off-list or ambiguous bare-id pin.
type FreshReviewModel = { kind: "inherit" } | { kind: "valid"; model: ReviewModelLike } | { kind: "invalid" };
function validateFreshReviewModel(
  ctx: ExtensionContext,
  byId: Map<string, ReviewModelLike>,
  model: string,
  forTier?: string,
): FreshReviewModel {
  if (model === REVIEW_MODEL_INHERIT_ID) return { kind: "inherit" };
  const lookup = lookupReviewModel(byId, model);
  if (lookup.kind === "found") return { kind: "valid", model: lookup.model };
  const suffix = forTier ? ` for ${forTier}.` : `.`;
  if (lookup.kind === "ambiguous") ctx.ui.notify(`Review model "${model}" is ambiguous; use provider/model instead of a bare id.`, "warning");
  else ctx.ui.notify(`Review model "${model}" is not in the model catalogue; setup made no changes${suffix}`, "warning");
  return { kind: "invalid" };
}

function promptLevelsForValidated(
  validated: Exclude<FreshReviewModel, { kind: "invalid" }>,
  currentThinking: string | undefined,
  sessionModel?: ReviewModelLike,
): readonly ReviewThinkingLevel[] {
  if (validated.kind === "inherit") {
    if (sessionModel) return thinkingLevelsForModel(sessionModel);
    if (normalizeReviewThinking(currentThinking) === "off") return ["off"];
    return thinkingLevelsForModel(undefined);
  }
  return thinkingLevelsForModel(validated.model);
}

function warnIfDegraded(ctx: ExtensionContext, model: string, resolvedModel: ReviewModelLike | undefined): void {
  if (isThinkingLevelsDegraded(resolvedModel)) {
    ctx.ui.notify(`Model ${model} reports no usable thinking levels; offering the full list.`, "warning");
  }
}

async function promptForReviewModel(
  ctx: ExtensionContext,
  title: string,
  options: string[],
): Promise<string | undefined> {
  const picked = await promptFilterableModelSelection(ctx, title, options);
  if (picked === undefined) return undefined;
  const trimmed = picked.trim();
  return trimmed ? trimmed : undefined;
}

async function promptForReviewThinking(
  ctx: ExtensionContext,
  title: string,
  currentThinking: string | undefined,
  levels: readonly ReviewThinkingLevel[] = REVIEW_THINKING_LEVELS,
): Promise<ReviewThinkingLevel | "follow" | undefined> {
  const current = normalizeReviewThinking(currentThinking);
  const ordered = current !== undefined && (levels as readonly string[]).includes(current)
    ? [current, ...levels.filter((level) => level !== current)]
    : [...levels];
  // Following the session is only offered when the session level
  // is usable by the chosen model; otherwise follow would save an empty
  // thinking that later resolves to an unsupported level (e.g. plain + high).
  const followAvailable = current === undefined || (levels as readonly string[]).includes(current);
  const picked = await ctx.ui.select(title, followAvailable ? [FOLLOW_SESSION_THINKING_LABEL, ...ordered] : [...ordered]);
  if (picked === undefined) return undefined;
  if (picked === FOLLOW_SESSION_THINKING_LABEL) return "follow";
  // An unrecognized pick collapses to follow-session instead of cancelling setup.
  return normalizeReviewThinking(picked) ?? "follow";
}

export function formatReviewFixSummary(
  landing: ReviewFixLanding,
  autoFix: boolean,
  selection: ReviewFixSelection,
): string {
  return `${landing} / auto-fix ${autoFix ? "on" : "off"} / selection ${selection}`;
}

async function promptForReviewFixLanding(
  ctx: ExtensionContext,
  currentLanding: ReviewFixLanding,
): Promise<ReviewFixLanding | undefined> {
  const unstagedLabel = REVIEW_FIX_LANDING_OPTIONS[0];
  const commitLabel = REVIEW_FIX_LANDING_OPTIONS[1];
  const ordered = currentLanding === "per-fix-commit" ? [commitLabel, unstagedLabel] : [unstagedLabel, commitLabel];
  const picked = await ctx.ui.select("Review fix landing", [...ordered]);
  if (picked === undefined) return undefined;
  if (picked === commitLabel) return "per-fix-commit";
  if (picked === unstagedLabel) return "unstaged";
  return undefined;
}

async function promptForReviewFixAuto(
  ctx: ExtensionContext,
  currentAutoFix: boolean,
): Promise<boolean | undefined> {
  const onLabel = REVIEW_FIX_AUTO_OPTIONS[1];
  const offLabel = REVIEW_FIX_AUTO_OPTIONS[0];
  const ordered = currentAutoFix ? [onLabel, offLabel] : [offLabel, onLabel];
  const picked = await ctx.ui.select("Review auto-fix after review", [...ordered]);
  if (picked === undefined) return undefined;
  if (picked === onLabel) return true;
  if (picked === offLabel) return false;
  return undefined;
}

async function promptForReviewFixSelection(
  ctx: ExtensionContext,
  currentSelection: ReviewFixSelection,
): Promise<ReviewFixSelection | undefined> {
  const selectLabel = REVIEW_FIX_SELECTION_OPTIONS[0];
  const allLabel = REVIEW_FIX_SELECTION_OPTIONS[1];
  const ordered = currentSelection === "all" ? [allLabel, selectLabel] : [selectLabel, allLabel];
  const picked = await ctx.ui.select("Review --fix finding selection", [...ordered]);
  if (picked === undefined) return undefined;
  if (picked === allLabel) return "all";
  if (picked === selectLabel) return "select";
  return undefined;
}

export async function ensureReviewModelSetup(
  ctx: ExtensionContext,
  repoRoot: string,
  tiers: readonly ReviewAgentTier[],
  currentThinking: string | undefined,
  forceReprompt = false,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReviewModelSetupResult> {
  const settingsStatus = readReviewSettingsFileWithStatus(repoRoot);
  const existing = settingsStatus.file;
  if (settingsStatus.status === "unreadable" && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file ${REVIEW_SETTINGS_RELATIVE_PATH} is unreadable (corrupt or invalid); setup will re-prompt and replace the current file.`,
      "warning",
    );
  }
  const invalid = findInvalidReviewFields(settingsStatus.record);
  const invalidThinking = invalid.thinking;
  if (invalidThinking.length > 0 && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file has an unrecognized thinking level for ${invalidThinking.join(", ")}; falling back to the session level until fixed.`,
      "warning",
    );
  }
  const invalidModel = invalid.model;
  if (invalidModel.length > 0 && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file has an unrecognized model for ${invalidModel.join(", ")}; setup will re-prompt for it.`,
      "warning",
    );
  }
  const invalidFix = invalid.fix;
  if (invalidFix.length > 0 && ctx.hasUI) {
    ctx.ui.notify(
      `Review settings file has unrecognized fix defaults for ${invalidFix.join(", ")}; falling back to safe defaults until fixed.`,
      "warning",
    );
  }
  const tracking = await getReviewSettingsTrackingAsync(repoRoot);
  const trustedModel = isTrustedReviewModel(tracking);
  const trackingWarning = reviewTrackedModelWarning(tracking, existing);
  if (trackingWarning && ctx.hasUI) {
    ctx.ui.notify(trackingWarning, "warning");
  }
  const fixTrackingWarning = reviewTrackedFixWarning(tracking, existing);
  if (fixTrackingWarning && ctx.hasUI) {
    ctx.ui.notify(fixTrackingWarning, "warning");
  }
  if (ctx.hasUI) {
    for (const warning of collectInvalidReviewFixEnvWarnings(env)) {
      ctx.ui.notify(warning, "warning");
    }
  }
  // --config with a readable file offers Keep / Update / Reset first so a
  // re-run never clobbers a good config and reset (delete file) restores
  // session-follow without hand-deleting. Model missing keys already resolve to
  // the session via resolveReviewAgentSettings, so reset just deletes.
  // Fix keys share the same gate: Keep preserves them, Update re-prompts
  // them below, Reset deletes the file so models follow the session again
  // and fix answers fall back to safe defaults.
  let configUpdate = false;
  let editOneSetting = false;
  if (forceReprompt && ctx.hasUI) {
    if (settingsStatus.status === "ok" && existing) {
      // Always offer the gate when a file exists: env-pinned tiers need no
      // tier prompt, but fix Update/Reset must stay available.
      const summarize = (tier: ReviewAgentTier): string =>
        `${tier} ${existing[tier]?.model ?? "inherit"} / ${existing[tier]?.thinking ?? "follow-session"}`;
      const fixDefaults = resolveReviewFixDefaults(env, existing, tracking);
      const fixSummary = `fix ${formatReviewFixSummary(fixDefaults.landing, fixDefaults.autoFix, fixDefaults.selection)}`;
      const [KEEP_CURRENT, EDIT_ONE_SETTING, UPDATE_VALUES, RESET_TO_INHERIT] = REVIEW_SETUP_GATE_CHOICES;
      const choice = await ctx.ui.select(
        `Review setup - current: ${tiers.map(summarize).join(", ")}, ${fixSummary} (model keys follow the session; fix keys follow safe defaults)`,
        [...REVIEW_SETUP_GATE_CHOICES],
      );
      if (choice === undefined) return "no-change";
      if (choice === KEEP_CURRENT) return "kept";
      // Unknown results return no-change instead of Update so an unexpected
      // select value can never clobber a good config.
      if (choice !== EDIT_ONE_SETTING && choice !== UPDATE_VALUES && choice !== RESET_TO_INHERIT) return "no-change";
      if (choice === RESET_TO_INHERIT) {
        try {
          deleteReviewSettingsFile(repoRoot);
        } catch (error) {
          ctx.ui.notify(
            `Unable to reset review model settings: ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
          return "save-error";
        }
        return "reset";
      }
      if (choice === EDIT_ONE_SETTING) {
        editOneSetting = true;
      } else {
        configUpdate = true;
      }
    } else {
      // Missing or unreadable file under --config: prompt unpinned fix
      // defaults too so users do not need a second --config run (or get
      // locked out when model tiers are env-pinned).
      configUpdate = true;
    }
  }
  // A tier with an unrecognized saved thinking or model level counts as missing so
  // setup re-prompts and overwrites it instead of warning forever.
  // --config forces a re-prompt of every tier the environment does not pin
  // (env always wins, so prompting for an env-pinned tier would mislead).
  const invalidSet = new Set([...invalidThinking, ...invalidModel]);
  const missing = editOneSetting
    ? []
    : forceReprompt
      ? tiers.filter((tier) => !reviewTierCoveredByEnv(env, tier))
      : tiers.filter((tier) => !reviewTierCoveredByEnv(env, tier) && (existing?.[tier] === undefined || invalidSet.has(tier)));
  // Single catalogue snapshot per setup call so heal-vs-prompt cannot skew on a flaky registry.
  // Load stays silent; warnings emit once below, only when prompting will happen.
  let catalogue: { ids: string[]; byId: Map<string, ReviewModelLike>; warnings: string[] } | undefined;
  const getCatalogue = () => (catalogue ??= listReviewModelOptions(ctx));
  // Heal unknown saved models even when other tiers are missing, so a typo
  // in one tier does not persist because another tier prompted first.
  // Skip when the catalogue failed to load (empty byId): every saved pin
  // would look unknown against an inherit-only snapshot and clobber valid config.
  if (!editOneSetting && trustedModel && existing && ctx.hasUI) {
    const needsModelCheck = tiers.filter(
      (tier) => !reviewTierCoveredByEnv(env, tier) && existing[tier]?.model && !missing.includes(tier),
    );
    if (needsModelCheck.length > 0) {
      const { byId } = getCatalogue();
      if (byId.size > 0) {
        const unknown: ReviewAgentTier[] = [];
        const ambiguous: ReviewAgentTier[] = [];
        const unsupported: ReviewAgentTier[] = [];
        const degraded: ReviewAgentTier[] = [];
        for (const tier of needsModelCheck) {
          const saved = existing[tier]?.model?.trim() ?? "";
          if (!saved || saved === REVIEW_MODEL_INHERIT_ID) continue;
          const lookup = lookupReviewModel(byId, saved);
          if (lookup.kind !== "found") {
            if (lookup.kind === "ambiguous") ambiguous.push(tier);
            else unknown.push(tier);
            continue;
          }
          if (isThinkingLevelsDegraded(lookup.model)) degraded.push(tier);
          const savedThinking = existing[tier]?.thinking;
          const levels = thinkingLevelsForModel(lookup.model);
          // Model→levels coupling: re-prompt stale pair (e.g. non-reasoning + high).
          // Follow-session (no saved thinking) resolves to currentThinking, so flag it when the session level is unusable.
          if (savedThinking) {
            if (!levels.includes(savedThinking)) {
              unsupported.push(tier);
            }
          } else {
            const normalizedCurrent = normalizeReviewThinking(currentThinking);
            if (normalizedCurrent && !levels.includes(normalizedCurrent)) {
              unsupported.push(tier);
            }
          }
        }
        if (unknown.length > 0) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Review settings file has an unrecognized model for ${unknown.join(", ")}; setup will re-prompt for it.`,
              "warning",
            );
          }
          // Fall through to prompt by treating unknown tiers as missing.
          missing.push(...unknown.filter((t) => !missing.includes(t)));
        }
        if (ambiguous.length > 0) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Review settings file has an ambiguous model for ${ambiguous.join(", ")}; use provider/model instead of a bare id.`,
              "warning",
            );
          }
          missing.push(...ambiguous.filter((t) => !missing.includes(t)));
        }
        if (unsupported.length > 0) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Review settings file has an unsupported thinking level for ${unsupported.join(", ")}; setup will re-prompt for it.`,
              "warning",
            );
          }
          missing.push(...unsupported.filter((t) => !missing.includes(t)));
        }
        if (degraded.length > 0 && ctx.hasUI) {
          ctx.ui.notify(
            `Review settings file uses a model with no usable thinking levels for ${degraded.join(", ")}; proceeding with the saved thinking level.`,
            "warning",
          );
        }
      }
    }
  }
  const sessionModel = sanitizeReviewModelCandidate(ctx.model)?.model;
  // Heal inherit plus explicit thinking that the session model cannot support
  // (or conservatively heal non-off when the session is off and ctx.model is
  // unavailable). Follow and explicit off stay safe and never re-prompt.
  // Only files we own are healed: tracked or uncertain copies stay silent.
  if (!editOneSetting && existing && ctx.hasUI && (sessionModel !== undefined || normalizeReviewThinking(currentThinking) === "off")) {
    const supportedForInherit: readonly ReviewThinkingLevel[] = sessionModel ? thinkingLevelsForModel(sessionModel) : ["off"];
    const inheritTiers = tiers.filter((tier) => {
      if (reviewTierCoveredByEnv(env, tier) || missing.includes(tier)) return false;
      if (!trustedModel) return false;
      const savedModel = existing[tier]?.model?.trim() ?? "";
      if (savedModel && savedModel !== REVIEW_MODEL_INHERIT_ID) return false;
      const savedThinking = existing[tier]?.thinking;
      return !!savedThinking && savedThinking !== "off" && !invalidSet.has(tier);
    });
    if (inheritTiers.length > 0 && isThinkingLevelsDegraded(sessionModel)) {
      ctx.ui.notify(
        `Review settings file uses a model with no usable thinking levels for ${inheritTiers.join(", ")}; proceeding with the saved thinking level.`,
        "warning",
      );
    }
    const inheritUnsupported = inheritTiers.filter((tier) => {
      const savedThinking = existing[tier]?.thinking;
      return !!savedThinking && !supportedForInherit.includes(savedThinking);
    });
    if (inheritUnsupported.length > 0) {
      ctx.ui.notify(
        `Review settings file has an unsupported thinking level for ${inheritUnsupported.join(", ")}; setup will re-prompt for it.`,
        "warning",
      );
      missing.push(...inheritUnsupported.filter((t) => !missing.includes(t)));
    }
  }
  if (missing.length === 0 && !configUpdate && !editOneSetting) return "no-change";
  if (!ctx.hasUI) return "no-change";
  if (missing.length > 0) notifyReviewCatalogueWarnings(ctx, getCatalogue());
  const file: ReviewSettingsFile = {};
  if (existing?.reviewer !== undefined) file.reviewer = existing.reviewer;
  if (existing?.light !== undefined) file.light = existing.light;
  // Fix keys ride along untouched: tier prompts never drop them, and only
  // the --config Update fix prompts below overwrite them.
  if (existing?.fix !== undefined) file.fix = { ...existing.fix };
  // Setup prompts for model (from the same catalogue `/models` shows) and
  // thinking level per tier and saves both to the local-only repo file.
  // Env still wins at resolve time, which is how CI pins models headlessly.
  const askTier = async (
    tier: ReviewAgentTier,
    options: string[],
    byId: Map<string, ReviewModelLike>,
  ): Promise<boolean> => {
    const label = tier === "light" ? "Light lenses" : "Reviewer lenses";
    const model = await promptForReviewModel(ctx, `${label} model`, options);
    if (model === undefined) return false;
    const validated = validateFreshReviewModel(ctx, byId, model, tier);
    if (validated.kind === "invalid") return false;
    const effectiveModel = validated.kind === "valid" ? validated.model : sessionModel;
    warnIfDegraded(ctx, effectiveModel ? reviewModelLabel(effectiveModel) : model, effectiveModel);
    const promptLevels = promptLevelsForValidated(validated, currentThinking, sessionModel);
    const thinking = await promptForReviewThinking(ctx, `${label} thinking level`, currentThinking, promptLevels);
    if (thinking === undefined) return false;
    // Offered levels are advisory when inherit has no known session model;
    // real pins and known session models are held to their supported levels.
    if (thinking !== "follow" && (validated.kind === "valid" || sessionModel !== undefined) && !promptLevels.includes(thinking)) {
      ctx.ui.notify(`Review thinking level "${thinking}" is not supported by the chosen model; setup made no changes for ${tier}.`, "warning");
      return false;
    }
    const modelPin = validated.kind === "valid" ? reviewModelLabel(validated.model) : undefined;
    file[tier] = {
      ...(modelPin ? { model: modelPin } : {}),
      ...(thinking === "follow" ? {} : { thinking }),
    };
    return true;
  };
  if (editOneSetting) {
    const coverage = reviewFixEnvCoverage(env);
    const currentFix = resolveReviewFixDefaults(env, file, tracking);
    type EditableSetting =
      | { kind: "tier"; tier: ReviewAgentTier; label: string }
      | { kind: "fix-landing"; label: string }
      | { kind: "fix-auto"; label: string }
      | { kind: "fix-selection"; label: string };
    const options: EditableSetting[] = [];
    for (const tier of tiers) {
      if (reviewTierCoveredByEnv(env, tier)) continue;
      const name = tier === "light" ? "Light lenses" : "Reviewer lenses";
      const summary = `${existing?.[tier]?.model ?? "inherit"} / ${existing?.[tier]?.thinking ?? "follow-session"}`;
      options.push({ kind: "tier", tier, label: `${name} (${summary})` });
    }
    if (!coverage.landing) {
      options.push({ kind: "fix-landing", label: `Fix landing (${currentFix.landing})` });
    }
    if (!coverage.auto) {
      options.push({ kind: "fix-auto", label: `Auto-fix after review (${currentFix.autoFix ? "on" : "off"})` });
    }
    if (!coverage.selection) {
      options.push({ kind: "fix-selection", label: `Fix finding selection (${currentFix.selection})` });
    }
    if (options.length === 0) {
      ctx.ui.notify("All review settings are currently pinned by environment variables.", "warning");
      return "no-change";
    }
    const pickedLabel = await ctx.ui.select("Select setting to edit", options.map((o) => o.label));
    if (pickedLabel === undefined) return "no-change";
    const selected = options.find((o) => o.label === pickedLabel);
    if (!selected) return "no-change";
    if (selected.kind === "tier") {
      const cat = getCatalogue();
      notifyReviewCatalogueWarnings(ctx, cat);
      if (!(await askTier(selected.tier, cat.ids, cat.byId))) return "no-change";
    } else if (selected.kind === "fix-landing") {
      const landing = await promptForReviewFixLanding(ctx, currentFix.landing);
      if (landing === undefined) return "no-change";
      file.fix = { ...file.fix, landing };
    } else if (selected.kind === "fix-auto") {
      const autoFix = await promptForReviewFixAuto(ctx, currentFix.autoFix);
      if (autoFix === undefined) return "no-change";
      file.fix = { ...file.fix, autoFix };
    } else if (selected.kind === "fix-selection") {
      const selection = await promptForReviewFixSelection(ctx, currentFix.selection);
      if (selection === undefined) return "no-change";
      file.fix = { ...file.fix, selection };
    }
    if (file.fix && Object.keys(file.fix).length === 0) delete file.fix;
  } else if (missing.length > 1) {
    const shareOne = await ctx.ui.confirm("Review models", "Use one model and thinking level for all review lenses?");
    if (shareOne) {
      const { ids, byId } = getCatalogue();
      const model = await promptForReviewModel(ctx, "Review model", ids);
      if (model === undefined) return "no-change";
      const validated = validateFreshReviewModel(ctx, byId, model);
      if (validated.kind === "invalid") return "no-change";
      const effectiveModel = validated.kind === "valid" ? validated.model : sessionModel;
      warnIfDegraded(ctx, effectiveModel ? reviewModelLabel(effectiveModel) : model, effectiveModel);
      const sharedLevels = promptLevelsForValidated(validated, currentThinking, sessionModel);
      const thinking = await promptForReviewThinking(ctx, "Review thinking level", currentThinking, sharedLevels);
      if (thinking === undefined) return "no-change";
      // Mirrors askTier guard: inherit without ctx.model is advisory; pins and known session models are held.
      if (thinking !== "follow" && (validated.kind === "valid" || sessionModel !== undefined) && !sharedLevels.includes(thinking)) {
        ctx.ui.notify(`Review thinking level "${thinking}" is not supported by the chosen model; setup made no changes.`, "warning");
        return "no-change";
      }
      const sharedPin = validated.kind === "valid" ? reviewModelLabel(validated.model) : undefined;
      const shared = {
        ...(sharedPin ? { model: sharedPin } : {}),
        ...(thinking === "follow" ? {} : { thinking }),
      };
      file.reviewer = { ...shared };
      file.light = { ...shared };
    } else {
      const { ids, byId } = getCatalogue();
      for (const tier of missing) {
        if (!(await askTier(tier, ids, byId))) return "no-change";
      }
    }
  } else if (missing[0] !== undefined) {
    const { ids, byId } = getCatalogue();
    if (!(await askTier(missing[0], ids, byId))) return "no-change";
  }
  // --config Update also refreshes fix defaults; unpinned tiers still re-prompt first:
  // only non-env fix keys prompt, and cancelling keeps the whole file.
  if (configUpdate) {
    const coverage = reviewFixEnvCoverage(env);
    const currentFix = resolveReviewFixDefaults(env, file, tracking);
    if (!coverage.landing) {
      const landing = await promptForReviewFixLanding(ctx, currentFix.landing);
      if (landing === undefined) return "no-change";
      file.fix = { ...file.fix, landing };
    }
    const landedFix = resolveReviewFixDefaults(env, file, tracking);
    if (!coverage.auto) {
      const autoFix = await promptForReviewFixAuto(ctx, landedFix.autoFix);
      if (autoFix === undefined) return "no-change";
      file.fix = { ...file.fix, autoFix };
    }
    const autoUpdatedFix = resolveReviewFixDefaults(env, file, tracking);
    if (!coverage.selection) {
      const selection = await promptForReviewFixSelection(ctx, autoUpdatedFix.selection);
      if (selection === undefined) return "no-change";
      file.fix = { ...file.fix, selection };
    }
    if (file.fix && Object.keys(file.fix).length === 0) delete file.fix;
  }
  if (Object.keys(file).length === 0 || JSON.stringify(file) === JSON.stringify(existing ?? {})) return "no-change";
  try {
    writeReviewSettingsFile(repoRoot, file);
  } catch (error) {
    ctx.ui.notify(
      `Unable to save review model settings: ${error instanceof Error ? error.message : String(error)}`,
      "warning",
    );
    return "save-error";
  }
  const exclude = await ensureGitExcludeAsync(repoRoot);
  if (!exclude.ok) {
    const detail = exclude.reason ? ` (${exclude.reason})` : "";
    ctx.ui.notify(
      `Review settings saved but unable to update git exclude${detail}: ${REVIEW_SETTINGS_RELATIVE_PATH} may not stay local-only.`,
      "warning",
    );
  }
  return "saved";
}

export async function formatReviewCurrentConfig(
  repoRoot: string,
  currentThinking: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  const status = readReviewSettingsFileWithStatus(repoRoot);
  const file = status.file;
  const tracking = await getReviewSettingsTrackingAsync(repoRoot);
  const source = reviewSettingsSource(env, file, tracking);
  const reviewer = resolveReviewAgentSettings(env, currentThinking, "reviewer", file, tracking);
  const light = resolveReviewAgentSettings(env, currentThinking, "light", file, tracking);
  const where = source === "env" ? "environment" : source === "repo" ? REVIEW_SETTINGS_RELATIVE_PATH : "the session";
  const fixDefaults = resolveReviewFixDefaults(env, file, tracking);
  const fixSource = reviewFixSource(env, file, tracking);
  const fixCoverage = reviewFixEnvCoverage(env);
  const fixEnvPinned = fixCoverage.landing || fixCoverage.auto || fixCoverage.selection;
  const fixWhere =
    fixSource === "environment" ? "environment" : fixSource === "repo" ? REVIEW_SETTINGS_RELATIVE_PATH : fixSource === "mixed" ? (fixEnvPinned ? "mixed sources (see pins below)" : "mixed sources") : "safe defaults";
  const lines = [
    `Review models (${where}): reviewer ${reviewer.model} / ${reviewer.thinking}, light ${light.model} / ${light.thinking}.`,
    `File: ${REVIEW_SETTINGS_RELATIVE_PATH} (${status.status}${status.status === "ok" ? `, reviewer ${file?.reviewer?.model ?? "inherit"} / ${file?.reviewer?.thinking ?? "follow-session"}, light ${file?.light?.model ?? "inherit"} / ${file?.light?.thinking ?? "follow-session"}` : ""}).`,
    `Fix defaults (${fixWhere}): landing ${fixDefaults.landing}, auto-fix ${fixDefaults.autoFix ? "on" : "off"}, selection ${fixDefaults.selection}.`,
  ];
  const trackingWarning = reviewTrackedModelWarning(tracking, file);
  if (trackingWarning) lines.push(trackingWarning);
  const fixTrackingWarning = reviewTrackedFixWarning(tracking, file);
  if (fixTrackingWarning) lines.push(fixTrackingWarning);
  const invalidFix = findInvalidReviewFields(status.record).fix;
  if (invalidFix.length > 0) lines.push(`Review settings file has unrecognized fix defaults for ${invalidFix.join(", ")}; falling back to safe defaults until fixed.`);
  for (const warning of collectInvalidReviewFixEnvWarnings(env)) {
    lines.push(warning);
  }
  const envPinned: string[] = [];
  if (reviewTierCoveredByEnv(env, "reviewer")) envPinned.push("reviewer");
  if (reviewTierCoveredByEnv(env, "light")) envPinned.push("light");
  if (envPinned.length > 0) {
    lines.push(`Env overrides file for: ${envPinned.join(", ")}. Unset PI_REVIEW_* to let the file apply.`);
  }
  const fixPinned: string[] = [];
  if (fixCoverage.landing) fixPinned.push("landing");
  if (fixCoverage.auto) fixPinned.push("auto-fix");
  if (fixCoverage.selection) fixPinned.push("selection");
  if (fixPinned.length > 0) {
    lines.push(`Fix env overrides file for: ${fixPinned.join(", ")}. Unset PI_REVIEW_FIX_* to let the file apply.`);
  }
  // Precedence: env wins over the file, file wins over the session for models
  // and safe defaults for fix. The file
  // is intended to stay local-only (kept out of git); do not commit it.
  lines.push("Precedence: PI_REVIEW_* env and PI_REVIEW_FIX_* env, then the repo file, then the session for models and safe defaults for fix.");
  return lines.join("\n");
}

export async function reviewRoutingNotice(repoRoot: string, currentThinking: string | undefined): Promise<string> {
  const file = readReviewSettingsFile(repoRoot);
  const tracking = await getReviewSettingsTrackingAsync(repoRoot);
  const source = reviewSettingsSource(process.env, file, tracking);
  const reviewer = resolveReviewAgentSettings(process.env, currentThinking, "reviewer", file, tracking);
  const light = resolveReviewAgentSettings(process.env, currentThinking, "light", file, tracking);
  const where = source === "env" ? "environment" : source === "repo" ? REVIEW_SETTINGS_RELATIVE_PATH : "the session";
  const detail = reviewer.model === light.model && reviewer.thinking === light.thinking
    ? `all lenses ${reviewer.model} / ${reviewer.thinking}`
    : `reviewer ${reviewer.model} / ${reviewer.thinking}, light ${light.model} / ${light.thinking}`;
  const trackingWarning = reviewTrackedModelWarning(tracking, file);
  return `Review models (${where}): ${detail}.${trackingWarning ? ` ${trackingWarning}` : ""}`;
}
