import { REVIEW_AGENT_NAMES, type ReviewAgentName } from "./review-todos.js";

/** Minimal resolved scope needed to decide whether a lens can apply. */
export interface ReviewLensApplicabilityScope {
  readonly changedFiles: readonly string[];
  /** Inline committed diff; undefined when the diff is too large or truncated. */
  readonly committedDiff?: string | undefined;
}

export interface ReviewLensSelectionOptions {
  /** `--full` bypasses auto-skipping and runs every lens. */
  readonly full?: boolean;
}

export interface SkippedReviewLens {
  readonly agent: ReviewAgentName;
  readonly reason: string;
}

export interface ReviewLensSelection {
  readonly applicable: ReviewAgentName[];
  readonly skipped: SkippedReviewLens[];
}

const DOC_EXTENSIONS = new Set([
  ".adoc",
  ".asciidoc",
  ".markdown",
  ".md",
  ".mdx",
  ".rest",
  ".rst",
]);

const DOC_FILENAMES = new Set(["license", "licence", "notice"]);

const CONFIG_EXTENSIONS = new Set([
  ".cfg",
  ".conf",
  ".csv",
  ".env",
  ".ini",
  ".json",
  ".json5",
  ".jsonc",
  ".lock",
  ".properties",
  ".toml",
  ".tsv",
  ".xml",
  ".yaml",
  ".yml",
]);

const CONFIG_FILENAMES = new Set([
  ".dockerignore",
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".nvmrc",
  ".prettierignore",
]);

const TYPED_SOURCE_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".clj",
  ".cljs",
  ".cpp",
  ".cs",
  ".cts",
  ".cxx",
  ".dart",
  ".erl",
  ".ex",
  ".exs",
  ".fs",
  ".fsx",
  ".go",
  ".gql",
  ".graphql",
  ".h",
  ".hpp",
  ".hs",
  ".java",
  ".jl",
  ".kt",
  ".kts",
  ".m",
  ".ml",
  ".mm",
  ".mts",
  ".nim",
  ".php",
  ".pl",
  ".pm",
  ".proto",
  ".py",
  ".r",
  ".rb",
  ".rs",
  ".scala",
  ".swift",
  ".ts",
  ".tsx",
  ".zig",
]);

const OTHER_SOURCE_EXTENSIONS = new Set([
  ".astro",
  ".bash",
  ".cjs",
  ".css",
  ".ejs",
  ".elm",
  ".fish",
  ".hbs",
  ".htm",
  ".html",
  ".js",
  ".jsx",
  ".less",
  ".lua",
  ".mjs",
  ".sass",
  ".scss",
  ".sh",
  ".svelte",
  ".tf",
  ".vue",
  ".zsh",
]);

const SOURCE_EXTENSIONS = new Set([...TYPED_SOURCE_EXTENSIONS, ...OTHER_SOURCE_EXTENSIONS]);

const HASH_COMMENT_EXTENSIONS = new Set([
  ".bash",
  ".ex",
  ".exs",
  ".fish",
  ".gql",
  ".graphql",
  ".jl",
  ".nim",
  ".php",
  ".pl",
  ".pm",
  ".py",
  ".r",
  ".rb",
  ".sh",
  ".tf",
  ".yaml",
  ".yml",
  ".zsh",
]);

const DASH_COMMENT_EXTENSIONS = new Set([".elm", ".hs", ".lua", ".sql"]);

const SEMICOLON_COMMENT_EXTENSIONS = new Set([".clj", ".cljs", ".el", ".lisp", ".rkt", ".scm"]);

const PERCENT_COMMENT_EXTENSIONS = new Set([".erl"]);

const PAREN_STAR_COMMENT_EXTENSIONS = new Set([".fs", ".fsx", ".ml"]);

const C_LIKE_COMMENT_EXTENSIONS = new Set([
  ...[...TYPED_SOURCE_EXTENSIONS].filter(
    (ext) => !HASH_COMMENT_EXTENSIONS.has(ext)
      && !DASH_COMMENT_EXTENSIONS.has(ext)
      && !SEMICOLON_COMMENT_EXTENSIONS.has(ext)
      && !PERCENT_COMMENT_EXTENSIONS.has(ext),
  ),
  ".astro",
  ".cjs",
  ".css",
  ".js",
  ".jsx",
  ".less",
  ".mjs",
  ".php",
  ".proto",
  ".sass",
  ".scss",
  ".svelte",
  ".tf",
  ".vue",
]);

const MARKUP_COMMENT_EXTENSIONS = new Set([
  ".astro",
  ".ejs",
  ".hbs",
  ".htm",
  ".html",
  ".svelte",
  ".vue",
]);

// Word-embedded idioms count too: `rejects`, `toThrow`, `assertRaises`, and
// `NoError` must match even though a leading word boundary would miss them.
// A false positive only keeps the lens running (safe side).
const ERROR_HANDLING_PATTERN = /\b\w*(?:catch|reject|throw|except|rescue|panic|raise|error)\w*|\b(?:try|err|promises?)\b|\bvoid\s|\.then\s*\(/i;
const TYPE_DEFINITION_PATTERN = /\b(interface|type|typealias|struct|enum|trait|protocol|typedef|class|record)\b/i;

interface FileProfile {
  hasCode: boolean;
  hasConfig: boolean;
  hasDocs: boolean;
  hasSource: boolean;
  hasTypedSource: boolean;
  hasUnknown: boolean;
}

interface AddedLineSignals {
  comments: boolean;
  errorHandling: boolean;
  typeDefinitions: boolean;
}

function basename(file: string): string {
  return file.split("/").at(-1) ?? file;
}

function extensionOf(file: string): string {
  const base = basename(file);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

function isTestFile(file: string): boolean {
  const segments = file.split("/");
  const base = segments.at(-1) ?? file;
  if (segments.slice(0, -1).some((segment) => [
    "__mocks__",
    "__tests__",
    "spec",
    "test",
    "tests",
  ].includes(segment.toLowerCase()))) {
    return true;
  }
  return /(?:^|[._-])(?:test|spec)\.[^/]+$/i.test(base);
}

function isCiWorkflowFile(file: string): boolean {
  return /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(file);
}

function classifyFiles(files: readonly string[]): FileProfile {
  const profile: FileProfile = {
    hasCode: false,
    hasConfig: false,
    hasDocs: false,
    hasSource: false,
    hasTypedSource: false,
    hasUnknown: false,
  };
  for (const file of files) {
    const extension = extensionOf(file);
    const base = basename(file).toLowerCase();
    if (DOC_EXTENSIONS.has(extension) || DOC_FILENAMES.has(base)) {
      profile.hasDocs = true;
      continue;
    }
    if (isCiWorkflowFile(file)) {
      profile.hasCode = true;
      profile.hasSource = true;
      continue;
    }
    if (isTestFile(file)) {
      // Tests are code for the general lenses but never typed production
      // source for type-design.
      profile.hasCode = true;
      continue;
    }
    if (CONFIG_EXTENSIONS.has(extension) || CONFIG_FILENAMES.has(base)) {
      profile.hasConfig = true;
      continue;
    }
    if (SOURCE_EXTENSIONS.has(extension)) {
      profile.hasCode = true;
      profile.hasSource = true;
      if (TYPED_SOURCE_EXTENSIONS.has(extension)) profile.hasTypedSource = true;
      continue;
    }
    // Unknown file types stay conservative: any lens that might apply does.
    profile.hasCode = true;
    profile.hasSource = true;
    profile.hasUnknown = true;
  }
  return profile;
}

function diffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "/dev/null" || trimmed.length === 0) return "";
  const unquoted = trimmed.startsWith("\"") && trimmed.endsWith("\"")
    ? trimmed.slice(1, -1).replace(/\\(.)/g, "$1")
    : trimmed;
  return unquoted.startsWith("b/") ? unquoted.slice(2) : unquoted;
}

function isScannableCodeFile(file: string): boolean {
  if (isCiWorkflowFile(file)) return true;
  if (isTestFile(file)) return true;
  const extension = extensionOf(file);
  return extension.length > 0
    && SOURCE_EXTENSIONS.has(extension)
    && !DOC_EXTENSIONS.has(extension)
    && !CONFIG_EXTENSIONS.has(extension);
}

function isCommentLine(text: string, file: string): boolean {
  const extension = extensionOf(file);
  if (!isScannableCodeFile(file) && extension !== ".yaml" && extension !== ".yml") return false;
  const trimmed = text.trimStart();
  if (trimmed.length === 0) return false;
  // Trailing comments count too: a marker after code still adds a comment,
  // and a false positive only keeps the comment lens running (safe side).
  // Checks are additive so multi-syntax files (.vue/.svelte/.astro, .tf)
  // match any of their supported comment forms.
  if (MARKUP_COMMENT_EXTENSIONS.has(extension) && (text.includes("<!--") || text.includes("<%#") || text.includes("{{!"))) return true;
  if (C_LIKE_COMMENT_EXTENSIONS.has(extension) && (/^(?:\/\/|\/\*|\*|\{\/\*)/.test(trimmed) || /(?:\/\/|\/\*)/.test(text))) return true;
  if (HASH_COMMENT_EXTENSIONS.has(extension) && (/^(?:#|"""|''')/.test(trimmed) || /(?:^|\s)#/.test(text))) return true;
  if (DASH_COMMENT_EXTENSIONS.has(extension) && (/(?:^|\s)--/.test(text) || text.includes("{-"))) return true;
  if (SEMICOLON_COMMENT_EXTENSIONS.has(extension) && /(?:^|\s);/.test(text)) return true;
  if (PERCENT_COMMENT_EXTENSIONS.has(extension) && /(?:^|\s)%/.test(text)) return true;
  if (PAREN_STAR_COMMENT_EXTENSIONS.has(extension) && text.includes("(*")) return true;
  return false;
}

function isAddedFileHeader(line: string): boolean {
  // A standard git header is `+++ b/<path>` (quoted for odd names) or
  // `+++ /dev/null`; added content such as `++ value;` renders with the same
  // three-plus prefix and must stay content.
  return line.startsWith("+++ b/")
    || line.startsWith("+++ \"b/")
    || line.startsWith("+++ /dev/null");
}

function isRemovedFileHeader(line: string): boolean {
  return line.startsWith("--- a/")
    || line.startsWith("--- \"a/")
    || line.startsWith("--- /dev/null");
}

// Signals scan both added and removed lines: deleting a construct (a
// `.rejects` assertion, a JSDoc `@typedef`, a comment block) is a change to
// that construct, so skip reasons may only claim it was never touched when
// neither side mentions it.
function changedLineSignals(diff: string): AddedLineSignals {
  const signals: AddedLineSignals = {
    comments: false,
    errorHandling: false,
    typeDefinitions: false,
  };
  let currentFile = "";
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk && isAddedFileHeader(line)) {
      const addedPath = diffPath(line.slice(4));
      // Deleted-file diffs head `+++ /dev/null`; the `--- a/<path>` header
      // already named the file, so keep it for signal scanning.
      if (addedPath) currentFile = addedPath;
      continue;
    }
    if (!inHunk && isRemovedFileHeader(line)) {
      const removedPath = diffPath(line.slice(4));
      currentFile = removedPath.startsWith("a/") ? removedPath.slice(2) : removedPath;
      continue;
    }
    if (!line.startsWith("+") && !line.startsWith("-")) continue;
    const content = line.slice(1);
    if (isCommentLine(content, currentFile)) signals.comments = true;
    if (!isScannableCodeFile(currentFile)) continue;
    if (ERROR_HANDLING_PATTERN.test(content)) signals.errorHandling = true;
    if (TYPE_DEFINITION_PATTERN.test(content)) signals.typeDefinitions = true;
  }
  return signals;
}

function nonCodeReason(profile: FileProfile): string | undefined {
  if (profile.hasCode) return undefined;
  if (profile.hasDocs && profile.hasConfig) return "docs/config-only diff";
  if (profile.hasDocs) return "docs-only diff";
  if (profile.hasConfig) return "config-only diff";
  return undefined;
}

function lensSkipReason(
  agent: ReviewAgentName,
  profile: FileProfile,
  signals: AddedLineSignals | undefined,
  inlineDiffAvailable: boolean,
): string | undefined {
  switch (agent) {
    case "agents-compliance-reviewer":
    case "code-reviewer":
      return undefined;
    case "pr-test-analyzer":
    case "code-simplifier":
    case "scale-lean-reviewer":
      return nonCodeReason(profile);
    case "silent-failure-hunter": {
      const reason = nonCodeReason(profile);
      if (reason) return reason;
      if (profile.hasSource || signals?.errorHandling === true) return undefined;
      // No inline diff means the added lines cannot be inspected: stay conservative.
      if (profile.hasUnknown || !inlineDiffAvailable) return undefined;
      return "no source or error-handling changes";
    }
    case "type-design-analyzer": {
      const reason = nonCodeReason(profile);
      if (reason) return reason;
      if (profile.hasTypedSource || signals?.typeDefinitions === true) return undefined;
      if (profile.hasUnknown || !inlineDiffAvailable) return undefined;
      return "no typed source or type definitions changed";
    }
    case "comment-analyzer": {
      if (profile.hasDocs || signals?.comments === true) return undefined;
      const reason = nonCodeReason(profile);
      if (reason) return reason;
      if (profile.hasUnknown || !inlineDiffAvailable) return undefined;
      return "no comments or docs touched";
    }
  }
}

/**
 * Pure, deterministic predicate for which specialized lenses can produce a
 * finding on the resolved diff. Unknown file types, ambiguous heuristics, and
 * non-inlined diffs stay applicable so coverage is never silently dropped,
 * except when the changed filenames alone prove a docs- or config-only diff.
 */
export function selectApplicableReviewLenses(
  scope: ReviewLensApplicabilityScope,
  options: ReviewLensSelectionOptions = {},
): ReviewLensSelection {
  if (options.full === true) {
    return { applicable: [...REVIEW_AGENT_NAMES], skipped: [] };
  }
  const profile = classifyFiles(scope.changedFiles);
  const inlineDiffAvailable = scope.committedDiff !== undefined;
  const signals = scope.committedDiff === undefined
    ? undefined
    : changedLineSignals(scope.committedDiff);
  const applicable: ReviewAgentName[] = [];
  const skipped: SkippedReviewLens[] = [];
  for (const agent of REVIEW_AGENT_NAMES) {
    const reason = lensSkipReason(agent, profile, signals, inlineDiffAvailable);
    if (reason === undefined) applicable.push(agent);
    else skipped.push({ agent, reason });
  }
  return { applicable, skipped };
}
