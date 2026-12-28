#!/usr/bin/env bash
# Put the downloads in this folder on the GitHub release for $TAG, and make the release if there isn't one yet.
# Without the Mac one it still goes out, and this fails at the end: "Re-run failed jobs" then adds what's missing.
set -euo pipefail
cd "$1"
sha256sum sentinly-* > SHA256SUMS
if gh release view "$TAG" --repo "$GITHUB_REPOSITORY" > /dev/null 2>&1; then
  gh release upload "$TAG" --repo "$GITHUB_REPOSITORY" --clobber sentinly-* SHA256SUMS
else
  gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --title "Sentinly $TAG" --generate-notes sentinly-* SHA256SUMS
fi
if ! ls sentinly-macos-* > /dev/null 2>&1; then
  echo "::error::The release is out without the Mac download: GitHub had no free Mac, or the build failed. Use Re-run failed jobs to add it."
  exit 1
fi
