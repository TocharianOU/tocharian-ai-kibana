#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The release check of several Kibana versions on the build server, one after the other.
# It waits while another check is running there. Run it from a checkout that does not change
# meanwhile (e.g. `git worktree add --detach <dir>`), so every version tests the same commit.
#
# usage: tools/tests/all.sh <versions, comma separated, or "full" = the "full" list of versions.json> [remote.sh options]
# Exit status 0 only when every version passed; the summary is the last thing printed.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
LIST=${1:?versions, e.g. 8.17.10,8.18.8 or full}; shift
if [ "$LIST" = full ]; then
  LIST=$(python3 -c 'import json,sys;print(",".join(json.load(open(sys.argv[1]))["full"]))' "$HERE/versions.json") || exit 2
fi
IFS=, read -r -a VERSIONS <<< "$LIST"
FAILED=0; SUMMARY=()
for v in "${VERSIONS[@]}"; do
  echo "================ Kibana $v"
  while :; do
    "$HERE/remote.sh" "$v" "$@"; RC=$?
    [ $RC -eq 75 ] || break
    sleep 60
  done
  if [ $RC -eq 0 ]; then SUMMARY+=("$v PASS"); else SUMMARY+=("$v FAILED (exit $RC)"); FAILED=1; fi
done
echo "================ summary ($(git -C "$HERE" rev-parse --short HEAD) $*)"
printf '%s\n' "${SUMMARY[@]}"
exit $FAILED
