#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The Elastic Workflows step on a temporary stack (Kibana 9.5 and later), on the build server:
# starts the stack with the plugin zip (e.g. of an earlier release check), turns on Elasticsearch's trial
# license (that cluster lives for this test only), adds the web logs sample data, and runs
# workflow_test.py --alert with the mock model. Removes the stack at the end. Not part of the
# release check. Waits while a release check is running.
#
# usage: tools/tests/workflow_stack.sh <kibana version> <plugin zip>
#   TT_HOME  as for matrix.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
VER=${1:?kibana version, e.g. 9.6.0}
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a Kibana version: $VER"; exit 2; }
ZIP=${2:?plugin zip}
. "$HERE/env.sh"
if [ "${TT_LOCKED:-}" != 1 ]; then
  mkdir -p "$TT_HOME"
  exec env TT_LOCKED=1 flock -o "$TT_HOME/.lock" "$0" "$@"
fi
# only now: a release check that held the lock may just have rebuilt it
[ -s "$ZIP" ] || { echo "no zip: $ZIP"; exit 2; }
echo "zip: $(sha256sum < "$ZIP" | cut -c1-12), plugin $(python3 -c 'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.loads(z.read("kibana/tocharianAi/kibana.json"))["version"])' "$ZIP")"
trap '"$HERE/stack/stack.sh" down "$VER"' EXIT
trap 'exit 143' TERM INT HUP
# stack + seeding + model configuration, and the API checks, which must pass first
"$HERE/matrix.sh" "$VER" --only api --keep --zip "$ZIP" || exit 1
export STACK_ENV="$TT_HOME/$VER/stack.env"
python3 - "$HERE" <<'PY' || exit 1
import json, sys
sys.path.insert(0, sys.argv[1])
from lib import target, wait
T = target(['workflow_stack'])
st, r = T.es_call('POST', '/_license/start_trial?acknowledge=true')
print('trial license:', st, r)
# the API checks before (document level security) may have started it already
if not (st == 200 and r.get('trial_was_started')) and 'already activated' not in json.dumps(r):
    sys.exit(1)
def trial():
    st, r = T.call('GET', '/api/licensing/info')
    # wait() goes on while this is None
    return True if st == 200 and r.get('license', {}).get('type') == 'trial' else None
if not wait(trial, timeout=180, every=5):
    sys.exit('Kibana does not see the trial license')
st, r = T.call('POST', '/api/sample_data/logs')
print('web logs sample data:', st)
sys.exit(0 if st == 200 else f'sample data: {r}')
PY
python3 "$HERE/workflow_test.py" --alert
RC=$?
LINES=20000 "$HERE/stack/stack.sh" logs "$VER" kibana 2>/dev/null | grep -iE "tocharian" | grep -E "ERROR|FATAL" | head -20
exit $RC
