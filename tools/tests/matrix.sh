#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The release check of one Kibana version, on the build server, in one command:
#   1 unit    tsc (plugin files) + jest, in that version's Kibana source tree
#   build     the plugin zip for that version
#   stack     a temporary Elasticsearch + Kibana + mock model (stack/stack.sh), seeded (seed/)
#   2 api     api_test.py against the stack (deterministic, mock model)
#   3 ui      ui/ui_test.py in a headless browser, with screenshots
#   log       the stack's Kibana log must hold no plugin error
#   report    <run dir>/report.md (report.py), then the stack is removed
#
# usage: tools/tests/matrix.sh <kibana version> [--keep] [--stage build|stack] [--only unit|api|ui]
#                              [--zip <plugin zip>]
#   --stage build  only type check, unit tests and build (no Docker)
#   --stage stack  only the stack, API and browser checks, with --zip (no Kibana source)
#   --only         one layer, while working on it (api and ui need --zip or an earlier build)
#   KIBANA_SRC  the Kibana source tree this plugin folder is in (default: two levels up)
#   NODE_DIR, NODE_DIRS  where to look for the Node in that tree's .nvmrc (see env.sh)
#   TT_HOME     state and runs (default: see env.sh); a run's files: $TT_HOME/<version>/runs/<time>
# Exit status 0 only when every layer of that kind of run passed (the rules are in verdict.py).
# Only a run without --stage and --only is a full release check.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PLUGIN_DIR=$(cd "$HERE/../.." && pwd)
VER=${1:?kibana version, e.g. 8.17.3}
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a Kibana version: $VER"; exit 2; }
. "$HERE/env.sh"
# one run at a time per machine: runs share ports and need most of the memory (exit status 75 = busy)
if [ "${TT_LOCKED:-}" != 1 ]; then
  mkdir -p "$TT_HOME"
  TT_LOCKED=1 flock -n -o -E 75 "$TT_HOME/.lock" "$0" "$@"; RC=$?
  [ $RC -ne 75 ] || echo "another release check is running on this machine"
  exit $RC
fi
shift
KEEP=0; MODE=all; ZIP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1 ;;
    --stage|--only)
      case "$1 ${2:-}" in
        "--stage build"|"--stage stack"|"--only unit"|"--only api"|"--only ui") ;;
        *) echo "unknown: $1 ${2:-}"; exit 2 ;;
      esac
      [ "$MODE" = all ] || { echo "use one of --stage and --only, once"; exit 2; }
      MODE=$2; shift ;;
    --zip) ZIP=${2:?--zip needs a file}; shift ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac
  shift
done
case "$MODE" in all|build|unit) [ -z "$ZIP" ] || { echo "--zip is for --stage stack and --only api|ui"; exit 2; } ;; esac
KIBANA_SRC=${KIBANA_SRC:-$(cd "$PLUGIN_DIR/../.." && pwd)}
export BROWSERSLIST_IGNORE_OLD_DATA=1
STACK="$TT_HOME/$VER"
RUN="$STACK/runs/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$RUN"
ln -sfn "$RUN" "$STACK/runs/latest"
PLUGIN_VER=$(python3 -c "import json;print(json.load(open('$PLUGIN_DIR/kibana.json'))['version'])")
BUILT_ZIP="$PLUGIN_DIR/build/tocharianAi-$VER.zip"
ZIP=${ZIP:-$BUILT_ZIP}
declare -A RESULT
log() { echo "[$(date -u +%H:%M:%S)] $*" | tee -a "$RUN/matrix.log"; }
# Kibana's build can report success for a zip without the browser code (see quiet_build.cjs)
has_browser_code() {
  python3 -c 'import sys,zipfile; sys.exit(0 if any(n.endswith("/target/public/tocharianAi.plugin.js") for n in zipfile.ZipFile(sys.argv[1]).namelist()) else 1)' "$1" ||
    { echo "ERROR the zip has no browser code (target/public/tocharianAi.plugin.js)" >> "$RUN/build.log"; return 1; }
}
# the layers of this run
want() {
  case "$MODE:$1" in
    all:*|build:unit|build:build|unit:unit|stack:stack|stack:api|stack:ui|api:stack|api:api|ui:stack|ui:ui) return 0 ;;
    *) return 1 ;;
  esac
}
# writes the report and exits with the run's verdict (report.py: 0 only when every expected layer passed)
finish() {
  for k in "${!RESULT[@]}"; do echo "$k=${RESULT[$k]}"; done > "$RUN/results.env"
  python3 "$HERE/report.py" "$RUN"; RC=$?
  if want stack && [ $KEEP -eq 0 ]; then "$HERE/stack/stack.sh" down "$VER" >> "$RUN/stack.log" 2>&1; fi
  if [ $RC -eq 0 ]; then log "$VER ($MODE): PASS ($RUN/report.md)"; else log "$VER ($MODE): FAILED ($RUN/report.md)"; fi
  exit $RC
}

if want unit; then
  "$PLUGIN_DIR/tools/apply_line.py" "$VER" "$PLUGIN_DIR" || exit 2
  SRC_VER=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$KIBANA_SRC/package.json") || exit 2
  [ "$SRC_VER" = "$VER" ] || { log "Kibana source at $KIBANA_SRC is $SRC_VER, not $VER"; exit 2; }
  NODE_BIN=$(find_node "$KIBANA_SRC") || exit 2
  export PATH=$NODE_BIN:$PATH
  owner_prefix "$KIBANA_SRC" || exit 2
  "${AS_OWNER[@]}" test -w "$PLUGIN_DIR" || { log "$PLUGIN_DIR is not writable for the owner of $KIBANA_SRC"; exit 2; }
fi
cat > "$RUN/meta.env" <<EOF
KIBANA_VERSION=$VER
PLUGIN_VERSION=$PLUGIN_VER
GIT_COMMIT=$(cat "$PLUGIN_DIR/.commit" 2>/dev/null || echo unknown)
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
MODE=$MODE
NODE_VERSION=$(want unit && node -v || echo "not used")
EOF
log "release check ($MODE): plugin $PLUGIN_VER on Kibana $VER (run $RUN)"

# ---------------------------------------------------------------- 1 unit
if want unit; then
  log "1 unit: tsc"
  # no incremental cache: a release check must not depend on an earlier run's result
  (cd "$KIBANA_SRC" && "${AS_OWNER[@]}" node --max-old-space-size="${TSC_HEAP_MB:-6144}" node_modules/.bin/tsc -p "$PLUGIN_DIR/tsconfig.json" --noEmit --skipLibCheck --incremental false --composite false --pretty false --listFiles) > "$RUN/tsc-full.log" 2>&1
  TSC_RC=$?
  if WHY=$(python3 "$HERE/verdict.py" tsc "$RUN/tsc-full.log" "$TSC_RC" "$PLUGIN_DIR" "$RUN/tsc.log"); then RESULT[tsc]=PASS; else RESULT[tsc]=FAIL; fi
  echo "${WHY:-verdict.py failed}" > "$RUN/tsc-verdict.txt"
  log "1 unit: tsc ${RESULT[tsc]} (${WHY:-verdict.py failed})"
  log "1 unit: jest"
  (cd "$KIBANA_SRC" && "${AS_OWNER[@]}" node scripts/jest --config "$PLUGIN_DIR/jest.config.js" > "$RUN/jest.log" 2>&1)
  if [ $? -eq 0 ] && grep -q "^Tests:" "$RUN/jest.log"; then RESULT[jest]=PASS; else RESULT[jest]=FAIL; fi
  log "1 unit: jest ${RESULT[jest]} ($(grep '^Tests:' "$RUN/jest.log" | head -1))"
fi
[ "$MODE" = unit ] && finish

# ---------------------------------------------------------------- build + stack
if want build; then
  log "build: plugin zip"
  rm -f "$BUILT_ZIP"
  if (cd "$PLUGIN_DIR" && "${AS_OWNER[@]}" env NODE_OPTIONS="${NODE_OPTIONS:-} --require $HERE/quiet_build.cjs" node ../../scripts/plugin_helpers build --kibana-version "$VER" > "$RUN/build.log" 2>&1) && ! grep -q "ERROR" "$RUN/build.log" && [ -s "$BUILT_ZIP" ] && has_browser_code "$BUILT_ZIP"; then RESULT[build]=PASS; else RESULT[build]=FAIL; fi
  log "build: ${RESULT[build]}"
  [ "${RESULT[build]}" = PASS ] || finish
fi
[ "$MODE" = build ] && finish
log "stack: start (clean)"
"$HERE/stack/stack.sh" down "$VER" > "$RUN/stack.log" 2>&1
if ! "$HERE/stack/stack.sh" up "$VER" "$ZIP" >> "$RUN/stack.log" 2>&1; then
  RESULT[stack]=FAIL; log "stack: did not start (see stack.log)"; finish
fi
export STACK_ENV="$STACK/stack.env"
if python3 "$HERE/seed/seed.py" > "$RUN/seed.log" 2>&1 && python3 "$HERE/seed/configure.py" >> "$RUN/seed.log" 2>&1; then RESULT[stack]=PASS; else RESULT[stack]=FAIL; fi
cp "$STACK/seed.json" "$RUN/" 2>/dev/null; cp "$STACK/out/seed-objects.ndjson" "$RUN/" 2>/dev/null
: > "$STACK/mock/requests.jsonl"
log "stack: ${RESULT[stack]} ($(tail -1 "$RUN/seed.log"))"

# ---------------------------------------------------------------- 2 api
if [ "${RESULT[stack]}" = PASS ] && want api; then
  log "2 api"
  EXPECT_VERSION=$PLUGIN_VER python3 "$HERE/api_test.py" > "$RUN/api.log" 2>&1 && RESULT[api]=PASS || RESULT[api]=FAIL
  log "2 api: ${RESULT[api]} ($(tail -2 "$RUN/api.log" | head -1))"
fi

# ---------------------------------------------------------------- 3 ui
if [ "${RESULT[stack]}" = PASS ] && want ui; then
  log "3 ui"
  docker image inspect tt-playwright:1.49.1 >/dev/null 2>&1 || docker build -q -t tt-playwright:1.49.1 "$HERE/ui" >/dev/null
  # fresh "live" data: the dashboards' default window must hold data again
  if ! python3 "$HERE/seed/seed.py" >> "$RUN/seed.log" 2>&1; then RESULT[stack]=FAIL; log "3 ui: seeding again failed (see seed.log)"; fi
  mkdir -p "$RUN/screenshots"
  docker run --rm --network host -v "$HERE:/t:ro" -v "$STACK:$STACK" -v "$RUN:$RUN" -e STACK_ENV="$STACK_ENV" -e OUT_DIR="$RUN/screenshots" \
    tt-playwright:1.49.1 python3 /t/ui/ui_test.py > "$RUN/ui.log" 2>&1 && RESULT[ui]=PASS || RESULT[ui]=FAIL
  log "3 ui: ${RESULT[ui]} ($(tail -2 "$RUN/ui.log" | head -1))"
fi

# ---------------------------------------------------------------- Kibana log
if [ "${RESULT[stack]}" = PASS ]; then
  LINES=100000 "$HERE/stack/stack.sh" logs "$VER" kibana > "$RUN/kibana.log" 2>&1
  if WHY=$(python3 "$HERE/verdict.py" log "$RUN/kibana.log" "$RUN/kibana-plugin-errors.log"); then RESULT[kibanalog]=PASS; else RESULT[kibanalog]=FAIL; fi
  log "log: ${RESULT[kibanalog]} (${WHY:-verdict.py failed})"
fi

# ---------------------------------------------------------------- report, cleanup
finish
