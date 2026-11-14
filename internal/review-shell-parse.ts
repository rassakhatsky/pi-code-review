/**
 * Shell tokenizer and parser for the advisory review scope guard.
 *
 * Moved out of `review-git-scope-guard.ts` so the guard entry keeps only the
 * `registerReviewGitScopeGuard` bridge. No behavior change: basename matching,
 * simple shell tokenizing, and no executable resolution remain by design.
 */

export const REVIEW_SHELL_INSPECTION_COMMANDS = new Set([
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
export const REVIEW_SHELL_INSPECTION_REASON =
  "Blocked diagnostic Bash during code review. Use the read tool for known files, the supplied diff or review_diff for committed changes, and targeted standalone checks instead of retrying this shell probe.";
export const REVIEW_DYNAMIC_EXECUTABLE_REASON =
  "Blocked unresolved shell executable during code review. Use a literal executable so the review guard can verify command scope before execution.";
export const REVIEW_MULTIPLE_COMMANDS_REASON =
  "Blocked multiple shell commands during code review. Run exactly one shell command per Bash call.";
export const REVIEW_UNSUPPORTED_SHELL_COMMANDS = new Set([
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
export const REVIEW_INTERPRETER_COMMAND_PATTERN =
  /^(?:bun|deno|lua|node|nodejs|perl|php|pypy|python|ruby)(?:\d+(?:\.\d+)*)?$/;
export const REVIEW_OPAQUE_SHELL_REASON =
  "Blocked opaque shell wrapper or command substitution during code review. Use a literal executable and arguments so the review guard can verify command scope before execution.";

export function shellWords(command: string) {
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

export function shellSegments(command: string) {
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

export function hasUnquotedShellSeparator(command: string) {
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

export function shellCommandWrapperIndex(words: string[]) {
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

export function shellCommandIndex(words: string[]) {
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

export function shellCommandToken(words: string[]) {
  return words[shellCommandIndex(words)];
}

export function shellCommandName(words: string[]) {
  return shellCommandToken(words)?.split("/").pop()?.toLowerCase();
}

export function normalizeShellCommandName(commandName: string) {
  return commandName.endsWith(".exe") ? commandName.slice(0, -4) : commandName;
}

export function hasInterpreterEvaluation(commandName: string | undefined, args: string[]) {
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

export function hasShellSubstitution(command: string) {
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
export type TokenizedShellCommand = { segments: string[]; words: string[][] };

export function tokenizeShellCommand(command: string): TokenizedShellCommand {
  const segments = shellSegments(command);
  return { segments, words: segments.map((segment) => shellWords(segment)) };
}

export function hasUnsupportedShellWrapperTokens(tokens: TokenizedShellCommand) {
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

export function hasUnresolvedShellExecutableTokens(tokens: TokenizedShellCommand) {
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

export function reviewShellInspectionViolationTokens(tokens: TokenizedShellCommand): string | undefined {
  for (const words of tokens.words) {
    const commandName = shellCommandName(words);
    if (commandName && REVIEW_SHELL_INSPECTION_COMMANDS.has(commandName)) return REVIEW_SHELL_INSPECTION_REASON;
  }

  return undefined;
}
