# Pi Code Review Project Context

This is a Pi package that provides `/code-review` and `/code-review-one` commands to review local git changes against the primary branch.

## Quick Start

```bash
# Typecheck the project
bun run typecheck

# Check what gets packed
bun run pack-check
```

## Architecture

- **`extensions/`**: Contains the Pi extension commands (e.g., `/code-review` and `/code-review-one`).
- **`internal/`**: Contains internal logic or utilities.

## Development

- **TypeScript**: The project uses TypeScript. Ensure changes pass `bun run typecheck` before committing.
- **Runtime / Package Manager**: The project uses Bun. Ensure you use `bun` instead of `npm`. Node.js >= 20 is also supported by the package but Bun is preferred for development.
- **Testing**: Manual testing is done by installing this package in a Pi instance or testing the extension locally.

## Gotchas & Quirks

- This is a Pi package, meaning it expects `@earendil-works/pi-coding-agent` to be available. It is listed as a peer dependency.
- Extensions are automatically loaded by Pi based on the `"pi": { "extensions": ["./extensions"] }` configuration in `package.json`.
