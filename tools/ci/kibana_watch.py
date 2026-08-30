#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Kibana releases that this plugin has no zip for yet: every vX.Y.Z tag of elastic/kibana from the
# oldest supported version on that is not in tools/tests/versions.json.
#   new patch of a supported minor: add it to the release (release-add.yml) and to versions.json
#   new minor or major:             needs porting first (docs/kibana-versions.md)
# Prints a Markdown report and exits 0 when nothing is new, 3 when something is.
#
# usage: kibana_watch.py            (asks github.com with git ls-remote)
#        kibana_watch.py <file>     (one tag per line, for testing)
import json, os, re, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
key = lambda v: tuple(int(x) for x in v.split('.'))


def kibana_tags():
    out = subprocess.check_output(['git', 'ls-remote', '--tags', '--refs', 'https://github.com/elastic/kibana.git'], text=True)
    return [line.split('refs/tags/')[1] for line in out.splitlines() if 'refs/tags/' in line]


def report(tags, versions):
    known = set(versions['kibana'])
    minors = {v.rsplit('.', 1)[0] for v in known}
    oldest = min(known, key=key)
    found = sorted({t[1:] for t in tags if re.fullmatch(r'v\d+\.\d+\.\d+', t)}, key=key)
    new = [v for v in found if key(v) > key(oldest) and v not in known]
    patches = [v for v in new if v.rsplit('.', 1)[0] in minors]
    ported = [v for v in new if v.rsplit('.', 1)[0] not in minors]
    lines = []
    if patches:
        lines += ['**New patches of supported minors** (run *Release add* from the latest release tag for each, then add them to `tools/tests/versions.json`):', '']
        lines += [f'- {v}' for v in patches] + ['']
    if ported:
        lines += ['**New minor or major versions** (need porting first, see `docs/kibana-versions.md`):', '']
        lines += [f'- {v}' for v in ported] + ['']
    return new, '\n'.join(lines)


def main(argv):
    versions = json.load(open(os.path.join(ROOT, 'tools/tests/versions.json')))
    tags = open(argv[0]).read().split() if argv else kibana_tags()
    new, text = report(tags, versions)
    print(text if new else 'no new Kibana versions')
    return 3 if new else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
