#!/usr/bin/env bash
# Cuts a beta release from a PR's head without touching the PR or main, the same way
# betas have been cut by hand: a `manifest.json` version bump committed on a detached
# HEAD on top of the PR head, tagged `X.Y.Z-beta.N`, and only the tag pushed.
# release.yml then builds it and publishes it as a pre-release (BRAT installs it from
# the release assets; it keys off manifest.json's version, so the bump is required).
#
# X.Y.Z is the patch after the latest stable tag; the stable release may still pick a
# minor bump, which sorts above every beta either way. N continues across all PRs.
#
# Usage: scripts/ci/cut-beta.sh <pr-number> <head-sha>
# Prints the beta version on stdout (empty if this head already has a beta).
set -euo pipefail

pr="$1"
head="$2"

git fetch --quiet --force --tags origin

# One beta per head commit: a re-run (or a review round that changed nothing) must
# not mint a second, identical beta. A beta tag's commit is the bump; its parent is
# the PR head it was cut from.
while read -r tag; do
	[ -n "$tag" ] || continue
	if [ "$(git rev-parse "$tag^{commit}^")" = "$head" ]; then
		echo "Head $head already has beta $tag." >&2
		exit 0
	fi
done < <(git tag --list '*-beta.*')

latest=$(git tag --list | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1)
IFS=. read -r major minor patch <<<"$latest"
base="$major.$minor.$((patch + 1))"
last_n=$(git tag --list "$base-beta.*" | sed "s/^$base-beta\.//" | grep -E '^[0-9]+$' | sort -n | tail -n 1 || true)
version="$base-beta.$((${last_n:-0} + 1))"

title=$(gh pr view "$pr" --json title --jq .title)

git -c advice.detachedHead=false checkout --quiet --detach "$head"
jq --arg v "$version" '.version = $v' manifest.json >manifest.json.tmp
mv manifest.json.tmp manifest.json
# The body becomes the pre-release's notes (release.yml reads it for `-` tags).
git commit --quiet --only manifest.json \
	-m "release: $version" \
	-m "Beta build of #$pr ($title), for testing before it merges. Not on main."
git tag "$version"
git push --quiet origin "refs/tags/$version"

echo "$version"
