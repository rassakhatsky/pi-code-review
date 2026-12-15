import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { splitCompletionPrefix } from "./review-completion-prefix.js";
import { isReviewAgentName, REVIEW_AGENT_NAMES, type ReviewAgentName, type ReviewTodoMode } from "./review-todos.js";
import type { ReviewFixLanding } from "./review-agent-settings.js";

export type { ReviewAgentName };

// Single source for the accepted /code-review options: the unknown-flag
// error and the extension help text both render from this table, so a new
// flag cannot land in one and miss the other.
export const REVIEW_COMMAND_OPTIONS = [
  { flag: "--quick", help: "Run only the code-reviewer lens" },
  { flag: "--only <agent[,agent...]>", help: "Run only the named review lens or lenses" },
  { flag: "--deep", help: "Full reviewer set plus per-finding history lookups" },
  { flag: "--full", help: "Force a whole-diff re-review even when the diff is unchanged, and run every lens (disables auto-skip)" },
  { flag: "--nits", help: "Include nitpick (non-blocking) feedback; dropped by default" },
  { flag: "--reviewer", help: "Append compact per-issue comments for the PR author (location, issue, check, optional fix)" },
  { flag: "--pr <n>", help: "Add PR #n title/body as author-intent context (uses gh)" },
  { flag: "--base <ref>", help: "Compare against a local base ref instead of the auto-detected default branch" },
  { flag: "--comment", help: "Post validated findings as inline PR comments (requires --pr <n>)" },
  { flag: "--loop", help: "Review, auto-fix, and re-review until clean (max 3 rounds)" },
  { flag: "--fix", help: "Apply fixes from the last review report (supports --all, --commit, --leave-unstaged)" },
  { flag: "--all", help: "Apply all findings without the selection menu (only with --fix)" },
  { flag: "--commit", help: "Commit each fix as you go (only with --fix)" },
  { flag: "--leave-unstaged", help: "Leave fixes unstaged (only with --fix)" },
  { flag: "--no-auto-fix", help: "Skip auto-fix for this run (ignored with --fix)" },
  { flag: "--config", help: "Show current model and fix settings, with Keep, Update, or Reset" },
  { flag: "--help", help: "Show this help" },
] as const;

export function formatReviewCommandFlags(): string {
  const flags = REVIEW_COMMAND_OPTIONS.map(({ flag }) => flag);
  return `${flags.slice(0, -1).join(", ")}, and ${flags[flags.length - 1]}`;
}

const REVIEW_COMMAND_HELP_COLUMN_WIDTH =
  Math.max("(none)".length, ...REVIEW_COMMAND_OPTIONS.map(({ flag }) => flag.length)) + 2;

export function formatReviewCommandOption(flag: string, help: string): string {
  return `  ${flag.padEnd(REVIEW_COMMAND_HELP_COLUMN_WIDTH)}${help}`;
}

export function formatReviewCommandOptions(): string[] {
  return REVIEW_COMMAND_OPTIONS.map(({ flag, help }) => formatReviewCommandOption(flag, help));
}

export type ParsedReviewCommand =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
    kind: "run";
    fullReview: boolean;
    nitsReview: boolean;
    reviewerReview: boolean;
    quickReview: boolean;
    deepReview: boolean;
    fixReview: boolean;
    configReview: boolean;
    loopReview: boolean;
    // One optional per fix axis (undefined = flag absent): a single value
    // per axis keeps mutually exclusive pairs unrepresentable in the type.
    fixLanding?: ReviewFixLanding;
    fixAll: boolean;
    noAutoFix: boolean;
    prNumber?: number;
    baseRef?: string;
    commentReview: boolean;
    mode: ReviewTodoMode;
    agents?: ReviewAgentName[];
  };

// Pure command-line parsing for /code-review, extracted from the extension
// handler so arg rules can be unit-tested without a Pi harness.
export function parseReviewCommandArgs(args: string): ParsedReviewCommand {
  const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
  let hasHelp = false;
  let fullReview = false;
  let nitsReview = false;
  let reviewerReview = false;
  let quickReview = false;
  let deepReview = false;
  let fixReview = false;
  let configReview = false;
  let loopReview = false;
  let commitPerFix = false;
  let leaveUnstaged = false;
  let fixAll = false;
  let noAutoFix = false;
  let prNumber: number | undefined;
  let baseRef: string | undefined;
  let commentReview = false;
  const onlyAgents: ReviewAgentName[] = [];

  const unknownTokens: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--help") {
      hasHelp = true;
      continue;
    }
    if (token === "--full") {
      fullReview = true;
      continue;
    }
    if (token === "--nits") {
      nitsReview = true;
      continue;
    }
    if (token === "--reviewer") {
      reviewerReview = true;
      continue;
    }
    if (token === "--quick") {
      quickReview = true;
      continue;
    }
    if (token === "--deep") {
      deepReview = true;
      continue;
    }
    if (token === "--fix") {
      fixReview = true;
      continue;
    }
    if (token === "--all") {
      fixAll = true;
      continue;
    }
    if (token === "--commit") {
      commitPerFix = true;
      continue;
    }
    if (token === "--leave-unstaged") {
      leaveUnstaged = true;
      continue;
    }
    if (token === "--no-auto-fix") {
      noAutoFix = true;
      continue;
    }
    if (token === "--config") {
      configReview = true;
      continue;
    }
    if (token === "--loop") {
      loopReview = true;
      continue;
    }
    if (token === "--comment") {
      commentReview = true;
      continue;
    }
    if (token === "--only") {
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          kind: "error",
          message: `/code-review --only requires at least one agent name, e.g. /code-review --only code-reviewer or /code-review --only code-reviewer,silent-failure-hunter. Available agents: ${REVIEW_AGENT_NAMES.join(", ")}`,
        };
      }
      const names = value.split(",");
      if (names.some((name) => name.trim().length === 0)) {
        return {
          kind: "error",
          message: `/code-review --only contains an empty agent name in "${value}". Available agents: ${REVIEW_AGENT_NAMES.join(", ")}`,
        };
      }
      for (const name of names) {
        const normalized = name.trim().toLowerCase();
        if (!isReviewAgentName(normalized)) {
          return {
            kind: "error",
            message: `Unknown agent "${name.trim()}" for --only. Available agents: ${REVIEW_AGENT_NAMES.join(", ")}`,
          };
        }
        const agentName = normalized as ReviewAgentName;
        if (!onlyAgents.includes(agentName)) onlyAgents.push(agentName);
      }
      index++;
      continue;
    }
    if (token === "--pr") {
      if (prNumber !== undefined) {
        return {
          kind: "error",
          message: "/code-review --pr can be used only once with a single PR number.",
        };
      }
      const value = tokens[index + 1];
      if (value === undefined || !/^[1-9]\d*$/.test(value)) {
        return {
          kind: "error",
          message: "/code-review --pr requires a positive PR number, e.g. /code-review --pr 123.",
        };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || String(parsed) !== value) {
        return {
          kind: "error",
          message: "/code-review --pr requires a positive PR number, e.g. /code-review --pr 123.",
        };
      }
      prNumber = parsed;
      index++;
      continue;
    }
    if (token === "--base") {
      if (baseRef !== undefined) {
        return {
          kind: "error",
          message: "/code-review --base can be used only once with a single local ref.",
        };
      }
      const value = tokens[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        return {
          kind: "error",
          message: "/code-review --base requires a local ref value, e.g. /code-review --base develop or /code-review --base HEAD~1.",
        };
      }
      if (value.startsWith("refs/remotes/")) {
        return {
          kind: "error",
          message: `Remote ref "${value}" is not allowed for --base; use a local branch, tag, or commit instead.`,
        };
      }
      baseRef = value;
      index++;
      continue;
    }
    unknownTokens.push(token);
  }
  if (unknownTokens.length > 0) {
    return {
      kind: "error",
      message: `/code-review accepts only ${formatReviewCommandFlags()}; it reviews the current branch against a local base branch.`,
    };
  }
  if (hasHelp) return { kind: "help" };
  if (loopReview && fixReview) {
    return {
      kind: "error",
      message: "/code-review --loop cannot be combined with --fix; --loop runs its own review with auto-fix and re-review.",
    };
  }
  if (loopReview && configReview) {
    return {
      kind: "error",
      message: "/code-review --loop cannot be combined with --config; run it alone to show the current configuration and re-run setup.",
    };
  }
  if (loopReview && commentReview) {
    return {
      kind: "error",
      message: "/code-review --loop cannot be combined with --comment; --comment posts once for a single settled review, while --loop fixes and re-reviews across rounds.",
    };
  }
  if (loopReview && noAutoFix) {
    return {
      kind: "error",
      message: "/code-review --loop cannot be combined with --no-auto-fix; --loop always runs auto-fix with per-fix commits.",
    };
  }
  if (loopReview && reviewerReview && !fullReview && !nitsReview && !deepReview && !quickReview && onlyAgents.length === 0 && prNumber === undefined && baseRef === undefined) {
    return {
      kind: "error",
      message: "/code-review --loop cannot be combined with bare --reviewer; --loop runs a fresh review with auto-fix and re-review, while bare --reviewer reuses the last report without re-running reviewers.",
    };
  }
  if (commitPerFix && leaveUnstaged) {
    return {
      kind: "error",
      message: "/code-review --commit and --leave-unstaged are mutually exclusive; pick one fix landing.",
    };
  }
  // Collapse the landing axis to a single optional once mutual exclusivity
  // above rules out the both-flags case, so the run type cannot express it.
  const fixLanding = commitPerFix ? "per-fix-commit" : leaveUnstaged ? "unstaged" : undefined;
  if (fixReview && (quickReview || deepReview || fullReview || nitsReview || reviewerReview || configReview || onlyAgents.length > 0 || prNumber !== undefined || baseRef !== undefined || commentReview)) {
    return {
      kind: "error",
      message: "/code-review --fix cannot be combined with --quick, --deep, --full, --nits, --reviewer, --config, --only <agent[,agent...]>, --pr <n>, --base <ref>, or --comment; run it alone after a completed or incomplete review with a published report.",
    };
  }
  if (configReview && (quickReview || deepReview || fullReview || nitsReview || reviewerReview || fixReview || onlyAgents.length > 0 || prNumber !== undefined || baseRef !== undefined || commentReview || fixLanding !== undefined || fixAll || noAutoFix)) {
    return {
      kind: "error",
      message: "/code-review --config cannot be combined with --quick, --deep, --full, --nits, --reviewer, --fix, --all, --commit, --leave-unstaged, --no-auto-fix, --only <agent[,agent...]>, --pr <n>, --base <ref>, or --comment; run it alone to show the current configuration and re-run setup.",
    };
  }
  if (commentReview && prNumber === undefined) {
    return {
      kind: "error",
      message: "/code-review --comment requires --pr <n>, e.g. /code-review --pr 123 --comment.",
    };
  }
  // Fix overrides require --fix; --no-auto-fix also skips auto-fix
  // once on a normal review run.
  if (fixLanding !== undefined && !fixReview) {
    return {
      kind: "error",
      message: "/code-review --commit and --leave-unstaged can only be used with --fix; run /code-review --fix with one landing override.",
    };
  }
  if (fixAll && !fixReview) {
    return {
      kind: "error",
      message: "/code-review --all can only be used with --fix; run /code-review --fix --all.",
    };
  }
  if (quickReview && deepReview) {
    return {
      kind: "error",
      message: "/code-review --quick and --deep are mutually exclusive; --quick runs only the code-reviewer lens, --deep runs the full reviewer set with per-finding history lookups.",
    };
  }
  if (quickReview && onlyAgents.length > 0) {
    return {
      kind: "error",
      message: "/code-review --quick and --only <agent[,agent...]> are mutually exclusive; --quick already runs only the code-reviewer lens.",
    };
  }
  if (deepReview && onlyAgents.length > 0) {
    return {
      kind: "error",
      message: "/code-review --deep and --only <agent> are mutually exclusive; --deep runs the full reviewer set with per-finding history lookups.",
    };
  }
  if (fullReview && quickReview) {
    return {
      kind: "error",
      message: "/code-review --full and --quick are mutually exclusive; --full forces a whole-diff re-review, --quick runs only the code-reviewer lens.",
    };
  }
  if (fullReview && onlyAgents.length > 0) {
    return {
      kind: "error",
      message: "/code-review --full and --only <agent[,agent...]> are mutually exclusive; --full forces a whole-diff re-review, --only runs only the named lens or lenses.",
    };
  }

  let mode: ReviewTodoMode = "full";
  let agents: ReviewAgentName[] | undefined;
  if (onlyAgents.length > 0) {
    mode = "single";
    agents = [...onlyAgents];
  } else if (quickReview) {
    mode = "single";
    agents = ["code-reviewer"];
  }
  return { kind: "run", fullReview, nitsReview, reviewerReview, quickReview, deepReview, fixReview, configReview, loopReview, fixLanding, fixAll, noAutoFix, prNumber, baseRef, commentReview, mode, agents };
}

export function getReviewCommandCompletions(prefix: string): AutocompleteItem[] | null {
  const { priorTokens, currentToken } = splitCompletionPrefix(prefix);

  const lead = priorTokens.length > 0 ? `${priorTokens.join(" ")} ` : "";
  const previousToken = priorTokens[priorTokens.length - 1];

  // Complete the value of --only, including continuations after a trailing
  // comma (`--only a,` or `--only a,b`). A completed value followed by a
  // space falls through to flag completion instead.
  if (previousToken === "--only") {
    const segments = currentToken.split(",");
    const partial = segments[segments.length - 1]?.trim().toLowerCase() ?? "";
    const alreadySelected = new Set(
      segments.slice(0, -1).map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0),
    );
    const selectedPrefix = [...alreadySelected].map((name) => `${name},`).join("");
    const items = REVIEW_AGENT_NAMES
      .filter((name) => !alreadySelected.has(name) && name.startsWith(partial))
      .map((name) => ({ value: `${lead}${selectedPrefix}${name} `, label: name }))
      .filter((item) => parseReviewCommandArgs(item.value).kind === "run");
    return items.length > 0 ? items : null;
  }

  if (previousToken === "--pr" || previousToken === "--base") {
    return null;
  }

  const usedFlags = new Set(priorTokens);
  const items: AutocompleteItem[] = [];
  for (const option of REVIEW_COMMAND_OPTIONS) {
    const [flagName, argHint] = option.flag.split(" ");
    if (!flagName || usedFlags.has(flagName)) continue;
    if (!flagName.startsWith(currentToken)) continue;
    // Probe the parser with a placeholder value for argument flags so the
    // completion never offers a combination that parseReviewCommandArgs rejects.
    // A `help` result only counts for --help itself: with --help already in
    // the prefix the parser short-circuits before exclusion checks, so
    // accepting `help` there would offer every incompatible combination.
    const probeValue = flagName === "--pr" ? "1" : flagName === "--base" ? "main" : REVIEW_AGENT_NAMES[0];
    const probe = argHint ? `${lead}${flagName} ${probeValue}` : `${lead}${flagName}`;
    const probeKind = parseReviewCommandArgs(probe).kind;
    if (probeKind === "error" || (probeKind === "help" && flagName !== "--help")) continue;
    items.push({
      value: `${lead}${flagName} `,
      label: option.flag,
      description: option.help,
    });
  }
  return items.length > 0 ? items : null;
}
