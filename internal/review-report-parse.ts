// Published-report parsing shared by settlement counting and `--fix` extraction.
// Moved out of review-todos so the todo state machine stays lean; todos re-exports
// these names so existing imports keep working.
const PUBLISHED_FINDINGS_STATUS = String.raw`(?:\d+[ \t]*(?:(?:non-)?blocking(?:[ \t]+(?:issues?|comments?|findings?))?|issues?|comments?|findings?)?|none|no[ \t]+(?:issues?|findings?))`;
const PUBLISHED_FINDINGS_SUFFIX = String.raw`(?:[ \t]*[:\-(\u2013\u2014][ \t]*(?:${PUBLISHED_FINDINGS_STATUS})?[ \t]*\)?)?`;
// The numbered prefix matches the report template's `3. **Findings**` and
// `## 3. Findings` headings.
const PUBLISHED_FINDINGS_HEADER = new RegExp(
  String.raw`^(?:\d+\.[ \t]+)?(?:#{1,6}[ \t]+(?:\d+\.[ \t]+)?Findings${PUBLISHED_FINDINGS_SUFFIX}|\*\*Findings${PUBLISHED_FINDINGS_SUFFIX}\*\*${PUBLISHED_FINDINGS_SUFFIX})[ \t]*$`,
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
  const section = extractPublishedReviewFindingsSection(text);
  if (section === undefined) return undefined;
  const entries = section.match(PUBLISHED_FINDINGS_ENTRY_PATTERN);
  if (entries) return entries.length;
  // Tolerant no-issues match: model may reword mandated sentence
  // ("No blocking issues.", "No issues", "None") without trailing "found".
  // Anchored to a standalone line/sentence so prose containing "none"
  // (e.g. "None of the candidates...") cannot false-zero.
  if (/^\s*[`"'*_>#\s-]*(?:none\.?\s*$|no\s+(?:blocking\s+|non-blocking\s+)?(?:issues?|findings?)(?:\s+found)?(?:\.\s*|\s*$))/im.test(section)) return 0;
  return undefined;
}

/**
 * Entry lines shared by counting and `--fix` extraction so the two cannot
 * drift. Every entry under Findings is actionable, from blocking `issue` and
 * `todo` to non-blocking `suggestion` and `nitpick`.
 */
export const PUBLISHED_FINDINGS_ENTRY_PATTERN = /^\s*(?:\*\*)?(?:(?:\d+\.[ \t]+|[-*•][ \t]+))?(?:\*\*)?(?:issue|todo|suggestion|nitpick)\b[ \t]*\((?:blocking|non-blocking)\)/gim;

/**
 * Raw body of the published report's Findings section (between the section
 * header and the next header). Shared by counting and `--fix` entry extraction
 * so both slice the report identically.
 * `### Blocking` / `### Non-blocking` grouping subheaders stay in-section:
 * the workflow tells the model to put blocking comments first, which the
 * model renders as subheaders; treating them as terminators truncates
 * Findings to empty and blocks the report plus `--fix`.
 */
export function extractPublishedReviewFindingsSection(text: string): string | undefined {
  // Blocking-group subheaders are in-section, not terminators; bold
  // Blocking headers get the same guard as bolded entry lines.
  // Hash headings may wrap the word in emphasis (`### **Blocking**`);
  // the lookahead itself tolerates the marks so the match cannot
  // backtrack to zero width and terminate on a grouping subheader.
  const nextHeaderPattern = /^(?:#{1,6}[ \t]+(?!(?:\*{1,3}|_{1,3})?[ \t]*(?:non-)?blocking\b)|\*\*(?!(?:non-)?blocking\b)(?![^*\n]*\((?:blocking|non-blocking)\))[^*\n]+\*\*[ \t]*$)/im;
  const findingsHeader = findPublishedReviewFindingsHeader(text);
  if (!findingsHeader) return undefined;
  const rest = text.slice(findingsHeader.index + findingsHeader[0].length);
  const nextHeader = nextHeaderPattern.exec(rest);
  return nextHeader ? rest.slice(0, nextHeader.index) : rest;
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
