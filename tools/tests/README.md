# Release check

Every plugin build for every Kibana version passes the same check before it gets a tag. One
command runs it on a build server and leaves a report with screenshots (first copy
`local.env.example` to `local.env` and fill it in):

```bash
tools/tests/remote.sh 8.17.3
```

GitHub Actions runs the same script on GitHub's own machines (see "GitHub Actions" below).

`remote.sh` copies this checkout (with its commit id) into that version's Kibana source tree on
the build server, runs `matrix.sh` there and fetches the run into `tools/tests/runs/<version>/`
(ignored by git). Exit status 0 only when every layer passed. Commit first: a run of uncommitted
changes is marked `-dirty` and proves nothing about a commit.

### Many versions

1. `prepare.sh <dir> <versions…>` (on the server, as root) clones and bootstraps the Kibana source
   trees one after the other, with low priority. It can take hours on hard disks.
2. `queue.sh <queue dir> <versions…>` (on the server, detached) tests one commit on every version.
   It needs no connection to the developer machine, goes on after a failure, waits for trees still
   being prepared and stops a check after 3 hours. Results are in `<queue dir>/events.log`.
   `touch <queue dir>/stop` ends it after the current version. A server restart ends it.
3. `all.sh <versions>` does the same from the developer machine, which must stay connected.

Test the first and the last patch of every Kibana minor: both found problems the other did not
have. Patches in between count as compatible but are not tested. Look at the screenshots too:
Playwright scrolls to what it clicks, so a button below the window is not a failure by itself.

Do not deploy or restart another Kibana on the same server while a check is running.

### Workflows step (9.5 and later)

`workflow_stack.sh <kibana version> <plugin zip>` (on the server) starts a temporary stack, turns
on the Elasticsearch trial license of that cluster, adds the web logs sample data and runs
`workflow_test.py --alert` with the mock model. It is not part of the release check: run it for
each release that supports 9.5.

## What counts as a pass

The rules are in `verdict.py` and tested by `selftest/`. A layer passes only on proof that it ran
to its end: a crash, an empty log or a missing result is a failure.

- **Type check:** runs without the incremental cache, with exactly the Node of that Kibana tree's
  `.nvmrc`, as the owner of that tree (like jest and the build). It must end normally and list
  every plugin source file. Errors in Kibana's own files are ignored, errors in plugin files or in the configuration are not.
- **Build:** no `ERROR` line, and the zip must hold the browser code. Kibana's build can report
  success without it (see `quiet_build.cjs`).
- **Kibana log:** must hold Kibana log lines, and no error line of the plugin.
- **The run:** every layer of its kind must have passed. Only a run without `--stage` and `--only`
  is a full release check and says "ALL PASS".

One run at a time per machine (exit status 75 when another one is going).

```bash
python3 -m unittest discover -s tools/tests/selftest   # tests of the check itself
python3 tools/ci/static_checks.py                      # versions, private content, language
```

## Layers

| # | Layer | What it proves | Where |
|---|---|---|---|
| 1 | Type check, unit tests | the plugin compiles against this Kibana version; its logic (jest, scripted model) | `matrix.sh` in the Kibana source tree |
| – | Build | the plugin zip for this version | `plugin_helpers build` |
| – | Stack | the zip installs and starts on the official Kibana image of this version | `stack/` |
| 2 | API checks | chat turns, evidence, time fields, charts of evidence, dashboard panels of every type, the data-aware window, chart selections reaching the model, masking, a read-only user, nothing changed in Kibana | `api_test.py` |
| 3 | Browser checks | charts really render (at a usable size), clicks and brushes only add selection chips (no action menu, no filter, no time change on the page), the next question carries them, links carry the window, the panel menu entry and live chart data work, the app fits the window, every icon is drawn, no uncaught page errors | `ui/ui_test.py` (headless Chromium) |
| – | Kibana log | no error of the plugin in the Kibana log during the run | `matrix.sh` |

The report (`report.md`) lists every layer, every failed check with its detail, the test data and
the screenshots. A run's directory also keeps all logs, the mock model's requests and the exported
test objects.

## The test stack

`stack/stack.sh up <version> <zip>` starts, on 127.0.0.1 only (no domain, nothing exposed):

- Elasticsearch of that version (security on, basic license, 1 GB heap, data in memory: waits on busy
  hard disks made requests time out)
- Kibana of that version with the plugin zip installed (image `tt-kibana:<version>-<zip checksum>`)
- the mock model (`mock_model/server.py`)

Ports are `<base>+200` (Elasticsearch), `<base>+601` (Kibana) and `<base>+80` (mock), base 19000 by
default. Passwords and keys are generated per stack into `$TT_HOME/<version>/secrets.env` (mode 600)
and never printed. `stack.sh down <version>` removes containers and data; `matrix.sh` does it after
every run unless `--keep` is given (to look at a failure in a browser through an ssh tunnel).

## The mock model

Answers in the OpenAI chat format. The question picks a script with a marker such as
`[tt:evidence_chart]` or `[tt:panel dashboard=tt-dash-web panel="Requests over time"]`, so the same
question always makes the same tool calls: the checks test the plugin, not a model. Every request is
logged (`mock/requests.jsonl`), so checks can assert what the model was sent (e.g. no e-mail address
with masking on, the chart selections in the prompt). Scenarios are listed at the top of
`mock_model/server.py`.

Real models are not part of the release check: their answers vary. Use the real-model scripts of
this folder (`echo_test.py`, `models_test.py`, `workflow_test.py`) against a test cluster to judge answer quality.

## Test data

`seed/seed.py` creates, anchored at the time of seeding:

| Data | Time field | Time span | Purpose |
|---|---|---|---|
| `tt-web-live` | `@timestamp` | the last 7 days up to now | live data; synthetic e-mail addresses (masking); a 503 burst on web-3 two days ago |
| `tt-orders-stopped` | `event.created` | 30 days that ended 2 days ago | data that stopped; a time field that is not `@timestamp` |
| `tt-shapes-history` | `observed_at` | 2025-11-30 – 2025-12-06 | historical data only |

and two dashboards with every panel type the plugin shows (Lens by value and by reference, Lens
ES|QL, donut, classic visualization, markdown), a role and a read-only user `tt_analyst`.
`seed/configure.py` starts the plugin's 30-day trial and makes the mock model the default.

The seed also exports its objects to `out/seed-objects.ndjson` with their migration versions; newer
Kibana versions can import that file. Copies of real data (e.g. from a production cluster) belong
in the same place: export the indices and saved objects once, then load them into every stack.

## GitHub Actions

| Workflow | When | What |
|---|---|---|
| `checks.yml` | pull request, push to `main` | static checks, self tests, shellcheck, actionlint |
| `release-check.yml` | pull request, push to `main` (primary version); by hand for one version, `full` or `all` | `matrix.sh --stage build`, then `--stage stack` with the zip it built |
| `release.yml` | tag `v<plugin version>` on `main` | checks, the build of every version, the stack checks of the `full` versions, then **one draft** release: a zip per Kibana version, `SHA256SUMS`, `manifest.json` (`tools/ci/release_files.py`) |
| `release-add.yml` | by hand, from a release tag, with one Kibana version | the build and stack checks of that version with the tag's code, then its zip is added to that release and `SHA256SUMS` / `manifest.json` are updated (`release_files.py --add`); no new plugin version needed |
| `kibana-watch.yml` | weekly, by hand | lists Kibana releases without a zip (`tools/ci/kibana_watch.py`) in one issue: new patches go through `release-add.yml`, new minors need porting |

`versions.json`: `kibana` lists every Kibana version a release has a zip for, `full` the ones that
also get the stack checks (the first and the last patch of every minor; `all.sh full` runs them on a
build server). Add a version to `kibana` when it is released (after adding its zip to the current release with `release-add.yml`), and move the last patch of `full` along.
Any version missing or failing stops the release. Testing another version by hand needs no entry.

Pull requests can come from anyone once the repository is public, so: only GitHub's own machines
(never a self-hosted runner), `pull_request` (never `pull_request_target`), a read-only token, no
secrets, actions pinned to a commit. Only the jobs that create or change a release can write, and they
run no code of the repository (`kibana-watch.yml` may only write issues). In the branch protection of `main`, require "Static checks" and
"Release check result".

## Ports to other Kibana versions

See `kibana_touchpoints.md`: the Kibana APIs the plugin depends on, and `touchpoints.sh` to see
which of them changed between two versions before porting.

## Files

| File | |
|---|---|
| `remote.sh`, `local.env.example` | run the check of one version on a build server from a developer machine |
| `prepare.sh`, `queue.sh`, `all.sh` | Kibana source trees, and the check of many versions |
| `workflow_stack.sh`, `workflow_test.py` | the Workflows step on a temporary stack |
| `quiet_build.cjs` | loaded into the plugin build (see its comment) |
| `matrix.sh`, `env.sh` | the check of one version (on a build server or in GitHub Actions) |
| `verdict.py`, `selftest/` | the pass/fail rules and their tests |
| `versions.json` | the Kibana versions of a release, and those with the full checks |
| `report.py` | `report.md` of a run |
| `stack/` | temporary test stack (compose file, Kibana image with the plugin, start/stop) |
| `seed/` | test data, Kibana objects, plugin set-up |
| `mock_model/` | scripted model |
| `lib.py` | HTTP helpers and check counting shared by all scripts |
| `api_test.py` | API checks |
| `ui/` | browser checks and their image |
| `kibana_touchpoints.md`, `touchpoints.sh` | Kibana APIs the plugin uses, and what changed between versions |
