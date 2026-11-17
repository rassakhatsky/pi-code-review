import { lstatSync, mkdirSync, readFileSync, type Stats } from "node:fs";
import { join, relative, sep } from "node:path";
import { STALE_ATOMIC_TEMP_AGE_MS, sweepStaleTempFiles, writeAtomicFile } from "./review-atomic-file.js";

// Review-agent asset files (one job: safe file writes under the generated
// agent directory). Extracted from the extension entry so the lifecycle
// orchestrator stays lean; plus EEXIST-tolerant mkdir for concurrent first-reviews.
export function assertReviewAgentPath(agentDir: string, filename: string): string {
  if (!filename || filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\")) {
    throw new Error(`Invalid review agent asset name: ${filename}`);
  }
  const full = join(agentDir, filename);
  if (relative(agentDir, full).startsWith("..")) {
    throw new Error(`Invalid review agent asset path: ${filename}`);
  }
  return full;
}

export function sweepReviewAgentTempFiles(agentDir: string): void {
  // Crash leftovers only: the shared atomic-temp sweep skips symlinks and
  // fresh files so a concurrent session's live temp is never deleted.
  sweepStaleTempFiles(agentDir, "", STALE_ATOMIC_TEMP_AGE_MS);
}

export function ensureReviewAgentDirectory(repoRoot: string, agentDir: string, deps?: { lstat?: (path: string) => Stats; mkdir?: (path: string) => void }): void {
  const lstatFn = deps?.lstat ?? lstatSync;
  const mkdirFn = deps?.mkdir ?? mkdirSync;
  const relativePath = relative(repoRoot, agentDir);
  const segments = relativePath.split(sep);
  if (!relativePath || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid review agent directory: ${agentDir}`);
  }

  // Walk the segments one at a time, refusing symlinks before creating
  // anything beneath them: nothing may be written through a symlinked path.
  let current = repoRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let entry;
    try {
      entry = lstatFn(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Two concurrent first-reviews share the parent dir: both can see
      // ENOENT then race mkdir, so the loser tolerates EEXIST and re-stats
      // instead of failing the review.
      try {
        mkdirFn(current);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
      }
      entry = lstatFn(current);
    }
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked review agent path: ${current}`);
    }
    if (!entry.isDirectory()) {
      throw new Error(`Refusing to use non-directory review agent path: ${current}`);
    }
  }

  // Crash leftovers: temp files from atomic writes are only removed on
  // rename failure, so sweep them here before writing fresh prompts.
  sweepReviewAgentTempFiles(agentDir);
}

export function assertReviewAgentDir(agentDir: string): void {
  const entry = lstatSync(agentDir);
  if (entry.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked review agent path: ${agentDir}`);
  }
  if (!entry.isDirectory()) {
    throw new Error(`Refusing to use non-directory review agent path: ${agentDir}`);
  }
}

// Symlink refusals stay fatal everywhere: a link in the staging path could
// redirect writes outside the repo. Any other staging failure (a blocking
// file, permissions) may degrade to a temp fallback instead of killing the review.
export function isReviewAgentSymlinkRefusal(error: unknown): boolean {
  return error instanceof Error && error.message.includes("symlinked review agent");
}

export function writeReviewAgentAssetIfChanged(agentDir: string, filename: string, content: string) {
  assertReviewAgentDir(agentDir);
  const full = assertReviewAgentPath(agentDir, filename);
  let entry;
  try {
    entry = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (entry) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked review agent asset: ${filename}`);
    }
    if (!entry.isFile()) {
      throw new Error(`Refusing to use non-file review agent asset: ${filename}`);
    }
    if (readFileSync(full, "utf8") === content) return;
  }

  // Crash-safe write: the rename replaces hard links instead of mutating
  // through them, so linked outside files keep their content.
  writeAtomicFile(full, content);
}
