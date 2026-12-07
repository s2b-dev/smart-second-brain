#!/usr/bin/env bash
# Waits for the release.yml run that a tag push started, and fails if it fails.
# With --rerun-failed, a run that already failed (a retry of an earlier attempt) is
# re-run once first. Needs a token with Actions: read (and write for --rerun-failed).
#
# Usage: scripts/ci/wait-release-run.sh <tag> [--rerun-failed]
set -euo pipefail

tag="$1"
rerun="${2:-}"
run=""
for _ in $(seq 1 60); do
	run=$(gh run list --workflow release.yml --event push --limit 50 \
		--json databaseId,headBranch,status,conclusion \
		--jq "[.[] | select(.headBranch == \"$tag\")][0] // empty")
	[ -n "$run" ] && break
	sleep 5
done
if [ -z "$run" ]; then
	echo "::error::No release.yml run appeared for $tag within 5 minutes."
	exit 1
fi
id=$(jq -r .databaseId <<<"$run")
if [ "$rerun" = "--rerun-failed" ] && [ "$(jq -r .status <<<"$run")" = "completed" ] \
	&& [ "$(jq -r .conclusion <<<"$run")" != "success" ]; then
	echo "release.yml run $id for $tag ended $(jq -r .conclusion <<<"$run"); re-running it."
	gh run rerun "$id"
	sleep 10
fi
gh run watch "$id" --exit-status --interval 15 >/dev/null
echo "release.yml run $id for $tag succeeded."
