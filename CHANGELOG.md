# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

- Set `isError: true` on `review_todo` error returns, add `promptSnippet`, and switch `action` parameter to `StringEnum` from `@earendil-works/pi-ai` for cross-provider schema compatibility.
- Align `peerDependencies` and `devDependencies` with Pi 1.8.0 host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`).
- Add TUI tab-completion (`getArgumentCompletions`) for `/code-review` and `/code-review-feedback`.
- Include `CHANGELOG.md` in packaged files so Pi can display release notes under Extension Updates.

## [0.1.0]

- Initial public release of `pi-code-review` (`/code-review` command for Pi).
