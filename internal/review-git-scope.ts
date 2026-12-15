/**
 * Git taxonomy and scope violation checks for the advisory review scope guard.
 *
 * Moved out of `review-git-scope-guard.ts` so the guard entry keeps only the
 * `registerReviewGitScopeGuard` bridge. No behavior change.
 */
import {
  hasShellSubstitution,
  hasUnquotedShellSeparator,
  hasUnresolvedShellExecutableTokens,
  hasUnsupportedShellWrapperTokens,
  reviewShellInspectionViolationTokens,
  shellCommandIndex,
  tokenizeShellCommand,
  REVIEW_DYNAMIC_EXECUTABLE_REASON,
  REVIEW_MULTIPLE_COMMANDS_REASON,
  REVIEW_OPAQUE_SHELL_REASON,
  type TokenizedShellCommand,
} from "./review-shell-parse.js";
import type { ReviewTodoScope } from "./review-todos.js";

export type ReviewDiffScope = Omit<ReviewTodoScope, "repoRoot"> & {
  readonly repoRoot: string;
  readonly diffFilePath?: string;
};
// Older generated scope bridges did not retain the repository root.
// The guard still accepts them and falls back to ctx.cwd (see execute).
export type LegacyReviewDiffScope = Omit<ReviewDiffScope, "repoRoot"> & {
  readonly repoRoot?: string;
};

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

function isAllowedScopedRange(arg: string, allowSymmetricRange: boolean, baseRef: string): boolean {
  // Legacy scopes without a baseRef default to "main" at the violation
  // entry points, so the configured base range alone covers both cases.
  return arg === `${baseRef}..HEAD` || (allowSymmetricRange && arg === `${baseRef}...HEAD`);
}

function shouldSkipUnknownHistoryOptionOperand(
  args: string[],
  index: number,
  allowSymmetricRange: boolean,
  baseRef: string,
) {
  const value = args[index + 1];
  if (value === undefined || value === "--" || value.startsWith("-")) return false;
  if (isAllowedScopedRange(value, allowSymmetricRange, baseRef)) return false;
  return true;
}

function hasLocalMainRange(
  args: string[],
  subcommandIndex: number,
  allowSymmetricRange: boolean,
  baseRef: string,
  changedFiles?: readonly string[],
) {
  let foundRange = false;

  for (let index = subcommandIndex + 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--") return foundRange;

    if (isAllowedScopedRange(arg, allowSymmetricRange, baseRef)) {
      if (foundRange) return false;
      foundRange = true;
      continue;
    }

    if (arg.startsWith("-")) {
      const consumesNextArgument = historyOptionConsumesNextArgument(arg, args[subcommandIndex]);
      if (consumesNextArgument === undefined) {
        if (shouldSkipUnknownHistoryOptionOperand(args, index, allowSymmetricRange, baseRef)) index += 1;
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

function hasRemoteRef(args: string[], subcommandIndex: number, baseRef: string) {
  for (let index = subcommandIndex + 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined || arg === "--") return false;

    if (arg.startsWith("-")) {
      const consumesNextArgument = historyOptionConsumesNextArgument(arg, args[subcommandIndex]);
      if (consumesNextArgument === undefined) {
        if (shouldSkipUnknownHistoryOptionOperand(args, index, false, baseRef)) index += 1;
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
  reviewScope?: Pick<ReviewDiffScope, "changedFiles" | "baseRef">,
): string | undefined {
  return reviewGitScopeViolationTokens(tokenizeShellCommand(command), command, reviewScope);
}

// Single-parse entry for a Bash call: the shell shape checks and both
// violation checks share one tokenization.
export function reviewBashScopeViolation(
  command: string,
  reviewScope?: Pick<ReviewDiffScope, "changedFiles" | "baseRef">,
): string | undefined {
  const tokens = tokenizeShellCommand(command);
  return reviewGitScopeViolationTokens(tokens, command, reviewScope)
    ?? reviewShellInspectionViolationTokens(tokens);
}

function reviewGitScopeViolationTokens(
  tokens: TokenizedShellCommand,
  command: string,
  reviewScope?: Pick<ReviewDiffScope, "changedFiles" | "baseRef">,
): string | undefined {
  const baseRef = reviewScope?.baseRef ?? "main";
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
      return "Blocked alternate Git repository. Review history and diffs must use the checked-out repository's local base and HEAD; do not use -C, --git-dir, --namespace, --work-tree, or repository-selecting Git environment variables.";
    }

    if (!subcommand) continue;

    if (hasForbiddenScopeArgument(args)) {
      return "Blocked Git scope expansion. Review history and diffs must not use --all, remote/ref discovery, reflogs, or staged changes; use the local base and HEAD only.";
    }

    if (hasForbiddenHistoryArgument(args)) {
      return "Blocked Git history output. Review commands must not write files; use the supplied committed diff or review_diff instead.";
    }

    if (hasRemoteRef(args, subcommandIndex, baseRef)) {
      return "Blocked remote Git ref. This review must use the checked-out repository's local base and HEAD, not origin/*, upstream/*, or refs/remotes/*.";
    }

    if (subcommand === "status") {
      return "Blocked unnecessary working-tree inspection. The extension already resolved the committed review scope; use the supplied scope and diff instead of running git status.";
    }

    if (subcommand === "diff") {
      if (!hasLocalMainRange(args, subcommandIndex, true, baseRef, reviewScope?.changedFiles)) {
        return `Blocked unscoped Git diff. Use git diff ${baseRef}...HEAD ... or the supplied committed diff/review_diff instead of reading working-tree changes.`;
      }
      continue;
    }

    if (BOUNDED_HISTORY_COMMANDS.has(subcommand)) {
      if (!hasLocalMainRange(args, subcommandIndex, false, baseRef)) {
        return `Blocked unscoped Git ${subcommand}. Use git ${subcommand} ${baseRef}..HEAD ... for history inside this review's local base range.`;
      }
      continue;
    }

    if (UNSCOPED_HISTORY_COMMANDS.has(subcommand)) {
      return `Blocked unscoped Git ${subcommand}. Use the supplied committed diff/review_diff or a bounded local base history command.`;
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
