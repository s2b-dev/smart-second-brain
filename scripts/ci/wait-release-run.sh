#!/usr/bin/env bash
# Waits for the release.yml run that a tag push started, and fails if it fails.
# Needs a token with Actions: read.
#
# Usage: scripts/ci/wait-release-run.sh <tag>
set -euo pipefail

tag="$1"
id=""
for _ in $(seq 1 60); do
	id=$(gh run list --workflow release.yml --event push --limit 30 \
		--json databaseId,headBranch \
		--jq "[.[] | select(.headBranch == \"$tag\")][0].databaseId // empty")
	[ -n "$id" ] && break
	sleep 5
done
if [ -z "$id" ]; then
	echo "::error::No release.yml run appeared for $tag within 5 minutes."
	exit 1
fi
gh run watch "$id" --exit-status --interval 15 >/dev/null
echo "release.yml run $id for $tag succeeded."
