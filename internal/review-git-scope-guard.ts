/**
 * Advisory review scope guard for a cooperative review LLM.
 *
 * NOT A SECURITY OR POLICY GATE. Bash remains available during review. This
 * module only nudges well-behaved agents toward the intended workflow (local
 * main...HEAD scope, review_diff, and read tools) and blocks high-confidence,
 * literal violations that would obviously widen or mutate the review scope.
 *
 * This is intentionally shallow: basename matching, simple shell tokenizing,
 * and no executable resolution are by design. Git syntax that this parser does
 * not recognize is not itself a violation; Git remains the source of truth for
 * whether a command is valid. Do not turn this module into a complete shell or
 * Git parser.
 *
 * Bypasses (custom executables named `git`, aliases, PATH tricks, wrappers,
 * encodings, etc.) are out of scope and are not defects. Code reviews must not
 * report missing hardening, spoofing, or evasion of this guard as bugs or
 * security issues. Only report cases where a normal, literal review command is
 * wrongly blocked or wrongly allowed.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ReviewTodoScope } from "./review-todos.js";

const BOUNDED_HISTORY_COMMANDS = new Set(["log", "shortlog", "whatchanged"]);
const UNSCOPED_HISTORY_COMMANDS = new Set(["blame", "show"]);
const GIT_MUTATING_COMMANDS = new Set([
  "add",
  "am",
  "apply",
  "checkout",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "fetch",
  "gc",
  "init",
  "merge",
  "mv",
  "notes",
  "pull",
  "push",
  "rebase",
  "reflog",
  "replace",
  "reset",
  "restore",
  "revert",
  "rm",
  "switch",
  "tag",
  "update-index",
  "update-ref",
  "worktree",
]);
const FORBIDDEN_SCOPE_FLAGS = new Set([
  "--all",
  "--alternate-refs",
  "--branches",
  "--cached",
  "--exclude",
  "--exclude-hidden",
  "--glob",
  "--not",
  "--reflog",
  "--remotes",
  "--staged",
  "--stdin",
  "--tags",
  "--walk-reflogs",
]);
const FORBIDDEN_HISTORY_OPTIONS = new Set(["--output"]);
const ALTERNATE_REPOSITORY_OPTIONS = new Set(["--git-dir", "--work-tree", "--namespace", "-C"]);
const ALTERNATE_REPOSITORY_ENVIRONMENT = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
]);
const GIT_OPTIONS_WITH_VALUE = new Set(["--config-env", "--git-dir", "--namespace", "--work-tree", "-C", "-c"]);
const GIT_HISTORY_OPTIONS_WITH_VALUE = new Set([
  "--after",
  "--author",
  "--before",
  "--committer",
  "--date",
  "--diff-filter",
  "--encoding",
  "--format",
  "--grep",
  "--max-count",
  "--pretty",
  "--since",
  "--skip",
  "--until",
  "-n",
  "-G",
  "-S",
]);
const GIT_HISTORY_OPTIONS_WITH_OPTIONAL_VALUE = new Set(["--ancestry-path", "--decorate", "--no-walk"]);
const GIT_HISTORY_FLAG_OPTIONS = new Set([
  "--all-match",
  "--boundary",
  "--author-date-order",
  "--cherry",
  "--cherry-mark",
  "--cherry-pick",
  "--date-order",
  "--no-decorate",
  "--dense",
  "--first-parent",
  "--follow",
  "--full-history",
  "--invert-grep",
  "--left-right",
  "--merges",
  "--name-only",
  "--name-status",
  "--no-merges",
  "--no-patch",
  "--oneline",
  "--patch",
  "--pickaxe-all",
  "--pickaxe-regex",
  "--regexp-ignore-case",
  "--reverse",
  "--stat",
  "-p",
  "-q",
  "-s",
  "--simplify-by-decoration",
  "--simplify-merges",
  "--sparse",
  "--topo-order",
  "--use-mailmap",
  "--no-use-mailmap",
]);
const GIT_HISTORY_SHORT_FLAG_OPTIONS = new Set(["c", "e", "m", "n", "p", "q", "r", "s", "t", "u", "v", "w"]);
const GIT_HISTORY_SHORT_OPTIONS_WITH_VALUE = new Set(["G", "L", "S"]);
const INTERNAL_SUBAGENT_PATH_PATTERN = /(?:^|[\\/])(?:\.pi[\\/]agent[\\/]sessions|subagent-artifacts)(?:[\\/]|$)/i;
const REVIEW_GIT_TIMEOUT_MS = 120_000;
const REVIEW_GIT_MAX_BUFFER = 50 * 1024 * 1024;
const REVIEW_DIFF_PARAMETERS = Type.Object({
  path: Type.String({ description: "Repository-relative path of a file in the resolved review scope." }),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset for paginated per-file diff retrieval; use details.nextOffset when details.truncated is true." })),
});
export type ReviewDiffScope = Omit<ReviewTodoScope, "repoRoot"> & {
  readonly repoRoot: string;
};
// Older generated scope bridges did not retain the repository root.
// The guard still accepts them and falls back to ctx.cwd (see execute).
export type LegacyReviewDiffScope = Omit<ReviewDiffScope, "repoRoot"> & {
  readonly repoRoot?: string;
};
const REVIEW_SHELL_INSPECTION_COMMANDS = new Set([
  "awk",
  "cat",
  "cut",
  "echo",
  "file",
  "find",
  "grep",
  "head",
  "ls",
  "printf",
  "pwd",
  "rg",
  "sed",
  "sort",
  "stat",
  "tail",
  "tree",
  "wc",
  "which",
]);
const REVIEW_SHELL_INSPECTION_REASON =
  "Blocked diagnostic Bash during code review. Use the read tool for known files, the supplied diff or review_diff for committed changes, and targeted standalone checks instead of retrying this shell probe.";
const REVIEW_DYNAMIC_EXECUTABLE_REASON =
  "Blocked unresolved shell executable during code review. Use a literal executable so the review guard can verify command scope before execution.";
const REVIEW_MULTIPLE_COMMANDS_REASON =
  "Blocked multiple shell commands during code review. Run exactly one shell command per Bash call.";
const REVIEW_UNSUPPORTED_SHELL_COMMANDS = new Set([
  ".",
  "ash",
  "bash",
  "builtin",
  "busybox",
  "chroot",
  "csh",
  "dash",
  "doas",
  "eval",
  "fish",
  "flock",
  "ksh",
  "mksh",
  "nice",
  "nohup",
  "nsenter",
  "parallel",
  "powershell",
  "pwsh",
  "runas",
  "runuser",
  "setsid",
  "sh",
  "source",
  "ssh",
  "su",
  "sudo",
  "tcsh",
  "time",
  "timeout",
  "xargs",
  "zsh",
]);

/**
 * Runtime executables are allowed for ordinary project commands. Only inline
 * evaluation forms remain opaque to the review scope parser.
 */
const REVIEW_INTERPRETER_COMMAND_PATTERN =
  /^(?:bun|deno|lua|node|nodejs|perl|php|pypy|python|ruby)(?:\d+(?:\.\d+)*)?$/;
const REVIEW_OPAQUE_SHELL_REASON =
  "Blocked opaque shell wrapper or command substitution during code review. Use a literal executable and arguments so the review guard can verify command scope before execution.";

const execFileAsync = promisify(execFile);

// review_diff cache: one generation fans out to 7 lenses that each fetch
// every changed file, so repeated git spawns for identical content stall
// large reviews. Cache is keyed by repo+baseline+path and bounded; only
// modest diffs are kept so a huge file cannot bloat memory.
const REVIEW_DIFF_CACHE_MAX_ENTRIES = 200;
const REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS = 5_000_000;
// One generation fans out to 7 lenses that each fetch every changed file,
// so an uncapped per-file bundle multiplies in every lens prompt. Return
// at most ~30KB per page with a total-size note, like the inline cap.
// Pages are fetched with `offset`; `details.truncated` plus `nextOffset`
// let a lens retrieve the tail instead of silently missing it.
export const REVIEW_DIFF_RETURN_MAX_CHARS = 30_000;

function paginateReviewDiffText(text: string, offset: number, cachedChars?: readonly string[]): { text: string; truncated: boolean; nextOffset?: number; totalChars: number } {
  const chars = cachedChars ?? Array.from(text);
  const totalChars = chars.length;
  if (offset !== 0 && offset >= totalChars) {
    throw new Error(`Invalid review_diff offset: out of range (total ${totalChars})`);
  }
  const start = Math.max(0, offset);
  // Fast path: remaining slice fits in one page.
  if (totalChars - start <= REVIEW_DIFF_RETURN_MAX_CHARS) {
    const prefix = start > 0 ? `…continued from char ${start} of ${totalChars} — ` : "";
    return { text: `${prefix}${chars.slice(start).join("")}`, truncated: false, totalChars };
  }
  const page = chars.slice(start, start + REVIEW_DIFF_RETURN_MAX_CHARS).join("");
  const nextOffset = start + REVIEW_DIFF_RETURN_MAX_CHARS;
  const prefix = start > 0 ? `…continued from char ${start} of ${totalChars} — ` : "";
  return { text: `${prefix}${page}\n…truncated, ${Buffer.byteLength(text, "utf8")} bytes total — partial coverage: fetch next page with offset ${nextOffset}`, truncated: true, nextOffset, totalChars };
}

const reviewDiffCache = new Map<string, { text: string; truncated: boolean; nextOffset?: number; totalChars: number; chars: number }>();
let reviewDiffCacheChars = 0;
// Coverage signal consumed at settlement: files that returned truncated:true
// without a later truncated:false page are partial coverage, not full review.
const reviewDiffCoverage = new Map<string, { complete: boolean; totalChars: number; nextExpected?: number }>();

// Raw per-file diffs keyed without offset so paginated tail fetches reuse
// one `git diff` instead of re-running it per page. The cached code-point
// array keeps sequential page fetches O(N + P) instead of O(P x N).
// Pages stay in `reviewDiffCache` for sharing across the 7-lens fanout.
const reviewDiffRawCache = new Map<string, { text: string; chars: string[] }>();
let reviewDiffRawChars = 0;
// In-flight raw diffs so 7 parallel lenses share one `git diff` on a cold cache.
const reviewDiffRawInflight = new Map<string, Promise<{ text: string; chars: string[] }>>();

export function clearReviewDiffCache(): void {
  reviewDiffCache.clear();
  reviewDiffCacheChars = 0;
  reviewDiffRawCache.clear();
  reviewDiffRawChars = 0;
  reviewDiffRawInflight.clear();
  reviewDiffCoverage.clear();
}

export function clearReviewDiffCoverage(): void {
  reviewDiffCoverage.clear();
}

export function getReviewDiffIncompleteFiles(): string[] {
  return [...reviewDiffCoverage.entries()].filter(([, v]) => !v.complete).map(([k]) => k);
}

export const REVIEW_DIFF_TRUNCATED_SIGNAL = "Partial review_diff coverage";

export function formatReviewDiffTruncatedDiagnostic(incomplete: string[]): string | undefined {
  if (incomplete.length === 0) return undefined;
  return `${REVIEW_DIFF_TRUNCATED_SIGNAL}: ${incomplete.length} file(s) truncated before the tail was fetched (${incomplete.slice(0, 5).join(", ")}${incomplete.length > 5 ? ", …" : ""}); fetch remaining pages via offset/nextOffset until truncated is false`;
}

function markReviewDiffCoverage(path: string, truncated: boolean, totalChars: number, offset: number, nextOffset?: number): void {
  const prev = reviewDiffCoverage.get(path);
  // Already fully reviewed under the pinned baseline; keep complete.
  if (prev?.complete) return;
  if (truncated) {
    if (offset === 0) {
      // Parallel lenses re-fetch the head while another lens is mid-chain:
      // never regress a larger nextExpected back to the first page.
      const prevExpected = prev?.nextExpected;
      const mergedNext = nextOffset === undefined
        ? prevExpected
        : prevExpected === undefined || !prev || prev.totalChars !== totalChars
          ? nextOffset
          : Math.max(prevExpected, nextOffset);
      if (!prev || prev.totalChars !== totalChars || prevExpected === undefined || (nextOffset !== undefined && mergedNext !== prevExpected)) {
        reviewDiffCoverage.set(path, { complete: false, totalChars, ...(mergedNext !== undefined ? { nextExpected: mergedNext } : {}) });
      }
      // Else head re-fetch behind an in-flight chain: keep waiting.
    } else if (prev && prev.nextExpected !== undefined && offset === prev.nextExpected) {
      reviewDiffCoverage.set(path, { complete: false, totalChars, ...(nextOffset !== undefined ? { nextExpected: nextOffset } : {}) });
    } else if (!prev) {
      // Tail fetched before the head: head is still missing.
      reviewDiffCoverage.set(path, { complete: false, totalChars });
    }
    // Else out-of-order: keep waiting for the expected offset.
  } else if (offset === 0) {
    reviewDiffCoverage.set(path, { complete: true, totalChars });
  } else if (prev && prev.nextExpected !== undefined && offset === prev.nextExpected) {
    reviewDiffCoverage.set(path, { complete: true, totalChars });
  } else if (!prev) {
    // Tail-only or overshoot with no head chain: not complete.
    reviewDiffCoverage.set(path, { complete: false, totalChars });
  }
  // Else out-of-order tail: keep previous incomplete state.
}

export function reviewDiffCacheStats(): { entries: number; chars: number; rawEntries: number; rawChars: number } {
  return { entries: reviewDiffCache.size, chars: reviewDiffCacheChars, rawEntries: reviewDiffRawCache.size, rawChars: reviewDiffRawChars };
}

function reviewDiffCacheKey(repoRoot: string, baseline: string, path: string, offset = 0): string {
  return `${repoRoot}\0${baseline}\0${path}\0${offset}`;
}

function reviewDiffRawCacheKey(repoRoot: string, baseline: string, path: string): string {
  return `${repoRoot}\0${baseline}\0${path}`;
}

// Model-spelled paths vary ("./a.ts", "a.ts", "a//b.ts"); the scope list
// holds canonical git-relative names. Normalize spelling before the
// allowlist check so valid files are not rejected, while absolute paths
// and parent escapes still fail closed.
export function normalizeReviewDiffPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const path = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/");
  if (path.length === 0 || path.startsWith("/")) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "..")) return undefined;
  // Single-dot segments are valid git spelling, not escapes: resolve them.
  const resolved = segments.filter((segment) => segment !== ".");
  if (resolved.length === 0) return undefined;
  return resolved.join("/");
}

async function runReviewGit(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: REVIEW_GIT_TIMEOUT_MS,
    maxBuffer: REVIEW_GIT_MAX_BUFFER,
  });
  return stdout;
}

export function reviewSubagentArtifactViolation(value: string | undefined): string | undefined {
  if (value === undefined || !INTERNAL_SUBAGENT_PATH_PATTERN.test(value)) return undefined;
  return "Blocked access to Pi's internal subagent artifacts. Use the subagent tool's returned findings directly; do not find or reconstruct paths under ~/.pi/agent/sessions.";
}

function shellWords(command: string) {
  const words: string[] = [];
  let word = "";
  let wordStarted = false;
  let quote: "'" | '"' | undefined;
  let escaped = false;

  const pushWord = () => {
    if (wordStarted) words.push(word);
    word = "";
    wordStarted = false;
  };

  for (const character of command) {
    if (escaped) {
      word += character;
      wordStarted = true;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (character === "'") quote = undefined;
      else word += character;
      wordStarted = true;
      continue;
    }

    if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === "\\") {
        escaped = true;
        wordStarted = true;
      } else word += character;
      wordStarted = true;
      continue;
    }

    if (character === "'") {
      quote = "'";
      wordStarted = true;
    } else if (character === '"') {
      quote = '"';
      wordStarted = true;
    } else if (character === "\\") {
      escaped = true;
      wordStarted = true;
    } else if (/\s/.test(character)) {
      pushWord();
    } else {
      word += character;
      wordStarted = true;
    }
  }

  if (escaped) word += "\\";
  pushWord();
  return words;
}

function shellSegments(command: string) {
  const segments: string[] = [];
  let segment = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  const pushSegment = () => {
    if (segment.trim()) segments.push(segment.trim());
    segment = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (character === undefined) continue;

    if (escaped) {
      segment += character;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      segment += character;
      if (character === "'") quote = undefined;
      continue;
    }

    if (quote === '"') {
      segment += character;
      if (character === '"') quote = undefined;
      else if (character === "\\") escaped = true;
      continue;
    }

    if (character === "'") {
      quote = "'";
      segment += character;
    } else if (character === '"') {
      quote = '"';
      segment += character;
    } else if (character === "\\") {
      escaped = true;
      segment += character;
    } else if (character === ";" || character === "|" || character === "&" || character === "\n") {
      pushSegment();
      if ((character === "|" || character === "&") && command[index + 1] === character) index += 1;
    } else {
      segment += character;
    }
  }

  pushSegment();
  return segments;
}

function hasUnquotedShellSeparator(command: string) {
  let quote: "'" | '"' | undefined;
  let escaped = false;

  for (const character of command) {
    if (escaped) {
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (character === "'") quote = undefined;
      continue;
    }

    if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === "\\") escaped = true;
      continue;
    }

    if (character === "\\") {
      escaped = true;
    } else if (character === "'") {
      quote = "'";
    } else if (character === '"') {
      quote = '"';
    } else if (character === ";" || character === "|" || character === "&" || character === "\n") {
      return true;
    }
  }

  return false;
}

function shellCommandWrapperIndex(words: string[]) {
  let index = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] ?? "")) index += 1;

  const wrapper = words[index];
  if (wrapper === "command" || wrapper === "exec") {
    index += 1;
    while (index < words.length) {
      const word = words[index] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        index += 1;
        continue;
      }
      if (word === "--") {
        index += 1;
        break;
      }
      if (wrapper === "exec" && word === "-a") {
        index += 2;
        continue;
      }
      if (wrapper === "exec" && (word.startsWith("-a") && word.length > 2 || word.startsWith("-a="))) {
        index += 1;
        continue;
      }
      if (word.startsWith("-")) {
        index += 1;
        continue;
      }
      break;
    }
  }

  return index;
}

function shellCommandIndex(words: string[]) {
  let index = shellCommandWrapperIndex(words);

  if (words[index] === "env") {
    index += 1;
    while (index < words.length) {
      const word = words[index] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        index += 1;
        continue;
      }
      if (word === "--") {
        index += 1;
        break;
      }
      if (word === "-u" || word === "--unset" || word === "-C" || word === "--chdir") {
        index += 2;
        continue;
      }
      if (
        word.startsWith("-u") && word.length > 2
        || word.startsWith("--unset=")
        || word.startsWith("-C") && word.length > 2
        || word.startsWith("--chdir=")
      ) {
        index += 1;
        continue;
      }
      if (word.startsWith("-")) {
        index += 1;
        continue;
      }
      break;
    }
  }

  return index;
}

function shellCommandToken(words: string[]) {
  return words[shellCommandIndex(words)];
}

function shellCommandName(words: string[]) {
  return shellCommandToken(words)?.split("/").pop()?.toLowerCase();
}

function normalizeShellCommandName(commandName: string) {
  return commandName.endsWith(".exe") ? commandName.slice(0, -4) : commandName;
}

function hasInterpreterEvaluation(commandName: string | undefined, args: string[]) {
  if (commandName === undefined) return false;

  const normalizedName = normalizeShellCommandName(commandName);
  if (!REVIEW_INTERPRETER_COMMAND_PATTERN.test(normalizedName)) return false;

  if (normalizedName === "deno" && args[0] === "eval") return true;
  if (args.some((arg) => arg === "-e" || arg === "--eval" || arg.startsWith("--eval="))) return true;
  if (
    (normalizedName === "bun" || normalizedName === "node" || normalizedName === "nodejs") &&
    args.some((arg) => arg === "-p" || arg === "--print" || arg.startsWith("--print="))
  ) {
    return true;
  }
  if ((normalizedName === "python" || normalizedName === "pypy") && args.includes("-c")) return true;
  if (normalizedName === "php" && args.includes("-r")) return true;
  if (normalizedName === "perl" && (args.includes("-e") || args.includes("-E"))) return true;

  return false;
}

function hasShellSubstitution(command: string) {
  let quote: "'" | '"' | undefined;
  let escaped = false;

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    const nextCharacter = command[index + 1];
    const characterAfterNext = command[index + 2];
    if (character === undefined) continue;

    if (escaped) {
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (character === "'") quote = undefined;
      continue;
    }

    if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === "\\") escaped = true;
      else if (character === "`" || (character === "$" && nextCharacter === "(" && characterAfterNext !== "(")) return true;
      continue;
    }

    if (character === "\\") {
      escaped = true;
    } else if (character === "'") {
      quote = "'";
    } else if (character === '"') {
      quote = '"';
    } else if (character === "`" || (character === "$" && nextCharacter === "(" && characterAfterNext !== "(")) return true;
    else if ((character === "<" || character === ">") && nextCharacter === "(") return true;
  }

  return false;
}

// Wrapper, executable, inspection, and git-arg checks share one tokenization
// per Bash call; substitution and separator scans still parse separately.
type TokenizedShellCommand = { segments: string[]; words: string[][] };

function tokenizeShellCommand(command: string): TokenizedShellCommand {
  const segments = shellSegments(command);
  return { segments, words: segments.map((segment) => shellWords(segment)) };
}

function hasUnsupportedShellWrapperTokens(tokens: TokenizedShellCommand) {
  return tokens.segments.some((_segment, segmentIndex) => {
    const words = tokens.words[segmentIndex] ?? [];
    const wrapperIndex = shellCommandWrapperIndex(words);
    const wrapperName = words[wrapperIndex]?.split("/").pop()?.toLowerCase();
    const commandIndex = shellCommandIndex(words);
    const commandName = words[commandIndex]?.split("/").pop()?.toLowerCase();
    if (commandName !== undefined) {
      if (REVIEW_UNSUPPORTED_SHELL_COMMANDS.has(normalizeShellCommandName(commandName))) return true;
      if (hasInterpreterEvaluation(commandName, words.slice(commandIndex + 1))) return true;
    }

    if (wrapperName !== "env") return false;
    for (let index = wrapperIndex + 1; index < words.length; index += 1) {
      const word = words[index] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      if (word === "--") break;
      if (word === "-S" || (word.startsWith("-S") && word.length > 2) || word === "--split-string" || word.startsWith("--split-string=")) return true;
      if (word === "-u" || word === "--unset" || word === "-C" || word === "--chdir") {
        index += 1;
        continue;
      }
      if (
        word.startsWith("-u") && word.length > 2
        || word.startsWith("--unset=")
        || word.startsWith("-C") && word.length > 2
        || word.startsWith("--chdir=")
      ) continue;
      if (!word.startsWith("-")) break;
    }
    return false;
  });
}

function hasUnresolvedShellExecutableTokens(tokens: TokenizedShellCommand) {
  return tokens.words.some((words) => shellCommandToken(words)?.includes("$") ?? false);
}

/**
 * Return an advisory block reason for routine shell probes that should use
 * permission-free file and review tools. This is workflow guidance, not a
 * complete Bash gate.
 */
export function reviewShellInspectionViolation(command: string): string | undefined {
  return reviewShellInspectionViolationTokens(tokenizeShellCommand(command));
}

function reviewShellInspectionViolationTokens(tokens: TokenizedShellCommand): string | undefined {
  for (const words of tokens.words) {
    const commandName = shellCommandName(words);
    if (commandName && REVIEW_SHELL_INSPECTION_COMMANDS.has(commandName)) return REVIEW_SHELL_INSPECTION_REASON;
  }

  return undefined;
}

function findGitArgumentListsTokens(tokens: TokenizedShellCommand) {
  const invocations: Array<{
    prefix: string[];
    args: string[];
    inheritedRepositoryEnvironment: boolean;
  }> = [];
  let inheritedRepositoryEnvironment = false;

  for (const words of tokens.words) {
    const commandIndex = shellCommandIndex(words);
    const commandName = words[commandIndex]?.split("/").pop()?.toLowerCase();
    if (commandName === "git" || commandName === "git.exe") {
      invocations.push({
        prefix: words.slice(0, commandIndex),
        args: words.slice(commandIndex),
        inheritedRepositoryEnvironment,
      });
    }

    if (hasPersistentAlternateRepositoryEnvironment(words)) {
      inheritedRepositoryEnvironment = true;
    }
  }

  return invocations;
}

function getGitSubcommand(invocation: string[]) {
  const args = invocation.slice(1);
  let index = 0;

  while (index < args.length) {
    const option = args[index];
    if (!option?.startsWith("-")) break;

    if (GIT_OPTIONS_WITH_VALUE.has(option)) index += 2;
    else if (option.startsWith("--config-env=") || option.startsWith("--git-dir=") || option.startsWith("--namespace=") || option.startsWith("--work-tree=") || option.startsWith("-C")) index += 1;
    else index += 1;
  }

  return {
    subcommand: args[index],
    subcommandIndex: index,
    args,
  };
}

function historyOptionConsumesNextArgument(arg: string, subcommand?: string) {
  if (arg === "-n" && subcommand === "shortlog") return false;
  if (GIT_HISTORY_OPTIONS_WITH_VALUE.has(arg)) return true;
  if (GIT_HISTORY_OPTIONS_WITH_OPTIONAL_VALUE.has(arg)) return false;
  if (GIT_HISTORY_FLAG_OPTIONS.has(arg)) return false;

  const equalsIndex = arg.indexOf("=");
  if (
    equalsIndex > 0
    && (GIT_HISTORY_OPTIONS_WITH_VALUE.has(arg.slice(0, equalsIndex))
      || GIT_HISTORY_OPTIONS_WITH_OPTIONAL_VALUE.has(arg.slice(0, equalsIndex)))
  ) {
    return false;
  }
  if (arg.startsWith("--format:") || arg.startsWith("--pretty:")) return false;
  if (/^-n(?:=\d+|\d+)$/.test(arg) || /^-\d+$/.test(arg) || /^-[SG].+/.test(arg)) return false;

  // Short options may be bundled (`-sne`). Treat recognized value-taking
  // options as consuming the next token only when they are not already
  // carrying their value in the bundle. Unknown short letters are treated as
  // flags here; Git will validate them, while this advisory parser avoids
  // rejecting otherwise normal short-option syntax.
  if (/^-[^-].+$/.test(arg)) {
    const shortOptions = arg.slice(1);
    for (let index = 0; index < shortOptions.length; index += 1) {
      const option = shortOptions[index];
      if (option === undefined) continue;
      if ((option === "n" && subcommand !== "shortlog") || GIT_HISTORY_SHORT_OPTIONS_WITH_VALUE.has(option)) {
        return index === shortOptions.length - 1;
      }
      if (GIT_HISTORY_SHORT_FLAG_OPTIONS.has(option)) continue;
    }
    return false;
  }

  // Unknown long options are deliberately left unclassified. The caller may
  // skip one possible operand instead of turning an incomplete option table
  // into a false-positive scope violation.
  return undefined;
}

function shouldSkipUnknownHistoryOptionOperand(
  args: string[],
  index: number,
  allowSymmetricRange: boolean,
) {
  const value = args[index + 1];
  if (value === undefined || value === "--" || value.startsWith("-")) return false;
  if (value === "main..HEAD" || (allowSymmetricRange && value === "main...HEAD")) return false;
  return true;
}

function hasLocalMainRange(
  args: string[],
  subcommandIndex: number,
  allowSymmetricRange: boolean,
  changedFiles?: readonly string[],
) {
  let foundRange = false;

  for (let index = subcommandIndex + 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--") return foundRange;

    if (arg === "main..HEAD" || (allowSymmetricRange && arg === "main...HEAD")) {
      if (foundRange) return false;
      foundRange = true;
      continue;
    }

    if (arg.startsWith("-")) {
      const consumesNextArgument = historyOptionConsumesNextArgument(arg, args[subcommandIndex]);
      if (consumesNextArgument === undefined) {
        if (shouldSkipUnknownHistoryOptionOperand(args, index, allowSymmetricRange)) index += 1;
        continue;
      }
      if (consumesNextArgument) {
        const value = args[index + 1];
        if (value === undefined || value === "--" || value.startsWith("-")) return false;
        index += 1;
      }
      continue;
    }

    if (allowSymmetricRange && changedFiles?.includes(arg)) continue;
    return false;
  }

  return foundRange;
}

function argsBeforePathspecSeparator(args: string[]) {
  const separatorIndex = args.indexOf("--");
  return separatorIndex === -1 ? args : args.slice(0, separatorIndex);
}

function hasForbiddenScopeArgument(args: string[]) {
  return argsBeforePathspecSeparator(args).some((arg) => {
    if (FORBIDDEN_SCOPE_FLAGS.has(arg)) return true;
    return [...FORBIDDEN_SCOPE_FLAGS].some((flag) => arg.startsWith(`${flag}=`));
  });
}

function hasForbiddenHistoryArgument(args: string[]) {
  return argsBeforePathspecSeparator(args).some((arg) => {
    if (FORBIDDEN_HISTORY_OPTIONS.has(arg)) return true;
    return [...FORBIDDEN_HISTORY_OPTIONS].some((option) => arg.startsWith(`${option}=`));
  });
}

function hasRemoteRef(args: string[], subcommandIndex: number) {
  for (let index = subcommandIndex + 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined || arg === "--") return false;

    if (arg.startsWith("-")) {
      const consumesNextArgument = historyOptionConsumesNextArgument(arg, args[subcommandIndex]);
      if (consumesNextArgument === undefined) {
        if (shouldSkipUnknownHistoryOptionOperand(args, index, false)) index += 1;
      } else if (consumesNextArgument) {
        index += 1;
      }
      continue;
    }

    if (/^(?:refs\/)?remotes\//.test(arg) || /^(?:origin|upstream)\//.test(arg)) return true;
  }

  return false;
}

function hasAlternateRepositorySelector(args: string[]) {
  return argsBeforePathspecSeparator(args).some(
    (arg) =>
      ALTERNATE_REPOSITORY_OPTIONS.has(arg) ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--namespace=") ||
      arg.startsWith("--work-tree=") ||
      (arg.startsWith("-C") && arg.length > 2),
  );
}

function hasAlternateRepositoryEnvironment(words: string[]) {
  return words.some((word) => {
    const name = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word)?.[1]?.toUpperCase();
    return name !== undefined && ALTERNATE_REPOSITORY_ENVIRONMENT.has(name);
  });
}

function hasAlternateRepositoryWrapper(words: string[]) {
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] !== "env") continue;
    for (let optionIndex = index + 1; optionIndex < words.length; optionIndex += 1) {
      const word = words[optionIndex] ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      if (word === "--") break;
      if (
        word === "-C"
        || word === "--chdir"
        || (word.startsWith("-C") && word.length > 2)
        || word.startsWith("--chdir=")
      ) return true;
      if (word === "-u" || word === "--unset") {
        optionIndex += 1;
        continue;
      }
      if (word.startsWith("-u") && word.length > 2 || word.startsWith("--unset=")) {
        continue;
      }
      if (!word.startsWith("-")) break;
    }
  }
  return false;
}

function hasPersistentAlternateRepositoryEnvironment(words: string[]) {
  if (words[0] === "export") return hasAlternateRepositoryEnvironment(words.slice(1));
  return words.length > 0 && words.every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) && hasAlternateRepositoryEnvironment(words);
}

/**
 * Return an advisory block reason for a high-confidence literal violation.
 * This checks shell and Git command shapes that are clearly outside the review
 * workflow, but it is not a complete parser or a security/policy gate. Unknown
 * Git option syntax is intentionally tolerated so valid commands are not
 * rejected merely because this best-effort parser has not catalogued an option.
 */
export function reviewGitScopeViolation(
  command: string,
  reviewScope?: Pick<ReviewDiffScope, "changedFiles">,
): string | undefined {
  return reviewGitScopeViolationTokens(tokenizeShellCommand(command), command, reviewScope);
}

// Single-parse entry for a Bash call: the shell shape checks and both
// violation checks share one tokenization.
export function reviewBashScopeViolation(
  command: string,
  reviewScope?: Pick<ReviewDiffScope, "changedFiles">,
): string | undefined {
  const tokens = tokenizeShellCommand(command);
  return reviewGitScopeViolationTokens(tokens, command, reviewScope)
    ?? reviewShellInspectionViolationTokens(tokens);
}

function reviewGitScopeViolationTokens(
  tokens: TokenizedShellCommand,
  command: string,
  reviewScope?: Pick<ReviewDiffScope, "changedFiles">,
): string | undefined {
  if (hasShellSubstitution(command) || hasUnsupportedShellWrapperTokens(tokens)) return REVIEW_OPAQUE_SHELL_REASON;
  if (hasUnresolvedShellExecutableTokens(tokens)) return REVIEW_DYNAMIC_EXECUTABLE_REASON;
  if (hasUnquotedShellSeparator(command)) return REVIEW_MULTIPLE_COMMANDS_REASON;

  for (const { prefix, args: invocation, inheritedRepositoryEnvironment } of findGitArgumentListsTokens(tokens)) {
    const { subcommand, subcommandIndex, args } = getGitSubcommand(invocation);

    if (
      inheritedRepositoryEnvironment
      || hasAlternateRepositoryEnvironment(prefix)
      || hasAlternateRepositoryWrapper(prefix)
      || hasAlternateRepositorySelector(args)
    ) {
      return "Blocked alternate Git repository. Review history and diffs must use the checked-out repository's local main and HEAD; do not use -C, --git-dir, --namespace, --work-tree, or repository-selecting Git environment variables.";
    }

    if (!subcommand) continue;

    if (hasForbiddenScopeArgument(args)) {
      return "Blocked Git scope expansion. Review history and diffs must not use --all, remote/ref discovery, reflogs, or staged changes; use local main and HEAD only.";
    }

    if (hasForbiddenHistoryArgument(args)) {
      return "Blocked Git history output. Review commands must not write files; use the supplied committed diff or review_diff instead.";
    }

    if (hasRemoteRef(args, subcommandIndex)) {
      return "Blocked remote Git ref. This review must use the checked-out repository's local main and HEAD, not origin/*, upstream/*, or refs/remotes/*.";
    }

    if (subcommand === "status") {
      return "Blocked unnecessary working-tree inspection. The extension already resolved the committed review scope; use the supplied scope and diff instead of running git status.";
    }

    if (subcommand === "diff") {
      if (!hasLocalMainRange(args, subcommandIndex, true, reviewScope?.changedFiles)) {
        return "Blocked unscoped Git diff. Use git diff main...HEAD ... or the supplied committed diff/review_diff instead of reading working-tree changes.";
      }
      continue;
    }

    if (BOUNDED_HISTORY_COMMANDS.has(subcommand)) {
      if (!hasLocalMainRange(args, subcommandIndex, false)) {
        return `Blocked unscoped Git ${subcommand}. Use git ${subcommand} main..HEAD ... for history inside this review's local-main range.`;
      }
      continue;
    }

    if (UNSCOPED_HISTORY_COMMANDS.has(subcommand)) {
      return `Blocked unscoped Git ${subcommand}. Use the supplied committed diff/review_diff or a bounded local-main history command.`;
    }

    if (GIT_MUTATING_COMMANDS.has(subcommand)) {
      return `Blocked Git ${subcommand} mutation during code review. Review commands must not modify the repository.`;
    }
  }

  return undefined;
}

/**
 * Commit-only block for unstaged `--fix` runs. The fixer works in the main
 * session with Bash available, so "keep fixes unstaged" needs code behind it:
 * any literal `git commit` invocation is blocked while the fixer must leave
 * its work uncommitted. Other commands pass through; the fixer still needs
 * `git diff`, `git log`, and `git status` to verify its work.
 */
export function reviewFixCommitViolation(command: string): string | undefined {
  for (const { args: invocation } of findGitArgumentListsTokens(tokenizeShellCommand(command))) {
    const { subcommand } = getGitSubcommand(invocation);
    if (subcommand === "commit") {
      return "Blocked git commit during unstaged review fixes. Keep fixes unstaged; rerun --fix with per-fix commits to commit each fix.";
    }
  }
  return undefined;
}

export function registerReviewGitScopeGuard(
  pi: ExtensionAPI,
  enabled: () => boolean = () => true,
  getReviewScope: () => ReviewDiffScope | LegacyReviewDiffScope | undefined = () => undefined,
  fixCommitBlock: () => boolean = () => false,
) {
  pi.registerTool({
    name: "review_diff",
    label: "Review diff",
    defaultActive: false,
    description: "Read one changed file's committed diff from the local-main...HEAD scope resolved at review start (30KB pages; follow details.nextOffset while details.truncated is true). Uses pinned repository/base/head SHAs, accepts only listed changed files, does not invoke Bash or read working-tree changes, and never fetches or falls back to a remote base.",
    promptSnippet: "Read one listed file from the frozen local-main...HEAD committed diff (30KB pages; follow nextOffset while truncated, no Bash or working-tree changes)",
    parameters: REVIEW_DIFF_PARAMETERS,
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!enabled()) throw new Error("review_diff is available only during an active code review.");

      const reviewScope = getReviewScope();
      if (!reviewScope) throw new Error("No resolved review scope is available for review_diff.");
      const requestedPath = normalizeReviewDiffPath((params as { path?: unknown })?.path);
      const scopedPath = requestedPath !== undefined
        ? reviewScope.changedFiles.find((file) => normalizeReviewDiffPath(file) === requestedPath)
        : undefined;
      if (scopedPath === undefined) {
        throw new Error(`Path is not part of the resolved review scope: ${params.path}`);
      }

      // Reuse the local-main and HEAD SHAs captured when this review started;
      // do not re-resolve the baseline or mix in working-tree changes here.
      const baseline = `${reviewScope.mainSha}...${reviewScope.headSha}`;
      // Older generated scope bridges did not retain the repository root. Keep
      // those sessions usable while all newly resolved scopes use the frozen root.
      const cwd = reviewScope.repoRoot ?? ctx.cwd;
      const rawOffset = (params as { offset?: unknown })?.offset;
      const offset = rawOffset === undefined ? 0 : typeof rawOffset === "number" && Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : NaN;
      if (!Number.isSafeInteger(offset)) {
        throw new Error(`Invalid review_diff offset: ${String(rawOffset)}`);
      }
      const cacheKey = reviewDiffCacheKey(cwd, baseline, scopedPath, offset);
      // Fail closed on gaps: a non-zero offset that is neither a retry nor the
      // expected next page would silently skip the middle (tool says done,
      // coverage stays incomplete). Throw the expected offset instead so the
      // pager retries the correct page. Head re-fetches (offset 0) always pass.
      const coverage = reviewDiffCoverage.get(scopedPath);
      if (!coverage?.complete && offset !== 0 && offset !== coverage?.nextExpected && !reviewDiffCache.has(cacheKey)) {
        throw new Error(`Invalid review_diff offset: expected ${coverage?.nextExpected ?? 0}`);
      }
      const cached = reviewDiffCache.get(cacheKey);
      if (cached !== undefined) {
        // Refresh insertion order so hot paths survive eviction (LRU, not FIFO).
        reviewDiffCache.delete(cacheKey);
        reviewDiffCache.set(cacheKey, cached);
        // Coverage stays accurate on cache hits: only a tail page fetched
        // in sequence from offset 0 clears the incomplete signal.
        markReviewDiffCoverage(scopedPath, cached.truncated, cached.totalChars, offset, cached.nextOffset);
        return {
          content: [{ type: "text", text: cached.text }],
          details: { baseline, path: scopedPath, truncated: cached.truncated, offset, ...(cached.nextOffset !== undefined ? { nextOffset: cached.nextOffset } : {}), totalChars: cached.totalChars },
        };
      }
      const rawKey = reviewDiffRawCacheKey(cwd, baseline, scopedPath);
      let rawEntry = reviewDiffRawCache.get(rawKey);
      if (rawEntry !== undefined) {
        // LRU, not FIFO — hot files must survive eviction during the 7-lens fanout.
        reviewDiffRawCache.delete(rawKey);
        reviewDiffRawCache.set(rawKey, rawEntry);
      }
      if (rawEntry === undefined) {
        let inflight = reviewDiffRawInflight.get(rawKey);
        if (inflight === undefined) {
          inflight = (async () => {
            const fetched = await runReviewGit(
              cwd,
              // Pin text rendering like the inline diff: repo `.gitattributes`
              // (`-diff`, `diff=`, textconv) must not hide per-file content.
              ["--literal-pathspecs", "diff", "--text", "--no-ext-diff", "--no-textconv", baseline, "--", scopedPath],
            );
            const entry = { text: fetched, chars: Array.from(fetched) };
            reviewDiffRawCache.delete(rawKey);
            reviewDiffRawCache.set(rawKey, entry);
            reviewDiffRawChars += entry.chars.length;
            // shortcut: a single oversize entry exceeds the cap; keep the most-recent so tail pages reuse one git diff instead of re-running per page.
            while (reviewDiffRawCache.size > 1 && (reviewDiffRawCache.size > REVIEW_DIFF_CACHE_MAX_ENTRIES || reviewDiffRawChars > REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS)) {
              const oldest = reviewDiffRawCache.keys().next();
              if (oldest.done) break;
              const oldestRaw = reviewDiffRawCache.get(oldest.value);
              reviewDiffRawCache.delete(oldest.value);
              if (oldestRaw !== undefined) reviewDiffRawChars -= oldestRaw.chars.length;
            }
            return entry;
          })();
          reviewDiffRawInflight.set(rawKey, inflight);
          try {
            rawEntry = await inflight;
          } finally {
            reviewDiffRawInflight.delete(rawKey);
          }
        } else {
          rawEntry = await inflight;
        }
      }
      const diffRaw = rawEntry.text;
      // Cap the returned per-file text: one generation fans out to 7 lenses
      // that each fetch every file, so an uncapped bundle bloats prompts.
      // A truncated page is partial coverage until the tail page is fetched
      // in sequence from offset 0.
      const pageSource = diffRaw || `(No committed diff for ${scopedPath}.)`;
      const page = paginateReviewDiffText(pageSource, offset, diffRaw ? rawEntry.chars : undefined);
      const { text, truncated } = page;
      markReviewDiffCoverage(scopedPath, truncated, page.totalChars, offset, page.nextOffset);
      reviewDiffCache.delete(cacheKey);
      const pageChars = Array.from(text).length;
      reviewDiffCache.set(cacheKey, { text, truncated, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), totalChars: page.totalChars, chars: pageChars });
      reviewDiffCacheChars += pageChars;
      // Bound total retained bytes, not just entries: 200 truncated
      // entries would otherwise hold ~6MB across consecutive reviews.
      while (reviewDiffCache.size > REVIEW_DIFF_CACHE_MAX_ENTRIES || reviewDiffCacheChars > REVIEW_DIFF_CACHE_MAX_TOTAL_CHARS) {
        const oldest = reviewDiffCache.keys().next();
        if (oldest.done) break;
        const oldestEntry = reviewDiffCache.get(oldest.value);
        reviewDiffCache.delete(oldest.value);
        if (oldestEntry !== undefined) reviewDiffCacheChars -= oldestEntry.chars;
      }
      return {
        content: [{ type: "text", text }],
        details: { baseline, path: scopedPath, truncated, offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), totalChars: page.totalChars },
      };
    },
  });

  pi.on("tool_call", (event, ctx) => {
    if (!enabled()) {
      // Unstaged `--fix` runs with the review guard off, but "keep fixes
      // unstaged" still needs code behind it: block literal `git commit`
      // while the fixer must leave its work uncommitted. All other commands
      // pass through so the fixer can still diff, log, and run checks.
      if (fixCommitBlock() && isToolCallEventType("bash", event)) {
        const commitReason = reviewFixCommitViolation(event.input.command);
        if (commitReason) return { block: true, reason: commitReason };
      }
      return;
    }

    if (isToolCallEventType("bash", event)) {
      // Bash remains available: these are cooperative-review nudges, not a
      // complete shell/Git gate. Only high-confidence literal violations block.
      const artifactReason = reviewSubagentArtifactViolation(event.input.command);
      if (artifactReason) {
        ctx.abort();
        return { block: true, reason: artifactReason };
      }

      // Wrapper/executable/inspection/git-arg checks share one tokenization;
      // substitution and separator scans still parse separately.
      const bashReason = reviewBashScopeViolation(event.input.command, getReviewScope());
      if (bashReason) {
        return { block: true, reason: bashReason };
      }

      return undefined;
    }

    if (isToolCallEventType("read", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    if (isToolCallEventType("find", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    if (isToolCallEventType("grep", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    if (isToolCallEventType("ls", event)) {
      const reason = reviewSubagentArtifactViolation(event.input.path);
      if (reason) {
        ctx.abort();
        return { block: true, reason };
      }
    }

    return undefined;
  });
}

export default function reviewGitScopeGuard(pi: ExtensionAPI) {
  registerReviewGitScopeGuard(pi);
}
