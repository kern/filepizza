#!/bin/bash
# The first step of .github/workflows/release.yml: decides which commit and tag
# to release, after raising the version if BUMP is patch, minor or major. Runs
# in a checkout of GITHUB_SHA and writes `tag` and `sha` to GITHUB_OUTPUT.

set -euo pipefail

fail() {
  echo "::error::$*"
  exit 1
}

package_version() {
  node -p "require('./package.json').version"
}

if [ "$GITHUB_EVENT_NAME" = push ]; then
  # Started by pushing a tag.
  [ "v$(package_version)" = "$GITHUB_REF_NAME" ] ||
    fail "Tag $GITHUB_REF_NAME does not match package.json version $(package_version)"
else
  passed=$(gh api --method GET \
    "repos/$GITHUB_REPOSITORY/actions/workflows/tests.yml/runs" \
    -f head_sha="$GITHUB_SHA" -f status=success --jq .total_count)
  [ "$passed" -gt 0 ] || fail "The tests have not passed for $GITHUB_SHA"
fi

if [ "$BUMP" != none ]; then
  [ "$GITHUB_REF" = refs/heads/main ] || fail 'Only main can get a new version'
  npm version "$BUMP" --no-git-tag-version
fi
tag="v$(package_version)"

# A tag that exists must be for this very commit, or the release would get
# executables built from something else.
if git fetch --quiet --depth=1 origin "refs/tags/$tag" 2>/dev/null; then
  [ "$BUMP" = none ] && [ "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$(git rev-parse HEAD)" ] ||
    fail "$tag already exists for another commit. Choose a version bump, or run this on the tag to rebuild it"
fi

if [ "$BUMP" != none ]; then
  git config user.name 'github-actions[bot]'
  git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
  git commit --quiet -m "Release $tag" package.json
  # Refused if main has moved on since this was started.
  git push origin HEAD:refs/heads/main
  # A push made with the workflow's token starts no workflows. Servers running
  # scripts/pull-and-run.sh wait for both of these.
  gh workflow run tests.yml --ref main
  gh workflow run main.yml --ref main
fi

{
  echo "tag=$tag"
  echo "sha=$(git rev-parse HEAD)"
} >>"$GITHUB_OUTPUT"
