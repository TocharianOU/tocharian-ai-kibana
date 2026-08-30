#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The release check's pass/fail rules, in one place and covered by selftest/. A layer passes only
# on proof that it ran to its end: an empty log, a crash or a missing result is a failure.
#
#   verdict.py tsc  <full tsc log> <exit code> <plugin dir> <out: plugin errors>
#   verdict.py log  <kibana log> <out: plugin error lines>
# Exit status 0 = pass; the reason is printed.
import os, re, sys

# the layers each kind of run must pass; only "all" is a release check
EXPECTED = {
    'all': ['tsc', 'jest', 'build', 'stack', 'api', 'ui', 'kibanalog'],
    'build': ['tsc', 'jest', 'build'],
    'stack': ['stack', 'api', 'ui', 'kibanalog'],
    'unit': ['tsc', 'jest'],
    'api': ['stack', 'api', 'kibanalog'],
    'ui': ['stack', 'ui', 'kibanalog'],
}
SOURCE_DIRS = ('common', 'public', 'server')


def plugin_sources(plugin_dir):
    out = set()
    for top in SOURCE_DIRS:
        for root, dirs, files in os.walk(os.path.join(plugin_dir, top)):
            dirs[:] = [d for d in dirs if d not in ('node_modules', 'target')]
            out |= {os.path.realpath(os.path.join(root, f)) for f in files if f.endswith(('.ts', '.tsx'))}
    return out


def tsc(text, code, plugin_dir):
    """tsc ran with --listFiles: after the diagnostics it lists every file of the program, so the
    list proves that it finished and which plugin files it checked. Errors in Kibana's own files
    are not ours (exit code 1 or 2 is normal); errors without a file are configuration errors."""
    lines = text.splitlines()
    name = os.path.basename(os.path.realpath(plugin_dir))
    errors = [l for l in lines if re.match(rf'^plugins/{re.escape(name)}/.*error TS\d+', l)]
    if errors:
        return False, f'{len(errors)} error(s) in plugin files', errors
    if code not in (0, 1, 2):
        return False, f'tsc did not finish (exit code {code})', lines[-20:]
    config = [l for l in lines if re.match(r'^error TS\d+', l)]
    if config:
        return False, 'tsc configuration error', config
    if code != 0 and not any(re.search(r'\(\d+,\d+\): error TS\d+', l) for l in lines):
        return False, f'exit code {code} without any reported error', lines[-20:]
    sources = plugin_sources(plugin_dir)
    if not sources:
        return False, f'no plugin sources in {plugin_dir}', []
    listed = {os.path.realpath(l.strip()) for l in lines if l.startswith('/')}
    missing = sorted(sources - listed)
    if missing:
        return False, f'{len(missing)} of {len(sources)} plugin files were not checked', missing[:20]
    return True, f'{len(sources)} plugin files checked, no errors', []


def kibana_log(text):
    level = re.compile(r'\[(INFO|WARN|ERROR|FATAL)\s*\]|"(?:log\.)?level":\s*"(info|warn|error|fatal)"', re.I)
    bad = re.compile(r'\[(ERROR|FATAL)\s*\]|"(?:log\.)?level":\s*"(error|fatal)"', re.I)
    lines = text.splitlines()
    if not any(level.search(l) for l in lines):
        return False, 'no Kibana log lines found (empty log or unknown format)', []
    errors = [l for l in lines if bad.search(l) and re.search('tocharian', l, re.I)]
    return not errors, f'{len(errors)} plugin error line(s)', errors


def overall(mode, results):
    """(passed, layers that failed or have no result) of a run of this mode."""
    if mode not in EXPECTED:
        return False, [f'unknown mode {mode}']
    missing = [k for k in EXPECTED[mode] if results.get(k) != 'PASS']
    failed = [k for k, v in results.items() if v != 'PASS' and k not in missing]
    return not missing and not failed, missing + failed


def main(argv):
    if len(argv) == 6 and argv[1] == 'tsc':
        ok, why, detail = tsc(open(argv[2], errors='replace').read(), int(argv[3]), argv[4])
        out = argv[5]
    elif len(argv) == 4 and argv[1] == 'log':
        ok, why, detail = kibana_log(open(argv[2], errors='replace').read())
        out = argv[3]
    else:
        sys.exit('usage: verdict.py tsc <log> <exit code> <plugin dir> <out> | log <log> <out>')
    with open(out, 'w') as f:
        f.write(''.join(l + '\n' for l in ([] if ok else [why] + detail)))
    print(why)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
