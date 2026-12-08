#!/usr/bin/env bash
# release-dry-run.sh runs the steps of .github/workflows/release.yml in Docker,
# without the publish step. Nothing is pushed or published.
#
# The container gets a clean copy of the repository files. The copy has the
# tracked files and the new files that git does not ignore. So local
# node_modules and dist do not change the result. Uncommitted changes are included.
#
# The script also writes the release notes from the local git history, in the
# same format as the workflow: each merged pull request, with its commits below it.
#
# Usage:
#   ./tools/release-dry-run.sh                 # node:lts, as in the workflow
#   NODE_IMAGE=node:22 ./tools/release-dry-run.sh
#   ./tools/release-dry-run.sh --allow-existing             # preview an existing release
#   ./tools/release-dry-run.sh --allow-existing --from v0.1.1 --to v0.1.2
#
# Options:
#   --allow-existing  Continue if the tag already exists on origin.
#   --from <tag>      Start the release notes at this tag. The default is the
#                     last tag before --to.
#   --to <ref>        End the release notes at this tag or commit. The default
#                     is the release tag if it exists, else HEAD.
#
# Output: the built bundle is copied to dist-release/observe-brum.js, and the
# release notes to dist-release/release-notes.md.

set -euo pipefail

usage() { sed -n '12,23p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

ALLOW_EXISTING=false
FROM=""
TO=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --allow-existing) ALLOW_EXISTING=true; shift ;;
        --from) FROM="${2:?--from needs a tag}"; shift 2 ;;
        --to) TO="${2:?--to needs a tag or commit}"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "error: unknown option $1" >&2; usage >&2; exit 1 ;;
    esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

NODE_IMAGE="${NODE_IMAGE:-node:lts}"
OUT_DIR="$ROOT/dist-release"

command -v docker >/dev/null || { echo "error: docker is not installed" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "error: the Docker daemon is not running" >&2; exit 1; }

# If node is not installed on the host, sed reads the version from package.json.
VERSION="$(node -p "require('./package.json').version" 2>/dev/null \
    || sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)"
TAG="v$VERSION"
echo "==> Release tag would be $TAG"

# Same purpose as the "Fail if the release already exists" step. A tag on the
# remote means the release run would fail.
if git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null 2>&1; then
    if [[ "$ALLOW_EXISTING" != "true" ]]; then
        echo "error: tag $TAG already exists on origin. Bump the version in package.json." >&2
        echo "       To preview an existing release, use --allow-existing." >&2
        exit 1
    fi
    echo "==> Tag $TAG already exists on origin. The dry run continues (--allow-existing)."
else
    echo "==> Tag $TAG is free on origin"
fi

if [[ -n "$(git status --porcelain)" ]]; then
    echo "==> Note: the working tree has uncommitted changes. The dry run includes them."
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

# The release notes need the tags from origin.
git fetch --tags --quiet origin

if [[ -z "$TO" ]]; then
    if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then TO="$TAG"; else TO="HEAD"; fi
fi
if [[ -z "$FROM" ]]; then
    FROM="$(git describe --tags --abbrev=0 "$TO^" 2>/dev/null || true)"
fi
git rev-parse -q --verify "$TO^{commit}" >/dev/null || { echo "error: $TO is not a tag or commit" >&2; exit 1; }
if [[ -n "$FROM" ]]; then
    git rev-parse -q --verify "$FROM^{commit}" >/dev/null || { echo "error: $FROM is not a tag or commit" >&2; exit 1; }
    RANGE="$FROM..$TO"
else
    RANGE="$TO"
fi

# git@github.com:org/repo.git and https://github.com/org/repo.git both become
# https://github.com/org/repo.
REPO_URL="$(git remote get-url origin | sed -E 's#^git@([^:]+):#https://\1/#; s#\.git$##')"

# One line for each pull request merge on the first-parent history, with the
# commits of that pull request below it. Other commits get a line of their own.
write_notes() {
    local merge_re='^Merge pull request #([0-9]+)'
    local sha p1 p2 subject title
    echo "## What's Changed"
    git log --first-parent --reverse --format='%H %P' "$RANGE" | while read -r sha p1 p2 _; do
        subject="$(git log -1 --format=%s "$sha")"
        if [[ -n "${p2:-}" ]]; then
            if [[ "$subject" =~ $merge_re ]]; then
                title="$(git log -1 --format=%b "$sha" | sed -n '/./{p;q;}')"
                echo "* ${title:-$subject} in $REPO_URL/pull/${BASH_REMATCH[1]}"
            else
                echo "* $subject"
            fi
            git log --reverse --format="  * [%s]($REPO_URL/commit/%H)" "$p1..$p2"
        else
            echo "* [$subject]($REPO_URL/commit/$sha)"
        fi
    done
    echo
    if [[ -n "$FROM" ]]; then
        local end="$TO"
        [[ "$end" == "HEAD" ]] && end="$TAG"
        echo "**Full Changelog**: $REPO_URL/compare/$FROM...$end"
    fi
}

echo "==> Release notes for ${FROM:-the first commit}..$TO"
write_notes > "$OUT_DIR/release-notes.md"
cat "$OUT_DIR/release-notes.md"

echo "==> Running install, build and test in $NODE_IMAGE"
git ls-files -z --cached --others --exclude-standard \
    | tar --null -T - -cf - \
    | docker run --rm -i \
        -v "$OUT_DIR:/out" \
        -e CI=true \
        "$NODE_IMAGE" \
        bash -euo pipefail -c '
            mkdir -p /work && cd /work
            tar -xf -
            echo "--> node $(node --version), npm $(npm --version)"
            echo "--> npm ci";            npm ci
            echo "--> ./build.sh";        ./build.sh
            echo "--> npm run test:unit"; npm run test:unit
            cp dist/observe-brum.js /out/
        '

echo "==> Dry run passed for $TAG"
ls -l "$OUT_DIR/observe-brum.js" "$OUT_DIR/release-notes.md"
