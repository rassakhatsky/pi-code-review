---
id: mod-review-todos
type: module-design
status: draft
title: Review checklist state and TUI
parent: architecture
---

> Reverse-engineered from the code; unconfirmed until reviewed.

## Responsibility

Own the review checklist: the canonical item set per mode, the start/complete/skip/block transitions, finalization, failure recording, the `review_todo` tool schema, the TUI widget, and persistence with restoration.

## Boundary

- Consumed by the extension (tool handler, lifecycle) and by the model through `review_todo`; it knows nothing about Git, reviewers, or findings.
- Item identity is the stable checklist ID set: `scope`, `guidance`, `diff`, the applicable reviewer rows, `validate`, `checks`, `report`.

## Invariants

- A finalized review leaves no required item pending: completion forces the canonical set into a terminal state.
- A blocked item keeps the diagnostic it was given and stays visible; it is never silently completed.
- Reviewer coverage failures live on their own rows and never fail the turn by themselves.
- Restored state from a session entry is display-only: an active review is invalidated, because its pinned scope may be stale.
