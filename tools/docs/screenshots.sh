#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The documentation's screenshots, taken on a temporary Elasticsearch + Kibana with Kibana's sample
# data and a real model (rules: docs/development/documentation-style.md). Runs where the release
# check runs (Docker; see tools/tests/README.md). Never point it at a production or customer system.
#
#   MODEL_URL=… MODEL=… MODEL_KEY=… tools/docs/screenshots.sh <plugin zip> [out dir] [--keep] [--reuse] [--only name,name]
#   --keep   leave the stack running afterwards; --reuse   take the pictures on the stack a --keep run left
#
# The model settings may also come from a file: MODEL_ENV=<file with MODEL_URL, MODEL, MODEL_KEY>.
# Pictures: <out dir>/<name>.light.png and <name>.dark.png (default out dir: docs/images).
# Kibana: 9.5.2 (DOCS_KIBANA overrides). State: $TT_HOME/docs-<version> (separate from release checks).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
TESTS="$ROOT/tools/tests"
ZIP=${1:?plugin zip built for the docs Kibana version}; shift
OUT="$ROOT/docs/images"
if [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; then OUT=$1; shift; fi
KEEP=0; REUSE=0; ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1 ;;
    --reuse) REUSE=1; KEEP=1 ;;
    --only) ONLY=${2:?names}; shift ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac
  shift
done
VER=${DOCS_KIBANA:-9.5.2}
# shellcheck source=/dev/null  # a file outside the repository, chosen at run time
if [ -n "${MODEL_ENV:-}" ]; then set -a; . "$MODEL_ENV"; set +a; fi
for k in MODEL_URL MODEL MODEL_KEY; do [ -n "${!k:-}" ] || { echo "set $k (or MODEL_ENV)"; exit 2; }; done
. "$TESTS/env.sh"
export TT_HOME="$TT_HOME/docs" TT_PROJECT=ttdocs
mkdir -p "$TT_HOME" "$OUT"
STACK="$TT_HOME/$VER"
stack() { "$TESTS/stack/stack.sh" "$@"; }
cleanup() { [ $KEEP -eq 1 ] || stack down "$VER" >/dev/null 2>&1 || true; }
trap cleanup EXIT

export STACK_ENV="$STACK/stack.env"
if [ $REUSE -eq 0 ] || [ ! -f "$STACK_ENV" ]; then
  echo "[docs] stack: Kibana $VER"
  stack down "$VER" >/dev/null 2>&1 || true
  stack up "$VER" "$ZIP" "${DOCS_PORT_BASE:-29000}"
  echo "[docs] sample data, trial, model"
  python3 "$HERE/setup.py"
fi
docker image inspect tt-playwright:1.49.1 >/dev/null 2>&1 || docker build -q -t tt-playwright:1.49.1 "$TESTS/ui" >/dev/null
SHOTS=$(mktemp -d); chmod 777 "$SHOTS"
echo "[docs] screenshots"
docker run --rm --network host -v "$ROOT/tools:/tools:ro" -v "$STACK:$STACK" -v "$SHOTS:/out" \
  -e STACK_ENV="$STACK_ENV" -e OUT_DIR=/out -e ONLY="$ONLY" tt-playwright:1.49.1 python3 /tools/docs/shots.py || RC=$?
cp "$SHOTS"/*.png "$OUT"/ 2>/dev/null || true
rm -rf "$SHOTS"
echo "[docs] pictures in $OUT"
exit "${RC:-0}"
