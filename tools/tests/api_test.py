#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# API checks on a temporary test stack with the scripted mock model (seed/seed.py and
# seed/configure.py first). Deterministic: every check has one right answer.
#   - chat turns, evidence and its time field, charts of evidence
#   - dashboard panels: every panel type, the data-aware window (live, stopped, historical data),
#     explicit windows, unknown panels
#   - chart selections reach the model; masking keeps e-mail addresses from the model
#   - a read-only user; the seeded dashboards are unchanged afterwards
#   - owners: conversations are their owner's; a request with an API key belongs to the key's creator
#   - sample values of a dataset under document level security (turns on the stack's ES trial)
# usage: STACK_ENV=<stack.env> api_test.py   (EXPECT_VERSION=<plugin version> to check the build)
import datetime as dt, json, os, sys, time, urllib.error, urllib.request
from lib import Checks, load_env, random_password, target, wait

T = target(sys.argv)
check = Checks()
A = T.api
DIR = os.environ['STACK_DIR']
SEED = json.load(open(os.path.join(DIR, 'seed.json')))
load_env(os.path.join(DIR, 'seed.env'))
ANALYST = (os.environ['ANALYST_USER'], os.environ['ANALYST_PASS'])
MOCK_LOG = os.environ['MOCK_LOG']
convs = []


def ts(s):
    return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def ask(q, **kw):
    st, msg, conv, events = T.chat(q, **kw)
    if conv:
        convs.append((conv, kw.get('user')))
    return st, msg or {}, conv, events


def mock_requests(scenario):
    out = []
    if os.path.exists(MOCK_LOG):
        for line in open(MOCK_LOG):
            r = json.loads(line)
            if r.get('scenario') == scenario:
                out.append(r)
    return out


def tool_results(scenario):
    """contents of the tool messages the model received in the last run of a scenario"""
    reqs = mock_requests(scenario)
    return [m.get('content') or '' for m in (reqs[-1]['messages'] if reqs else []) if m.get('role') == 'tool']


def dash_state(id_):
    st, d = T.call('GET', f'/api/saved_objects/dashboard/{id_}')
    return (d.get('version'), d.get('updated_at'), d.get('attributes', {}).get('panelsJSON')) if st == 200 else None


before = {k: dash_state(v) for k, v in SEED['dashboards'].items()}
check('seeded dashboards exist', all(before.values()), before)

# ------------------------------------------------------------------ setup
st, cfg = T.call('GET', f'/internal/{A}/config')
check('config readable', st == 200, st)
if os.environ.get('EXPECT_VERSION'):
    check('plugin version is the build under test', cfg['status']['pluginVersion'] == os.environ['EXPECT_VERSION'], cfg['status'].get('pluginVersion'))
# every feature is free: no license state, no license routes
check('no license in the settings', 'license' not in cfg, sorted(cfg))
st, _ = T.call('GET', f'/internal/{T.api}/license')
check('no license route', st == 404, st)
check('mock model is the default', cfg['settings'].get('defaultModelId') == 'mock', cfg['settings'].get('defaultModelId'))

# ------------------------------------------------------------------ plain turn
st, msg, conv, events = ask('[tt:plain] hello')
check('plain: answered', st == 200 and 'TT-OK plain' in (msg.get('text') or ''), (st, msg.get('text'), [e.get('type') for e in events][-3:]))
check('plain: run ended with done', any(e.get('type') == 'done' for e in events))
st, c = T.call('GET', f'/internal/{A}/conversations/{conv}') if conv else (0, {})
check('plain: conversation stored (question + answer)', st == 200 and len(c.get('messages', [])) == 2, (st, len(c.get('messages', []))))

# ------------------------------------------------------------------ evidence + chart of the evidence
st, msg, conv, _ = ask('[tt:evidence_chart] requests per host as a chart')
vis = (msg.get('visuals') or [None])[0] or {}
check('evidence chart: answer cites E1', 'E1' in (msg.get('evidenceIds') or []) and '[E1]' in (msg.get('text') or ''), (msg.get('evidenceIds'), msg.get('text')))
check('evidence chart: one temporary chart of E1', vis.get('source') == 'chart' and vis.get('evidenceId') == 'E1' and vis.get('chart') == 'bar', {k: vis.get(k) for k in ('source', 'evidenceId', 'chart')})
st, c = T.call('GET', f'/internal/{A}/conversations/{conv}') if conv else (0, {})
ev = next((e for e in c.get('evidence', []) if e.get('id') == 'E1'), {})
esql = (((vis.get('attributes') or {}).get('state') or {}).get('query') or {}).get('esql', '')
check('evidence chart: chart runs the query the evidence ran', esql and esql == ev.get('query'), (esql, ev.get('query')))
check('evidence chart: same time window as the evidence, on @timestamp',
      ev.get('timeRange') and vis.get('timeRange') == {'from': ev['timeRange']['from'], 'to': ev['timeRange']['to']} and vis.get('timeField') == '@timestamp' == ev['timeRange'].get('field'),
      (vis.get('timeRange'), vis.get('timeField'), ev.get('timeRange')))
check('evidence chart: the model is told it charts E1', any('of evidence E1' in t for t in tool_results('evidence_chart')), tool_results('evidence_chart')[-1:])

# ------------------------------------------------------------------ time field of the data view
st, msg, conv, _ = ask('[tt:timefield] how many orders')
st, c = T.call('GET', f'/internal/{A}/conversations/{conv}') if conv else (0, {})
ev = next((e for e in c.get('evidence', []) if e.get('id') == 'E1'), {})
check('time field: evidence filters on the data view time field event.created', (ev.get('timeFilter') or '').startswith('event.created') and (ev.get('timeRange') or {}).get('field') == 'event.created',
      (ev.get('timeFilter'), ev.get('timeRange')))


# ------------------------------------------------------------------ dashboard panels
def show(dashboard, panel_title, extra='', **kw):
    st, msg, conv, _ = ask(f'[tt:panel dashboard={dashboard} panel="{panel_title}"{extra}] show it', **kw)
    return st, msg, (msg.get('visuals') or [None])[0] or {}


t0 = time.time()
st, msg, v = show('tt-dash-web', 'Requests over time')
check('panel lens: shown through the dashboard', v.get('source') == 'dashboard' and v.get('panelId') == 'p-web-time' and v.get('panelType') == 'lens' and (v.get('dashboard') or {}).get('id') == 'tt-dash-web',
      {k: v.get(k) for k in ('source', 'panelId', 'panelType', 'dashboard')})
check('panel lens: live data keeps the default window (not fitted)', not v.get('fittedToData'), v.get('timeRange'))
check('panel lens: window is absolute', v.get('timeRange') and v['timeRange']['from'].endswith('Z') and v['timeRange']['to'].endswith('Z'), v.get('timeRange'))
check('panel lens: no Lens attributes copied (rendered by the dashboard)', not v.get('attributes') and not v.get('savedObjectId'))

st, msg, v = show('tt-dash-web', 'Requests per host (ES|QL)')
check('panel ES|QL lens: shown', v.get('panelId') == 'p-web-esql' and not v.get('fittedToData'), {k: v.get(k) for k in ('panelId', 'fittedToData', 'timeRange')})

st, msg, v = show('tt-dash-web', 'Top paths (classic)')
check('panel classic visualization: shown, data in window', v.get('panelId') == 'p-web-paths' and v.get('panelType') == 'visualization' and not v.get('fittedToData'),
      {k: v.get(k) for k in ('panelId', 'panelType', 'fittedToData')})

st, msg, v = show('tt-dash-web', 'Notes')
check('panel markdown: shown', v.get('panelId') == 'p-web-notes' and not v.get('fittedToData'), {k: v.get(k) for k in ('panelId', 'fittedToData')})

orders_min, orders_max = map(ts, SEED['extents']['tt-orders-stopped'])
st, msg, v = show('tt-dash-web', 'Orders per day')
tr = v.get('timeRange') or {}
ok = bool(tr) and v.get('fittedToData') is True
check('panel stopped data (lens by reference, event.created): window moved to the data', ok, (v.get('fittedToData'), tr))
if ok:
    check('panel stopped data: shows the last 7 days of data and the empty part up to now',
          abs(ts(tr['from']) - (orders_max - 7 * 86400)) < 60 and abs(ts(tr['to']) - time.time()) < 600, (tr, SEED['extents']['tt-orders-stopped']))
check('panel stopped data: the model is told the window moved', any('no data in the default window' in t and 'event.created' in t for t in tool_results('panel')), tool_results('panel')[-1:])

shapes_min, shapes_max = map(ts, SEED['extents']['tt-shapes-history'])
st, msg, v = show('tt-dash-shapes', 'Average size by shape')
tr = v.get('timeRange') or {}
ok = bool(tr) and v.get('fittedToData') is True
check('panel historical data (observed_at): window moved to the data', ok, (v.get('fittedToData'), tr))
if ok:
    check('panel historical data: covers the whole week, at most ~7 days + margins',
          ts(tr['from']) <= shapes_min and ts(tr['to']) >= shapes_max and ts(tr['to']) - ts(tr['from']) < 8 * 86400, (tr, SEED['extents']['tt-shapes-history']))

st, msg, v = show('tt-dash-shapes', 'Average size by shape', ' timeFrom=2025-12-01T00:00:00Z timeTo=2025-12-02T00:00:00Z')
check('panel explicit window: used as given, never moved', v.get('timeRange') == {'from': '2025-12-01T00:00:00.000Z', 'to': '2025-12-02T00:00:00.000Z'} and not v.get('fittedToData'), (v.get('timeRange'), v.get('fittedToData')))

st, msg, v = show('tt-dash-web', 'Latency by region')
check('panel unknown: no chart, the model gets the panel list', not msg.get('visuals') and any('Panels: 1.' in t and 'Requests over time' in t for t in tool_results('panel')), (msg.get('visuals'), tool_results('panel')[-1:]))

# ------------------------------------------------------------------ chart selections in the context
sel = [
    {'id': 'v1:range', 'kind': 'range', 'chart': 'Requests over time', 'dashboard': 'TT Web traffic', 'field': '@timestamp', 'from': SEED['spike']['from'], 'to': SEED['spike']['to']},
    {'id': 'v2:status', 'kind': 'value', 'chart': 'Responses by status', 'dashboard': 'TT Web traffic', 'values': [{'field': 'http.response.status_code', 'value': 503}]},
]
st, msg, conv, _ = ask('[tt:selections] why is the selected part different?', context={'chartSelections': sel})
text = msg.get('text') or ''
check('selections: the model sees the brushed range', 'TT-SEEN' in text and f'the user selected @timestamp {SEED["spike"]["from"]}' in text, text[:400])
check('selections: the model sees the clicked value', 'http.response.status_code = 503' in text, text[:400])
st, msg, conv, _ = ask('[tt:selections] anything selected?')
check('selections: none sent, none seen', (msg.get('text') or '').startswith('TT-NONE'), msg.get('text'))

# ------------------------------------------------------------------ masking
st, msg, conv, _ = ask('[tt:masking] which e-mail addresses?')
seen = json.dumps(mock_requests('masking'))
check('masking: the query ran', 'TT-TOOL' in (msg.get('text') or ''), msg.get('text'))
check('masking: no e-mail address reached the model', '@example.test' not in seen, seen[seen.find('@example.test') - 80: seen.find('@example.test') + 20] if '@example.test' in seen else '')

# ------------------------------------------------------------------ working modes
def mode(q, **kw):
    st, msg, conv, _ = ask(q, **kw)
    return (msg.get('text') or ''), ((msg.get('meta') or {}).get('skills'))


t, sk = mode('[tt:mode] which method?')
check('mode: no page, data analysis by default', t == 'TT-MODE: Data analysis' and sk == ['analysis'], (t, sk))
t, sk = mode('[tt:mode] which method?', context={'app': 'security', 'route': '/app/security/alerts'})
check('mode: security page, security investigation', t == 'TT-MODE: Security investigation' and sk == ['security'], (t, sk))
t, sk = mode('[tt:mode] which method?', context={'app': 'apm', 'route': '/app/apm/services'})
check('mode: APM page, observability', t == 'TT-MODE: Observability' and sk == ['observability'], (t, sk))
t, sk = mode('[tt:mode] which method?', context={'app': 'management', 'route': '/app/management/data/index_management/indices'})
check('mode: index management, platform operations', t == 'TT-MODE: Platform operations' and sk == ['platform'], (t, sk))
st, _ = T.call('POST', f'/internal/{A}/chat', {'message': '[tt:plain] x', 'skill': 'nonsense'}, raw=True)
check('mode: an unknown mode is refused', st == 400, st)
# the user's pick wins over the page
st, t_ = T.call('POST', f'/internal/{A}/chat', {'message': '[tt:mode] which method?', 'skill': 'platform', 'context': {'app': 'security', 'route': '/app/security/alerts'}}, raw=True)
picked = [json.loads(l) for l in (t_ or '').splitlines() if l.startswith('{')] if st == 200 else []
pm = next((e['message'] for e in picked if e.get('type') == 'message'), {})
cid = next((e['id'] for e in picked if e.get('type') == 'conversation'), None)
if cid:
    convs.append((cid, None))
check('mode: the user\'s pick wins over the page', pm.get('text') == 'TT-MODE: Platform operations' and (pm.get('meta') or {}).get('skills') == ['platform'], (st, pm.get('text'), (pm.get('meta') or {}).get('skills')))
t, sk = mode('[tt:mode_load name=observability] why is the CPU of web-1 high?', context={'app': 'security', 'route': '/app/security/alerts'})
check('mode: a metrics question on a security page loads observability too', t == 'TT-MODE: Security investigation, Observability' and sk == ['security', 'observability'], (t, sk))

# ------------------------------------------------------------------ read-write mode
CFG = f'/internal/{A}/config'


def rw_settings(**kw):
    st, r = T.call('PUT', CFG, kw)
    return st == 200


def pending(msg):
    return [w for w in (msg.get('pendingWrites') or []) if w.get('status') == 'pending']


def confirm(conv, w, decision='confirm', user=None):
    st, r = T.call('POST', f'/internal/{A}/confirm_write', {'conversationId': conv, 'writeId': w['id'], 'decision': decision}, user=user)
    return st, (r.get('write') or {}) if isinstance(r, dict) else {}


def rw_docs():
    T.es_call('POST', '/tt-rw-test/_refresh')
    st, r = T.es_call('GET', '/tt-rw-test/_count')
    return r.get('count', 0) if st == 200 else 0


T.es_call('DELETE', '/tt-rw-test?ignore_unavailable=true')
try:
    # off: the switch is off by default, the mode falls back to read-only
    rw_settings(allowReadWrite=False, readWriteRoles=[], readWriteChanges=['documents', 'dashboards', 'cases', 'alerts', 'rules'])
    st, cfg = T.call('GET', CFG)
    check('rw off: read-write closed', (cfg.get('readWrite') or {}).get('reason') == 'disabled', cfg.get('readWrite'))
    st, msg, conv, _ = ask('[tt:write_doc]', mode='rw')
    check('rw off: a write is refused as read-only', 'read-only' in (msg.get('text') or '') and not pending(msg), msg.get('text'))

    # on, for everyone, every change
    rw_settings(allowReadWrite=True)
    st, cfg = T.call('GET', CFG)
    check('rw on: open to the user, every change', cfg.get('readWrite') == {'allowed': True, 'changes': ['documents', 'dashboards', 'cases', 'alerts', 'rules']}, cfg.get('readWrite'))
    st, msg, conv, _ = ask('[tt:write_scope]', mode='rw')
    check('rw on: the model is told every kind of change', all(x in (msg.get('text') or '') for x in ('documents', 'dashboards', 'cases', 'alerts', 'rules')), msg.get('text'))
    tools = (mock_requests('write_scope')[-1:] or [{}])[0].get('tools') or []
    check('rw on: write tools offered', {'index_documents', 'create_case', 'create_dashboard', 'update_alerts', 'manage_rule'} <= set(tools), tools)
    st, msg, conv, _ = ask('[tt:write_doc]', mode='rw')
    w = pending(msg)
    check('rw on: a document write waits for confirmation', len(w) == 1 and w[0].get('kind') == 'index' and rw_docs() == 0, (msg.get('pendingWrites'), msg.get('text')))
    if w:
        st, r = confirm(conv, w[0])
        check('rw on: confirmed write is written', st == 200 and r.get('status') == 'done' and rw_docs() == 1, (st, r))

    # only some changes
    check('rw changes: saved, unknown kinds dropped', rw_settings(readWriteChanges=['cases', 'nonsense']) and T.call('GET', CFG)[1]['settings'].get('readWriteChanges') == ['cases'])
    st, msg, conv, _ = ask('[tt:write_scope]', mode='rw')
    tools = (mock_requests('write_scope')[-1:] or [{}])[0].get('tools') or []
    check('rw changes: only case tools offered', 'create_case' in tools and not ({'index_documents', 'create_dashboard', 'update_alerts', 'manage_rule'} & set(tools)), tools)
    check('rw changes: the model is told cases only', 'cases' in (msg.get('text') or '') and 'documents (write' not in (msg.get('text') or ''), msg.get('text'))
    st, msg, conv, _ = ask('[tt:write_doc]', mode='rw')
    check('rw changes: a document write is refused', 'does not allow writing documents' in (msg.get('text') or '') and not pending(msg), msg.get('text'))
    st, msg, conv, _ = ask('[tt:write_case]', mode='rw')
    w = pending(msg)
    check('rw changes: a case waits for confirmation', len(w) == 1 and w[0].get('kind') == 'case', (msg.get('pendingWrites'), msg.get('text')))
    if w:
        st, r = confirm(conv, w[0], 'cancel')
        check('rw changes: a cancelled case is not created', st == 200 and r.get('status') == 'cancelled', (st, r))

    # confirming checks again: a change proposed before the settings changed is refused
    rw_settings(readWriteChanges=['documents'])
    st, msg, conv, _ = ask('[tt:write_doc]', mode='rw')
    w = pending(msg)
    rw_settings(readWriteChanges=['cases'])
    if w:
        st, r = confirm(conv, w[0])
        check('rw changes: confirming checks the settings again', r.get('status') == 'error' and 'read-write settings' in (r.get('result') or '') and rw_docs() == 1, (st, r))
    else:
        check('rw changes: document write proposed for the re-check', False, msg.get('text'))

    # only some roles: the analyst's role, not the administrator's (superuser)
    rw_settings(readWriteChanges=['documents'], readWriteRoles=['tt_analyst'])
    st, cfg = T.call('GET', CFG)
    check('rw roles: closed to a user without the role', cfg.get('readWrite') == {'allowed': False, 'reason': 'role', 'changes': []}, cfg.get('readWrite'))
    st, msg, conv, _ = ask('[tt:write_doc]', mode='rw')
    check('rw roles: their write is refused as read-only', 'read-only' in (msg.get('text') or '') and not pending(msg), msg.get('text'))
    st, cfg = T.call('GET', CFG, user=ANALYST)
    check('rw roles: open to a user with the role', (cfg.get('readWrite') or {}).get('allowed') is True, cfg.get('readWrite'))
    st, msg, conv, _ = ask('[tt:write_doc]', mode='rw', user=ANALYST)
    w = pending(msg)
    check('rw roles: their write waits for confirmation', len(w) == 1, (msg.get('pendingWrites'), msg.get('text')))
    if w:
        st, r = confirm(conv, w[0], user=ANALYST)
        check('rw roles: Elasticsearch privileges still apply (analyst cannot write tt-rw-test)', r.get('status') == 'error' and rw_docs() == 1, (st, r))
    st, r = T.call('PUT', CFG, {'readWriteRoles': []}, user=ANALYST)
    check('rw roles: only administrators change them', st == 403, st)
finally:
    rw_settings(allowReadWrite=False, readWriteRoles=[], readWriteChanges=['documents', 'dashboards', 'cases', 'alerts', 'rules'])
    T.es_call('DELETE', '/tt-rw-test?ignore_unavailable=true')

# ------------------------------------------------------------------ read-only user
st, msg, conv, _ = ask('[tt:evidence_chart] requests per host', user=ANALYST)
check('analyst: can ask and chart (read on tt-*)', st == 200 and (msg.get('visuals') or [{}])[0].get('evidenceId') == 'E1', (st, msg.get('text')))
st, msg, conv, _ = ask('[tt:panel dashboard=tt-dash-shapes panel="Average size by shape"] show', user=ANALYST)
check('analyst: dashboard panel with the data-aware window', ((msg.get('visuals') or [{}])[0]).get('fittedToData') is True, msg.get('visuals'))
st, r = T.call('PUT', f'/internal/{A}/config', {'maxRows': 1}, user=ANALYST)
check('analyst: cannot change settings', st == 403, st)

# ------------------------------------------------------------------ owners
admin_conv = next((c for c, u in convs if u is None), None)
st, _ = T.call('GET', f'/internal/{A}/conversations/{admin_conv}', user=ANALYST)
check('owner: another user cannot open a conversation', st == 404, st)
st, key = T.es_call('POST', '/_security/api_key', {'name': 'tt-owner', 'expiration': '1h'})
check('owner: API key created', st == 200, st)
inv = {}
if st == 200:
    req = urllib.request.Request(f'{T.kb}/api/{A}/investigations', data=json.dumps({'question': '[tt:plain] with an API key', 'deep': False, 'wait': 60}).encode(), method='POST',
                                 headers={'content-type': 'application/json', 'kbn-xsrf': 't', 'elastic-api-version': '2023-10-31', 'authorization': 'ApiKey ' + key['encoded']})
    try:
        with urllib.request.urlopen(req, context=T.ctx, timeout=120) as res:
            inv = json.loads(res.read().decode())
    except urllib.error.HTTPError as e:
        inv = {'error': e.code, 'body': e.read().decode()[:300]}
    if inv.get('id'):
        convs.append((inv['id'], None))

    def listed():
        st, r = T.call('GET', f'/internal/{A}/conversations')
        return True if st == 200 and inv.get('id') in [c['id'] for c in r.get('conversations', [])] else None

    check('owner: an investigation started with an API key is in its creator\'s chat', bool(inv.get('id')) and wait(listed, timeout=30, every=2), inv)
    st, _ = T.call('GET', f'/internal/{A}/conversations/{inv.get("id")}')
    check('owner: the creator opens it', st == 200, st)
    T.es_call('DELETE', '/_security/api_key', {'ids': [key['id']]})

# ------------------------------------------------------------------ sample values under document level security
st, r = T.es_call('POST', '/_license/start_trial?acknowledge=true')
check('dls: Elasticsearch trial started (document level security)', st == 200 and (r.get('trial_was_started') or 'already' in json.dumps(r)), (st, r))
st, cat = T.call('GET', f'/internal/{A}/catalog')
pick = None
for d in [x for x in cat.get('datasets', []) if x['id'].startswith('tt-')]:
    st, p = T.call('GET', f'/internal/{A}/catalog/dataset?id={d["id"]}')
    f = next((f for f in ((p or {}).get('profile') or {}).get('fields', []) if f.get('type') == 'keyword' and len(f.get('topValues') or []) >= 2), None)
    if f:
        pick = (d, f)
        break
check('dls: a dataset with sample values', pick is not None, [x['id'] for x in cat.get('datasets', [])])
if pick:
    d, f = pick
    keep = f['topValues'][0]
    pw = random_password()
    rs = [
        T.es_call('PUT', '/_security/role/tt_dls', {'indices': [{'names': [d['pattern']], 'privileges': ['read', 'view_index_metadata'], 'query': json.dumps({'term': {f['field']: keep}})}]}),
        T.call('PUT', '/api/security/role/tt_dls_kibana', {'elasticsearch': {}, 'kibana': [{'base': [], 'feature': {T.feature: ['read']}, 'spaces': ['*']}]}),
        T.es_call('PUT', '/_security/user/tt_dls', {'password': pw, 'roles': ['tt_dls', 'tt_dls_kibana']}),
    ]
    check('dls: role and user created', all(x[0] in (200, 204) for x in rs), [x[0] for x in rs])
    st, p = T.call('GET', f'/internal/{A}/catalog/dataset?id={d["id"]}', user=('tt_dls', pw))
    vals = next((x.get('topValues') for x in ((p or {}).get('profile') or {}).get('fields', []) if x['field'] == f['field']), None)
    check(f'dls: the user sees only the sample values their documents have ({f["field"]})', st == 200 and vals == [keep], (st, vals, f['topValues']))
    T.es_call('DELETE', '/_security/user/tt_dls')
    T.es_call('DELETE', '/_security/role/tt_dls')
    T.call('DELETE', '/api/security/role/tt_dls_kibana')

# ------------------------------------------------------------------ nothing changed, cleanup
after = {k: dash_state(v) for k, v in SEED['dashboards'].items()}
check('seeded dashboards unchanged (version, panels)', after == before, {k: (before[k][:2] if before[k] else None, after[k][:2] if after[k] else None) for k in before})
bad = []
for cid, user in convs:
    st, _ = T.call('DELETE', f'/internal/{A}/conversations/{cid}', user=user)
    if st != 200:
        bad.append((cid, st))
check('test conversations deleted', not bad, bad)
check.done()
