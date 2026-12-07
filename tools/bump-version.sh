#!/usr/bin/env bash
# bump-version.sh sets a new version in package.json and package-lock.json.
# The build and the release workflow read the version from package.json only.
# The script does not commit, tag or push.
#
# Usage:
#   ./tools/bump-version.sh                 # shows the current version and asks
#   ./tools/bump-version.sh patch           # also minor or major: adds 1
#   ./tools/bump-version.sh 1.4.0           # sets an exact version
#   ./tools/bump-version.sh 1.4.0-rc.1      # a pre-release version

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v npm >/dev/null || { echo "error: npm is not installed" >&2; exit 1; }

SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'

CURRENT="$(node -p "require('./package.json').version")"
if [[ ! "$CURRENT" =~ $SEMVER_RE ]]; then
    echo "error: the version in package.json is not MAJOR.MINOR.PATCH: $CURRENT" >&2
    exit 1
fi
MAJOR="${BASH_REMATCH[1]}"
MINOR="${BASH_REMATCH[2]}"
PATCH="${BASH_REMATCH[3]}"

NEXT_PATCH="$MAJOR.$MINOR.$((PATCH + 1))"
NEXT_MINOR="$MAJOR.$((MINOR + 1)).0"
NEXT_MAJOR="$((MAJOR + 1)).0.0"

choose() {
    case "$1" in
        patch) echo "$NEXT_PATCH" ;;
        minor) echo "$NEXT_MINOR" ;;
        major) echo "$NEXT_MAJOR" ;;
        *)     echo "$1" ;;
    esac
}

echo "Current version: $CURRENT"

if [[ $# -gt 0 ]]; then
    NEW="$(choose "$1")"
else
    echo
    echo "  1) patch  $NEXT_PATCH"
    echo "  2) minor  $NEXT_MINOR"
    echo "  3) major  $NEXT_MAJOR"
    echo "  Or type an exact version."
    echo
    read -r -p "New version [1]: " answer
    case "${answer:-1}" in
        1) NEW="$NEXT_PATCH" ;;
        2) NEW="$NEXT_MINOR" ;;
        3) NEW="$NEXT_MAJOR" ;;
        *) NEW="$(choose "$answer")" ;;
    esac
fi

NEW="${NEW#v}"
if [[ ! "$NEW" =~ $SEMVER_RE ]]; then
    echo "error: not a valid version: $NEW" >&2
    exit 1
fi
if [[ "$NEW" == "$CURRENT" ]]; then
    echo "error: $NEW is already the current version" >&2
    exit 1
fi

if [[ "$(printf '%s\n%s\n' "$CURRENT" "$NEW" | sort -V | tail -1)" == "$CURRENT" ]]; then
    echo "warning: $NEW is lower than $CURRENT" >&2
fi

# The release workflow stops when the tag exists, so warn now and not at release time.
if git rev-parse -q --verify "refs/tags/v$NEW" >/dev/null 2>&1; then
    echo "warning: the tag v$NEW exists in this clone. The release workflow will stop for this version." >&2
fi

# --no-git-tag-version: npm changes only the two files and does not commit or tag.
npm version "$NEW" --no-git-tag-version --ignore-scripts >/dev/null

echo "Version changed: $CURRENT -> $NEW"
echo "Files: package.json, package-lock.json"
