#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Prepares a temporary stack for the documentation's screenshots: Kibana's sample data (web logs,
# flights, e-commerce), the built-in trial, a real model (MODEL_URL, MODEL, MODEL_KEY; the key is
# never printed), the built-in dashboards, and profiles of the sample datasets.
# usage: STACK_ENV=<stack.env> MODEL_URL=… MODEL=… MODEL_KEY=… setup.py
import os, sys, time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tests'))
from lib import target  # noqa: E402

T = target(sys.argv)
A = T.api


def must(what, res, ok=(200,)):
    st, r = res
    if st not in ok:
        sys.exit(f'setup: {what} failed: {st} {str(r)[:300]}')
    return r


for s in ('logs', 'flights', 'ecommerce'):
    for attempt in range(3):
        st, r = T.call('POST', f'/api/sample_data/{s}')
        if st == 200:
            break
        time.sleep(10)
    else:
        sys.exit(f'setup: sample data {s} failed: {st} {str(r)[:300]}')

lic = must('read settings', T.call('GET', f'/internal/{A}/config')).get('license') or {}
for attempt in range(4):
    if lic.get('status') == 'active':
        break
    st, r = T.call('POST', f'/internal/{A}/license/trial')
    lic = r if st == 200 else lic
    if lic.get('status') != 'active':
        time.sleep(15)
if lic.get('status') != 'active':
    sys.exit(f'setup: trial not active: {lic}')

model = {'id': 'default', 'name': os.environ['MODEL'], 'provider': os.environ.get('MODEL_PROVIDER', 'openai'), 'baseUrl': os.environ['MODEL_URL'].rstrip('/'),
         'model': os.environ['MODEL'], 'proxyUrl': '', 'tlsVerify': True, 'extraHeaders': '', 'priceInputPerM': 0, 'priceOutputPerM': 0, 'shared': True}
must('save model', T.call('PUT', f'/internal/{A}/config', {'models': [model], 'defaultModelId': 'default', 'fallbackModelId': '', 'allowReadWrite': True}))
must('save key', T.call('PUT', f'/internal/{A}/secret', {'apiKey': os.environ['MODEL_KEY'], 'modelId': 'default'}))
t = must('test connection', T.call('POST', f'/internal/{A}/test_connection?modelId=default'))
if not t.get('ok'):
    sys.exit(f'setup: model not reachable: {str(t)[:300]}')
st, r = T.call('POST', f'/internal/{A}/dashboards/install', {})
print(f'dashboards: {st}')
st, r = T.call('POST', f'/internal/{A}/catalog/scan_all', {}, timeout=900)
print(f'scan: {st} {str(r)[:200]}')
# what an administrator would teach it about the sample web logs
LOGS = 'kibana_sample_data_logs'
for field, meaning in [('response', 'HTTP status code returned to the client'), ('clientip', 'IP address of the visitor'),
                       ('geo.src', 'Country the request came from (ISO code)'), ('geo.dest', 'Country of the requested server (ISO code)'),
                       ('bytes', 'Size of the response in bytes'), ('url', 'Full URL that was requested'), ('host', 'Web server that answered')]:
    T.call('PUT', f'/internal/{A}/catalog/field', {'dataset': LOGS, 'field': field, 'meaning': meaning, 'confirm': True})
st, r = T.call('GET', f'/internal/{A}/notes')
if not any('maintenance' in (n.get('text') or '') for n in (r.get('notes') or [])):
    for text, dataset in [('Responses 503 are expected during the nightly maintenance window, 02:00-03:00 UTC.', LOGS),
                          ('Error rate means responses 4xx and 5xx divided by all requests.', None)]:
        T.call('POST', f'/internal/{A}/notes', {'text': text, 'scope': 'global', **({'dataset': dataset} if dataset else {})})
print('setup done')
