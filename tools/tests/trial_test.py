#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# License and 30-day trial. Removes the installed license and reinstalls it at the end, so it
# needs the license file: LICENSE_FILE=<path>.
# On a cluster that never had a trial this STARTS the one trial of that cluster.
# usage: trial_test.py 954   (or KB_URL/ES_URL/KB_PASS + LICENSE_FILE)
import json, os, sys, time
from lib import Checks, target

T = target(sys.argv)
check = Checks()
L = f'/internal/{T.api}/license'
v = sys.argv[1] if len(sys.argv) > 1 else ''
path = os.environ.get('LICENSE_FILE') or sys.exit('set LICENSE_FILE')
if not os.path.exists(path):
    sys.exit(f'license file {path} not found (set LICENSE_FILE)')
lic = json.load(open(path))

st, s0 = T.call('GET', L)
print('before:', s0.get('status'), s0.get('type'), 'trialAvailable', s0.get('trialAvailable'), 'trialUsed', s0.get('trialUsed'))
try:
    check('licensed: trial not offered', s0.get('trialAvailable') is False)
    st, r = T.call('POST', L + '/trial')
    check('trial refused while licensed', st == 400, r)
    st, s1 = T.call('DELETE', L)
    if not s1.get('trialUsed'):
        check('no license: trial offered', s1.get('status') == 'none' and s1.get('trialAvailable') is True, s1)
        st, s2 = T.call('POST', L + '/trial')
        check('trial starts', st == 200 and s2.get('trial') and s2.get('status') == 'active' and s2.get('daysLeft') == 30 and set(s2.get('features', [])) == {'masking', 'rw', 'dashboards'}, s2)
        st, r = T.call('POST', L + '/trial')
        check('second trial refused', st == 400, r)
    else:
        check('trial already used: state comes from the trial', s1.get('trial') is True, s1)
    st, cfg = T.call('GET', f'/internal/{T.api}/config')
    idx = cfg['status']['profileIndex']
    st, d = T.es_call('GET', f'/{idx}/_doc/__license_trial__')
    check('trial copy in profile index', st == 200 and d['_source']['trial']['mac'], idx)
    if st == 200 and not idx.startswith('.'):
        t = d['_source']['trial']
        T.es_call('PUT', f'/{idx}/_doc/__license_trial__?refresh=true', {'kind': 'license_trial', 'trial': dict(t, startedAt='2030-01-01T00:00:00.000Z')})
        time.sleep(31)
        st, s3 = T.call('GET', L)
        check('edited copy ignored', s3.get('trial') and s3.get('daysLeft', 0) <= 30, s3)
        st, d2 = T.es_call('GET', f'/{idx}/_doc/__license_trial__')
        check('edited copy repaired', d2['_source']['trial'] == t)
        T.es_call('DELETE', f'/{idx}/_doc/__license_trial__?refresh=true')
        time.sleep(31)
        st, s4 = T.call('GET', L)
        st, _ = T.es_call('GET', f'/{idx}/_doc/__license_trial__')
        check('deleted copy: trial kept and rewritten', s4.get('trial') and s4.get('trialAvailable') is False and st == 200, s4)
finally:
    st, s5 = T.call('PUT', L, {'license': lic})
    check('license reinstalled over the trial', st == 200 and s5.get('licenseId') == lic['licenseId'] and not s5.get('trial') and s5.get('trialUsed') is True, s5)
check.done()
