#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Saved models: several models, shared/admin-only choices, keys per model, test connection,
# fallback, a read-only user, legacy save; restores the model settings at the end.
# usage: models_test.py 954   (or KB_URL/ES_URL/KB_PASS)
# A second real model is used when EXTRA_MODEL_URL, EXTRA_MODEL and MODEL_KEY are set
# (OpenAI format); otherwise the checks that need it are skipped.
import json, os, sys
from lib import Checks, random_password, target

T = target(sys.argv)
check = Checks()
A = T.api
EXTRA = all(os.environ.get(k) for k in ('EXTRA_MODEL_URL', 'EXTRA_MODEL', 'MODEL_KEY'))
Q = 'How many documents are in the index kibana_sample_data_logs? Answer with the number.'


def ask(q, model=None, user=None):
    st, t = T.call('POST', f'/internal/{A}/chat', {'message': q, 'mode': 'ro', **({'modelId': model} if model else {})}, user=user, raw=True)
    if st != 200:
        return st, None, None
    msg = conv = None
    for line in t.splitlines():
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get('type') == 'message':
            msg = e['message']
        if e.get('type') == 'conversation':
            conv = e['id']
    return st, msg, conv


convs = []
st, cfg = T.call('GET', f'/internal/{A}/config')
s = cfg['settings']
orig = {k: s[k] for k in ('models', 'defaultModelId', 'fallbackModelId')}
base = [m for m in s['models'] if m['id'] == s['defaultModelId']][0]
second = ({'id': 'second', 'name': 'Second model', 'provider': 'openai', 'baseUrl': os.environ['EXTRA_MODEL_URL'].rstrip('/') + '/', 'model': os.environ['EXTRA_MODEL'], 'shared': True}
          if EXTRA else {**{k: v for k, v in base.items() if k != 'id'}, 'id': 'second', 'name': 'Second model', 'shared': True})
models = s['models'] + [second, {'id': 'broken', 'name': 'Broken', 'provider': 'openai', 'baseUrl': 'https://127.0.0.1:9/v1', 'model': 'nope', 'shared': False}]
try:
    st, r = T.call('PUT', f'/internal/{A}/config', {'models': models, 'fallbackModelId': base['id']})
    check('save three models', st == 200 and len(r['settings']['models']) == len(orig['models']) + 2, st)
    if EXTRA:
        check('base URL trimmed', [m for m in r['settings']['models'] if m['id'] == 'second'][0]['baseUrl'] == os.environ['EXTRA_MODEL_URL'].rstrip('/'))
    check('choices hide admin-only model', 'broken' not in [c['id'] for c in r['choices']] and 'second' in [c['id'] for c in r['choices']], r['choices'])
    st, r = T.call('PUT', f'/internal/{A}/secret', {'apiKey': 'x', 'modelId': 'nosuch'})
    check('key for unknown model refused', st == 400, st)
    if EXTRA:
        st, r = T.call('PUT', f'/internal/{A}/secret', {'apiKey': os.environ['MODEL_KEY'], 'modelId': 'second'})
        check('save second model key', st == 200 and r['secrets']['second']['isSet'] and r['secrets']['second']['boundToCurrentUrl'], r.get('secrets'))
        check('default key untouched', r['secrets'][base['id']]['isSet'])
    for mid, want in ((base['id'], True), ('broken', False)) + ((('second', True),) if EXTRA else ()):
        st, r = T.call('POST', f'/internal/{A}/test_connection?modelId={mid}')
        check(f'test connection {mid} ok={want}', r.get('ok') == want, r.get('message', r.get('ms')))
    st, msg, conv = ask(Q)
    convs.append((None, conv))
    check('chat with default model', msg and msg['meta'].get('model') == base['model'] and not msg['meta'].get('error'), msg and (msg['meta'].get('model'), msg['meta'].get('error')))
    if EXTRA:
        st, msg, conv = ask(Q, 'second')
        convs.append((None, conv))
        check('chat with second model', msg and msg['meta'].get('model') == os.environ['EXTRA_MODEL'] and not msg['meta'].get('error'), msg and (msg['meta'].get('model'), msg['meta'].get('error')))
    st, msg, conv = ask(Q, 'broken')
    convs.append((None, conv))
    check('broken model falls back', msg and msg['meta'].get('fallback') and msg['meta'].get('model') == base['model'] and not msg['meta'].get('error'), msg and (msg['meta'].get('model'), msg['meta'].get('fallback'), msg['meta'].get('error')))
    check('fallback step shown', msg and any('fallback' in (x.get('detail') or '') for x in msg.get('steps', [])))
    # a user with only the read feature privilege
    role = {'elasticsearch': {'indices': [{'names': ['kibana_sample_data_*'], 'privileges': ['read', 'view_index_metadata']}]}, 'kibana': [{'base': [], 'feature': {T.feature: ['read'], 'discover': ['read']}, 'spaces': ['*']}]}
    T.call('PUT', '/api/security/role/models_test_role', role)
    LU = ('models_test_user', random_password())
    T.es_call('PUT', '/_security/user/models_test_user', {'password': LU[1], 'roles': ['models_test_role']})
    st, r = T.call('GET', f'/internal/{A}/config', user=LU)
    check('user sees shared choices only', st == 200 and 'broken' not in [c['id'] for c in r['choices']] and r['secrets'] == {}, (st, r.get('choices') if isinstance(r, dict) else r))
    st, msg, conv = ask(Q, 'broken', user=LU)
    check('user cannot pick admin-only model', st != 200 or msg is None or msg['meta'].get('error'), st)
    if EXTRA:
        st, msg, conv = ask(Q, 'second', user=LU)
        convs.append((LU, conv))
        check('user can pick shared model', msg and msg['meta'].get('model') == os.environ['EXTRA_MODEL'], msg and (msg['meta'].get('model'), msg['meta'].get('error')))
    st, r = T.call('PUT', f'/internal/{A}/secret', {'apiKey': 'x', 'modelId': 'second'}, user=LU)
    check('user cannot set keys', st in (401, 403), st)
    # legacy flat save (pre-1.5.0 clients) updates the default model
    st, r = T.call('PUT', f'/internal/{A}/config', {'timeoutSec': s['timeoutSec'], 'extraHeaders': 'X-Test: 1'})
    d = [m for m in r['settings']['models'] if m['id'] == base['id']][0]
    check('flat save edits default model', d['extraHeaders'] == 'X-Test: 1' and r['settings']['extraHeaders'] == 'X-Test: 1')
finally:
    st, r = T.call('PUT', f'/internal/{A}/config', {**orig, 'models': [dict(m, extraHeaders=base.get('extraHeaders', '')) if m['id'] == base['id'] else m for m in orig['models']]})
    check('restore models', st == 200 and [m['id'] for m in r['settings']['models']] == [m['id'] for m in orig['models']])
    check('removed model key deleted', 'second' not in r.get('secrets', {}))
    for u, cid in convs:
        if cid:
            T.call('DELETE', f'/internal/{A}/conversations/{cid}', user=u)
    T.es_call('DELETE', '/_security/user/models_test_user')
    T.call('DELETE', '/api/security/role/models_test_role')
check.done()
