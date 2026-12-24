#!/usr/bin/env bash
# Checks that the pinned engine commit comes from an engine branch the target branch may use.
# Stable (main) only ships reviewed engine code from its main. All other branches may also
# use its dev.
# Usage: engine-pin.sh <target branch>   (needs GH_TOKEN for the API rate limit)
set -euo pipefail
target="${1:?target branch}"
case "$target" in
  main) allowed="main" ;;
  *) allowed="main dev" ;;
esac
sha=$(git rev-parse HEAD:engine)
for branch in $allowed; do
  status=$(gh api "repos/useremote/engine/compare/$branch...$sha" --jq .status 2>/dev/null || echo missing)
  echo "engine $sha is $status relative to engine $branch"
  case "$status" in
    behind|identical) echo "Pinned engine commit is in the history of engine $branch, allowed for $target."; exit 0 ;;
  esac
done
echo "The pinned engine commit is not in the history of engine $(echo "$allowed" | sed 's/ /, /g'), the branches allowed for $target." >&2
exit 1
