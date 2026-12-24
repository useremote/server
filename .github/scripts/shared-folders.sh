#!/usr/bin/env bash
# Checks that the folders useremote/connect and useremote/server share are the same in both, by comparing the committed
# trees with the other repository's branch of the same name (for a pull request, then the one it merges into), or main.
# Usage: shared-folders.sh [--warn]   --warn reports a difference as a warning and succeeds.
set -euo pipefail
folders="kumo crates/remote-ui crates/update protocol"
level=error
if [ "${1:-}" = "--warn" ]; then level=warning; fi
finish() {
  echo "::$level::$1"
  if [ "$level" = warning ]; then exit 0; fi
  exit 1
}

here="${GITHUB_REPOSITORY:-$(git remote get-url origin | sed -E 's#^.*[:/]([^/]+/[^/]+)$#\1#; s#\.git$##')}"
case "$here" in
  */connect) other="${here%/*}/server" ;;
  */server) other="${here%/*}/connect" ;;
  *) finish "$here is neither connect nor server." ;;
esac
url="${SHARED_FOLDERS_URL:-https://github.com/$other.git}"

clone="$(mktemp -d)"
trap 'rm -rf "$clone"' EXIT
found=
for branch in "${GITHUB_HEAD_REF:-${GITHUB_REF_NAME:-$(git branch --show-current)}}" "${GITHUB_BASE_REF:-}" main; do
  if [ -n "$branch" ] && GIT_TERMINAL_PROMPT=0 git clone -q --depth 1 --branch "$branch" "$url" "$clone/other" 2> /dev/null; then
    found="$branch"
    break
  fi
done
if [ -z "$found" ]; then finish "Couldn't read $other to compare the shared folders."; fi

different=
for folder in $folders; do
  if [ "$(git rev-parse "HEAD:$folder")" = "$(git -C "$clone/other" rev-parse "HEAD:$folder" 2> /dev/null || echo missing)" ]; then
    echo "$folder is the same as in $other $found."
    continue
  fi
  different="$different $folder"
  echo "$folder differs from $other $found:"
  diff <(git ls-tree -r "HEAD:$folder") <(git -C "$clone/other" ls-tree -r "HEAD:$folder" 2> /dev/null) || true
done
if [ -n "$different" ]; then finish "These folders differ from $other $found:$different. Copy the change to both repositories (protocol/README.md)."; fi
