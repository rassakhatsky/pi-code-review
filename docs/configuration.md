# Configuration

## First-run setup and `--config`

First run asks once and remembers. If no `PI_REVIEW_*` variable covers a tier and no saved setting exists, `/code-review` (including `--only`, which prompts for the tiers its selected lenses use) prompts for that tier's model (from the `/models` catalogue) and thinking level, then saves both to `.pi/code-review-settings.json` (kept out of git via `.git/info/exclude`).

- Thinking choices are filtered by the chosen model; non-reasoning models offer `off` only.
- Cancelling the prompt runs on the session model and thinking level and asks again next time. Delete `.pi/code-review-settings.json` to trigger setup again.
- There is no per-run model override flag. `/code-review --config` prints the current model and fix settings and offers **Keep current**, **Edit one setting**, **Update values**, or **Reset to inherit (delete file)** without starting a review:
  - **Edit one setting** lets you pick and update a single unpinned model tier or fix default while leaving the rest untouched.
  - **Update values** re-prompts all unpinned tiers and unpinned fix settings.
  - **Reset** deletes the file so models follow the session and fix settings fall back to safe defaults.
- In interactive TUI sessions, the model selector supports typing to filter available models (similar to `/models`).

Every run prints one line saying what the reviewers use and where it came from, for example `Review models (.pi/code-review-settings.json): reviewer inherit / xhigh, light inherit / low.`

## Model and thinking tiers

The eight lenses are split into two tiers, so you can spend a strong model on bug-finding and a cheap one on guidance:

| Tier | Lenses | Model variable | Thinking variable |
|---|---|---|---|
| Shared default | all eight | `PI_REVIEW_MODEL` | `PI_REVIEW_THINKING` |
| Reviewer | `code-reviewer`, `silent-failure-hunter`, `type-design-analyzer`, `scale-lean-reviewer` | `PI_REVIEW_MODEL_REVIEWER` | `PI_REVIEW_THINKING_REVIEWER` |
| Light | `agents-compliance-reviewer`, `code-simplifier`, `comment-analyzer`, `pr-test-analyzer` | `PI_REVIEW_MODEL_LIGHT` | `PI_REVIEW_THINKING_LIGHT` |

### Suggested tier pairings

| Provider | Reviewer tier | Light tier |
|---|---|---|
| OpenAI | GPT-6.2 Sol (`high` / `xhigh`) | GPT-6 Luna (`medium`) |
| Claude | Claude Opus 5.5 (`high` / `xhigh`) | Claude Sonnet 5.5 (`low` / `medium`) |
| Google | Gemini 4 Neon (`high` / `xhigh`) | Gemini 4 Neon (`low`) |
| OpenCode Go | `opencode-go/muse-ember-1.1-free` (`max`) | `opencode-go/deepseek-v4.1-flash` (`medium`) |
| GitHub Copilot (microservices) | GPT-6.2 Sol (`high`) | GPT-6 Luna (`medium`) |
| GitHub Copilot (monorepo) | Gemini 4 Neon (`high` / `xhigh`) | Gemini 4 Neon (`low`) |

For extra-complex or high-risk PRs, **Gemini 4 Carbon** (`high`) is a deeper (slightly pricier/slower) alternative for the reviewer tier.

### Model and thinking values

- Models take a bare id or `provider/model`, and the value must resolve in `/model` for the reviewer process. Setup offers the catalogue as `provider/model` ids plus `inherit`.
- Thinking accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; an unrecognized value is ignored and falls through to the next level.
- Interactive setup normally offers only the thinking levels supported by the chosen model (`xhigh` and `max` only when the model explicitly supports them, matching Pi's `/thinking` behavior); a model with no reasoning support only offers `off`.
- A degraded catalogue entry with no usable thinking levels warns and offers the full list, and `inherit` with no known session model offers the full list (or only `off` when the session thinking is `off`).

```bash
# one model for every lens
export PI_REVIEW_MODEL="github-copilot/gpt-5.6-luna"
export PI_REVIEW_THINKING="xhigh"

# or split by tier (overrides the shared values above)
export PI_REVIEW_MODEL_REVIEWER="anthropic/claude-opus-4-6"
export PI_REVIEW_THINKING_REVIEWER="xhigh"
export PI_REVIEW_MODEL_LIGHT="github-copilot/gpt-5.1-mini"
export PI_REVIEW_THINKING_LIGHT="low"
```

## Fix defaults

Fix defaults use the same local-only `.pi/code-review-settings.json` file under a `fix` key (`landing`, `autoFix`, `selection`).

| Fix key | Env variable | Values |
|---|---|---|
| Landing | `PI_REVIEW_FIX_LANDING` | `unstaged` / `per-fix-commit` |
| Auto-fix | `PI_REVIEW_FIX_AUTO` | `0` / `1` |
| Selection | `PI_REVIEW_FIX_SELECTION` | `select` / `all` |

Invalid env values are ignored with a warning and fall through to the file, then defaults.

```bash
export PI_REVIEW_FIX_LANDING="per-fix-commit"
export PI_REVIEW_FIX_AUTO="1"
export PI_REVIEW_FIX_SELECTION="all"
```

## Precedence and local-only settings file

- **Model/thinking precedence per tier**: tier variable (`PI_REVIEW_MODEL_REVIEWER` / `PI_REVIEW_MODEL_LIGHT`, etc.), then shared `PI_REVIEW_MODEL` / `PI_REVIEW_THINKING`, then `.pi/code-review-settings.json`, then the current session's model or thinking level. Model defaults to `inherit` (the session model).
- **Fix precedence**: env variable, then `.pi/code-review-settings.json`, then safe defaults (`unstaged`, no auto-fix, interactive `select`). Headless runs never prompt and use env, then file, then safe defaults.
- **Environment variables**: Must be in the environment of the process that started Pi, so export them in the shell you launch `pi` from. They always win over the saved file, which is how CI and headless runs pin models without any prompt.
- **Never commit `.pi/code-review-settings.json`**: The repo file is local-only and kept out of git via `.git/info/exclude`. A tracked copy's saved model pin and fix defaults are ignored with a warning (only thinking still applies), and committing it still leaks thinking levels to anyone who reviews that branch. Untrack the file to use local defaults.
