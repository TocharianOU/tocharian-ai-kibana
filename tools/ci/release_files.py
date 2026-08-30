#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# The files of a release, from the plugin zips the release check built (tocharianAi-<kibana>.zip):
#   tocharianAi-<plugin>-kibana-<kibana>.zip   one per Kibana version of tools/tests/versions.json
#   SHA256SUMS                                 sha256sum format
#   manifest.json                              what a download page needs: per Kibana version the
#                                              file, its URL, size, sha256 and how it was checked
# Every version of versions.json must have its zip, with that Kibana version in its kibana.json.
#
# usage: release_files.py <dir with the built zips> <out dir> <tag> <owner/repo> <commit>
#        release_files.py --add <dir with the new zips> <out dir> <tag> <owner/repo> <dir with the release's manifest.json and SHA256SUMS>
#   --add: zips for Kibana patches released after the tag, for an existing release (release-add.yml).
#   Writes the new zips and the merged SHA256SUMS and manifest.json; a version already in the release is refused.
import hashlib, json, os, re, sys, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def kibana_version_inside(path):
    with zipfile.ZipFile(path) as z:
        names = [n for n in z.namelist() if re.fullmatch(r'kibana/[^/]+/kibana\.json', n)]
        if len(names) != 1:
            return None, f'{len(names)} kibana.json files'
        meta = json.loads(z.read(names[0]))
        has_browser = any(re.match(r'kibana/[^/]+/target/public/.+\.js$', n) for n in z.namelist())
        return meta, None if has_browser else 'no browser code'


def check_zip(path, k, plugin):
    """None when the zip at path is plugin version `plugin` built for Kibana k, otherwise the problem."""
    meta, problem = kibana_version_inside(path)
    if problem or meta.get('kibanaVersion') != k or meta.get('version') != plugin:
        return problem or 'kibana.json says ' + str({x: meta.get(x) for x in ('version', 'kibanaVersion')})
    return None


def entry(out, path, k, plugin, tag, repo, checks):
    name = f'tocharianAi-{plugin}-kibana-{k}.zip'
    data = open(path, 'rb').read()
    open(os.path.join(out, name), 'wb').write(data)
    sha = hashlib.sha256(data).hexdigest()
    return {'kibana': k, 'file': name, 'url': f'https://github.com/{repo}/releases/download/{tag}/{name}',
            'size': len(data), 'sha256': sha, 'checks': checks}


def write(out, manifest):
    key = lambda f: tuple(int(x) for x in f['kibana'].split('.'))
    manifest['kibana'] = sorted(manifest['kibana'], key=key)
    open(os.path.join(out, 'SHA256SUMS'), 'w').write(''.join(f"{f['sha256']}  {f['file']}\n" for f in manifest['kibana']))
    with open(os.path.join(out, 'manifest.json'), 'w') as f:
        json.dump(manifest, f, indent=2)
        f.write('\n')


def add(src, out, tag, repo, existing, plugin=None):
    plugin = plugin or json.load(open(os.path.join(ROOT, 'kibana.json')))['version']
    if tag != f'v{plugin}':
        sys.exit(f'the tag {tag} is not v{plugin}')
    manifest = json.load(open(os.path.join(existing, 'manifest.json')))
    if manifest.get('tag') != tag or manifest.get('version') != plugin:
        sys.exit(f'the release manifest is for {manifest.get("tag")}, not {tag}')
    have = {f['kibana'] for f in manifest['kibana']}
    os.makedirs(out, exist_ok=True)
    problems, new = [], []
    for n in sorted(os.listdir(src)):
        m = re.fullmatch(r'tocharianAi-(\d+\.\d+\.\d+)\.zip', n)
        if not m:
            problems.append(f'{n}: not a plugin zip')
            continue
        k = m.group(1)
        if k in have:
            problems.append(f'{k}: already in the release')
            continue
        problem = check_zip(os.path.join(src, n), k, plugin)
        if problem:
            problems.append(f'{k}: {problem}')
            continue
        # release-add.yml runs the full release check (build and stack) for every version it adds
        new.append(entry(out, os.path.join(src, n), k, plugin, tag, repo, 'full'))
    if not new and not problems:
        problems.append('no zips to add')
    for p in problems:
        print(f'FAIL {p}')
    if problems:
        return 1
    manifest['kibana'] += new
    write(out, manifest)
    print(f'added {", ".join(f["kibana"] for f in new)}; the release now has {len(manifest["kibana"])} zips')
    return 0


def main(src, out, tag, repo, commit, versions=None, plugin=None):
    versions = versions or json.load(open(os.path.join(ROOT, 'tools/tests/versions.json')))
    plugin = plugin or json.load(open(os.path.join(ROOT, 'kibana.json')))['version']
    if tag != f'v{plugin}':
        sys.exit(f'the tag {tag} is not v{plugin}')
    os.makedirs(out, exist_ok=True)
    problems, files = [], []
    for k in versions['kibana']:
        path = os.path.join(src, f'tocharianAi-{k}.zip')
        if not os.path.isfile(path):
            problems.append(f'{k}: no zip')
            continue
        problem = check_zip(path, k, plugin)
        if problem:
            problems.append(f'{k}: {problem}')
            continue
        files.append(entry(out, path, k, plugin, tag, repo, 'full' if k in versions['full'] else 'build'))
    extra = sorted(set(os.listdir(src)) - {f'tocharianAi-{k}.zip' for k in versions['kibana']})
    problems += [f'{n}: not a version of versions.json' for n in extra]
    for p in problems:
        print(f'FAIL {p}')
    if problems:
        return 1
    manifest = {
        'plugin': 'Tocharian AI', 'version': plugin, 'tag': tag, 'commit': commit,
        'checks': {'full': 'type check, unit tests, build, API and browser checks on a running Kibana',
                   'build': 'type check, unit tests and build in that version\'s Kibana source'},
        'kibana': files,
    }
    write(out, manifest)
    print(f'{len(files)} zips ({sum(1 for f in files if f["checks"] == "full")} with the full checks), SHA256SUMS, manifest.json')
    return 0


if __name__ == '__main__':
    if sys.argv[1:2] == ['--add'] and len(sys.argv) == 7:
        sys.exit(add(*sys.argv[2:]))
    if len(sys.argv) != 6:
        sys.exit('usage: release_files.py <zips dir> <out dir> <tag> <owner/repo> <commit>')
    sys.exit(main(*sys.argv[1:]))
