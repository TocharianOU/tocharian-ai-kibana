#!/usr/bin/env python3
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# Test data for a temporary test stack (never a shared cluster: it deletes and recreates the tt-*
# indices and objects). Deterministic: the same seed gives the same documents, anchored at the
# time of seeding.
#
# Data (three kinds of time behaviour):
#   tt-web-live        web requests, @timestamp, the last 7 days up to now (always data in "last 15 minutes");
#                      user.email holds synthetic addresses (masking); a 503 burst on web-3 two days ago
#   tt-orders-stopped  orders, time field event.created (not @timestamp), 30 days that ended 2 days ago
#   tt-shapes-history  observations, time field observed_at, the week 2025-11-30 .. 2025-12-06 only
# Kibana objects (fixed ids): data views, two dashboards with every panel type the plugin shows
# (Lens by value and by reference, Lens ES|QL, donut, classic visualization, markdown), a role
# and a read-only user tt_analyst.
# Writes <STACK_DIR>/seed.json (anchor time, extents, ids) and <STACK_DIR>/seed.env (analyst login,
# mode 600), and exports the objects to <STACK_DIR>/out/seed-objects.ndjson (with their migration
# versions: newer Kibana versions can import that file instead of this script's 8.17 shapes).
#
# usage: STACK_ENV=<stack.env> seed.py
import base64, datetime as dt, json, os, random, sys, time, urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from lib import random_password, target  # noqa: E402

T = target(sys.argv)
STACK_DIR = os.environ.get('STACK_DIR') or '.'
UTC = dt.timezone.utc
NOW = dt.datetime.now(UTC).replace(second=0, microsecond=0)
iso = lambda d: d.strftime('%Y-%m-%dT%H:%M:%S.000Z')
rnd = random.Random(7)


def must(what, res, ok=(200, 201)):
    st, r = res
    if st not in ok:
        sys.exit(f'seed: {what} failed: {st} {str(r)[:500]}')
    return r


# ------------------------------------------------------------------ data
HOSTS = ['web-1', 'web-2', 'web-3', 'web-4', 'web-5']
PATHS = ['/', '/login', '/cart', '/checkout', '/search', '/api/items', '/api/orders']
COUNTRIES = ['EE', 'DE', 'FI', 'SE', 'FR', 'NL']
SHAPES = ['circle', 'square', 'triangle']
COLORS = ['red', 'green', 'blue']

INDICES = {
    'tt-web-live': {
        '@timestamp': {'type': 'date'}, 'host.name': {'type': 'keyword'}, 'http.response.status_code': {'type': 'integer'},
        'url.path': {'type': 'keyword'}, 'http.response.bytes': {'type': 'long'}, 'client.ip': {'type': 'ip'},
        'user.email': {'type': 'keyword'}, 'message': {'type': 'text'},
    },
    'tt-orders-stopped': {
        'event.created': {'type': 'date'}, 'order.id': {'type': 'keyword'}, 'customer.country': {'type': 'keyword'}, 'order.amount': {'type': 'double'},
    },
    'tt-shapes-history': {
        'observed_at': {'type': 'date'}, 'shape.kind': {'type': 'keyword'}, 'shape.size': {'type': 'double'}, 'shape.color': {'type': 'keyword'},
    },
}


def nest(flat):
    """{"a.b": {...}} → mapping properties"""
    props = {}
    for k, v in flat.items():
        cur = props
        parts = k.split('.')
        for p in parts[:-1]:
            cur = cur.setdefault(p, {'properties': {}})['properties']
        cur[parts[-1]] = v
    return props


def web_docs():
    start = NOW - dt.timedelta(days=7)
    t = start
    spike_from, spike_to = NOW - dt.timedelta(days=2, hours=1), NOW - dt.timedelta(days=2)
    while t <= NOW - dt.timedelta(minutes=1):
        for h in HOSTS:
            status = 200 if rnd.random() > 0.06 else rnd.choice([404, 500])
            if h == 'web-3' and spike_from <= t < spike_to:
                status = 503
            yield {'@timestamp': iso(t), 'host.name': h, 'http.response.status_code': status, 'url.path': rnd.choice(PATHS),
                   'http.response.bytes': rnd.randint(200, 90000), 'client.ip': f'10.0.{rnd.randint(0, 9)}.{rnd.randint(1, 254)}',
                   'user.email': f'user{rnd.randint(1, 40)}@example.test', 'message': f'GET {rnd.choice(PATHS)} {status}'}
        t += dt.timedelta(minutes=10)
    # the newest minute, so "last 15 minutes" always has data
    for h in HOSTS:
        yield {'@timestamp': iso(NOW - dt.timedelta(seconds=30)), 'host.name': h, 'http.response.status_code': 200, 'url.path': '/', 'http.response.bytes': 1000,
               'client.ip': '10.0.0.1', 'user.email': 'user1@example.test', 'message': 'GET / 200'}


def order_docs():
    end = (NOW - dt.timedelta(days=2)).replace(minute=0)
    t = end - dt.timedelta(days=30)
    n = 0
    while t <= end:
        for _ in range(2):
            n += 1
            yield {'event.created': iso(t), 'order.id': f'o-{n:05d}', 'customer.country': rnd.choice(COUNTRIES), 'order.amount': round(rnd.uniform(5, 400), 2)}
        t += dt.timedelta(hours=1)


SHAPES_FROM = dt.datetime(2025, 11, 30, tzinfo=UTC)
SHAPES_TO = dt.datetime(2025, 12, 6, 23, tzinfo=UTC)


def shape_docs():
    t = SHAPES_FROM
    while t <= SHAPES_TO:
        for k in SHAPES:
            yield {'observed_at': iso(t), 'shape.kind': k, 'shape.size': round(rnd.uniform(1, 10) + SHAPES.index(k) * 3, 2), 'shape.color': rnd.choice(COLORS)}
        t += dt.timedelta(hours=1)


def bulk(index, docs):
    lines, count = [], 0
    def flush():
        if not lines:
            return
        body = ('\n'.join(lines) + '\n').encode()
        req = urllib.request.Request(f'{T.es}/_bulk?refresh=wait_for', data=body, method='POST', headers={
            'content-type': 'application/x-ndjson', 'authorization': 'Basic ' + base64.b64encode(f'{T.admin[0]}:{T.admin[1]}'.encode()).decode()})
        with urllib.request.urlopen(req, context=T.ctx, timeout=120) as res:
            r = json.loads(res.read())
        if r.get('errors'):
            bad = next(i for i in r['items'] if i['index'].get('error'))
            sys.exit(f'seed: bulk into {index} failed: {bad}')
        lines.clear()
    for d in docs:
        lines.append(json.dumps({'index': {'_index': index}}))
        lines.append(json.dumps(d))
        count += 1
        if len(lines) >= 4000:
            flush()
    flush()
    return count


def extent(index, field):
    r = must(f'extent {index}', T.es_call('POST', f'/{index}/_search', {'size': 0, 'aggs': {'min': {'min': {'field': field}}, 'max': {'max': {'field': field}}}}))
    return r['aggregations']['min']['value_as_string'], r['aggregations']['max']['value_as_string']


# ------------------------------------------------------------------ Kibana objects
DV = {'tt-web-live': ('dv-tt-web', '@timestamp'), 'tt-orders-stopped': ('dv-tt-orders', 'event.created'), 'tt-shapes-history': ('dv-tt-shapes', 'observed_at')}


def so(type_, id_, attributes, references=()):
    must(f'{type_} {id_}', T.call('POST', f'/api/saved_objects/{type_}/{id_}?overwrite=true', {'attributes': attributes, 'references': list(references)}))


def lens_form(title, layer, index, columns, order, viz, chart_type='lnsXY'):
    """Lens by value on a saved data view (formBased). Returns (attributes, references inside them)."""
    dv = DV[index][0]
    refs = [{'type': 'index-pattern', 'id': dv, 'name': f'indexpattern-datasource-layer-{layer}'}]
    return {
        'title': title, 'description': '', 'visualizationType': chart_type, 'type': 'lens', 'references': refs,
        'state': {
            'visualization': viz, 'query': {'query': '', 'language': 'kuery'}, 'filters': [],
            'datasourceStates': {'formBased': {'layers': {layer: {'columns': columns, 'columnOrder': order, 'incompleteColumns': {}, 'sampling': 1}}}},
            'internalReferences': [], 'adHocDataViews': {},
        },
    }, refs


def date_col(field):
    return {'label': field, 'dataType': 'date', 'operationType': 'date_histogram', 'sourceField': field, 'isBucketed': True, 'scale': 'interval',
            'params': {'interval': 'auto', 'includeEmptyRows': True, 'dropPartials': False}}


def terms_col(field, size, metric, other=False, num=False):
    return {'label': f'Top {size} values of {field}', 'dataType': 'number' if num else 'string', 'operationType': 'terms', 'scale': 'ordinal', 'sourceField': field, 'isBucketed': True,
            'params': {'size': size, 'orderBy': {'type': 'column', 'columnId': metric}, 'orderDirection': 'desc', 'otherBucket': other, 'missingBucket': False,
                       'parentFormat': {'id': 'terms'}, 'include': [], 'exclude': [], 'includeIsRegex': False, 'excludeIsRegex': False}}


COUNT = {'label': 'Count of records', 'dataType': 'number', 'operationType': 'count', 'isBucketed': False, 'scale': 'ratio', 'sourceField': '___records___', 'params': {'emptyAsNull': False}}


def xy(layer, x, y, split=None, series='bar_stacked'):
    return {'legend': {'isVisible': True, 'position': 'right'}, 'valueLabels': 'hide', 'preferredSeriesType': series, 'fittingFunction': 'None',
            'axisTitlesVisibilitySettings': {'x': True, 'yLeft': True, 'yRight': True},
            'layers': [{'layerId': layer, 'accessors': y, 'position': 'top', 'seriesType': series, 'showGridlines': False, 'layerType': 'data', 'xAccessor': x,
                        **({'splitAccessor': split} if split else {})}]}


def lens_esql(title, layer, esql, columns, viz, chart_type='lnsXY', time_field='@timestamp', pattern='tt-web-live'):
    ad = f'tt-esql-{pattern}'
    return {
        'title': title, 'description': '', 'visualizationType': chart_type, 'type': 'lens', 'references': [],
        'state': {
            'visualization': viz, 'query': {'esql': esql}, 'filters': [],
            'datasourceStates': {'textBased': {'layers': {layer: {'index': ad, 'query': {'esql': esql}, 'columns': columns, 'timeField': time_field}}}},
            'internalReferences': [{'type': 'index-pattern', 'id': ad, 'name': f'textBasedLanguages-datasource-layer-{layer}'}],
            'adHocDataViews': {ad: {'id': ad, 'title': pattern, 'name': pattern, 'timeFieldName': time_field, 'sourceFilters': [], 'fieldFormats': {}, 'runtimeFieldMap': {},
                                    'fieldAttrs': {}, 'allowNoIndex': False, 'allowHidden': False, 'type': 'esql'}},
        },
    }


def panel(idx, type_, grid, title, cfg=None, ref_name=None):
    p = {'type': type_, 'panelIndex': idx, 'gridData': {**grid, 'i': idx}, 'title': title, 'embeddableConfig': {'enhancements': {}, **(cfg or {})}}
    if ref_name:
        p['panelRefName'] = ref_name
    return p


def dashboard(id_, title, panels, refs, description=''):
    so('dashboard', id_, {
        'title': title, 'description': description, 'timeRestore': False, 'version': 1,
        'optionsJSON': json.dumps({'useMargins': True, 'syncColors': False, 'syncCursor': True, 'syncTooltips': False, 'hidePanelTitles': False}),
        'panelsJSON': json.dumps(panels),
        'kibanaSavedObjectMeta': {'searchSourceJSON': json.dumps({'query': {'query': '', 'language': 'kuery'}, 'filter': []})},
    }, refs)


def seed_objects():
    for index, (id_, tf) in DV.items():
        so('index-pattern', id_, {'title': index, 'name': index, 'timeFieldName': tf})

    # classic visualization (by reference): top paths table
    so('visualization', 'tt-vis-paths', {
        'title': 'Top paths (classic)', 'description': '', 'uiStateJSON': '{}', 'version': 1,
        'visState': json.dumps({'title': 'Top paths (classic)', 'type': 'table', 'aggs': [
            {'id': '1', 'enabled': True, 'type': 'count', 'params': {}, 'schema': 'metric'},
            {'id': '2', 'enabled': True, 'type': 'terms', 'schema': 'bucket', 'params': {'field': 'url.path', 'orderBy': '1', 'order': 'desc', 'size': 5, 'otherBucket': False, 'missingBucket': False}}],
            'params': {'perPage': 10, 'showPartialRows': False, 'showMetricsAtAllLevels': False, 'showTotal': False, 'totalFunc': 'sum', 'percentageCol': ''}}),
        'kibanaSavedObjectMeta': {'searchSourceJSON': json.dumps({'query': {'query': '', 'language': 'kuery'}, 'filter': [], 'indexRefName': 'kibanaSavedObjectMeta.searchSourceJSON.index'})},
    }, [{'type': 'index-pattern', 'id': 'dv-tt-web', 'name': 'kibanaSavedObjectMeta.searchSourceJSON.index'}])

    # Lens by reference: orders per day (stopped data, time field event.created)
    attrs, refs = lens_form('Orders per day', 'LO', 'tt-orders-stopped', {'c-day': date_col('event.created'), 'c-n': COUNT}, ['c-day', 'c-n'], xy('LO', 'c-day', ['c-n'], series='bar'))
    so('lens', 'tt-lens-orders', {k: v for k, v in attrs.items() if k not in ('references', 'type')}, refs)

    # dashboard "TT Web traffic"
    time_attrs, time_refs = lens_form('Requests over time', 'LT', 'tt-web-live', {'c-time': date_col('@timestamp'), 'c-host': terms_col('host.name', 5, 'c-count'), 'c-count': COUNT},
                                      ['c-host', 'c-time', 'c-count'], xy('LT', 'c-time', ['c-count'], split='c-host'))
    donut_attrs, donut_refs = lens_form('Responses by status', 'LD', 'tt-web-live', {'c-status': terms_col('http.response.status_code', 5, 'c-n', other=True, num=True), 'c-n': COUNT}, ['c-status', 'c-n'],
                                        {'shape': 'donut', 'layers': [{'layerId': 'LD', 'primaryGroups': ['c-status'], 'metrics': ['c-n'], 'numberDisplay': 'percent', 'categoryDisplay': 'default',
                                                                        'legendDisplay': 'default', 'nestedLegend': False, 'layerType': 'data'}]}, chart_type='lnsPie')
    esql = 'FROM tt-web-live | STATS requests = COUNT(*) BY host.name | SORT host.name'
    esql_attrs = lens_esql('Requests per host (ES|QL)', 'LE', esql, [
        {'columnId': 'host.name', 'fieldName': 'host.name', 'meta': {'type': 'string', 'esType': 'keyword'}},
        {'columnId': 'requests', 'fieldName': 'requests', 'meta': {'type': 'number', 'esType': 'long'}, 'inMetricDimension': True}],
        xy('LE', 'host.name', ['requests'], series='bar'))
    panels = [
        panel('p-web-time', 'lens', {'x': 0, 'y': 0, 'w': 32, 'h': 14}, 'Requests over time', {'attributes': time_attrs}),
        panel('p-web-donut', 'lens', {'x': 32, 'y': 0, 'w': 16, 'h': 14}, 'Responses by status', {'attributes': donut_attrs}),
        panel('p-web-esql', 'lens', {'x': 0, 'y': 14, 'w': 24, 'h': 12}, 'Requests per host (ES|QL)', {'attributes': esql_attrs}),
        panel('p-web-paths', 'visualization', {'x': 24, 'y': 14, 'w': 24, 'h': 12}, 'Top paths (classic)', ref_name='panel_p-web-paths'),
        panel('p-orders', 'lens', {'x': 0, 'y': 26, 'w': 32, 'h': 12}, 'Orders per day', ref_name='panel_p-orders'),
        panel('p-web-notes', 'visualization', {'x': 32, 'y': 26, 'w': 16, 'h': 12}, 'Notes', {'savedVis': {
            'title': 'Notes', 'description': '', 'type': 'markdown', 'params': {'fontSize': 12, 'openLinksInNewTab': False, 'markdown': 'Test dashboard of the Tocharian AI test stack.'},
            'uiState': {}, 'data': {'aggs': [], 'searchSource': {}}}}),
    ]
    refs = [{**r, 'name': f'p-web-time:{r["name"]}'} for r in time_refs] + [{**r, 'name': f'p-web-donut:{r["name"]}'} for r in donut_refs] + [
        {'type': 'visualization', 'id': 'tt-vis-paths', 'name': 'p-web-paths:panel_p-web-paths'},
        {'type': 'lens', 'id': 'tt-lens-orders', 'name': 'p-orders:panel_p-orders'},
    ]
    dashboard('tt-dash-web', 'TT Web traffic', panels, refs, 'Live web data, stopped orders and every panel type.')

    # dashboard "TT Shapes history" (only historical data)
    sh_attrs, sh_refs = lens_form('Average size by shape', 'LS', 'tt-shapes-history',
                                  {'c-t': date_col('observed_at'), 'c-kind': terms_col('shape.kind', 3, 'c-avg'),
                                   'c-avg': {'label': 'Average of shape.size', 'dataType': 'number', 'operationType': 'average', 'isBucketed': False, 'scale': 'ratio', 'sourceField': 'shape.size', 'params': {'emptyAsNull': True}}},
                                  ['c-kind', 'c-t', 'c-avg'], xy('LS', 'c-t', ['c-avg'], split='c-kind', series='line'))
    dashboard('tt-dash-shapes', 'TT Shapes history', [panel('p-shapes', 'lens', {'x': 0, 'y': 0, 'w': 48, 'h': 15}, 'Average size by shape', {'attributes': sh_attrs})],
              [{**r, 'name': f'p-shapes:{r["name"]}'} for r in sh_refs], 'Data of one week in 2025 only.')


def seed_users():
    must('role', T.call('PUT', '/api/security/role/tt_analyst', {
        'elasticsearch': {'cluster': [], 'indices': [{'names': ['tt-*'], 'privileges': ['read', 'view_index_metadata']}]},
        'kibana': [{'base': [], 'feature': {'tocharianAi': ['read'], 'dashboard': ['read'], 'discover': ['read']}, 'spaces': ['*']}]}), ok=(200, 204))
    pw = random_password()
    must('user', T.es_call('PUT', '/_security/user/tt_analyst', {'password': pw, 'roles': ['tt_analyst'], 'full_name': 'TT Analyst'}))
    old = os.umask(0o077)
    with open(os.path.join(STACK_DIR, 'seed.env'), 'w') as f:
        f.write(f'ANALYST_USER=tt_analyst\nANALYST_PASS={pw}\n')
    os.umask(old)


def export_objects():
    os.makedirs(os.path.join(STACK_DIR, 'out'), exist_ok=True)
    objs = [{'type': 'dashboard', 'id': 'tt-dash-web'}, {'type': 'dashboard', 'id': 'tt-dash-shapes'}]
    st, t = T.call('POST', '/api/saved_objects/_export', {'objects': objs, 'includeReferencesDeep': True, 'excludeExportDetails': True}, raw=True)
    if st == 200:
        with open(os.path.join(STACK_DIR, 'out', 'seed-objects.ndjson'), 'w') as f:
            f.write(t)
    return st


if __name__ == '__main__':
    for index, fields in INDICES.items():
        st, r = T.es_call('DELETE', f'/{index}?ignore_unavailable=true')
        if st != 200:
            sys.exit(f'seed: delete {index} failed: {st} {r}')
        # a busy build server can take longer than the 30 s default to apply a cluster change
        body = {'settings': {'number_of_shards': 1, 'number_of_replicas': 0}, 'mappings': {'properties': nest(fields)}}
        for attempt in range(4):
            st, r = T.es_call('PUT', f'/{index}?master_timeout=120s&timeout=120s', body)
            if st in (200, 201) or attempt == 3:
                break
            time.sleep(10)
        must(f'create {index}', (st, r))
    counts = {'tt-web-live': bulk('tt-web-live', web_docs()), 'tt-orders-stopped': bulk('tt-orders-stopped', order_docs()), 'tt-shapes-history': bulk('tt-shapes-history', shape_docs())}
    seed_objects()
    seed_users()
    exported = export_objects()
    info = {
        'anchor': iso(NOW), 'counts': counts,
        'extents': {i: extent(i, DV[i][1]) for i in INDICES},
        'timeFields': {i: DV[i][1] for i in INDICES},
        'dashboards': {'web': 'tt-dash-web', 'shapes': 'tt-dash-shapes'},
        'spike': {'host': 'web-3', 'status': 503, 'from': iso(NOW - dt.timedelta(days=2, hours=1)), 'to': iso(NOW - dt.timedelta(days=2))},
        'exported': exported == 200,
    }
    with open(os.path.join(STACK_DIR, 'seed.json'), 'w') as f:
        json.dump(info, f, indent=1)
    print(f'seeded: {counts}; objects exported: {exported == 200}')
