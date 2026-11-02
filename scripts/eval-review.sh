#!/usr/bin/env bash
# Manual review-quality eval runner. NOT for CI: each case costs tokens.
# Usage:
#   scripts/eval-review.sh              # list cases
#   scripts/eval-review.sh <case-id>    # show manual steps for one case
set -u
EVALDIR="$(cd "$(dirname "$0")/../test/fixtures/evals" && pwd)"
if [ $# -eq 0 ]; then
  echo "Eval cases (manual, costs tokens — do not run in CI):"
  for f in "$EVALDIR"/*.json; do
    echo "  - $(basename "$f" .json)"
  done
  echo "Run: scripts/eval-review.sh <case-id>"
  exit 0
fi
CASE="$EVALDIR/$1.json"
if [ ! -f "$CASE" ]; then
  echo "Unknown case: $1" >&2
  exit 1
fi
cat "$CASE"
echo
echo "Steps:"
echo "  1. Apply the inject snippet to the listed file on a scratch branch."
echo "  2. In Pi, run /code-review --only <lens> (lens is in the fixture)."
echo "  3. Check the output contains each expected.mustMatch string (case-insensitive)."
