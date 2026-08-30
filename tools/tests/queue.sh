#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The release checks of many Kibana versions, run on the build server itself: nothing on the
# developer machine has to stay connected. Every version tests the same commit. A failed version
# does not stop the others, and a version whose source tree is still being prepared
# (prepare.sh) is tried later.
#
# usage, on the server, as root, detached:
#   nohup setsid <queue dir>/src/tools/tests/queue.sh <queue dir> <kibana version>... &
#   <queue dir>/src     a copy of one commit, with its id in src/.commit
#   <queue dir>/stop    create this file to end the queue after the version being tested
#   BUILD_ROOT          has kbsrc/<version> (or kibana), node and kbsrc/node-*; runs go to tt/
# Writes <queue dir>/events.log, one line per event:
#   START <version> | PASS <version> <run> | FAILED <version> exit=<n> <run> | WAITING <versions>
#   the last line is always "DONE ..."
# Exit status 0 only when every version passed.
set -uo pipefail
Q=${1:?queue dir}; shift
[ $# -gt 0 ] || { echo "which Kibana versions?"; exit 2; }
BUILD_ROOT=${BUILD_ROOT:?BUILD_ROOT is not set}
LIMIT=${LIMIT:-10800}  # seconds one version may take
SRC="$Q/src"
[ -f "$SRC/.commit" ] || { echo "no $SRC/.commit"; exit 2; }
export TT_HOME="$BUILD_ROOT/tt"
NODE_DIRS="$BUILD_ROOT/node $(echo "$BUILD_ROOT"/kbsrc/node-*)"
export NODE_DIRS
event() { echo "$(date -u +%H:%M:%S) $*" >> "$Q/events.log"; }

tree_of() { # <version>: prints its source tree when that is ready
  local tree="$BUILD_ROOT/kbsrc/$1" found
  if [ -d "$tree" ]; then
    [ -f "$tree/.tt-bootstrapped" ] || return 1
  else
    tree="$BUILD_ROOT/kibana"
  fi
  found=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$tree/package.json" 2>/dev/null)
  [ "$found" = "$1" ] && echo "$tree"
}

run_one() { # <version> <tree>: runs the release check, sets RC and RUN
  local ver=$1 tree=$2 dest="$2/plugins/tocharian_ai" before
  RUN=none
  before=$(readlink -f "$TT_HOME/$ver/runs/latest" 2>/dev/null)
  while :; do
    # another check may be using this very tree: copy only while the lock is free
    mkdir -p "$TT_HOME" "$dest"
    if flock -n -E 75 "$TT_HOME/.lock" rsync -a --delete --exclude node_modules --exclude target --exclude build "$SRC/" "$dest/"; then
      chown -R --reference="$tree" "$dest"
      NODE_DIRS="$BUILD_ROOT/node $(echo "$BUILD_ROOT"/kbsrc/node-*)" KIBANA_SRC="$tree" \
        timeout -k 60 "$LIMIT" "$dest/tools/tests/matrix.sh" "$ver" >> "$Q/$ver.log" 2>&1 < /dev/null
      RC=$?
    else
      RC=$?
      [ $RC -eq 75 ] || return
    fi
    [ $RC -eq 75 ] || break
    sleep 30
  done
  # a check that was cut off leaves its containers behind
  case $RC in 124|137) "$SRC/tools/tests/stack/stack.sh" down "$ver" >> "$Q/$ver.log" 2>&1 ;; esac
  RUN=$(readlink -f "$TT_HOME/$ver/runs/latest" 2>/dev/null)
  [ -n "$RUN" ] && [ "$RUN" != "$before" ] || RUN=none
}

PENDING=("$@"); FAILED=(); PASSED=(); LAST_WAIT=""
event "QUEUE $(cat "$SRC/.commit"): ${PENDING[*]}"
while [ ${#PENDING[@]} -gt 0 ]; do
  if [ -e "$Q/stop" ]; then event "DONE stopped; passed: ${PASSED[*]:-none}; failed: ${FAILED[*]:-none}; not run: ${PENDING[*]}"; exit 1; fi
  ver=""; rest=()
  for v in "${PENDING[@]}"; do
    if [ -z "$ver" ] && tree=$(tree_of "$v"); then ver=$v; found=$tree; else rest+=("$v"); fi
  done
  if [ -z "$ver" ]; then
    if ! pgrep -f '(^|/)prepare\.sh ' > /dev/null; then
      event "DONE no source tree and prepare.sh is not running; passed: ${PASSED[*]:-none}; failed: ${FAILED[*]:-none}; not run: ${PENDING[*]}"
      exit 1
    fi
    [ "$LAST_WAIT" = "${PENDING[*]}" ] || event "WAITING ${PENDING[*]}"
    LAST_WAIT="${PENDING[*]}"
    sleep 60
    continue
  fi
  PENDING=(${rest[@]+"${rest[@]}"})
  event "START $ver"
  run_one "$ver" "$found"
  if [ $RC -eq 0 ]; then
    PASSED+=("$ver"); event "PASS $ver $RUN"
  else
    FAILED+=("$ver"); event "FAILED $ver exit=$RC $RUN"
  fi
done
event "DONE passed: ${PASSED[*]:-none}; failed: ${FAILED[*]:-none}"
[ ${#FAILED[@]} -eq 0 ]
