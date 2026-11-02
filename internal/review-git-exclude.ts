import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const GENERATED_AGENT_EXCLUDE_PATTERN = ".pi/agents/pi-code-review/";
export const REVIEW_FEEDBACK_EXCLUDE_PATTERN = ".pi/code-review-feedback.jsonl";
export const REVIEW_SETTINGS_EXCLUDE_PATTERN = ".pi/code-review-settings.json";
export const REVIEW_SETTINGS_BACKUP_EXCLUDE_PATTERN = ".pi/code-review-settings.bak.json";

export function resolveRepoRoot(cwd: string) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return cwd;
  }
}

export function ensureGitExclude(repoRoot: string) {
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const excludePath = isAbsolute(gitDir) ? join(gitDir, "info", "exclude") : join(repoRoot, gitDir, "info", "exclude");
    mkdirSync(dirname(excludePath), { recursive: true });

    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    // shortcut: append-only per-pattern so upgrading from an older install never duplicates existing lines.
    const existingLines = new Set(existing.split("\n").map((line) => line.trim()));
    const missing = [GENERATED_AGENT_EXCLUDE_PATTERN, REVIEW_FEEDBACK_EXCLUDE_PATTERN, REVIEW_SETTINGS_EXCLUDE_PATTERN, REVIEW_SETTINGS_BACKUP_EXCLUDE_PATTERN]
      .filter((pattern) => !existingLines.has(pattern));
    if (missing.length > 0) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      const header = existing.includes("# pi-code-review generated subagents") ? "" : "# pi-code-review generated subagents\n";
      const next = `${existing}${prefix}${header}${missing.join("\n")}\n`;
      // Atomic temp-file + rename: a crash must never leave a truncated exclude file behind.
      const tempPath = `${excludePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
      try {
        writeFileSync(tempPath, next, "utf8");
        renameSync(tempPath, excludePath);
      } catch (error) {
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // Ignore cleanup failures so the original error is preserved.
        }
        throw error;
      }
    }
  } catch {
    // Best-effort only.
  }
}
