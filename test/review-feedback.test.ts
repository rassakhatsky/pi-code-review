import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendReviewFeedback,
  parseReviewFeedbackArgs,
  readReviewFeedbackSummary,
  REVIEW_FEEDBACK_RELATIVE_PATH,
} from "../internal/review-feedback.ts";

describe("review feedback", () => {
  test("parses lens and outcome args", () => {
    expect(parseReviewFeedbackArgs("comment-analyzer fixed")).toEqual({
      lens: "comment-analyzer",
      outcome: "fixed",
    });
    expect(parseReviewFeedbackArgs("3 wrong")).toEqual({ lens: "finding-3", outcome: "wrong" });
    expect("error" in parseReviewFeedbackArgs("comment-analyzer bogus")).toBe(true);
    expect("error" in parseReviewFeedbackArgs("bogus-lens fixed")).toBe(true);
    expect("error" in parseReviewFeedbackArgs("only-one-token")).toBe(true);
  });

  test("summarizes per-lens accuracy after enough entries", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-feedback-"));
    expect(readReviewFeedbackSummary(repoRoot)).toBeUndefined();

    appendReviewFeedback(repoRoot, "comment-analyzer", "fixed");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    // Below the 5-entry threshold: still hidden from the review prompt.
    expect(readReviewFeedbackSummary(repoRoot)).toBeUndefined();

    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "code-reviewer", "fixed");

    const summary = readReviewFeedbackSummary(repoRoot);
    expect(summary).toContain("comment-analyzer: 1/5 accepted");
    expect(summary).toContain("code-reviewer: 1/1 accepted");
  });

  test("ignores finding-number entries in the per-lens summary", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-feedback-"));
    appendReviewFeedback(repoRoot, "comment-analyzer", "fixed");
    appendReviewFeedback(repoRoot, "finding-1", "wrong");
    appendReviewFeedback(repoRoot, "finding-2", "wrong");
    appendReviewFeedback(repoRoot, "finding-3", "wrong");
    appendReviewFeedback(repoRoot, "finding-4", "wrong");
    // Finding-number entries carry no lens signal: still below threshold.
    expect(readReviewFeedbackSummary(repoRoot)).toBeUndefined();

    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");

    const summary = readReviewFeedbackSummary(repoRoot);
    expect(summary).toContain("comment-analyzer: 1/5 accepted");
    expect(summary).toContain("finding-level: 4 recorded");
    expect(summary).not.toContain("finding-1");
  });

  test("counts intentional as accepted and wontfix as dismissed", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-feedback-"));
    appendReviewFeedback(repoRoot, "comment-analyzer", "intentional");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wontfix");
    appendReviewFeedback(repoRoot, "comment-analyzer", "fixed");
    appendReviewFeedback(repoRoot, "code-reviewer", "intentional");
    appendReviewFeedback(repoRoot, "code-reviewer", "wrong");

    const summary = readReviewFeedbackSummary(repoRoot);
    expect(summary).toContain("comment-analyzer: 2/3 accepted");
    expect(summary).toContain("code-reviewer: 1/2 accepted");
  });

  test("skips corrupt feedback log lines without miscounting", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "pi-code-review-feedback-"));
    appendReviewFeedback(repoRoot, "comment-analyzer", "fixed");
    appendFileSync(
      join(repoRoot, REVIEW_FEEDBACK_RELATIVE_PATH),
      '\nnot json\n{"lens":123,"outcome":"fixed"}\n{"lens":"comment-analyzer","outcome":"bogus"}\n',
    );
    // Corrupt lines are skipped, not counted: still below threshold.
    expect(readReviewFeedbackSummary(repoRoot)).toBeUndefined();

    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");
    appendReviewFeedback(repoRoot, "comment-analyzer", "wrong");

    const summary = readReviewFeedbackSummary(repoRoot);
    expect(summary).toContain("comment-analyzer: 1/5 accepted");
    expect(summary).toContain("3 corrupt lines ignored");
  });
});
