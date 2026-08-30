#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Elastic Workflows step (Kibana 9.5 and later, needs an enterprise or trial license and the web logs
# sample data). usage: workflow_test.py 954|951 [--alert]   (or KB_URL/ES_URL/KB_PASS/PLUGIN)
#
#   time      time_range fixed to absolute UTC times; every query limited to it; the answer's
#             number matches Elasticsearch for exactly that window; report shows the window
#   badtime   an invalid time_range fails the step with a clear message
#   followup  a second step continues the first investigation
#   badmodel  an unknown model fails the step with a clear message
#   noprivs   a user with Workflows but without the plugin privilege is refused
#   space     a user's workflow in another space: investigation owned by that user, in that space
#   alert     (--alert) alerting rule → workflow → investigation → case
# The [tt:…] markers pick the mock model's script (workflow_stack.sh); a real model ignores them.
import datetime, json, re, sys, time, urllib.parse
from lib import Checks, random_password, target, wait

T = target(sys.argv)
check = Checks()
ALERT = '--alert' in sys.argv
SPACE = 'wf-test-space'
PREFIX = 'ai-wf-test-'
created = {'workflows': [], 'users': [], 'roles': [], 'cases': []}


def sp(space):
    return f'/s/{space}' if space and space != 'default' else ''


def workflow(key, steps, space='default', trigger='manual'):
    wid = PREFIX + key
    yaml = f"""version: '1'
name: '{T.name} test - {key}'
enabled: true
tags: [ai-test]
triggers:
  - type: {trigger}
steps:
{steps}"""
    st, _ = T.call('DELETE', f'{sp(space)}/api/workflows/workflow/{wid}?force=true')
    if st == 404 and T.call('GET', '/api/workflows?size=1')[0] == 404:
        print(f'SKIP: Kibana {".".join(map(str, T.version))} has no Workflows API')
        sys.exit(0)
    for _ in range(6):  # a just-deleted id can still be taken for a moment (409)
        st, w = T.call('POST', f'{sp(space)}/api/workflows/workflow', {'yaml': yaml, 'id': wid})
        if st != 409:
            break
        time.sleep(5)
    created['workflows'].append((space, wid))
    if st == 403 and 'licen' in json.dumps(w).lower():
        print(f'SKIP: Workflows is not available with this Elastic license ({json.dumps(w)[:200]})')
        sys.exit(0)
    if not check(f'{key}: workflow saved and valid', st == 200 and w.get('valid') is not False, (st, w)):
        return None
    return wid


def run(wid, space='default', user=None):
    """Runs a workflow and returns (execution, {stepId: step execution with output/error})."""
    st, r = T.call('POST', f'{sp(space)}/api/workflows/workflow/{wid}/run', {'inputs': {}}, user=user)
    if st != 200:
        return {'status': f'run HTTP {st}', 'error': r}, {}
    return follow(r['workflowExecutionId'], space, user)


def follow(ex, space='default', user=None):
    def done():
        st, e = T.call('GET', f'{sp(space)}/api/workflows/executions/{ex}', user=user)
        return e if st == 200 and e.get('status') not in ('pending', 'running', 'waiting', 'waiting_for_input', 'delayed') else None
    e = wait(done, timeout=960, every=5) or {'status': 'timeout'}
    steps = {}
    for s in e.get('stepExecutions', []):
        # the step detail can lag or fail for a moment; ask again until a finished step has its output or error
        def detail():
            st, d = T.call('GET', f"{sp(space)}/api/workflows/executions/{ex}/step/{s.get('id')}", user=user)
            ok = st == 200 and isinstance(d, dict)
            return d if ok and (d.get('output') or d.get('error') or s.get('status') not in ('completed', 'failed')) else None
        d = wait(detail, timeout=60, every=3) or {}
        steps[s.get('stepId')] = {**s, **d}
    return e, steps


def err_text(e, steps, step='investigate'):
    return json.dumps((steps.get(step) or {}).get('error') or e.get('error') or '')


def iso(s):
    return datetime.datetime.fromisoformat(s.replace('Z', '+00:00'))


def investigate_step(name, **w):
    lines = [f'  - name: {name}', f'    type: {T.step}', '    with:']
    for k, v in w.items():
        lines.append(f'      {k}: {v}')
    return '\n'.join(lines)


# ---------------------------------------------------------------- time
wid = workflow('time', investigate_step(
    'investigate',
    question="'[tt:logs kind=errors] How many requests in the web logs (kibana_sample_data_logs) had response code 503? Answer with the exact number. Use one ES|QL query on response.keyword.'",
    time_range="{ from: 'now-24h', to: 'now' }",
    deep='false'))
if wid:
    t_start = datetime.datetime.now(datetime.timezone.utc)
    e, steps = run(wid)
    out = (steps.get('investigate') or {}).get('output') or {}
    check('time: step completed', e.get('status') == 'completed', (e.get('status'), err_text(e, steps)))
    tr = out.get('time_range') or {}
    ok = bool(tr.get('from') and tr.get('to'))
    check('time: time_range returned as absolute times', ok and tr['from'].endswith('Z') and tr['to'].endswith('Z'), tr)
    if ok:
        span = (iso(tr['to']) - iso(tr['from'])).total_seconds()
        check('time: window is 24h', abs(span - 86400) < 2, span)
        check('time: window ends when the step started', abs((iso(tr['to']) - t_start).total_seconds()) < 120, (tr['to'], t_start.isoformat()))
        evs = out.get('evidence') or []
        check('time: has evidence', len(evs) > 0, out)
        want = f"@timestamp: {tr['from']} → {tr['to']}"
        bad = [x for x in evs if x.get('time_filter') != want and not re.search(r'where[^|]*@timestamp', x.get('query', ''), re.I)]
        check('time: every query limited to exactly that window', not bad, bad)
        check('time: report shows the window', f"**Time range** {tr['from']} → {tr['to']} (UTC)" in (out.get('report') or ''), out.get('report', '')[-600:])
        st, c = T.es_call('POST', '/kibana_sample_data_logs/_count', {'query': {'bool': {'filter': [
            {'term': {'response.keyword': '503'}}, {'range': {'@timestamp': {'gte': tr['from'], 'lte': tr['to']}}}]}}})
        n = c.get('count') if st == 200 else None
        nums = [int(x.replace(',', '')) for x in re.findall(r'\d[\d,]*', out.get('answer') or '')]
        check('time: answer has the exact Elasticsearch count for the window', n is not None and n in nums, (n, (out.get('answer') or '')[:400]))

# ---------------------------------------------------------------- badtime
wid = workflow('badtime', investigate_step('investigate', question="'q'", time_range="{ from: 'last week', to: 'now' }"))
if wid:
    e, steps = run(wid)
    check('badtime: step failed', e.get('status') == 'failed', e.get('status'))
    check('badtime: clear message', 'not a valid time' in err_text(e, steps), err_text(e, steps))

# ---------------------------------------------------------------- followup
wid = workflow('followup', '\n'.join([
    investigate_step('investigate', question="'[tt:logs kind=codes] Which response codes appear in kibana_sample_data_logs? One ES|QL query.'", time_range="{ from: 'now-7d', to: 'now' }", deep='false'),
    investigate_step('followup', question="'[tt:logs kind=codes] Which of these codes is the rarest?'", investigation_id="'{{ steps.investigate.output.id }}'", deep='false'),
]))
if wid:
    e, steps = run(wid)
    a, b = (steps.get('investigate') or {}).get('output') or {}, (steps.get('followup') or {}).get('output') or {}
    check('followup: both steps completed', e.get('status') == 'completed', (e.get('status'), err_text(e, steps, 'followup')))
    check('followup: same investigation', a.get('id') and a.get('id') == b.get('id'), (a.get('id'), b.get('id')))
    check('followup: answer present', len(b.get('answer') or '') > 0, b)

# ---------------------------------------------------------------- badmodel
wid = workflow('badmodel', investigate_step('investigate', question="'q'", model="'no-such-model'"))
if wid:
    e, steps = run(wid)
    check('badmodel: step failed', e.get('status') == 'failed', e.get('status'))
    check('badmodel: clear message', 'not available' in err_text(e, steps), err_text(e, steps))

# ---------------------------------------------------------------- users for noprivs / space
pw = random_password()
st, _ = T.call('POST', '/api/spaces/space', {'id': SPACE, 'name': 'Workflow test', 'disabledFeatures': []})
check('setup: space', st in (200, 409), st)
indices = [{'names': ['kibana_sample_data_*'], 'privileges': ['read', 'view_index_metadata']}]
for role, feats in (('ai_wf_test_noprivs', {'workflowsManagement': ['all']}), ('ai_wf_test_user', {'workflowsManagement': ['all'], T.feature: ['all']})):
    st, r = T.call('PUT', f'/api/security/role/{role}', {'elasticsearch': {'cluster': [], 'indices': indices}, 'kibana': [{'base': [], 'feature': feats, 'spaces': ['*']}]})
    created['roles'].append(role)
    check(f'setup: role {role}', st in (200, 204), r)
for user, role in (('ai_wf_test_noprivs', 'ai_wf_test_noprivs'), ('ai_wf_test_user', 'ai_wf_test_user')):
    st, r = T.es_call('PUT', f'/_security/user/{user}', {'password': pw, 'roles': [role]})
    created['users'].append(user)
    check(f'setup: user {user}', st == 200, r)

time.sleep(20)  # a new space sets up its saved objects; give a busy cluster a moment

# ---------------------------------------------------------------- noprivs
wid = workflow('noprivs', investigate_step('investigate', question="'q'"))
if wid:
    e, steps = run(wid, user=('ai_wf_test_noprivs', pw))
    check('noprivs: refused', e.get('status') == 'failed', (e.get('status'), e.get('error')))
    check('noprivs: says which user and privilege', f'user ai_wf_test_noprivs has no {T.name} privilege' in err_text(e, steps), err_text(e, steps))

# ---------------------------------------------------------------- space
wid = workflow('space', investigate_step('investigate', question="'[tt:logs kind=docs] How many documents are in kibana_sample_data_logs? One query.'", deep='false'), space=SPACE)
if wid:
    u = ('ai_wf_test_user', pw)
    e, steps = run(wid, space=SPACE, user=u)
    out = (steps.get('investigate') or {}).get('output') or {}
    check('space: completed as the user', e.get('status') == 'completed', (e.get('status'), err_text(e, steps)))
    check('space: link points into the space', f'/s/{SPACE}/app/{T.app}/c/' in (out.get('url') or ''), out.get('url'))
    if out.get('id'):
        st, r = T.call('GET', f"{sp(SPACE)}/api/{T.api}/investigations/{out['id']}", user=u)
        check('space: the user owns the investigation in that space', st == 200 and r.get('status') == 'done', (st, r))
        st, _ = T.call('GET', f"/api/{T.api}/investigations/{out['id']}", user=u)
        check('space: not in the default space', st == 404, st)

# ---------------------------------------------------------------- alert
if ALERT:
    steps_yaml = '\n'.join([
        investigate_step('investigate',
                         question="'[tt:logs kind=errors] The alerting rule \"{{ event.rule.name }}\" fired. Explain what triggered it and the likely cause, using the web logs. Keep it short.'",
                         data="'${{ event }}'", time_range="{ from: 'now-24h', to: 'now' }"),
        """  - name: open_case
    type: kibana.createCase
    with:
      title: 'AI triage: {{ event.rule.name }}'
      description: '{{ steps.investigate.output.report }}'
      owner: cases
      tags: [ai-test]
      settings: { syncAlerts: false }
      connector: { id: none, name: none, type: .none, fields: null }
      severity: low""",
    ])
    wid = workflow('alert', steps_yaml, trigger='alert')
    if wid:
        rule = {
            'name': 'AI test: web 503 errors (last 24h)', 'rule_type_id': '.es-query', 'consumer': 'stackAlerts', 'schedule': {'interval': '1h'},
            'params': {'searchType': 'esQuery', 'index': ['kibana_sample_data_logs'], 'timeField': '@timestamp', 'timeWindowSize': 24, 'timeWindowUnit': 'h',
                       'esQuery': json.dumps({'query': {'term': {'response.keyword': '503'}}}), 'size': 10, 'thresholdComparator': '>', 'threshold': [0]},
            'actions': [{'id': 'system-connector-.workflows', 'params': {'subAction': 'run', 'subActionParams': {'workflowId': wid, 'summaryMode': True}}}],
        }
        st, ru = T.call('POST', '/api/alerting/rule', rule)
        if check('alert: rule created', st == 200, ru):
            def first_ex():
                st, lst = T.call('GET', f'/api/workflows/workflow/{wid}/executions?size=5')
                items = (lst or {}).get('results') or []
                return items[0]['id'] if items else None
            ex = wait(first_ex, timeout=300, every=5)
            check('alert: the rule started the workflow', ex, ex)
            if ex:
                e, steps = follow(ex)
                check('alert: workflow completed', e.get('status') == 'completed', (e.get('status'), err_text(e, steps, 'open_case')))
                case = (steps.get('open_case') or {}).get('output') or {}
                if case.get('id'):
                    created['cases'].append(case['id'])
                check('alert: case has the report', '**Evidence**' in json.dumps(case) or 'Full investigation' in json.dumps(case), json.dumps(case)[:400])
            T.call('DELETE', f"/api/alerting/rule/{ru['id']}")

# ---------------------------------------------------------------- cleanup
for space, wid in created['workflows']:
    T.call('DELETE', f'{sp(space)}/api/workflows/workflow/{wid}?force=true')
for u in created['users']:
    T.es_call('DELETE', f'/_security/user/{u}')
for r in created['roles']:
    T.call('DELETE', f'/api/security/role/{r}')
T.call('DELETE', f'/api/spaces/space/{SPACE}')
if created['cases']:
    T.call('DELETE', '/api/cases?ids=' + urllib.parse.quote(json.dumps(created['cases'])))
check.done()
