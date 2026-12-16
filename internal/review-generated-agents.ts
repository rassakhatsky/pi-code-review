import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ensureReviewAgentDirectory,
  isReviewAgentSymlinkRefusal,
  writeReviewAgentAssetIfChanged,
} from "./review-agent-assets.js";
import {
  currentReviewThinking,
  getReviewSettingsTrackingAsync,
  readReviewSettingsFile,
  renderReviewAgentMarkdown,
  resolveReviewAgentSettings,
  reviewTrackedModelWarning,
  stepDownReviewThinking,
} from "./review-agent-settings.js";
import { ensureGitExcludeAsync } from "./review-git-exclude.js";
import type { ReviewDiffScope } from "./review-git-scope.js";
import { REVIEW_AGENT_NAMES, type ReviewAgentName, type ReviewTodoState } from "./review-todos.js";

export const GENERATED_AGENT_DIR = ".pi/agents/pi-code-review";
// Fallback staging root when the repo `.pi` blocks writes; teardown prunes it too.
export const FALLBACK_GENERATED_AGENT_BASE_DIR = join(tmpdir(), "pi-code-review-fallback-agents");
export const REVIEW_SCOPE_GUARD_BRIDGE_FILENAME = "review-git-scope-guard.ts";
export const REVIEW_GIT_SCOPE_GUARD_PATH = fileURLToPath(new URL("./review-git-scope-guard.ts", import.meta.url));

const REVIEW_AGENT_META = {
  "agents-compliance-reviewer": {
    tier: "light",
    description: "Strict AGENTS.md rule-compliance auditing for changed files in their directory tree.",
    sourcePath: "review-agents/agents-compliance-reviewer.md",
  },
  "code-reviewer": {
    tier: "reviewer",
    // Lens wording is shared with the reviewerLenses map in
    // internal/code-review-workflow.js; the lens consistency test enforces it.
    description: "Correctness, logic bugs, regressions, and security issues in changed code.",
    sourcePath: "review-agents/code-reviewer.md",
  },
  "code-simplifier": {
    tier: "light",
    description: "Dangerous complexity that creates a concrete bug, rule violation, or regression risk.",
    sourcePath: "review-agents/code-simplifier.md",
  },
  "comment-analyzer": {
    tier: "light",
    description: "Inaccurate, misleading, or stale changed comments and test descriptions.",
    sourcePath: "review-agents/comment-analyzer.md",
  },
  "pr-test-analyzer": {
    tier: "light",
    description: "Untested user/business flows likely to hide a real regression, or redundant permutation test bloat.",
    sourcePath: "review-agents/pr-test-analyzer.md",
  },
  "silent-failure-hunter": {
    tier: "reviewer",
    description: "Swallowed errors, silent fallbacks, and misleading recovery behavior.",
    sourcePath: "review-agents/silent-failure-hunter.md",
  },
  "type-design-analyzer": {
    tier: "reviewer",
    description: "Missing required typing, unsafe interfaces, and type-design issues introduced by the change.",
    sourcePath: "review-agents/type-design-analyzer.md",
  },
  "scale-lean-reviewer": {
    tier: "reviewer",
    description: "Load, speed, and lean waste: races, unbounded growth, repeated work, and code that should not exist.",
    sourcePath: "review-agents/scale-lean-reviewer.md",
  },
} satisfies Record<ReviewAgentName, { tier: "reviewer" | "light"; description: string; sourcePath: string }>;

// Reviewer keys are single-sourced from review-reviewer-config.json via
// REVIEW_AGENT_NAMES; descriptions stay here. A config key without metadata
// fails fast instead of silently dropping a lens.
export const REVIEW_AGENT_SPECS = (REVIEW_AGENT_NAMES as readonly ReviewAgentName[]).map((name) => {
  const meta = REVIEW_AGENT_META[name];
  if (!meta) throw new Error(`Missing review agent metadata for "${name}".`);
  return { name, ...meta };
}) as readonly { name: ReviewAgentName; tier: "reviewer" | "light"; description: string; sourcePath: string }[];

export function reviewGenerationAssets(generation: string) {
  const generationKey = createHash("sha256").update(generation).digest("hex");
  return {
    generationKey,
    // Slug suffix keeps a swapped agent copy-paste self-evident in mapping diagnostics.
    agents: REVIEW_AGENT_SPECS.map((spec, index) => ({
      ...spec,
      runtimeName: `pcr-${generationKey.slice(0, 32)}-${index + 1}-${spec.name}`,
    })),
  };
}

export function reviewGenerationRuntimeAgents(
  generation: string | undefined,
  lensNames?: readonly ReviewAgentName[],
): Record<string, string> | undefined {
  if (!generation) return undefined;
  const wanted = lensNames === undefined ? undefined : new Set(lensNames);
  return Object.fromEntries(
    reviewGenerationAssets(generation).agents
      .filter(({ name }) => wanted === undefined || wanted.has(name))
      .map(({ name, runtimeName }) => [name, runtimeName]),
  );
}

export function reviewGenerationForState(state: ReviewTodoState | undefined) {
  // Stateless identity: legacy checklists without a generation derive one
  // from their persisted review identity.
  if (!state) return undefined;
  if (typeof state.generation === "string" && state.generation.trim().length > 0) return state.generation.trim();
  const scope = state.scope;
  return [
    "legacy",
    state.startedAt,
    state.mode,
    (state.agents ?? []).join(","),
    scope?.mainSha ?? "",
    scope?.headSha ?? "",
    ...(scope?.baseRef ? [scope.baseRef] : []),
    ...(scope?.changedFiles ?? []),
  ].join("\u0000");
}

/** Runtime-agent mapping for all lenses in the active generation (validation may route any owning lens even when primary fan-out auto-skipped it). */
export function reviewStateRuntimeAgents(state: ReviewTodoState | undefined): Record<string, string> | undefined {
  return reviewGenerationRuntimeAgents(reviewGenerationForState(state));
}


export function renderReviewScopeGuardBridge(scopeGuardPath: string, scope: ReviewDiffScope) {
  const scopeGuardModuleUrl = pathToFileURL(scopeGuardPath).href;
  return [
    `import { registerReviewGitScopeGuard } from ${JSON.stringify(scopeGuardModuleUrl)};`,
    "",
    "const REVIEW_SCOPE = Object.freeze({",
    `  repoRoot: ${JSON.stringify(scope.repoRoot)},`,
    `  mainSha: ${JSON.stringify(scope.mainSha)},`,
    `  headSha: ${JSON.stringify(scope.headSha)},`,
    ...(scope.baseRef !== undefined ? [`  baseRef: ${JSON.stringify(scope.baseRef)},`] : []),
    `  changedFiles: Object.freeze(${JSON.stringify([...scope.changedFiles])}),`,
    "});",
    "",
    "export default function reviewGitScopeGuard(pi) {",
    "  registerReviewGitScopeGuard(pi, () => true, () => REVIEW_SCOPE);",
    "  pi.on(\"before_agent_start\", () => {",
    "    const activeTools = pi.getActiveTools();",
    "    if (!activeTools.includes(\"review_diff\")) pi.setActiveTools([...activeTools, \"review_diff\"]);",
    "  });",
    "}",
    "",
  ].join("\n");
}

export async function ensureProjectReviewAgents(
  ctx: ExtensionContext,
  reviewScope: ReviewDiffScope,
  generation: string,
  liveThinking?: string,
  wantedRuntimeNames?: readonly string[],
): Promise<{ repoRoot: string; agentDir: string; reviewerRetryModels: Partial<Record<ReviewAgentName, string>> }> {
  const repoRoot = reviewScope.repoRoot;
  const { generationKey, agents } = reviewGenerationAssets(generation);
  // A blocked `.pi` (a regular file in its place, permissions) must not
  // kill the review: stage the private agent files in tmp instead, since
  // the settings-save failure already warned. Symlink refusals stay fatal
  // and never fall back, so linked paths are never written through.
  let agentDir = join(repoRoot, GENERATED_AGENT_DIR, generationKey);
  try {
    ensureReviewAgentDirectory(repoRoot, agentDir);
  } catch (error) {
    if (isReviewAgentSymlinkRefusal(error)) throw error;
    const fallbackBase = FALLBACK_GENERATED_AGENT_BASE_DIR;
    ensureReviewAgentDirectory(tmpdir(), fallbackBase);
    agentDir = join(fallbackBase, generationKey);
    ensureReviewAgentDirectory(fallbackBase, agentDir);
    const detail = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(
      `Unable to stage review agent files under ${GENERATED_AGENT_DIR} (${detail}); using a temporary directory instead.`,
      "warning",
    );
  }
  const currentThinking = currentReviewThinking(ctx.sessionManager.getBranch(), liveThinking);
  const settingsFile = readReviewSettingsFile(repoRoot);
  const tracking = await getReviewSettingsTrackingAsync(repoRoot);
  const trackingWarning = reviewTrackedModelWarning(tracking, settingsFile);
  if (trackingWarning) ctx.ui.notify(trackingWarning, "warning");
  const settingsByTier = {
    reviewer: resolveReviewAgentSettings(process.env, currentThinking, "reviewer", settingsFile, tracking),
    light: resolveReviewAgentSettings(process.env, currentThinking, "light", settingsFile, tracking),
  };
  const scopeGuardBridgePath = join(agentDir, REVIEW_SCOPE_GUARD_BRIDGE_FILENAME);
  const scopeGuardBridge = renderReviewScopeGuardBridge(REVIEW_GIT_SCOPE_GUARD_PATH, reviewScope);
  writeReviewAgentAssetIfChanged(agentDir, REVIEW_SCOPE_GUARD_BRIDGE_FILENAME, scopeGuardBridge);

  // Callers pass the exact runtime names to stage (selected-lens runs stage
  // every generated agent; full runs skip auto-skipped lenses
  // so nothing unused is written or spawned).
  const wantedAgents = wantedRuntimeNames
    ? agents.filter((agent) => wantedRuntimeNames.includes(agent.runtimeName))
    : agents;
  for (const agent of wantedAgents) {
    const body = readFileSync(new URL(agent.sourcePath, import.meta.url), "utf8");
    const content = renderReviewAgentMarkdown(agent.runtimeName, agent.description, body, settingsByTier[agent.tier], scopeGuardBridgePath);
    writeReviewAgentAssetIfChanged(agentDir, `${agent.runtimeName}.md`, content);
  }

  const exclude = await ensureGitExcludeAsync(repoRoot);
  if (!exclude.ok) {
    const detail = exclude.reason ? ` (${exclude.reason})` : "";
    ctx.ui.notify(`Unable to update git exclude${detail}: .pi/code-review-settings.json may not stay local-only.`, "warning");
  }
  const sessionModelRef = ctx.model
    && typeof ctx.model.provider === "string"
    && typeof ctx.model.id === "string"
    && ctx.model.provider.trim().length > 0
    && ctx.model.id.trim().length > 0
    ? `${ctx.model.provider.trim()}/${ctx.model.id.trim()}`
    : undefined;
  const reviewerRetryModels: Partial<Record<ReviewAgentName, string>> = {};
  for (const { name, tier } of REVIEW_AGENT_SPECS) {
    const settings = settingsByTier[tier];
    const nextThinking = stepDownReviewThinking(settings.thinking);
    const rawModel = settings.model !== "inherit" ? settings.model : sessionModelRef;
    const baseModel = rawModel?.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/i, "");
    if (baseModel && nextThinking) {
      reviewerRetryModels[name] = `${baseModel}:${nextThinking}`;
    }
  }
  return { repoRoot, agentDir, reviewerRetryModels };
}
