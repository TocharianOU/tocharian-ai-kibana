#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Shared helpers of the integration tests. They run against a real Kibana + Elasticsearch
# (test clusters only: they create and delete users, roles, spaces, workflows and rules).
#
# Target, from the environment:
#   KB_URL, ES_URL         Kibana / Elasticsearch base URLs
#   KB_USER, KB_PASS       an admin (default user: elastic)
# or STACK_ENV=<file>: the env file a temporary test stack writes (tools/tests/stack/stack.sh),
# or, for the ECK test cluster, the argument 954 (password read with kubectl).
import base64, json, os, re, ssl, subprocess, sys, time, urllib.error, urllib.request

ECK = {'954'}


def load_env(path):
    """KEY=VALUE lines of a stack env file into os.environ (values already set win)."""
    for line in open(path):
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            k, v = line.split('=', 1)
            os.environ.setdefault(k, v)


def target(argv):
    if os.environ.get('STACK_ENV'):
        load_env(os.environ['STACK_ENV'])
    v = argv[1] if len(argv) > 1 and argv[1] in ECK else None
    if v:
        local = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'local.env')
        if os.path.exists(local):
            load_env(local)
        domain = os.environ.get('ECK_DOMAIN') or sys.exit('set ECK_DOMAIN (see local.env.example)')
        ns = f'elastic-stack-{v}'
        pw = base64.b64decode(subprocess.check_output(['kubectl', '-n', ns, 'get', 'secret', 'elasticsearch-es-elastic-user', '-o', 'jsonpath={.data.elastic}'])).decode()
        return Target(f'https://kibana{v}.{domain}', f'https://es{v}.{domain}', 'elastic', pw)
    for k in ('KB_URL', 'ES_URL', 'KB_PASS'):
        if not os.environ.get(k):
            sys.exit(f'usage: {argv[0]} 954, or set KB_URL, ES_URL, KB_USER, KB_PASS')
    return Target(os.environ['KB_URL'].rstrip('/'), os.environ['ES_URL'].rstrip('/'), os.environ.get('KB_USER', 'elastic'), os.environ['KB_PASS'])


class Target:
    def __init__(self, kb, es, user, pw):
        self.kb, self.es, self.admin = kb, es, (user, pw)
        self.api = 'tocharian_ai'  # /internal/<api>, /api/<api>
        self.feature = 'tocharianAi'
        self.step = 'tocharian-ai.investigate'
        self.name = 'Tocharian AI'
        self.app = self.feature
        self.ctx = ssl.create_default_context()
        if os.environ.get('VERIFY_TLS') != '1':
            self.ctx.check_hostname = False
            self.ctx.verify_mode = ssl.CERT_NONE

    def call(self, method, path, body=None, user=None, base=None, timeout=320, raw=False):
        # reads are retried on 5xx: a busy test cluster times out now and then, and a failed
        # read says nothing about the plugin (writes are not retried: they may have happened)
        for attempt in range(3):
            st, r = self._call(method, path, body, user, base, timeout, raw)
            if method != 'GET' or st < 500:
                return st, r
            time.sleep(5)
        return st, r

    def _call(self, method, path, body, user, base, timeout, raw):
        u = user or self.admin
        h = {'kbn-xsrf': 't', 'x-elastic-internal-origin': 'kibana', 'content-type': 'application/json', 'elastic-api-version': '2023-10-31',
             'authorization': 'Basic ' + base64.b64encode(f'{u[0]}:{u[1]}'.encode()).decode()}
        r = urllib.request.Request((base or self.kb) + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, context=self.ctx, timeout=timeout) as res:
                t = res.read().decode()
                return res.status, (t if raw else (json.loads(t) if t else {}))
        except urllib.error.HTTPError as e:
            t = e.read().decode()
            try:
                return e.code, json.loads(t)
            except Exception:
                return e.code, t

    def es_call(self, method, path, body=None):
        return self.call(method, path, body, base=self.es)

    @property
    def version(self):
        """Kibana version as a tuple, e.g. (9, 5, 4): tests skip what a version does not have."""
        if not hasattr(self, '_version'):
            _, s = self.call('GET', '/api/status')
            n = (s.get('version') or {}).get('number', '0.0.0') if isinstance(s, dict) else '0.0.0'
            self._version = tuple(int(x) for x in re.findall(r'\d+', n)[:3])
        return self._version

    def at_least(self, *v):
        return self.version >= v

    def chat(self, message, context=None, user=None, model=None, conversation=None, timeout=320, mode='ro'):
        """One chat turn through the internal streaming route (as the UI sends it).
        Returns (status, message, conversation id, events)."""
        body = {'message': message, 'mode': mode, **({'context': context} if context else {}), **({'modelId': model} if model else {}), **({'conversationId': conversation} if conversation else {})}
        st, t = self.call('POST', f'/internal/{self.api}/chat', body, user=user, raw=True, timeout=timeout)
        events, msg, conv = [], None, conversation
        if st == 200:
            for line in t.splitlines():
                try:
                    e = json.loads(line)
                except Exception:
                    continue
                events.append(e)
                if e.get('type') == 'message':
                    msg = e['message']
                if e.get('type') == 'conversation':
                    conv = e['id']
        return st, msg, conv, events


class Checks:
    def __init__(self):
        self.ok = True
        self.n = 0
        self.failed = []

    def skip(self, name, why):
        print(f'SKIP {name}  [{why}]', flush=True)

    def __call__(self, name, cond, info=''):
        self.n += 1
        if not cond:
            self.ok = False
            self.failed.append(name)
        print(('PASS ' if cond else 'FAIL ') + name + (f'  [{str(info)[:600]}]' if info and not cond else ''), flush=True)
        return bool(cond)

    def done(self):
        if self.n == 0:
            self('at least one check ran', False)
        print(f'{self.n - len(self.failed)}/{self.n} passed' + (f'; failed: {", ".join(self.failed)}' if self.failed else ''))
        print('ALL PASS' if self.ok else 'FAILED')
        sys.exit(0 if self.ok else 1)


def random_password():
    return base64.urlsafe_b64encode(os.urandom(15)).decode()


def wait(fn, timeout=900, every=4):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if v is not None:
            return v
        time.sleep(every)
    return None
