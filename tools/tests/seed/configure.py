#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Sets the plugin up on a temporary test stack: makes the scripted mock model the default.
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
mock = {'id': 'mock', 'name': 'Mock model', 'provider': 'openai', 'baseUrl': os.environ['MOCK_URL'], 'model': 'tt-mock', 'proxyUrl': '', 'tlsVerify': True,
        'extraHeaders': '', 'priceInputPerM': 0, 'priceOutputPerM': 0, 'shared': True}
body = {'models': [mock], 'defaultModelId': 'mock', 'fallbackModelId': ''}
for attempt in range(4):  # the first write on a new cluster can time out on a busy server
    st, r = T.call('PUT', f'/internal/{A}/config', body)
    if st == 200 or attempt == 3:
        break
    time.sleep(15)
r = must('save model', (st, r))
if r['settings']['defaultModelId'] != 'mock':
    sys.exit(f'configure: default model not saved: {r["settings"].get("defaultModelId")}')
t = must('test connection', T.call('POST', f'/internal/{A}/test_connection?modelId=mock'))
if not t.get('ok'):
    sys.exit(f'configure: mock model not reachable from Kibana: {t}')
print(f'configured: model mock at {mock["baseUrl"]}, plugin {cfg["status"].get("pluginVersion")}')
