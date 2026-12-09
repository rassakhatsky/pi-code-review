import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Temp files younger than this are left alone: they may belong to a
// concurrent writer that has not renamed yet. Older files are crash litter.
export const STALE_ATOMIC_TEMP_AGE_MS = 5 * 60 * 1000;

// Atomic-write temps look like `<name>.tmp-<pid>-<rand>`; anything else is
// a real asset and must never match the crash-leftover sweep.
export const ATOMIC_TEMP_PATTERN = /\.tmp-\d+-[A-Za-z0-9]+$/;

export function isAtomicTempFile(name: string): boolean {
  return ATOMIC_TEMP_PATTERN.test(name);
}

// A symlinked directory or file would redirect the write outside the repo.
// ENOENT is fine: nothing exists yet, so there is no link to follow.
export function assertNotSymlink(path: string, label: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`Refusing to write ${label} through symlink: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// Best-effort only: stale temp files must never block the real write.
export function sweepStaleTempFiles(dir: string, prefix: string, ageMs = STALE_ATOMIC_TEMP_AGE_MS): void {
  const cutoff = Date.now() - ageMs;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.startsWith(prefix)) continue;
      if (!isAtomicTempFile(file)) continue;
      try {
        const target = join(dir, file);
        // Never follow symlinks: a linked temp is not crash litter.
        const entry = lstatSync(target);
        if (entry.isSymbolicLink()) continue;
        if (entry.mtimeMs > cutoff) continue;
        rmSync(target, { force: true });
      } catch {
        continue;
      }
    }
  } catch {
    // Ignore: the directory may not exist yet.
  }
}

// A crash between truncate and write must never leave a truncated file behind.
export function writeAtomicFile(path: string, content: string): void {
  const tempPath = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, path);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failures so the original error is preserved.
    }
    throw error;
  }
}
