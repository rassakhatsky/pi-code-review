import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isReviewAgentName, REVIEW_AGENT_NAMES, type ReviewAgentName, type ReviewTodoMode } from "./review-todos.js";
import type { ReviewFixLanding } from "./review-agent-settings.js";

export type { ReviewAgentName };

// Single source for the accepted /code-review options: the unknown-flag
// error and the extension help text both render from this table, so a new
// flag cannot land in one and miss the other.
export const REVIEW_COMMAND_OPTIONS = [
  { flag: "--quick", help: "Run only the code-reviewer lens" },
  { flag: "--only <agent>", help: "Run only the named review lens" },
  { flag: "--deep", help: "Full reviewer set plus per-finding history lookups" },
  { flag: "--full", help: "Force a whole-diff re-review even when the diff is unchanged" },
  { flag: "--nits", help: "Include nitpick (non-blocking) feedback; dropped by default" },
  { flag: "--reviewer", help: "Append compact per-issue comments for the PR author (location, issue, how to check; fix line only when self-contained)" },
  { flag: "--pr <n>", help: "Add PR #n title/body as author-intent context (uses gh)" },
  { flag: "--loop", help: "Review, auto-fix, and re-review until clean (max 3 rounds)" },
  { flag: "--fix", help: "Apply fixes from the last completed review; run alone" },
  { flag: "--all", help: "Apply all findings without the selection menu (only with --fix)" },
  { flag: "--commit", help: "Commit each fix as you go (only with --fix)" },
  { flag: "--leave-unstaged", help: "Leave fixes unstaged (only with --fix)" },
  { flag: "--no-auto-fix", help: "Skip auto-fix once (normal review runs; ignored with --fix)" },
  { flag: "--config", help: "Show current model configuration and offer Keep / Update / Reset" },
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
    mode: ReviewTodoMode;
    agent?: ReviewAgentName;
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
  let onlyAgent: ReviewAgentName | undefined;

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
    if (token === "--only") {
      if (onlyAgent !== undefined) {
        return {
          kind: "error",
          message: "/code-review --only can be used only once with a single agent name.",
        };
      }
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          kind: "error",
          message: `/code-review --only requires an agent name, e.g. /code-review --only code-reviewer. Available agents: ${REVIEW_AGENT_NAMES.join(", ")}`,
        };
      }
      if (!isReviewAgentName(value.toLowerCase())) {
        return {
          kind: "error",
          message: `Unknown agent "${value}" for --only. Available agents: ${REVIEW_AGENT_NAMES.join(", ")}`,
        };
      }
      onlyAgent = value.toLowerCase() as ReviewAgentName;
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
    unknownTokens.push(token);
  }
  if (unknownTokens.length > 0) {
    return {
      kind: "error",
      message: `/code-review accepts only ${formatReviewCommandFlags()}; it reviews the current branch against local main.`,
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
  if (loopReview && noAutoFix) {
    return {
      kind: "error",
      message: "/code-review --loop cannot be combined with --no-auto-fix; --loop always runs auto-fix with per-fix commits.",
    };
  }
  if (loopReview && reviewerReview && !fullReview && !nitsReview && !deepReview && !quickReview && onlyAgent === undefined && prNumber === undefined) {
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
  if (fixReview && (quickReview || deepReview || fullReview || nitsReview || reviewerReview || configReview || onlyAgent !== undefined || prNumber !== undefined)) {
    return {
      kind: "error",
      message: "/code-review --fix cannot be combined with --quick, --deep, --full, --nits, --reviewer, --config, --only <agent>, or --pr <n>; run it alone after a completed or incomplete review with a published report.",
    };
  }
  if (configReview && (quickReview || deepReview || fullReview || nitsReview || reviewerReview || fixReview || onlyAgent !== undefined || prNumber !== undefined || fixLanding !== undefined || fixAll || noAutoFix)) {
    return {
      kind: "error",
      message: "/code-review --config cannot be combined with --quick, --deep, --full, --nits, --reviewer, --fix, --all, --commit, --leave-unstaged, --no-auto-fix, --only <agent>, or --pr <n>; run it alone to show the current configuration and re-run setup.",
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
  if (quickReview && onlyAgent !== undefined) {
    return {
      kind: "error",
      message: "/code-review --quick and --only <agent> are mutually exclusive; --quick already runs only the code-reviewer lens.",
    };
  }
  if (deepReview && onlyAgent !== undefined) {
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
  if (fullReview && onlyAgent !== undefined) {
    return {
      kind: "error",
      message: "/code-review --full and --only <agent> are mutually exclusive; --full forces a whole-diff re-review, --only runs a single named lens.",
    };
  }

  let mode: ReviewTodoMode = "full";
  let agent: ReviewAgentName | undefined;
  if (onlyAgent !== undefined) {
    mode = "single";
    agent = onlyAgent;
  } else if (quickReview) {
    mode = "single";
    agent = "code-reviewer";
  }
  return { kind: "run", fullReview, nitsReview, reviewerReview, quickReview, deepReview, fixReview, configReview, loopReview, fixLanding, fixAll, noAutoFix, prNumber, mode, agent };
}

export function getReviewCommandCompletions(prefix: string): AutocompleteItem[] | null {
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

  const lead = priorTokens.length > 0 ? `${priorTokens.join(" ")} ` : "";
  const previousToken = priorTokens[priorTokens.length - 1];

  if (previousToken === "--only") {
    const items = REVIEW_AGENT_NAMES
      .filter((name) => name.startsWith(currentToken.toLowerCase()))
      .map((name) => ({ value: `${lead}${name} `, label: name }))
      .filter((item) => parseReviewCommandArgs(item.value).kind === "run");
    return items.length > 0 ? items : null;
  }

  if (previousToken === "--pr") {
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
    const probe = argHint ? `${lead}${flagName} ${flagName === "--pr" ? "1" : REVIEW_AGENT_NAMES[0]}` : `${lead}${flagName}`;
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
