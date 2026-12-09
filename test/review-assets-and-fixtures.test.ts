import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REVIEW_AGENT_SPECS } from "../extensions/code-review/index.ts";
import { assertReviewAgentPath, ensureReviewAgentDirectory } from "../internal/review-agent-assets.ts";
import { renderReviewAgentMarkdown } from "../internal/review-agent-settings.ts";
import { parseReviewCommandArgs } from "../internal/review-command-args.ts";
import { renderReviewScopeGuardBridge, REVIEW_GIT_SCOPE_GUARD_PATH } from "../internal/review-generated-agents.ts";
import reviewerConfig from "../internal/review-reviewer-config.json" with { type: "json" };
import { REVIEW_AGENT_NAMES } from "../internal/review-todos.ts";

const REVIEWER_LENSES: string[] = [...reviewerConfig.reviewerKeys].sort();

const EVAL_DIR = new URL("./fixtures/evals/", import.meta.url);

type EvalFixture = {
  id: string;
  title: string;
  background: string;
  lens: string;
  inject: { file: string; snippet: string };
  expected: { summary: string; mustMatch: string[] };
};

function workflowScriptSource(): string {
  return readFileSync(join(import.meta.dir, "..", "internal", "code-review-workflow.js"), "utf8");
}

describe("reviewer lens consistency", () => {
  test("extension specs, todo names, and config keys match", () => {
    expect<string[]>([...REVIEW_AGENT_NAMES].sort()).toEqual(REVIEWER_LENSES);
    expect<string[]>(REVIEW_AGENT_SPECS.map((spec) => spec.name).sort()).toEqual(REVIEWER_LENSES);
    // The extension always passes reviewerLenses in args, so the workflow
    // script holds no fallback copy that could drift from these specs.
    expect(workflowScriptSource()).not.toContain("reviewerLensesFallback");
    // The extracted arg parser shares the todo lens list; every lens must
    // parse under --only, or it would reject a valid agent.
    for (const lens of REVIEWER_LENSES) {
      expect(parseReviewCommandArgs(`--only ${lens}`).kind).toBe("run");
    }
  });

  test("the workflow script requires parent-provided lens wording", () => {
    // One wording serves --help, agent descriptions, and reviewer tasks;
    // the script fails fast on missing lenses instead of keeping a second copy.
    const script = workflowScriptSource();
    expect(script).toContain("reviewerLenses");
    expect(script).toContain("missing non-empty lens");
  });

  test("pr-test-analyzer targets cohesive user/business flows and rejects permutation bloat", () => {
    const spec = REVIEW_AGENT_SPECS.find((entry) => entry.name === "pr-test-analyzer");
    expect(spec?.description).toContain("user/business flows");
    expect(spec?.description).toContain("redundant permutation test bloat");
    const lensPrompt = readFileSync(join(import.meta.dir, "..", "internal", "review-agents", "pr-test-analyzer.md"), "utf8");
    expect(lensPrompt).toContain("user/business flows");
    expect(lensPrompt).toContain("do not flag missing sub-branch or input permutations");
    expect(lensPrompt).toContain("extending that cohesive flow test");
    expect(lensPrompt).toContain("redundant permutation test bloat");
    expect(lensPrompt).not.toContain("missing scenario or branch");
  });
});

describe("review agent assets", () => {
  test("creates nested agent dirs and stays idempotent", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const agentDir = join(repoRoot, ".pi", "agents", "pi-code-review", "abc123");
      ensureReviewAgentDirectory(repoRoot, agentDir);
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
      ensureReviewAgentDirectory(repoRoot, agentDir);
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("tolerates a concurrent mkdir race losing with EEXIST", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const agentDir = join(repoRoot, ".pi", "agents", "pi-code-review", "race");
      let mkdirCalls = 0;
      ensureReviewAgentDirectory(repoRoot, agentDir, {
        lstat: (path: string) => {
          // First segment check sees ENOENT, then the loser races mkdir.
          if (path === join(repoRoot, ".pi") && mkdirCalls === 0) {
            const error = new Error("ENOENT") as NodeJS.ErrnoException;
            error.code = "ENOENT";
            throw error;
          }
          return lstatSync(path);
        },
        mkdir: (path: string) => {
          mkdirCalls += 1;
          if (mkdirCalls === 1) {
            // Simulate the winner creating the dir first: loser sees EEXIST.
            mkdirSync(path);
            const error = new Error("EEXIST") as NodeJS.ErrnoException;
            error.code = "EEXIST";
            throw error;
          }
          return mkdirSync(path);
        },
      });
      expect(lstatSync(agentDir).isDirectory()).toBe(true);
      expect(mkdirCalls).toBeGreaterThan(0);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("refuses a file in the way of the agent dir", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const blocker = join(repoRoot, ".pi");
      mkdirSync(blocker, { recursive: true });
      writeFileSync(join(blocker, "agents"), "not a dir");
      expect(() => ensureReviewAgentDirectory(repoRoot, join(blocker, "agents", "x"))).toThrow();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("refuses symlinked agent paths and bad asset names", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-review-assets-"));
    try {
      const real = join(repoRoot, "real");
      mkdirSync(real);
      symlinkSync(real, join(repoRoot, "linked"));
      expect(() => ensureReviewAgentDirectory(repoRoot, join(repoRoot, "linked", "x"))).toThrow();
      expect(() => assertReviewAgentPath(real, "../escape")).toThrow();
      expect(() => assertReviewAgentPath(real, "a/b")).toThrow();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test("scope-guard bridge resolves to an existing module and registers review_diff", async () => {
    expect(existsSync(REVIEW_GIT_SCOPE_GUARD_PATH)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "pi-review-bridge-"));
    try {
      const bridgePath = join(dir, "review-git-scope-guard.ts");
      const bridgeSource = renderReviewScopeGuardBridge(REVIEW_GIT_SCOPE_GUARD_PATH, {
        repoRoot: dir,
        mainSha: "a".repeat(40),
        headSha: "b".repeat(40),
        changedFiles: ["src/example.ts"],
      });
      writeFileSync(bridgePath, bridgeSource, "utf8");
      const agentMd = renderReviewAgentMarkdown("pcr-test-code-reviewer", "test", "body", { model: "test/model", thinking: "low" }, bridgePath);
      const extLine = agentMd.split("\n").find((line) => line.startsWith("subagentOnlyExtensions: "));
      expect(extLine).toBeDefined();
      const embeddedPath = JSON.parse(extLine!.slice("subagentOnlyExtensions: ".length)) as string;
      expect(existsSync(embeddedPath)).toBe(true);
      const mod = await import(pathToFileURL(embeddedPath).href);
      const registeredTools: string[] = [];
      const activeTools: string[] = [];
      const handlers = new Map<string, () => void>();
      mod.default({
        registerTool(tool: { name: string }) {
          registeredTools.push(tool.name);
        },
        on(event: string, handler: () => void) {
          handlers.set(event, handler);
        },
        getActiveTools() {
          return [...activeTools];
        },
        setActiveTools(tools: string[]) {
          activeTools.splice(0, activeTools.length, ...tools);
        },
      });
      expect(registeredTools).toContain("review_diff");
      handlers.get("before_agent_start")?.();
      expect(activeTools).toContain("review_diff");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Cheap schema check only — actually running the evals costs tokens,
// so the manual runner (scripts/eval-review.sh) stays out of CI.
describe("review-quality eval fixtures", () => {
  const files = readdirSync(EVAL_DIR).filter((f) => f.endsWith(".json")).sort();

  test("has 3-5 recorded cases", () => {
    expect(files.length).toBeGreaterThanOrEqual(3);
    expect(files.length).toBeLessThanOrEqual(5);
  });

  for (const file of files) {
    test(`${file} has a valid eval schema`, () => {
      const fixture = JSON.parse(readFileSync(join(EVAL_DIR.pathname, file), "utf8")) as EvalFixture;
      expect(fixture.id).toBe(file.replace(/\.json$/, ""));
      expect(fixture.title.length).toBeGreaterThan(0);
      expect(fixture.background.length).toBeGreaterThan(0);
      expect(REVIEWER_LENSES).toContain(fixture.lens);
      expect(fixture.inject.file.length).toBeGreaterThan(0);
      expect(fixture.inject.snippet.length).toBeGreaterThan(0);
      expect(fixture.expected.summary.length).toBeGreaterThan(0);
      expect(fixture.expected.mustMatch.length).toBeGreaterThan(0);
    });
  }
});
