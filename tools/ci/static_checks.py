#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Checks of the tracked files that need no Kibana: versions agree, nothing private, English only.
#   static_checks.py                 all checks
#   static_checks.py --tag <tag>     also: the tag is v<plugin version>
#   static_checks.py --versions <all|full|primary|x.y.z>
#       prints {"build": [...], "stack": [...]}: the Kibana versions to build, and those of them
#       that also get the stack checks (all: every version is built, the "full" ones get the stack
#       checks; one version or primary: build and stack)
import ipaddress, json, os, re, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SECRETS = [r'-----BEGIN [A-Z ]*PRIVATE KEY-----', r'\bsk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{32,}', r'\bgh[pousr]_[A-Za-z0-9]{30,}',
           r'\bgithub_pat_[A-Za-z0-9_]{30,}', r'\bAKIA[0-9A-Z]{16}\b', r'\broot@[0-9a-z]']
PRIVATE_FILES = re.compile(r'(^|/)(local\.env|secrets\.env|stack\.env|\.env|[^/]+\.(pem|key|p12))$')
# model answers may be in Chinese: the answer parser recognizes these markers
NOT_ENGLISH_OK = {'public/unsupported.ts', 'public/unsupported.test.ts'}
# documentation / well-known resolver addresses are fine; any other public address is a machine of someone
ADDRESS = re.compile(r'(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.]*\d)')


def read_json(name):
    with open(os.path.join(ROOT, name)) as f:
        return json.load(f)


def private_content(text):
    out = [f'looks like a secret or a login ({p[:24]})' for p in SECRETS if re.search(p, text)]
    for a in ADDRESS.findall(text):
        try:
            if ipaddress.ip_address(a).is_global and a not in ('8.8.8.8', '1.1.1.1'):
                out.append('public IP address')
        except ValueError:
            pass
    return out


def main(argv):
    versions = read_json('tools/tests/versions.json')
    if argv[:1] == ['--versions']:
        want = argv[1]
        build = {'all': versions['kibana'], 'full': versions['full'], 'primary': [versions['primary']]}.get(want, [want])
        if not all(re.fullmatch(r'\d+\.\d+\.\d+', v) for v in build):
            sys.exit('not a Kibana version (use all, full, primary or x.y.z)')
        stack = [v for v in build if v in versions['full']] if want == 'all' else build
        print(json.dumps({'build': build, 'stack': stack}))
        return 0

    problems = []
    plugin = read_json('kibana.json')['version']
    with open(os.path.join(ROOT, 'common/index.ts')) as f:
        in_code = re.search(r"VERSION\s*=\s*'([^']+)'", f.read())
    found = {'kibana.json': plugin, 'package.json': read_json('package.json')['version'], 'common/index.ts': in_code and in_code.group(1)}
    if len(set(found.values())) != 1:
        problems.append(f'plugin versions differ: {found}')
    key = lambda v: tuple(int(x) for x in v.split('.'))
    for name in ('kibana', 'full'):
        if versions[name] != sorted(set(versions[name]), key=key):
            problems.append(f'versions.json: "{name}" is not sorted or has duplicates')
    if not set(versions['full']) <= set(versions['kibana']):
        problems.append('versions.json: a "full" version is not in "kibana"')
    if versions['primary'] not in versions['full']:
        problems.append('versions.json: the primary version is not in "full"')

    files = subprocess.check_output(['git', '-C', ROOT, 'ls-files', '-z'], text=True).split('\0')
    for name in filter(None, files):
        path = os.path.join(ROOT, name)
        if PRIVATE_FILES.search(name):
            problems.append(f'{name}: must not be in the repository')
        if not os.path.isfile(path):
            continue
        try:
            with open(path, encoding='utf-8') as f:
                text = f.read()
        except UnicodeDecodeError:
            continue
        problems += [f'{name}: {p}' for p in private_content(text)]
        if name not in NOT_ENGLISH_OK and re.search(r'[\u3400-\u9fff]', text):
            problems.append(f'{name}: not English only')

    if argv[:1] == ['--tag']:
        m = re.fullmatch(r'v(\d+\.\d+\.\d+)', argv[1])
        if not m:
            problems.append('the tag must look like v1.2.3')
        elif m.group(1) != plugin:
            problems.append(f'the tag says {m.group(1)}, the plugin is {plugin}')
    for p in problems:
        print(f'FAIL {p}')
    if problems:
        return 1
    print(f'static checks: plugin {plugin}, {len(files) - 1} files, all OK')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
