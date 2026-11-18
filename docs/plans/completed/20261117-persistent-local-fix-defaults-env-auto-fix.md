# Persistent local-only fix defaults with env overrides and auto-fix

## Overview

Remember per-repo `--fix` answers so repeat runs stop asking. Store fix scope (findings vs findings+optional), landing (unstaged vs per-fix commits), and auto-fix after review in `.pi/code-review-settings.json` (local-only). Env vars override file for CI/headless. Explicit flags override once. `--config` shows fix keys with Keep / Update / Reset.

## Context

Target repo `pi-code-review`, branch `main`, tree clean. Settings file `.pi/code-review-settings.json` holds only reviewer/light model+thinking (both `opencode-go/muse-spark-1.3-contributor / xhigh`), no fix section. Every `--fix` run asks scope (`Findings only` vs `Findings + optional`) then landing (`Leave fixes unstaged` vs `Commit each fix as you go`); user always picks optional+commits. `--config` offers Keep / Update / Reset-to-inherit (delete file) without starting review; missing keys follow session. README documents `--fix` prompts and first-run remember behavior. Touch points: `internal/review-agent-settings.ts` (schema, normalize, read/write), `internal/review-fix-mode.ts` (prompts, headless branches), `internal/review-command-args.ts` (option table, `--fix`-alone rule), `internal/review-model-setup.ts` (`--config` gate, display), `extensions/code-review/index.ts` (wiring), `README.md` (docs).

## Development Approach

Extend the existing settings file with a `fix` key. No new files, no committed config, same local-only pattern as model pins. Precedence: `PI_REVIEW_FIX_*` env, then repo file, then safe session defaults. `--config` gate covers fix keys with the existing Keep / Update / Reset (reset deletes file). New `--fix`-scoped flags override once without weakening the `--fix`-alone rule against review flags.

## Testing Strategy

Regular (not strict TDD). Add `bun test` cases alongside code for parsing, settings normalize/read/write, and fix-mode default resolution. Keep `bun run typecheck` and `bun run lint` green throughout. Per-task targeted tests pass before next task. Final gate is `make ci` (install frozen + lint + typecheck + fast tests).

## Progress Tracking

Ralphex task iteration with per-task commits. Each task lands green with its tests before the next starts. README updates ship in the same work as the behavior change.

## Technical Details

- File schema: `fix?: { includeOptional?: boolean; landing?: "unstaged" | "per-fix-commit"; autoFix?: boolean }`. Absent keys mean follow safe defaults: findings-only, unstaged, no auto-fix.
- Env: `PI_REVIEW_FIX_SCOPE` (`findings` / `findings-optional`), `PI_REVIEW_FIX_LANDING` (`unstaged` / `per-fix-commit`), `PI_REVIEW_FIX_AUTO` (`0` / `1`). Env wins over file; empty means inherit.
- Flags: scope/landing flags only with `--fix` (`--findings-only`, `--include-optional`, `--commit`, `--leave-unstaged`); `--no-auto-fix` skips auto-fix once on a normal review run and is ignored with `--fix`. `--fix` stays incompatible with `--quick`, `--deep`, `--full`, `--nits`, `--reviewer`, `--config`, `--only`, `--pr`.
- Trust: local-only via `.git/info/exclude`, never commit. Tracked copy ignores `fix` keys with a warning (same posture as model pins). Headless (`ctx.hasUI` false) never prompts; uses env, then file, then safe defaults.
- Display: `--config` prints fix source (environment / repo file / session) plus current values; gate offers Keep current / Update values / Reset to inherit.

## Implementation Steps

### Task 1: Fix settings schema and persistence

- [x] Add `fix` tier to settings type with `includeOptional`, `landing`, `autoFix` plus normalize helpers that drop malformed values.
- [x] Extend read/write so existing reviewer/light files load unchanged and round-trip with fix keys.
- [x] Keep local-only handling: exclude entry plus tracked-copy ignore with warning for fix keys.
- [x] Tests: normalize table, read/write round-trip, tracked-ignore behavior for fix keys.
- [x] Run targeted settings tests green before next task.

### Task 2: Fix-mode uses defaults

- [x] Resolve effective scope/landing as env, then file, then safe defaults; skip answered prompts when configured.
- [x] Keep zero-findings optional offer and unparsable-optional notices; headless keeps current stop/skip behavior using resolved defaults.
- [x] Preserve baseline guards (HEAD/main moved, missing report, truncation-incomplete refusal) and working-tree warnings.
- [x] Tests: default resolution precedence, prompt-skipped paths, headless fallbacks.
- [x] Run targeted fix-mode tests green before next task.

### Task 3: Override flags and auto-fix

- [x] Add `--findings-only`, `--include-optional`, `--commit`, `--leave-unstaged` as `--fix`-only flags plus `--no-auto-fix` for normal runs to option table, help text, and parser.
- [x] Keep `--fix`-alone rule against review flags; update error strings from the single option source.
- [x] Add `autoFix` flow: after a completed review with actionable findings, apply fix flow without a second `--fix` invocation when enabled; explicit `--no-auto-fix` skips once.
- [x] Tests: parser accept/reject matrix, flag-overrides-config precedence, auto-fix on/off paths.
- [x] Run targeted parser and flow tests green before next task.

### Task 4: Env precedence and headless

- [x] Implement `PI_REVIEW_FIX_SCOPE`, `PI_REVIEW_FIX_LANDING`, `PI_REVIEW_FIX_AUTO` parsing with invalid-value ignore plus warning.
- [x] Wire precedence env over file over session defaults in both interactive and headless paths.
- [x] Keep headless prompt-free: no `select` calls, actionable notify messages only.
- [x] Tests: env-over-file matrix, invalid env ignored, headless no-prompt paths.
- [x] Run targeted env/headless tests green before next task.

### Task 5: Config display, reset, and docs

- [x] Extend `--config` output with fix values and source line; include fix keys in Keep / Update / Reset gate (reset deletes file).
- [x] Keep per-tier model flow untouched; fix prompts only touch fix keys.
- [x] Update `README.md` in the same change: fix defaults, env vars, flags, `--config` reset, local-only note, examples as written.
- [x] Tests: config output content, gate reset clears fix keys, keep path preserves them.
- [x] Run targeted setup/display tests green before final task.

### Task 6: Verify acceptance criteria

- [x] Run `bun run typecheck` clean.
- [x] Run `bun run lint` clean.
- [x] Run `bun test:fast` clean.
- [x] Run `make ci` clean as the final gate.
- [x] Confirm repeat `--fix` in a configured repo asks nothing when all three answers are stored, overrides work once, and reset restores prompting.

## Post-Completion

- Run the printed ralphex launch command from the repo root (user runs it, detached).
- Review per-task commits and the final `make ci` log from the run output.
- Local verification: set fix defaults, rerun `--fix`, check no prompts, then `--config` Reset to restore prompting.
- Delete or reset local settings file if the remembered answers should change.
