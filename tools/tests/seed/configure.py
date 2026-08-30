#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Sets the plugin up on a temporary test stack: starts the built-in 30-day trial (a new stack is a
# new cluster, so the trial is always available) and makes the scripted mock model the default.
# usage: STACK_ENV=<stack.env> configure.py
import os, sys, time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from lib import target  # noqa: E402

T = target(sys.argv)
A = T.api


def must(what, res, ok=(200,)):
    st, r = res
    if st not in ok:
        sys.exit(f'configure: {what} failed: {st} {str(r)[:400]}')
    return r


cfg = must('read settings', T.call('GET', f'/internal/{A}/config'))
lic = cfg.get('license') or {}
for attempt in range(4):  # the first write on a new cluster can time out on a busy server
    if lic.get('status') == 'active':
        break
    st, r = T.call('POST', f'/internal/{A}/license/trial')
    if st == 200:
        lic = r
    elif attempt == 3:
        sys.exit(f'configure: start trial failed: {st} {str(r)[:400]}')
    else:
        time.sleep(15)
        lic = must('read license', T.call('GET', f'/internal/{A}/license'))
if lic.get('status') != 'active':
    sys.exit(f'configure: license not active: {lic}')
mock = {'id': 'mock', 'name': 'Mock model', 'provider': 'openai', 'baseUrl': os.environ['MOCK_URL'], 'model': 'tt-mock', 'proxyUrl': '', 'tlsVerify': True,
        'extraHeaders': '', 'priceInputPerM': 0, 'priceOutputPerM': 0, 'shared': True}
r = must('save model', T.call('PUT', f'/internal/{A}/config', {'models': [mock], 'defaultModelId': 'mock', 'fallbackModelId': ''}))
if r['settings']['defaultModelId'] != 'mock':
    sys.exit(f'configure: default model not saved: {r["settings"].get("defaultModelId")}')
t = must('test connection', T.call('POST', f'/internal/{A}/test_connection?modelId=mock'))
if not t.get('ok'):
    sys.exit(f'configure: mock model not reachable from Kibana: {t}')
print(f'configured: license {lic.get("type")} {lic.get("status")} (features {",".join(lic.get("features", []))}), model mock at {mock["baseUrl"]}, plugin {cfg["status"].get("pluginVersion")}')
