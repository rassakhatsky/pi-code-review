# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.3.x   | Yes       |

## Reporting a vulnerability

Use GitHub **Security → Report a vulnerability** so the report stays
private until a fix is ready. If that is unavailable, open an issue
without sensitive details and ask for a private contact.

Do not paste secrets, tokens, or private diffs into public issues.

## CI/CD & Release Security

To defend against branch-based workflow tampering and credential exfiltration in
a public repository, workflows follow these invariants:

- **No repository-level secrets:** Any future release or publishing credentials
  must be stored in the `release` GitHub Environment, never as repository
  secrets.
- **Environment-gated releases:** `.github/workflows/release.yml` binds its job
  to `environment: release` so GitHub enforces branch/tag restrictions and
  manual approval before injecting secrets or running releases.
- **Least-privilege tokens:** Every workflow declares top-level
  `permissions: {}` and grants only the minimum job-level permissions
  (`contents: read` in CI, `contents: write` only in `release`).
- **No persisted credentials:** `actions/checkout` always sets
  `persist-credentials: false` so `GITHUB_TOKEN` is not written to `.git/config`.
- **Immutable action pins:** All third-party actions are pinned to full 40-char
  commit SHAs and kept up to date via Dependabot (`github-actions` ecosystem).
- **Scoped triggers:** `.github/workflows/ci.yml` restricts `push` to `main`
  and never uses `pull_request_target` or `workflow_run`.
- **Workflow ownership:** `.github/CODEOWNERS` requires owner review for all
  changes under `.github/`.

### Required GitHub repository settings

Workflow YAML alone cannot prevent an attacker with write access from pushing a
branch with modified workflows. Maintainers should keep these GitHub settings
enabled:

1. **Environment (`release`):** Restrict deployment branches/tags to `v*` tags
   only and require manual reviewer approval.
2. **Rulesets:** Protect `main` (require PRs, block force-push/deletion) and
   `v*` tags (restrict create/delete to repo admins).
3. **Actions → General:**
   - Default `GITHUB_TOKEN` permissions: **Read repository contents and packages permissions** (disable Actions creating/approving PRs).
   - Fork pull request workflows: **Require approval for all external contributors**.
   - Actions allowlist: allow only explicitly used actions (`actions/*`, `oven-sh/setup-bun@*`).
