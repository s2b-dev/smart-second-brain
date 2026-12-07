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
# Prints "<version> new" or, when this head already has a beta, "<version> existing";
# the caller checks that an existing beta's build actually finished.
set -euo pipefail

pr="$1"
head="$2"

existing_beta() {
	# A beta tag's commit is the bump; its parent is the PR head it was cut from.
	local tag
	while read -r tag; do
		[ -n "$tag" ] || continue
		if [ "$(git rev-parse "$tag^{commit}^")" = "$head" ]; then
			echo "$tag"
			return
		fi
	done < <(git tag --list '*-beta.*')
}

title=$(gh pr view "$pr" --json title --jq .title)

# Betas from different PRs share one counter, and their review rounds run in parallel:
# two runs can pick the same N. The tag push is the arbiter: on rejection, refetch and
# take the next number.
for attempt in 1 2 3 4 5; do
	git fetch --quiet --force --tags origin

	tag=$(existing_beta)
	if [ -n "$tag" ]; then
		echo "$tag existing"
		exit 0
	fi

	latest=$(git tag --list | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1)
	IFS=. read -r major minor patch <<<"$latest"
	base="$major.$minor.$((patch + 1))"
	last_n=$(git tag --list "$base-beta.*" | sed "s/^$base-beta\.//" | grep -E '^[0-9]+$' | sort -n | tail -n 1 || true)
	version="$base-beta.$((${last_n:-0} + 1))"

	git -c advice.detachedHead=false checkout --quiet --detach "$head"
	jq --arg v "$version" '.version = $v' manifest.json >manifest.json.tmp
	mv manifest.json.tmp manifest.json
	# The body becomes the pre-release's notes (release.yml reads it for `-` tags).
	git commit --quiet --only manifest.json \
		-m "release: $version" \
		-m "Beta build of #$pr ($title), for testing before it merges. Not on main."
	git tag "$version"
	if git push --quiet origin "refs/tags/$version" 2>/dev/null; then
		echo "$version new"
		exit 0
	fi
	echo "Tag $version was taken by a parallel run (attempt $attempt); retrying." >&2
	git tag --delete "$version" >/dev/null
	sleep $((attempt * 3))
done
echo "::error::Could not claim a beta tag after 5 attempts."
exit 1
