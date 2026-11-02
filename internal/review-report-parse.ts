// Published-report parsing shared by settlement counting and `--fix` extraction.
// Headers match by prefix; any trailing count suffix is accepted without parsing it.
const PUBLISHED_HEADER_SUFFIX = String.raw`(?:\s*[:\u2014\u2013\-(\[].*)?\s*`;
const PUBLISHED_FINDINGS_HEADER = new RegExp(
  String.raw`^(?:\d+\.[ \t]+)?(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?Findings|\*\*Findings(?:\*\*)?)${PUBLISHED_HEADER_SUFFIX}$`,
  "im",
);

/**
 * Match the published report's Findings header, including an optional
 * count/status suffix. Shared by report detection and count parsing so the
 * two cannot drift.
 */
export function findPublishedReviewFindingsHeader(text: string): RegExpExecArray | null {
  return PUBLISHED_FINDINGS_HEADER.exec(text);
}

/**
 * Findings count when `text` is the structured report mandated by the review
 * workflow. The report is normally published as the final assistant message,
 * where the model can no longer call review_todo, so this lets settlement
 * record the report row without trusting an arbitrary final message.
 */
export function publishedReviewFindingsCount(text: string): number | undefined {
  const { findings: section } = extractPublishedReviewSections(text);
  if (section === undefined) return undefined;
  const entries = section.match(PUBLISHED_FINDINGS_ENTRY_PATTERN);
  if (entries) return entries.length;
  // Tolerant no-issues match: model may reword mandated sentence.
  if (/no\s+(?:blocking\s+|non-blocking\s+)?issues?\s+found/i.test(section)) return 0;
  return undefined;
}

const PUBLISHED_OPTIONAL_HEADER = new RegExp(
  String.raw`^(?:\d+\.[ \t]+)?(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?Optional feedback|\*\*Optional feedback(?:\*\*)?)${PUBLISHED_HEADER_SUFFIX}$`,
  "im",
);
// Any markdown header ends a section; a fully-bolded entry line never does.

/**
 * Entry-line patterns shared by counting and `--fix` extraction so the two
 * cannot drift: Findings entries plus the Optional suggestion entries.
 */
export const PUBLISHED_FINDINGS_ENTRY_PATTERN = /^\s*(?:\*\*)?(?:(?:\d+\.[ \t]+|[-*•][ \t]+))?(?:\*\*)?(?:issue|todo|suggestion)\b[ \t]*\((?:blocking|non-blocking)\)/gim;
export const PUBLISHED_OPTIONAL_ENTRY_PATTERN = /^\s*(?:\*\*)?(?:(?:\d+\.[ \t]+|[-*•][ \t]+))?(?:\*\*)?(?:suggestion|nitpick)\b[ \t]*\(non-blocking\)/gim;

/**
 * Raw section bodies of the published report (between the section header and
 * the next header). Shared by counting and `--fix` entry extraction so both
 * slice the report identically.
 */
const PUBLISHED_NEXT_HEADER = /^(?:#{1,6}[ \t]+.+|\*\*(?![^*\n]*\((?:blocking|non-blocking)\))[^*\n]+\*\*)[ \t]*$/m;

export function extractPublishedReviewSections(text: string): { findings?: string; optional?: string } {
  const result: { findings?: string; optional?: string } = {};
  const findingsHeader = findPublishedReviewFindingsHeader(text);
  if (findingsHeader) {
    const rest = text.slice(findingsHeader.index + findingsHeader[0].length);
    const nextHeader = PUBLISHED_NEXT_HEADER.exec(rest);
    result.findings = nextHeader ? rest.slice(0, nextHeader.index) : rest;
  }
  const optionalHeader = PUBLISHED_OPTIONAL_HEADER.exec(text);
  if (optionalHeader) {
    const rest = text.slice(optionalHeader.index + optionalHeader[0].length);
    const nextHeader = PUBLISHED_NEXT_HEADER.exec(rest);
    result.optional = nextHeader ? rest.slice(0, nextHeader.index) : rest;
  }
  return result;
}

/**
 * Split a section body into whole entry blocks at entry-line starts, so a
 * length-capped prompt keeps complete findings instead of a halved middle.
 */
export function splitReviewEntryBlocks(section: string, entryPattern: RegExp): string[] {
  const scan = new RegExp(entryPattern.source, entryPattern.flags.includes("g") ? entryPattern.flags : `${entryPattern.flags}g`);
  const starts: number[] = [];
  let match: RegExpExecArray | null;
  // Entry patterns always consume characters, so every exec advances.
  while ((match = scan.exec(section)) !== null) starts.push(match.index);
  return starts.map((start, index) => section.slice(start, starts[index + 1] ?? section.length));
}

/**
 * Optional-feedback status for `--fix`. Findings track issue/todo/suggestion
 * entries, so a zero-Findings report can still hold nitpick entries.
 * `note` entries are context only and never counted. A single header test
 * decides absent vs present so callers never re-derive with a loose prose
 * match that misfires on incidental mentions.
 */
export type PublishedReviewOptionalStatus =
  | { kind: "absent" }
  | { kind: "unparsable" }
  | { kind: "empty" }
  | { kind: "count"; count: number };

export function describePublishedReviewOptional(text: string): PublishedReviewOptionalStatus {
  const { optional: section } = extractPublishedReviewSections(text);
  if (section === undefined) return { kind: "absent" };
  const entries = section.match(PUBLISHED_OPTIONAL_ENTRY_PATTERN);
  if (entries) return { kind: "count", count: entries.length };
  // Explicit empty signal means present-but-empty. Otherwise a suggestion-like
  // line that failed to parse is unknown, not empty; truly empty prose stays empty.
  if (/\b(?:none|no\s+(?:actionable\s+)?(?:suggestions?|comments?|notes?|items?))\b/i.test(section)) return { kind: "empty" };
  if (/\b(?:suggestion|nitpick)\b/i.test(section)) return { kind: "unparsable" };
  return { kind: "empty" };
}

/**
 * Optional-feedback actionable count for `--fix`. Wrapper over
 * describePublishedReviewOptional: absent and present-but-unparsable both
 * map to undefined, empty maps to 0.
 */
export function publishedReviewOptionalCount(text: string): number | undefined {
  const status = describePublishedReviewOptional(text);
  if (status.kind === "count") return status.count;
  if (status.kind === "empty") return 0;
  return undefined;
}
