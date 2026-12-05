# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Tests of the release check itself: a broken run must never look like a pass.
#   python3 -m unittest discover -s tools/tests/selftest
import contextlib, io, json, os, re, subprocess, sys, tempfile, unittest

TESTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, TESTS)
sys.path.insert(0, os.path.join(TESTS, '..'))
sys.path.insert(0, os.path.join(TESTS, '..', 'ci'))
import apply_line, lib, release_files, verdict  # noqa: E402

KIBANA_ERROR = "packages/kbn-x/a.ts(1,2): error TS2305: Module has no exported member 'X'."


class ApplyLine(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = self.tmp.name
        self.write('kibana.json', json.dumps({'optionalPlugins': ['lens']}))
        self.write('server/a.ts', 'base')
        for line, plugins in (('9.5', ['x']), ('9.10', ['y'])):
            self.write(f'lines/{line}/line.json', json.dumps({'from': line, 'optionalPlugins': plugins}))
            self.write(f'lines/{line}/server/a.ts', line)
            self.write(f'lines/{line}/not-code.txt', 'no')

    def write(self, path, text):
        path = os.path.join(self.dir, path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w') as f:
            f.write(text)

    def read(self, path):
        with open(os.path.join(self.dir, path)) as f:
            return f.read()

    def test_older_versions_are_untouched(self):
        for v in ('8.19.26', '9.0.0', '9.4.10'):
            self.assertEqual(apply_line.apply(v, self.dir), [])
        self.assertEqual(self.read('server/a.ts'), 'base')

    def test_from_the_first_patch_on_and_only_once(self):
        self.assertEqual(apply_line.apply('9.5.0', self.dir), ['server/a.ts', 'kibana.json'])
        self.assertEqual(self.read('server/a.ts'), '9.5')
        self.assertEqual(json.loads(self.read('kibana.json'))['optionalPlugins'], ['lens', 'x'])
        self.assertEqual(apply_line.apply('9.5.0', self.dir), ['server/a.ts'])
        self.assertFalse(os.path.exists(os.path.join(self.dir, 'not-code.txt')))

    def test_numeric_order(self):
        apply_line.apply('9.10.1', self.dir)
        self.assertEqual(self.read('server/a.ts'), '9.10')
        self.assertEqual(json.loads(self.read('kibana.json'))['optionalPlugins'], ['lens', 'x', 'y'])

    def test_bad_version(self):
        with self.assertRaises(ValueError):
            apply_line.apply('main', self.dir)


class Repository(unittest.TestCase):
    def test_scripts_that_are_called_are_committed(self):
        """a script in an ignored folder works here but is missing on the build server and in CI"""
        root = os.path.join(TESTS, '..', '..')
        r = subprocess.run(['git', '-C', root, 'check-ignore', 'tools/apply_line.py', 'tools/tests/matrix.sh', 'lines/9.5/line.json'], capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout), (1, ''), r.stderr)
        with open(os.path.join(TESTS, 'matrix.sh')) as f:
            for path in re.findall(r'\$PLUGIN_DIR/(tools/[\w/.-]+)', f.read()):
                self.assertEqual(subprocess.run(['git', '-C', root, 'check-ignore', '-q', path]).returncode, 1, path)
                self.assertTrue(os.access(os.path.join(root, path), os.X_OK), path)


class Tsc(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.plugin = os.path.join(os.path.realpath(self.tmp.name), 'plugins', 'tocharian_ai')
        self.files = [os.path.join(self.plugin, p) for p in ('common/index.ts', 'public/app.tsx', 'server/plugin.ts')]
        for f in self.files:
            os.makedirs(os.path.dirname(f), exist_ok=True)
            open(f, 'w').close()

    def run_tsc(self, code, *lines, files=None):
        return verdict.tsc('\n'.join([*lines, *(self.files if files is None else files)]), code, self.plugin)

    def test_clean(self):
        self.assertTrue(self.run_tsc(0)[0])

    def test_errors_in_kibana_itself_are_not_ours(self):
        for code in (1, 2):
            self.assertTrue(self.run_tsc(code, KIBANA_ERROR)[0])

    def test_plugin_error(self):
        ok, why, detail = self.run_tsc(2, KIBANA_ERROR, 'plugins/tocharian_ai/server/plugin.ts(1,1): error TS2322: no')
        self.assertFalse(ok)
        self.assertEqual(len(detail), 1)

    def test_crashes(self):
        for code in (127, 134, 137, 139):
            self.assertFalse(self.run_tsc(code, 'FATAL ERROR: JavaScript heap out of memory')[0])
            self.assertFalse(self.run_tsc(code)[0])

    def test_empty_output(self):
        for code in (0, 1, 2):
            self.assertFalse(verdict.tsc('', code, self.plugin)[0])

    def test_failed_start(self):
        self.assertFalse(self.run_tsc(1, "Error: Cannot find module 'typescript'")[0])

    def test_configuration_error(self):
        self.assertFalse(self.run_tsc(2, KIBANA_ERROR, "error TS18003: No inputs were found in config file")[0])

    def test_a_plugin_file_left_out(self):
        self.assertFalse(self.run_tsc(0, files=self.files[:-1])[0])

    def test_no_plugin_sources(self):
        with tempfile.TemporaryDirectory() as empty:
            self.assertFalse(verdict.tsc('/x.ts', 0, empty)[0])


class KibanaLog(unittest.TestCase):
    INFO = 'kibana-1  | [2026-08-30T04:57:30.000+00:00][INFO ][plugins.tocharianAi] started'

    def test_clean(self):
        self.assertTrue(verdict.kibana_log(self.INFO)[0])

    def test_empty_or_unknown(self):
        for text in ('', 'no configuration file provided', 'service "kibana" is not running'):
            self.assertFalse(verdict.kibana_log(text)[0])

    def test_plugin_errors(self):
        for line in ('[2026-08-30T04:57:30.000+00:00][ERROR][plugins.tocharianAi] boom',
                     '[2026-08-30T04:57:30.000+00:00][FATAL][plugins.tocharianAi] boom',
                     '{"log.level":"error","message":"tocharianAi boom"}',
                     '{"log":{"level":"ERROR","logger":"plugins.tocharianAi"},"message":"boom"}'):
            self.assertFalse(verdict.kibana_log(self.INFO + '\n' + line)[0], line)

    def test_errors_of_others(self):
        self.assertTrue(verdict.kibana_log(self.INFO + '\n[2026][ERROR][plugins.fleet] offline')[0])


class Overall(unittest.TestCase):
    def test_every_layer_is_needed(self):
        for mode, layers in verdict.EXPECTED.items():
            full = {k: 'PASS' for k in layers}
            self.assertTrue(verdict.overall(mode, full)[0])
            for k in layers:
                self.assertFalse(verdict.overall(mode, {x: v for x, v in full.items() if x != k})[0], f'{mode} without {k}')
                self.assertFalse(verdict.overall(mode, {**full, k: 'FAIL'})[0], f'{mode}: {k} failed')

    def test_stages_cover_the_full_check(self):
        self.assertEqual(sorted(verdict.EXPECTED['build'] + verdict.EXPECTED['stack']), sorted(verdict.EXPECTED['all']))

    def test_nothing_ran(self):
        for mode in (*verdict.EXPECTED, '?', ''):
            self.assertFalse(verdict.overall(mode, {})[0])


class Report(unittest.TestCase):
    def report(self, mode, results):
        with tempfile.TemporaryDirectory() as run:
            for name, lines in (('meta.env', [f'MODE={mode}']), ('results.env', results)):
                with open(os.path.join(run, name), 'w') as f:
                    f.write('\n'.join(lines) + '\n')
            p = subprocess.run([sys.executable, os.path.join(TESTS, 'report.py'), run], capture_output=True, text=True)
            with open(os.path.join(run, 'report.md')) as f:
                return p.returncode, f.read()

    def test_full(self):
        rc, text = self.report('all', [f'{k}=PASS' for k in verdict.EXPECTED['all']])
        self.assertEqual(rc, 0)
        self.assertIn('**ALL PASS**', text)

    def test_partial_is_not_called_all_pass(self):
        rc, text = self.report('unit', ['tsc=PASS', 'jest=PASS'])
        self.assertEqual(rc, 0)
        self.assertNotIn('ALL PASS', text)

    def test_missing_layer(self):
        rc, text = self.report('all', ['tsc=PASS', 'jest=PASS'])
        self.assertEqual(rc, 1)
        self.assertIn('FAILED', text)


class CheckCounter(unittest.TestCase):
    def done(self, *results):
        c = lib.Checks()
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as e:
            for r in results:
                c('x', r)
            c.done()
        return e.exception.code

    def test_exit_status(self):
        self.assertEqual(self.done(True), 0)
        self.assertEqual(self.done(True, False), 1)
        self.assertEqual(self.done(), 1)


class Node(unittest.TestCase):
    def test_exact_version_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            for v in ('20.18.2', '24.22.3'):
                os.makedirs(f'{tmp}/{v}/bin')
                with open(f'{tmp}/{v}/bin/node', 'w') as f:
                    f.write(f'#!/bin/sh\necho v{v}\n')
                os.chmod(f'{tmp}/{v}/bin/node', 0o755)

            def find(want):
                with open(f'{tmp}/.nvmrc', 'w') as f:
                    f.write(want + '\n')
                env = {**os.environ, 'NODE_DIR': '', 'NODE_DIRS': f'{tmp}/20.18.2 {tmp}/24.22.3'}
                return subprocess.run(['bash', '-c', '. "$1/env.sh"; find_node "$2"', '-', TESTS, tmp], capture_output=True, text=True, env=env)

            self.assertEqual(find('24.22.3').stdout.strip(), f'{tmp}/24.22.3/bin')
            self.assertEqual(find('v20.18.2').stdout.strip(), f'{tmp}/20.18.2/bin')
            for missing in ('20.18.99', ''):
                self.assertNotEqual(find(missing).returncode, 0)


class BrowserCode(unittest.TestCase):
    def test_no_numeric_separators(self):
        # Kibana 8.17.0 bundles with a parser that does not know 30_000; type check and jest accept it
        found = []
        base = os.path.join(TESTS, '..', '..')
        for top in ('public', 'common', 'lines'):
            for root, _, files in os.walk(os.path.join(base, top)):
                if top == 'lines' and 'server' in root.split(os.sep):
                    continue
                for f in files:
                    if f.endswith(('.ts', '.tsx')) and '.test.' not in f:
                        for n, line in enumerate(open(os.path.join(root, f), encoding='utf-8'), 1):
                            if re.search(r"(?<![\w'\"`$])\d+(_\d+)+\b", line):
                                found.append(f'{f}:{n}')
        self.assertEqual(found, [])


class Owner(unittest.TestCase):
    def prefix(self, path):
        return subprocess.run(['bash', '-c', '. "$1/env.sh"; owner_prefix "$2" && echo "${#AS_OWNER[@]}"', '-', TESTS, path], capture_output=True, text=True)

    def test_own_tree_needs_no_prefix(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.prefix(tmp).stdout.strip(), '0')

    @unittest.skipIf(os.getuid() == 0, 'root may switch to the owner')
    def test_other_owner_is_refused(self):
        self.assertNotEqual(self.prefix('/').returncode, 0)

    def test_missing_tree_is_refused(self):
        self.assertNotEqual(self.prefix('/does/not/exist').returncode, 0)


class Arguments(unittest.TestCase):
    def test_wrong_arguments_stop_before_anything_runs(self):
        for args in (['8.17'], ['8.17.3;id'], ['8.17.3', '--only', 'units'], ['8.17.3', '--stage', 'build', '--only', 'api'],
                     ['8.17.3', '--zip', 'x.zip'], ['8.17.3', '--skip-tests']):
            with tempfile.TemporaryDirectory() as home:
                p = subprocess.run(['bash', os.path.join(TESTS, 'matrix.sh'), *args], capture_output=True, text=True,
                                   env={**os.environ, 'TT_HOME': home, 'TT_LOCKED': '1'})
                self.assertEqual(p.returncode, 2, f'{args}: {p.stdout}{p.stderr}')
                self.assertEqual(os.listdir(home), [], args)



class ReleaseFiles(unittest.TestCase):
    VERSIONS = {'primary': '8.17.3', 'full': ['8.17.3'], 'kibana': ['8.17.3', '8.17.4']}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src, self.out = os.path.join(self.tmp.name, 'src'), os.path.join(self.tmp.name, 'out')
        os.makedirs(self.src)

    def zip(self, kibana, inside=None, browser=True, name=None):
        import zipfile
        with zipfile.ZipFile(os.path.join(self.src, name or f'tocharianAi-{kibana}.zip'), 'w') as z:
            z.writestr('kibana/tocharianAi/kibana.json', json.dumps({'version': '1.0.0', 'kibanaVersion': inside or kibana}))
            if browser:
                z.writestr('kibana/tocharianAi/target/public/tocharianAi.plugin.js', 'x')

    def run_it(self, tag='v1.0.0'):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            try:
                rc = release_files.main(self.src, self.out, tag, 'o/r', 'abc', self.VERSIONS, '1.0.0')
            except SystemExit as e:
                rc = e.code
        return rc, out.getvalue()

    def test_every_version(self):
        self.zip('8.17.3'); self.zip('8.17.4')
        rc, _ = self.run_it()
        self.assertEqual(rc, 0)
        m = json.load(open(os.path.join(self.out, 'manifest.json')))
        self.assertEqual([(k['kibana'], k['checks'], k['file']) for k in m['kibana']],
                         [('8.17.3', 'full', 'tocharianAi-1.0.0-kibana-8.17.3.zip'), ('8.17.4', 'build', 'tocharianAi-1.0.0-kibana-8.17.4.zip')])
        self.assertEqual(len(open(os.path.join(self.out, 'SHA256SUMS')).read().splitlines()), 2)

    def test_a_missing_version_fails(self):
        self.zip('8.17.3')
        rc, out = self.run_it()
        self.assertEqual(rc, 1)
        self.assertIn('8.17.4: no zip', out)
        self.assertFalse(os.path.exists(os.path.join(self.out, 'manifest.json')))

    def test_zip_built_for_another_version_fails(self):
        self.zip('8.17.3'); self.zip('8.17.4', inside='8.17.3')
        self.assertEqual(self.run_it()[0], 1)

    def test_zip_without_browser_code_fails(self):
        self.zip('8.17.3'); self.zip('8.17.4', browser=False)
        self.assertIn('no browser code', self.run_it()[1])

    def test_unknown_zip_fails(self):
        self.zip('8.17.3'); self.zip('8.17.4'); self.zip('8.17.5')
        self.assertEqual(self.run_it()[0], 1)

    def test_tag_must_be_the_plugin_version(self):
        self.zip('8.17.3'); self.zip('8.17.4')
        self.assertNotEqual(self.run_it('v1.0.1')[0], 0)

    def released(self):
        """a release made of 8.17.3 and 8.17.4; returns the directory with its manifest.json and SHA256SUMS"""
        self.zip('8.17.3'); self.zip('8.17.4')
        self.assertEqual(self.run_it()[0], 0)
        for n in os.listdir(self.src):
            os.remove(os.path.join(self.src, n))
        existing = os.path.join(self.tmp.name, 'existing')
        os.makedirs(existing)
        for n in ('manifest.json', 'SHA256SUMS'):
            os.replace(os.path.join(self.out, n), os.path.join(existing, n))
        return existing

    def add_it(self, existing, tag='v1.0.0'):
        out = os.path.join(self.tmp.name, 'added')
        with contextlib.redirect_stdout(io.StringIO()) as o:
            try:
                rc = release_files.add(self.src, out, tag, 'o/r', existing, '1.0.0')
            except SystemExit as e:
                rc = e.code
        return rc, o.getvalue(), out

    def test_add_a_new_patch(self):
        existing = self.released()
        self.zip('8.17.10')
        rc, _, out = self.add_it(existing)
        self.assertEqual(rc, 0)
        m = json.load(open(os.path.join(out, 'manifest.json')))
        self.assertEqual([(k['kibana'], k['checks']) for k in m['kibana']], [('8.17.3', 'full'), ('8.17.4', 'build'), ('8.17.10', 'full')])
        self.assertEqual(m['commit'], 'abc')
        sums = open(os.path.join(out, 'SHA256SUMS')).read().splitlines()
        self.assertEqual([l.split('  ')[1] for l in sums], [k['file'] for k in m['kibana']])
        self.assertEqual(sorted(n for n in os.listdir(out) if n.endswith('.zip')), ['tocharianAi-1.0.0-kibana-8.17.10.zip'])

    def test_add_refuses_a_version_already_released(self):
        existing = self.released()
        self.zip('8.17.4')
        rc, out, _ = self.add_it(existing)
        self.assertEqual(rc, 1)
        self.assertIn('already in the release', out)

    def test_add_refuses_a_zip_of_another_version(self):
        existing = self.released()
        self.zip('8.17.10', inside='8.17.9')
        self.assertEqual(self.add_it(existing)[0], 1)

    def test_add_refuses_another_release(self):
        existing = self.released()
        self.zip('8.17.10')
        self.assertNotEqual(self.add_it(existing, 'v1.0.1')[0], 0)


class KibanaWatch(unittest.TestCase):
    def test_new_patches_and_minors(self):
        import kibana_watch
        versions = {'kibana': ['8.17.0', '8.17.1', '9.5.7']}
        tags = ['v8.16.9', 'v8.17.0', 'v8.17.1', 'v8.17.2', 'v9.5.7', 'v9.5.8', 'v9.6.0', 'v9.6.0-rc1', 'v10.0.0', 'v8.17.2']
        new, text = kibana_watch.report(tags, versions)
        self.assertEqual(new, ['8.17.2', '9.5.8', '9.6.0', '10.0.0'])
        patches, ported = text.split('**New minor')
        self.assertIn('- 9.5.8', patches)
        self.assertIn('- 8.17.2', patches)
        self.assertIn('- 9.6.0', ported)
        self.assertIn('- 10.0.0', ported)
        self.assertEqual(kibana_watch.report(['v8.17.0'], versions)[0], [])


if __name__ == '__main__':
    unittest.main()
