import { describe, expect, test } from "bun:test";
import {
  describePublishedReviewOptional,
  publishedReviewFindingsCount,
  publishedReviewOptionalCount,
} from "../internal/review-report-parse.ts";

describe("review report parse", () => {
  test("recognizes the published structured report", () => {
    const report = (findings: string) => [
      "## Code overview",
      "summary",
      "## Findings",
      "```text",
      findings,
      "```",
      "## Optional feedback",
      "```text",
      "1. suggestion (non-blocking): ignored here",
      "```",
    ].join("\n");

    expect(publishedReviewFindingsCount(report("1. issue (blocking): a\n\n2. todo (non-blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount(report("1. suggestion (blocking): a\n\n2. issue (blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount("**Findings**\n\n1. issue (blocking): a\n\n**Optional feedback**\n\n1. suggestion (non-blocking): b")).toBe(1);
    expect(publishedReviewFindingsCount(report("- issue (blocking): a\n\n- todo (non-blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount(report("* issue (blocking): a"))).toBe(1);
    expect(publishedReviewFindingsCount(report("**1. issue (blocking):** a"))).toBe(1);
    expect(publishedReviewFindingsCount(report("- **issue (blocking):** a"))).toBe(1);
    expect(publishedReviewFindingsCount(report("issue (blocking): a\n\ntodo (non-blocking): b"))).toBe(2);
    expect(publishedReviewFindingsCount(report("**issue (blocking):** a"))).toBe(1);
    expect(publishedReviewFindingsCount("## Findings\n\n**1. issue (blocking): a**\n\n**2. todo (non-blocking): b**")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings (2 blocking)\n\n1. issue (blocking): a\n\n2. todo (non-blocking): b")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings: 2 issues\n\n1. issue (blocking): a\n\n2. todo (non-blocking): b")).toBe(2);
    expect(publishedReviewFindingsCount("**Findings (1)**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings** (1 blocking)\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings:**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings: 2 issues**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings \u2014 2 issues**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings and next steps**\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewFindingsCount("**Findings summary**\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewFindingsCount("## Findings (none)\n\nNo issues found.")).toBe(0);
    expect(publishedReviewFindingsCount("3. **Findings**\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("3. **Findings** (1 blocking)\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("## 3. Findings\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("## 3. Findings (1 blocking)\n\n1. issue (blocking): a")).toBe(1);
    expect(publishedReviewFindingsCount("**Findings** \u2014 the two blockers are the retry loop\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewFindingsCount(report("No issues found. Checked for bugs and AGENTS.md compliance."))).toBe(0);
    expect(publishedReviewFindingsCount(report("No issues found."))).toBe(0);
    expect(publishedReviewFindingsCount(report("No blocking issues."))).toBe(0);
    expect(publishedReviewFindingsCount(report("No issues."))).toBe(0);
    expect(publishedReviewFindingsCount(report("No findings."))).toBe(0);
    expect(publishedReviewFindingsCount(report("None."))).toBe(0);
    expect(publishedReviewFindingsCount(report("None"))).toBe(0);
    expect(publishedReviewFindingsCount(report("None of the candidates were reviewed"))).toBeUndefined();
    expect(publishedReviewFindingsCount("## Findings\n\nOnly prose.")).toBeUndefined();
    expect(publishedReviewFindingsCount("## Code overview\nnothing")).toBeUndefined();
    // Blocking-group subheaders stay in-section; the workflow asks for blocking first.
    expect(publishedReviewFindingsCount("## Findings\n\n### Blocking\n\n1. issue (blocking): a\n\n2. issue (blocking): b\n\n## Optional feedback\n\n1. suggestion (non-blocking): c")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings\n\n### Blocking\n\n1. issue (blocking): a\n\n### Non-blocking\n\n1. todo (non-blocking): b")).toBe(2);
    // Decorated grouping subheaders stay in-section; genuine headers still terminate.
    expect(publishedReviewFindingsCount("## Findings\n\n### **Blocking**\n\n1. issue (blocking): a\n\n2. issue (blocking): b\n\n## Optional feedback\n\n1. suggestion (non-blocking): c")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings\n\n### *Blocking*\n\n1. issue (blocking): a\n\n### **Non-blocking**\n\n1. todo (non-blocking): b")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings\n\n**Blocking**\n\n1. issue (blocking): a\n\n1. todo (non-blocking): b")).toBe(2);
    expect(publishedReviewFindingsCount("## Findings\n\n1. issue (blocking): a\n\n### Next steps\n\n1. issue (blocking): b")).toBe(1);
    expect(publishedReviewFindingsCount("## Findings\n\n1. issue (blocking): a\n\n**Next steps**\n\n1. issue (blocking): b")).toBe(1);
  });

  test("counts Optional feedback suggestions separately from Findings", () => {
    const report = "## Findings\n\n`No issues found. Checked for bugs and AGENTS.md compliance.`\n\n## Optional feedback\n\n1. suggestion (non-blocking): restore the boundary test\n\n2. suggestion (non-blocking): match the choice exactly";
    expect(publishedReviewOptionalCount(report)).toBe(2);
    expect(publishedReviewOptionalCount("## Findings\n\n1. issue (blocking): a")).toBeUndefined();
    expect(publishedReviewOptionalCount("## Code overview\nsummary")).toBeUndefined();
    expect(publishedReviewOptionalCount("## Optional feedback\n\nNo suggestions.")).toBe(0);
    expect(publishedReviewOptionalCount("**Optional feedback**\n\n1. nitpick (non-blocking): comma"))
      .toBe(1);
    expect(publishedReviewOptionalCount("## Optional feedback (2 suggestions)\n\n1. suggestion (non-blocking): a\n\n2. nitpick (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("**Optional feedback:**\n\n1. suggestion (non-blocking): a"))
      .toBe(1);
    expect(publishedReviewOptionalCount("**Optional feedback** (2 non-blocking)\n\n1. suggestion (non-blocking): a\n\n2. suggestion (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("3. **Optional feedback**\n\n1. suggestion (non-blocking): a\n\n2. suggestion (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("## 3. Optional feedback\n\n1. suggestion (non-blocking): a\n\n2. nitpick (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("## Optional feedback: 2 suggestions\n\n1. suggestion (non-blocking): a\n\n2. suggestion (non-blocking): b"))
      .toBe(2);
    expect(publishedReviewOptionalCount("## Optional feedback\n\nNo actionable suggestions.")).toBe(0);
    expect(publishedReviewOptionalCount("## Optional feedback\n\n1. note (non-blocking): context that needs no action")).toBe(0);
    expect(publishedReviewOptionalCount("## Optional feedback\n\n1. note (non-blocking): context\n\n2. suggestion (non-blocking): act")).toBe(1);
    expect(publishedReviewOptionalCount("## Optional feedback\n\n**1. suggestion (non-blocking): a**\n\n**2. suggestion (non-blocking): b**")).toBe(2);
    expect(publishedReviewOptionalCount("## Optional feedback\n\nA suggestion was discussed here")).toBeUndefined();
    // A misplaced blocking entry must not truncate the Optional section.
    expect(publishedReviewOptionalCount("## Optional feedback\n\n**issue (blocking): misplaced**\n\n1. suggestion (non-blocking): act")).toBe(1);
  });

  test("distinguishes absent Optional feedback from present-but-unparsable", () => {    // Incidental prose mention must not pose as an unparsable section.
    expect(describePublishedReviewOptional("## Findings\n\n`No issues found.`\n\n## Code overview\nOptional feedback was great"))
      .toEqual({ kind: "absent" });
    expect(describePublishedReviewOptional("## Findings\n\n1. issue (blocking): a"))
      .toEqual({ kind: "absent" });
    expect(describePublishedReviewOptional("## Optional feedback\n\nA suggestion was discussed here"))
      .toEqual({ kind: "unparsable" });
    expect(describePublishedReviewOptional("## Optional feedback\n\nNo suggestions."))
      .toEqual({ kind: "empty" });
    expect(describePublishedReviewOptional("## Optional feedback\n\n1. suggestion (non-blocking): act"))
      .toEqual({ kind: "count", count: 1 });
  });
});
