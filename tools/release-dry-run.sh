#!/usr/bin/env bash
# release-dry-run.sh runs the steps of .github/workflows/release.yml in Docker,
# without the publish step. Nothing is pushed or published.
#
# The container gets a clean copy of the repository files. The copy has the
# tracked files and the new files that git does not ignore. So local
# node_modules and dist do not change the result. Uncommitted changes are included.
#
# Usage:
#   ./tools/release-dry-run.sh                 # node:lts, as in the workflow
#   NODE_IMAGE=node:22 ./tools/release-dry-run.sh
#
# Output: the built bundle is copied to dist-release/observe-brum.js.

set -euo pipefail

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
    echo "error: tag $TAG already exists on origin. Bump the version in package.json." >&2
    exit 1
fi
echo "==> Tag $TAG is free on origin"

if [[ -n "$(git status --porcelain)" ]]; then
    echo "==> Note: the working tree has uncommitted changes. The dry run includes them."
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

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
ls -l "$OUT_DIR/observe-brum.js"
