#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Runs the release check of one Kibana version on a build server from a developer machine:
# copies this checkout into that version's Kibana source tree there (with the commit id), runs
# matrix.sh, and fetches the run (report.md, logs, screenshots) into tools/tests/runs/.
#
# usage: tools/tests/remote.sh <kibana version> [matrix.sh options]
#   BUILD_HOST, BUILD_ROOT  from the environment or tools/tests/local.env (see local.env.example)
#   KIBANA_SRC  the Kibana source tree on the server
#               (default $BUILD_ROOT/kbsrc/<version>, or $BUILD_ROOT/kibana when there is none)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
VER=${1:?kibana version}; shift
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a Kibana version: $VER"; exit 2; }
env_host=${BUILD_HOST:-}; env_root=${BUILD_ROOT:-}
# shellcheck disable=SC1091
[ ! -f "$HERE/local.env" ] || . "$HERE/local.env"
HOST=${env_host:-${BUILD_HOST:?set BUILD_HOST (see tools/tests/local.env.example)}}
BROOT=${env_root:-${BUILD_ROOT:?set BUILD_ROOT (see tools/tests/local.env.example)}}
# a dropped connection must end the command, not hang it
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=20 -o ServerAliveCountMax=6)
remote() { ssh "${SSH_OPTS[@]}" "$HOST" "$@" < /dev/null; }
copy() { rsync -a -e "ssh ${SSH_OPTS[*]}" "$@"; }

SRC=${KIBANA_SRC:-$(remote "if [ -d '$BROOT/kbsrc/$VER' ]; then echo '$BROOT/kbsrc/$VER'; else echo '$BROOT/kibana'; fi")}
FOUND=$(remote "python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[\"version\"])' '$SRC/package.json'")
[ "$FOUND" = "$VER" ] || { echo "Kibana source at $SRC is $FOUND, not $VER"; exit 2; }
DEST="$SRC/plugins/tocharian_ai"
COMMIT=$(git -C "$ROOT" rev-parse --short HEAD)
[ -z "$(git -C "$ROOT" status --porcelain)" ] || COMMIT="$COMMIT-dirty"
echo "syncing $COMMIT to the build server ($SRC)"
remote "mkdir -p '$DEST'"
copy --delete --exclude node_modules --exclude target --exclude .git --exclude build --exclude tools/tests/runs \
  --exclude local.env "$ROOT/" "$HOST:$DEST/"
# the Kibana tree's owner builds the plugin (see owner_prefix in env.sh)
remote "echo $COMMIT > '$DEST/.commit' && chown -R --reference='$SRC' '$DEST'"
ARGS=""
[ $# -eq 0 ] || ARGS=$(printf ' %q' "$@")
# The check runs detached on the server and leaves its exit status in a file, so a dropped
# connection neither stops it nor loses its result.
JOB="$BROOT/tt/jobs/$VER-$(date +%Y%m%d%H%M%S)-$$"
remote "mkdir -p '$BROOT/tt/jobs' && find '$BROOT/tt/jobs' -type f -mtime +14 -delete
export KIBANA_SRC='$SRC' TT_HOME='$BROOT/tt' NODE_DIRS=\"$BROOT/node \$(ls -d $BROOT/kbsrc/node-* 2>/dev/null | tr '\n' ' ')\"
nohup setsid bash -c '\"\$@\"; echo \$? > \"\$0.tmp\"; mv \"\$0.tmp\" \"\$0.rc\"' '$JOB' '$DEST/tools/tests/matrix.sh' '$VER'$ARGS > '$JOB.log' 2>&1 < /dev/null &"
set +e
RC="" LOST=0
while [ -z "$RC" ]; do
  # answers when the check ends, or after a minute
  if RC=$(remote "for i in \$(seq 12); do [ -f '$JOB.rc' ] && break; sleep 5; done; cat '$JOB.rc' 2>/dev/null || true"); then
    LOST=0
  else
    RC="" LOST=$((LOST + 1))
    [ $LOST -lt 60 ] || { echo "the build server does not answer; the check may still be running there ($JOB.log)"; exit 255; }
    sleep 30
  fi
done
remote "cat '$JOB.log'"
set -e
# wrong arguments or set-up, another run going, or ssh failed: there is no new run to fetch
case $RC in 2|75|255) exit $RC ;; esac
RUN=$(remote "readlink -f '$BROOT/tt/$VER/runs/latest'")
mkdir -p "$ROOT/tools/tests/runs/$VER"
copy "$HOST:$RUN" "$ROOT/tools/tests/runs/$VER/"
echo "run fetched: tools/tests/runs/$VER/$(basename "$RUN")/report.md"
exit $RC
