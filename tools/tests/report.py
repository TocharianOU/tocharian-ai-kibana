#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# report.md of one matrix.sh run: versions, the result of every layer, each failed check with its
# detail, the seed, and the screenshots. usage: report.py <run dir>
import json, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import verdict

RUN = sys.argv[1]


def env(name):
    out = {}
    p = os.path.join(RUN, name)
    if os.path.exists(p):
        for line in open(p):
            if '=' in line:
                k, v = line.rstrip('\n').split('=', 1)
                out[k] = v
    return out


def read(name):
    p = os.path.join(RUN, name)
    return open(p, errors='replace').read() if os.path.exists(p) else ''


def checks(name):
    lines = [l for l in read(name).splitlines() if re.match(r'^(PASS|FAIL|SKIP) ', l)]
    return lines, [l for l in lines if l.startswith('PASS')], [l for l in lines if l.startswith('FAIL')], [l for l in lines if l.startswith('SKIP')]


meta, res = env('meta.env'), env('results.env')
order = [('tsc', 'Type check (plugin files)', 'tsc.log'), ('jest', 'Unit tests (jest)', 'jest.log'), ('build', 'Plugin build', 'build.log'),
         ('stack', 'Test stack + seed', 'seed.log'), ('api', 'API checks (mock model)', 'api.log'), ('ui', 'Browser checks', 'ui.log'),
         ('kibanalog', 'Kibana log: no plugin errors', 'kibana-plugin-errors.log')]
mode = meta.get('MODE', '?')
ok, bad = verdict.overall(mode, res)
headline = ('ALL PASS' if mode == 'all' else f'PASS (only {mode}: not a full release check)') if ok else f'FAILED ({", ".join(bad)})'
md = [f"# Release check: Tocharian AI {meta.get('PLUGIN_VERSION', '?')} on Kibana {meta.get('KIBANA_VERSION', '?')}", '',
      f"**{headline}** · commit `{meta.get('GIT_COMMIT', '?')}` · started {meta.get('STARTED', '?')} · Node {meta.get('NODE_VERSION', '?')}", '',
      '| Layer | Result | Detail |', '|---|---|---|']
for key, label, log in order:
    if key not in res:
        md.append(f'| {label} | not run | |')
        continue
    detail = ''
    if key == 'jest':
        m = re.search(r'^Tests:.*$', read(log), re.M)
        detail = m.group(0) if m else ''
    elif key in ('api', 'ui'):
        lines, p, f, s = checks(log)
        detail = f'{len(p)}/{len(p) + len(f)} checks' + (f', {len(s)} skipped' if s else '')
    elif key == 'tsc':
        detail = read('tsc-verdict.txt').strip()
    elif key == 'kibanalog':
        detail = (read(log).splitlines() or ['no plugin error lines'])[0][:160]
    elif key == 'stack':
        detail = (read(log).strip().splitlines() or [''])[-1][:160]
    md.append(f"| {label} | {'✅ PASS' if res[key] == 'PASS' else '❌ FAIL'} | {detail} |")

for key, label, log in order:
    if res.get(key) == 'FAIL':
        md += ['', f'## {label}: failures', '']
        if key in ('api', 'ui'):
            md += [f'- `{l[5:][:400]}`' for l in checks(log)[2]] or ['- (no check failed: the run broke, see the log)']
        else:
            md += ['```', '\n'.join(read(log).splitlines()[-30:]), '```']

seed = os.path.join(RUN, 'seed.json')
if os.path.exists(seed):
    s = json.load(open(seed))
    md += ['', '## Test data', '', f"Anchor {s.get('anchor')}; documents {s.get('counts')}.", '']
    md += [f"- `{i}` on `{s['timeFields'][i]}`: {a} → {b}" for i, (a, b) in s.get('extents', {}).items()]

shots = sorted(os.listdir(os.path.join(RUN, 'screenshots'))) if os.path.isdir(os.path.join(RUN, 'screenshots')) else []
if shots:
    md += ['', '## Screenshots', ''] + [f'- `screenshots/{n}`' for n in shots]
for key, label, log in order:
    if key in ('api', 'ui') and key in res:
        md += ['', f'## {label}: all checks', '', '```', '\n'.join(checks(log)[0]), '```']
open(os.path.join(RUN, 'report.md'), 'w').write('\n'.join(md) + '\n')
print(os.path.join(RUN, 'report.md'))
sys.exit(0 if ok else 1)
