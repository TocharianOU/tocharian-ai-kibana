#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# A scripted model for the tests (OpenAI chat completions format, no streaming): the same
# question always gets the same tool calls and answer, so the tests check the plugin, not a
# model's mood. The question picks a script with a marker:
#
#   [tt:<scenario> key=value key="value with spaces"]
#
# Scenarios (step = tool rounds done since the question):
#   plain           answer at once
#   evidence_chart  esql_query (requests per host) → show_chart of that evidence → answer
#   timefield       esql_query on tt-orders-stopped (time field event.created) → answer
#   panel           show_dashboard_panel dashboard=<id> panel=<title> [timeFrom= timeTo=] → answer
#   selections      answer with the chart selections section of the prompt (TT-SEEN: …) or TT-NONE
#   live            answer with the live charts of the page in the prompt (TT-LIVE: …) or TT-NO-LIVE
#   panel_context   answer with the panel the user asked about (TT-PANEL: …) or TT-NO-PANEL
#   masking         esql_query on the e-mail field → answer quoting what the tool returned
#   logs            kind=errors|codes|docs: esql_query on the web logs sample data → answer with the
#                   number the query returned (workflow_test.py)
#   mode            answer with the working methods in the prompt (TT-MODE: …)
#   mode_load       load_skill name=<mode> → answer with the methods in the prompt and the tool result
# Every request is appended to $MOCK_LOG (JSON lines) for the tests to inspect.
import json, os, re, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = os.environ.get('MOCK_LOG', '/tmp/mock_requests.jsonl')
MARK = re.compile(r'\[tt:([a-z_]+)((?:\s+[a-zA-Z]+=(?:"[^"]*"|[^\s\]]+))*)\]')
KV = re.compile(r'([a-zA-Z]+)=("([^"]*)"|[^\s\]]+)')


def parse(messages):
    """scenario, arguments and step of the current question"""
    # the question is the last user message with a marker (the plugin may add notes as user messages)
    last_user = max((i for i, m in enumerate(messages) if m.get('role') == 'user' and MARK.search(content(m))), default=-1)
    if last_user < 0:
        return None, {}, 0, last_user
    m = MARK.search(content(messages[last_user]))
    args = {k: (q if q is not None and v.startswith('"') else v) for k, v, q in KV.findall(m.group(2) or '')}
    step = sum(1 for x in messages[last_user + 1:] if x.get('role') == 'assistant')
    return m.group(1), args, step, last_user


def content(m):
    c = m.get('content')
    if isinstance(c, list):
        return ''.join(x.get('text', '') for x in c if isinstance(x, dict))
    return c or ''


def last_tool(messages):
    for m in reversed(messages):
        if m.get('role') == 'tool':
            return content(m)
    return ''


def evidence_id(messages):
    m = re.search(r'\b(E\d+)\b', last_tool(messages))
    return m.group(1) if m else 'E1'


def call(name, args):
    return {'tool': (name, args)}


def say(text):
    return {'text': text}


def script(scenario, args, step, messages):
    if scenario == 'plain':
        return say('TT-OK plain answer.')
    if scenario == 'evidence_chart':
        if step == 0:
            return call('esql_query', {'query': 'FROM tt-web-live | STATS requests = COUNT(*) BY host.name | SORT requests DESC', 'purpose': 'Requests per host'})
        if step == 1:
            return call('show_chart', {'evidence': evidence_id(messages), 'title': 'Requests by host', 'chart': 'bar', 'x': 'host.name', 'y': ['requests']})
        return say(f'Requests per host are in the chart [{evidence_id_from_history(messages)}]. TT-OK')
    if scenario == 'timefield':
        if step == 0:
            return call('esql_query', {'query': 'FROM tt-orders-stopped | STATS orders = COUNT(*)', 'purpose': 'Orders'})
        return say(f'Orders counted [{evidence_id(messages)}]. TT-OK')
    if scenario == 'panel':
        if step == 0:
            a = {'dashboard': args.get('dashboard', ''), 'panel': args.get('panel', '')}
            if args.get('timeFrom'):
                a['timeFrom'], a['timeTo'] = args['timeFrom'], args.get('timeTo', 'now')
            return call('show_dashboard_panel', a)
        return say('The panel is shown above. TT-OK')
    if scenario == 'selections':
        prompt = '\n'.join(content(m) for m in messages if m.get('role') in ('system', 'user'))
        i = prompt.find('selections the user made on charts')
        return say('TT-SEEN: ' + prompt[i:i + 600].replace('\n', ' | ') if i >= 0 else 'TT-NONE')
    if scenario in ('live', 'panel_context'):
        start, name = (("Charts on the user's page and the data they show", 'LIVE') if scenario == 'live' else ('selected panel "', 'PANEL'))
        prompt = '\n'.join(content(m) for m in messages if m.get('role') in ('system', 'user'))
        i = prompt.find(start)
        if i < 0:
            return say(f'TT-NO-{name}')
        body = prompt[i:]
        # past the instructions before the list of charts
        if scenario == 'live' and '(Times below are in' in body:
            body = body[body.find('(Times below are in'):]
        return say(f'TT-{name}: ' + re.sub(r'\s+', ' ', body[:1500]))
    if scenario == 'masking':
        if step == 0:
            return call('esql_query', {'query': 'FROM tt-web-live | KEEP user.email | LIMIT 5', 'purpose': 'E-mail addresses'})
        return say('TT-TOOL: ' + last_tool(messages)[:800].replace('\n', ' | '))
    if scenario == 'logs':
        if step == 0:
            q = {'errors': '| WHERE response.keyword == "503" | STATS tt_count = COUNT(*)',
                 'codes': '| STATS tt_count = COUNT(*) BY response.keyword | SORT tt_count | LIMIT 1',
                 'docs': '| STATS tt_count = COUNT(*)'}[args.get('kind', 'docs')]
            return call('esql_query', {'query': f'FROM kibana_sample_data_logs {q}', 'purpose': 'Web logs'})
        # the row after the header, in what the tool returned: never a number written here
        m = re.search(r'^tt_count\b.*\n(\d+)', last_tool(messages), re.M)
        return say(f'The query returned {m.group(1)} [{evidence_id(messages)}]. TT-OK' if m else 'TT-NO-NUMBER: ' + last_tool(messages)[:300])
    if scenario in ('mode', 'mode_load'):
        if scenario == 'mode_load' and step == 0:
            return call('load_skill', {'name': args.get('name', 'observability')})
        prompt = '\n'.join(content(m) for m in messages if m.get('role') in ('system', 'tool'))
        seen = [t for t in ('Security investigation', 'Observability', 'Data analysis', 'Platform operations') if f'{t}:\n' in prompt]
        return say('TT-MODE: ' + ', '.join(seen))
    if scenario == 'write_doc':
        if step == 0:
            return call('index_documents', {'index': 'tt-rw-test', 'documents': [{'message': 'written by the read-write test'}], 'reason': 'test'})
        return say('TT-WRITE: ' + last_tool(messages)[:300].replace('\n', ' | '))
    if scenario == 'write_case':
        if step == 0:
            return call('create_case', {'title': 'TT read-write test case', 'description': 'Proposed by the read-write test.'})
        return say('TT-WRITE: ' + last_tool(messages)[:300].replace('\n', ' | '))
    if scenario == 'write_scope':
        prompt = '\n'.join(content(m) for m in messages if m.get('role') == 'system')
        m = re.search(r'Mode: ([^\n]*)', prompt)
        return say('TT-SCOPE: ' + (m.group(1)[:600] if m else 'none'))
    return say('TT-UNKNOWN-SCENARIO')


def evidence_id_from_history(messages):
    for m in messages:
        if m.get('role') == 'tool':
            x = re.search(r'\b(E\d+)\b', content(m))
            if x:
                return x.group(1)
    return 'E1'


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body):
        b = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.rstrip('/').endswith('/models'):
            return self.send(200, {'object': 'list', 'data': [{'id': 'tt-mock', 'object': 'model'}]})
        if self.path == '/health':
            return self.send(200, {'ok': True})
        self.send(404, {'error': 'not found'})

    def do_POST(self):
        if not self.path.rstrip('/').endswith('/chat/completions'):
            return self.send(404, {'error': {'message': 'not found'}})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get('content-length') or 0)) or b'{}')
        except Exception:
            return self.send(400, {'error': {'message': 'bad json'}})
        messages = req.get('messages') or []
        scenario, args, step, _ = parse(messages)
        out = script(scenario, args, step, messages) if scenario else say('TT-OK no scenario.')
        with open(LOG, 'a') as f:
            f.write(json.dumps({'ts': time.time(), 'scenario': scenario, 'args': args, 'step': step, 'tools': [t.get('function', {}).get('name') for t in req.get('tools') or []], 'messages': messages, 'reply': out}) + '\n')
        msg = {'role': 'assistant', 'content': out.get('text', '')}
        finish = 'stop'
        if 'tool' in out:
            name, a = out['tool']
            msg = {'role': 'assistant', 'content': None, 'tool_calls': [{'id': f'tt_{int(time.time() * 1000)}_{step}', 'type': 'function', 'function': {'name': name, 'arguments': json.dumps(a)}}]}
            finish = 'tool_calls'
        self.send(200, {'id': f'tt-{time.time()}', 'object': 'chat.completion', 'model': req.get('model', 'tt-mock'), 'choices': [{'index': 0, 'message': msg, 'finish_reason': finish}], 'usage': {'prompt_tokens': 100, 'completion_tokens': 10}})


if __name__ == '__main__':
    port = int(os.environ.get('PORT', '8080'))
    print(f'mock model on :{port}, log {LOG}', flush=True)
    ThreadingHTTPServer(('0.0.0.0', port), H).serve_forever()
