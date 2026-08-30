#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Follow-up questions in one investigation (public API): every turn answers, keeps the
# context (later turns may cite earlier evidence) and never repeats the internal evidence
# record. usage: echo_test.py 954 [modelId]   (or KB_URL/ES_URL/KB_PASS)
import re, sys
from lib import Checks, target

T = target(sys.argv)
check = Checks()
MODEL = next((a for a in sys.argv[2:] if not a.startswith('-')), None) if len(sys.argv) > 2 else None
QS = [
    'Which hosts or sources send the most data, and when was each last seen?',
    'For those, which ones have no security (endpoint) data?',
    'Summarise the gaps you found in three bullets.',
    'Which data source has the most documents in the last 7 days?',
]
cid = None
for i, q in enumerate(QS, 1):
    body = {'question': q, 'wait': 300, 'deep': False, **({'id': cid} if cid else {}), **({'model': MODEL} if MODEL else {})}
    st, r = T.call('POST', f'/api/{T.api}/investigations', body)
    if not check(f'turn {i}: answered', st == 200 and isinstance(r, dict) and r.get('status') == 'done', (st, r if not isinstance(r, dict) else r.get('status'))):
        break
    cid = r.get('id') or cid
    ans = r.get('answer') or ''
    check(f'turn {i}: no echoed evidence record', not re.search(r'Evidence from this turn|System record for the next turns', ans, re.I), ans[-300:])
    print(f"   {len(r.get('evidence') or [])} queries, {len(ans)} chars, model {(r.get('meta') or {}).get('model')}")
if cid:
    T.call('DELETE', f'/internal/{T.api}/conversations/{cid}')
check.done()
