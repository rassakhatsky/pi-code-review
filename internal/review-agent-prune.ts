import { lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  FALLBACK_GENERATED_AGENT_BASE_DIR,
  GENERATED_AGENT_DIR,
  reviewGenerationAssets,
  reviewGenerationForState,
} from "./review-generated-agents.js";
import type { ReviewTodoState } from "./review-todos.js";

// Concurrent Pi sessions in one repo own different generation directories;
// only prune directories idle longer than this so session B never deletes
// session A's live review assets.
export const STALE_REVIEW_AGENT_DIR_MS = 7 * 24 * 60 * 60 * 1000;

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Never delete directories from concurrent sessions: only prune
// package-owned generation directories (64-hex keys) idle longer than
// STALE_REVIEW_AGENT_DIR_MS. Anything else under this root is not ours.
// The active generation is always kept regardless of age.
function pruneStaleGenerationDirectories(root: string, keepKey: string): void {
  if (!isRealDirectory(root)) return;
  const now = Date.now();
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === keepKey || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
      const dirPath = join(root, entry.name);
      // Dir mtime alone lies: writing files inside does not bump it on
      // all filesystems. Use newest file inside so a live concurrent
      // session is never pruned.
      let latest = 0;
      try {
        latest = statSync(dirPath).mtimeMs;
        for (const file of readdirSync(dirPath)) {
          try {
            latest = Math.max(latest, statSync(join(dirPath, file)).mtimeMs);
          } catch {
            // Fail closed: decide nothing on partial data, so a live
            // concurrent session is never pruned. Infinity keeps
            // `now - latest` below the stale threshold (skip pruning).
            latest = Infinity;
            break;
          }
        }
      } catch {
        continue;
      }
      if (now - latest < STALE_REVIEW_AGENT_DIR_MS) continue;
      try {
        rmSync(dirPath, { recursive: true, force: true });
      } catch {
        continue;
      }
    }
  } catch {
    // Best-effort: never let stale-directory cleanup break review teardown.
  }
}

export function pruneStaleReviewAgentDirectories(state: ReviewTodoState | undefined): void {
  const repoRoot = state?.scope?.repoRoot;
  const generation = reviewGenerationForState(state);
  if (!repoRoot || !generation) return;
  const keepKey = reviewGenerationAssets(generation).generationKey;
  pruneStaleGenerationDirectories(join(repoRoot, GENERATED_AGENT_DIR), keepKey);
  pruneStaleGenerationDirectories(FALLBACK_GENERATED_AGENT_BASE_DIR, keepKey);
}

// A finished generation is never needed again: generation keys are unique
// per review, so deleting our own directory cannot touch a concurrent
// session's live assets. Best-effort; the 7-day sweep stays as backup.
export function removeFinishedReviewAgentDirectory(state: ReviewTodoState | undefined): void {
  const repoRoot = state?.scope?.repoRoot;
  const generation = reviewGenerationForState(state);
  if (!repoRoot || !generation) return;
  const keepKey = reviewGenerationAssets(generation).generationKey;
  if (!/^[0-9a-f]{64}$/.test(keepKey)) return;
  for (const root of [join(repoRoot, GENERATED_AGENT_DIR), FALLBACK_GENERATED_AGENT_BASE_DIR]) {
    if (!isRealDirectory(root)) continue;
    const dirPath = join(root, keepKey);
    if (!isRealDirectory(dirPath)) continue;
    try {
      rmSync(dirPath, { recursive: true, force: true });
    } catch {
      // Best-effort: the stale-directory sweep retries later.
    }
  }
}
