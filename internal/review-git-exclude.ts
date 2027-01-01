import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { sweepStaleTempFiles, writeAtomicFile } from "./review-atomic-file.js";

export const GENERATED_AGENT_EXCLUDE_PATTERN = ".pi/agents/pi-code-review/";
export const REVIEW_FEEDBACK_EXCLUDE_PATTERN = ".pi/code-review-feedback.jsonl";
export const REVIEW_SETTINGS_EXCLUDE_PATTERN = ".pi/code-review-settings.json";

const execFileAsync = promisify(execFile);

// Async variant for command hot paths so slow local git never freezes the TUI event loop.
// Returns undefined only when cwd is not inside a git working tree; transient
// failures (timeout, permission) throw so callers do not misreport them as outside-a-repo.
export async function resolveRepoRootAsync(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 15_000 });
    return stdout.trim() || undefined;
  } catch (error) {
    const execError = error as { code?: unknown; stderr?: unknown };
    const stderr = typeof execError.stderr === "string" ? execError.stderr : "";
    if (/not a git repository/i.test(stderr)) return undefined;
    throw new Error("Could not verify git repository (timeout/permission); check git access and retry.", { cause: error });
  }
}

export type GitExcludeResult = { ok: true } | { ok: false; reason: string };

export async function ensureGitExcludeAsync(repoRoot: string): Promise<GitExcludeResult> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8", timeout: 15_000 });
    return applyGitExclude(repoRoot, stdout.trim());
  } catch (error) {
    // Best-effort only: ok false lets callers warn instead of silently reporting success.
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason };
  }
}

function applyGitExclude(repoRoot: string, gitDir: string): GitExcludeResult {
    const excludePath = isAbsolute(gitDir) ? join(gitDir, "info", "exclude") : join(repoRoot, gitDir, "info", "exclude");
    mkdirSync(dirname(excludePath), { recursive: true });
    try {
      // Never write through a symlinked exclude: leave the user's link alone.
      // ok false propagates so callers warn instead of reporting local-only success.
      if (lstatSync(excludePath).isSymbolicLink()) return { ok: false, reason: "exclude is a symlink" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    // Append-only per-pattern so upgrading from an older install never duplicates existing lines.
    const existingLines = new Set(existing.split("\n").map((line) => line.trim()));
    const missing = [GENERATED_AGENT_EXCLUDE_PATTERN, REVIEW_FEEDBACK_EXCLUDE_PATTERN, REVIEW_SETTINGS_EXCLUDE_PATTERN]
      .filter((pattern) => !existingLines.has(pattern));
    if (missing.length > 0) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      const header = existing.includes("# pi-code-review generated subagents") ? "" : "# pi-code-review generated subagents\n";
      const next = `${existing}${prefix}${header}${missing.join("\n")}\n`;
      // Crash-safe write; sweep stale temps so a killed save never litters .git/info.
      sweepStaleTempFiles(dirname(excludePath), `${basename(excludePath)}.tmp-`);
      writeAtomicFile(excludePath, next);
    }
    return { ok: true };
}
