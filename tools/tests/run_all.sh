#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Release check: unit tests in the Kibana source tree, then the integration tests against a
# test cluster. usage: tools/tests/run_all.sh <kibana source dir> 954 [--trial] [--alert]
#   (for another cluster pass "env" instead of 954 and set KB_URL, ES_URL, KB_PASS)
# --trial also runs trial_test.py (removes and reinstalls the license; may start the cluster's trial)
# --alert also runs the alert → workflow → case test (creates a rule and a case)
# Run it as the user that builds the plugin, with that Kibana's Node on the PATH.
# Integration tests talk to a real model: a pass means this run went right, not that the model
# always behaves. Run them more than once before trusting a fix for something intermittent.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); PLUGIN_DIR=$(cd "$HERE/../.." && pwd)
KIBANA=${1:?kibana source dir}; T=${2:?954 or env}; shift 2
[ "$T" = env ] && T=""
FAILED=()
step() { echo; echo "=== $1"; }

step "unit tests (jest)"
OUT=$(cd "$KIBANA" && node scripts/jest --config "$PLUGIN_DIR/jest.config.js" 2>&1); RC=$?
echo "$OUT" | grep -E "^(PASS|FAIL)|●|^Tests:"
[ $RC -eq 0 ] && echo "$OUT" | grep -q "^Tests:" || FAILED+=(jest)

for t in echo_test models_test workflow_test; do
  [ -f "$HERE/$t.py" ] || continue
  step "$t"
  args=(); [ -z "$T" ] || args=("$T"); [ "$t" = workflow_test ] && [[ " $* " == *" --alert "* ]] && args+=(--alert)
  python3 "$HERE/$t.py" "${args[@]}" || FAILED+=("$t")
done
if [[ " $* " == *" --trial "* ]]; then
  step trial_test
  python3 "$HERE/trial_test.py" $T || FAILED+=(trial_test)
fi

echo
if [ ${#FAILED[@]} -eq 0 ]; then echo "RELEASE CHECK: ALL PASS"; else echo "RELEASE CHECK FAILED: ${FAILED[*]}"; exit 1; fi
