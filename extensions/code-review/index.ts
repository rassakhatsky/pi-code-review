import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const COMMAND_MARKER = "[pi-code-review]";
const REVIEW_WORKFLOW_VERSION = "2026-06-03T18:44:28Z";
const GENERATED_AGENT_DIR = ".pi/agents/pi-code-review";
const GENERATED_AGENT_EXCLUDE_PATTERN = ".pi/agents/pi-code-review/";
const WORKFLOW_PROMPT = readFileSync(new URL("../../internal/code-review-workflow.md", import.meta.url), "utf8").trim();

const REVIEW_AGENT_SPECS = [
  {
    name: "code-reviewer",
    description: "Specialized reviewer for CLAUDE.md adherence, correctness, regressions, and security issues in changed code.",
    sourcePath: "../../internal/review-agents/code-reviewer.md",
  },
  {
    name: "code-simplifier",
    description: "Specialized reviewer for dangerous complexity and maintainability risks in changed code.",
    sourcePath: "../../internal/review-agents/code-simplifier.md",
  },
  {
    name: "comment-analyzer",
    description: "Specialized reviewer for inaccurate, misleading, or stale changed comments and test descriptions.",
    sourcePath: "../../internal/review-agents/comment-analyzer.md",
  },
  {
    name: "pr-test-analyzer",
    description: "Specialized reviewer for high-signal missing test coverage in changed behavior.",
    sourcePath: "../../internal/review-agents/pr-test-analyzer.md",
  },
  {
    name: "silent-failure-hunter",
    description: "Specialized reviewer for silent failures, swallowed errors, and misleading fallback behavior.",
    sourcePath: "../../internal/review-agents/silent-failure-hunter.md",
  },
  {
    name: "type-design-analyzer",
    description: "Specialized reviewer for typing, interface safety, and type-design issues introduced by the change.",
    sourcePath: "../../internal/review-agents/type-design-analyzer.md",
  },
] as const;

function renderAgentMarkdown(name: string, description: string, body: string) {
  return `---\nname: ${name}\ndescription: ${description}\ndefaultContext: fresh\n---\n\n${body.trim()}\n`;
}

function resolveRepoRoot(cwd: string) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return cwd;
  }
}

function ensureGitExclude(repoRoot: string) {
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const excludePath = isAbsolute(gitDir) ? join(gitDir, "info", "exclude") : join(repoRoot, gitDir, "info", "exclude");
    mkdirSync(dirname(excludePath), { recursive: true });

    const entry = `# pi-code-review generated subagents\n${GENERATED_AGENT_EXCLUDE_PATTERN}\n`;
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    if (!existing.includes(GENERATED_AGENT_EXCLUDE_PATTERN)) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      writeFileSync(excludePath, `${existing}${prefix}${entry}`);
    }
  } catch {
    // Best-effort only.
  }
}

function ensureProjectReviewAgents(cwd: string) {
  const repoRoot = resolveRepoRoot(cwd);
  const agentDir = join(repoRoot, GENERATED_AGENT_DIR);
  mkdirSync(agentDir, { recursive: true });

  for (const spec of REVIEW_AGENT_SPECS) {
    const body = readFileSync(new URL(spec.sourcePath, import.meta.url), "utf8");
    const content = renderAgentMarkdown(spec.name, spec.description, body);
    const destination = join(agentDir, `${spec.name}.md`);
    const current = existsSync(destination) ? readFileSync(destination, "utf8") : null;
    if (current !== content) writeFileSync(destination, content);
  }

  ensureGitExclude(repoRoot);
  return { repoRoot, agentDir };
}

export default function codeReviewExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event) => {
    if (!event.prompt.startsWith(COMMAND_MARKER)) return {};

    return {
      systemPrompt: `${event.systemPrompt}\n\n${WORKFLOW_PROMPT}`,
    };
  });

  pi.registerCommand("code-review", {
    description: "Review committed branch diff vs the local primary branch",
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Agent is busy. Wait until it is idle before starting /code-review.", "warning");
        return;
      }

      const { agentDir } = ensureProjectReviewAgents(ctx.cwd);
      const trimmed = args.trim();
      const availableAgents = REVIEW_AGENT_SPECS.map(({ name }) => name).join(", ");
      const message = trimmed
        ? `${COMMAND_MARKER}\nVersion: ${REVIEW_WORKFLOW_VERSION}\nArguments: ${trimmed}\nNamed review agents are bootstrapped in ${agentDir}. Use these exact subagent names when available: ${availableAgents}. Run the code review workflow for the current repository.`
        : `${COMMAND_MARKER}\nVersion: ${REVIEW_WORKFLOW_VERSION}\nNamed review agents are bootstrapped in ${agentDir}. Use these exact subagent names when available: ${availableAgents}. Run the code review workflow for the current repository.`;
      pi.sendUserMessage(message);
      await ctx.waitForIdle();
    },
  });

  pi.registerCommand("code-review-one", {
    description: "Run a single named review agent against the committed branch diff",
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Agent is busy. Wait until it is idle before starting /code-review-one.", "warning");
        return;
      }

      const agentName = args.trim();
      const availableAgents = REVIEW_AGENT_SPECS.map(({ name }) => name);

      if (!agentName) {
        ctx.ui.notify(
          `Specify an agent name. Available agents: ${availableAgents.join(", ")}`,
          "warning"
        );
        return;
      }

      if (!availableAgents.includes(agentName as (typeof availableAgents)[number])) {
        ctx.ui.notify(
          `Unknown agent "${agentName}". Available agents: ${availableAgents.join(", ")}`,
          "warning"
        );
        return;
      }

      const { agentDir } = ensureProjectReviewAgents(ctx.cwd);
      const message = `${COMMAND_MARKER}\nVersion: ${REVIEW_WORKFLOW_VERSION}\nSingle-agent: ${agentName}\nNamed review agents are bootstrapped in ${agentDir}. Run the code review workflow for the current repository using only the "${agentName}" review agent.`;
      pi.sendUserMessage(message);
      await ctx.waitForIdle();
    },
  });
}
