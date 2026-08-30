#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Prepares the plugin's sources for one Kibana version: copies the lines/ folders that apply
# (see lines/README.md) over the plugin. Changes the files in place: use it on a copy or a CI
# checkout, not on a working tree with changes. Running it again changes nothing.
# usage: apply_line.py <kibana version> [plugin dir]
import json, os, re, shutil, sys

CODE = ('common', 'public', 'server')


def minor(version):
    m = re.fullmatch(r'(\d+)\.(\d+)(\.\d+)?', version)
    if not m:
        raise ValueError(f'not a Kibana version: {version}')
    return int(m.group(1)), int(m.group(2))


def apply(version, plugin_dir):
    """the files written (relative paths), in order"""
    want = minor(version)
    base = os.path.join(plugin_dir, 'lines')
    found = []
    for name in os.listdir(base) if os.path.isdir(base) else []:
        path = os.path.join(base, name, 'line.json')
        if os.path.isfile(path):
            line = json.load(open(path))
            found.append((minor(line['from']), name, line))
    written = []
    for start, name, line in sorted(found, key=lambda x: x[:2]):
        if want < start:
            continue
        for top in CODE:
            for root, _, files in os.walk(os.path.join(base, name, top)):
                for f in sorted(files):
                    src = os.path.join(root, f)
                    rel = os.path.relpath(src, os.path.join(base, name))
                    dest = os.path.join(plugin_dir, rel)
                    os.makedirs(os.path.dirname(dest), exist_ok=True)
                    shutil.copyfile(src, dest)
                    written.append(rel)
        manifest = os.path.join(plugin_dir, 'kibana.json')
        data = json.load(open(manifest))
        add = [p for p in line.get('optionalPlugins', []) if p not in data['optionalPlugins']]
        if add:
            data['optionalPlugins'] += add
            with open(manifest, 'w') as out:
                out.write(json.dumps(data, indent=2, ensure_ascii=False) + '\n')
            written.append('kibana.json')
    return written


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        sys.exit('usage: apply_line.py <kibana version> [plugin dir]')
    here = os.path.dirname(os.path.abspath(__file__))
    try:
        files = apply(sys.argv[1], sys.argv[2] if len(sys.argv) == 3 else os.path.join(here, '..'))
    except (ValueError, KeyError) as e:
        sys.exit(f'apply_line.py: {e}')
    print(f'{len(files)} file(s) for Kibana {sys.argv[1]}' + (': ' + ', '.join(files) if files else ''))
