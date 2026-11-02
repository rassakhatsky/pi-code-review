import type { ReviewTodoMode } from "./review-todos.js";

export type ReviewAgentName = "code-reviewer" | "code-simplifier" | "comment-analyzer" | "pr-test-analyzer" | "silent-failure-hunter" | "type-design-analyzer" | "scale-lean-reviewer";

export const REVIEW_COMMAND_AGENT_NAMES: readonly ReviewAgentName[] = [
  "code-reviewer",
  "code-simplifier",
  "comment-analyzer",
  "pr-test-analyzer",
  "silent-failure-hunter",
  "type-design-analyzer",
  "scale-lean-reviewer",
];

export type ParsedReviewCommand =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
    kind: "run";
    fullReview: boolean;
    nitsReview: boolean;
    quickReview: boolean;
    deepReview: boolean;
    fixReview: boolean;
    prNumber?: number;
    onlyAgent?: ReviewAgentName;
    mode: ReviewTodoMode;
    agent?: ReviewAgentName;
  };

function isReviewAgentName(value: string): value is ReviewAgentName {
  return (REVIEW_COMMAND_AGENT_NAMES as readonly string[]).includes(value);
}

// Pure command-line parsing for /code-review, extracted from the extension
// handler so arg rules can be unit-tested without a Pi harness.
export function parseReviewCommandArgs(args: string): ParsedReviewCommand {
  if (args.trim().split(/\s+/).includes("--help")) return { kind: "help" };

  let fullReview = false;
  let nitsReview = false;
  let quickReview = false;
  let deepReview = false;
  let fixReview = false;
  let prNumber: number | undefined;
  let onlyAgent: ReviewAgentName | undefined;

  const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
  const unknownTokens: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--full") {
      fullReview = true;
      continue;
    }
    if (token === "--nits") {
      nitsReview = true;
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
    if (token === "--only") {
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          kind: "error",
          message: `/code-review --only requires an agent name, e.g. /code-review --only code-reviewer. Available agents: ${REVIEW_COMMAND_AGENT_NAMES.join(", ")}`,
        };
      }
      if (!isReviewAgentName(value)) {
        return {
          kind: "error",
          message: `Unknown agent "${value}" for --only. Available agents: ${REVIEW_COMMAND_AGENT_NAMES.join(", ")}`,
        };
      }
      onlyAgent = value;
      index++;
      continue;
    }
    if (token === "--pr") {
      const value = tokens[index + 1];
      if (value === undefined || !/^[1-9]\d*$/.test(value)) {
        return {
          kind: "error",
          message: "/code-review --pr requires a positive PR number, e.g. /code-review --pr 123.",
        };
      }
      prNumber = Number(value);
      index++;
      continue;
    }
    unknownTokens.push(token);
  }
  if (unknownTokens.length > 0) {
    return {
      kind: "error",
      message: "/code-review accepts only --quick, --deep, --full, --nits, --fix, --pr <n>, --only <agent>, and --help; it reviews the current branch against local main.",
    };
  }
  if (fixReview && (quickReview || deepReview || fullReview || nitsReview || onlyAgent !== undefined || prNumber !== undefined)) {
    return {
      kind: "error",
      message: "/code-review --fix cannot be combined with --quick, --deep, --full, --nits, --only <agent>, or --pr <n>; run it alone after a completed review.",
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

  let mode: ReviewTodoMode = "full";
  let agent: ReviewAgentName | undefined;
  if (onlyAgent !== undefined) {
    mode = "single";
    agent = onlyAgent;
  } else if (quickReview) {
    mode = "single";
    agent = "code-reviewer";
  }
  return { kind: "run", fullReview, nitsReview, quickReview, deepReview, fixReview, prNumber, onlyAgent, mode, agent };
}
