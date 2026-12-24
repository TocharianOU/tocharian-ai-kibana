/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Two built-in Kibana dashboards over the audit data stream: activity (audit)
 * and usage & cost. Installed into the current space with the user's saved
 * objects client, with fixed ids so a reinstall updates them in place.
 */

import type { SavedObjectsClientContract } from '@kbn/core/server';
import type { Lang } from '../../common/i18n';

export const DATA_VIEW_ID = 'tocharian-ai-audit';
export const AUDIT_DASHBOARD_ID = 'tocharian-ai-audit-dashboard';
export const USAGE_DASHBOARD_ID = 'tocharian-ai-usage-dashboard';
const SEARCH_ID = 'tocharian-ai-audit-events';
const EVENT_FIELD = 'tocharian_ai.event';

const T = {
  en: {
    auditTitle: 'Tocharian AI · Audit',
    auditDesc: 'Who uses Tocharian AI, which data was queried, which writes and Kibana actions were confirmed. Data: .kibana-tocharian-ai-audit.',
    usageTitle: 'Tocharian AI · Usage & cost',
    usageDesc: 'Questions, model token usage, estimated cost and response time by user, model and run type.',
    dv: 'Tocharian AI audit records',
    events: 'Tocharian AI audit events',
    asks: 'Questions',
    eventCount: 'Events',
    queries: 'Queries',
    users: 'Users',
    writes: 'Confirmed changes',
    failures: 'Failures',
    overTime: 'Activity over time (by event)',
    byUser: 'Questions by user',
    byDataset: 'Most queried datasets',
    changes: 'Confirmed writes and Kibana actions',
    masked: 'Masked values',
    tokens: 'Total tokens',
    cost: 'Estimated cost (USD)',
    avgMs: 'Average time (ms)',
    llmCalls: 'Model calls',
    tokensOverTime: 'Token usage over time (by model)',
    perUser: 'Usage by user',
    byKind: 'Run type',
    user: 'User',
    dataset: 'Dataset',
    action: 'Event',
    model: 'Model',
    kind: 'Type',
    target: 'Target',
    tokensIn: 'Input tokens',
    tokensOut: 'Output tokens',
    time: 'Time',
  },
};

type Col = Record<string, unknown>;
const ASK = 'event.action : "tocharian_ai.ask"';
const CHANGE = 'event.action : ("tocharian_ai.write_confirmed" or "tocharian_ai.kibana_action")';

const count = (label: string, filter?: string): Col => ({
  label,
  customLabel: true,
  dataType: 'number',
  operationType: 'count',
  isBucketed: false,
  scale: 'ratio',
  sourceField: '___records___',
  params: { emptyAsNull: false },
  ...(filter ? { filter: { query: filter, language: 'kuery' } } : {}),
});
const metric = (op: 'sum' | 'average' | 'unique_count' | 'max', field: string, label: string, decimals = 0, filter?: string): Col => ({
  label,
  customLabel: true,
  dataType: 'number',
  operationType: op,
  isBucketed: false,
  scale: 'ratio',
  sourceField: field,
  params: { emptyAsNull: false, format: { id: 'number', params: { decimals } } },
  ...(filter ? { filter: { query: filter, language: 'kuery' } } : {}),
});
const dateHist = (): Col => ({
  label: '@timestamp',
  dataType: 'date',
  operationType: 'date_histogram',
  sourceField: '@timestamp',
  isBucketed: true,
  scale: 'interval',
  params: { interval: 'auto', includeEmptyRows: true, dropPartials: false },
});
const terms = (field: string, label: string, orderBy: string, size = 10): Col => ({
  label,
  customLabel: true,
  dataType: 'string',
  operationType: 'terms',
  scale: 'ordinal',
  sourceField: field,
  isBucketed: true,
  params: {
    size,
    orderBy: { type: 'column', columnId: orderBy },
    orderDirection: 'desc',
    otherBucket: false,
    missingBucket: false,
    parentFormat: { id: 'terms' },
    include: [],
    exclude: [],
    includeIsRegex: false,
    excludeIsRegex: false,
  },
});

interface Panel {
  json: Record<string, unknown>;
  refs: Array<{ type: string; id: string; name: string }>;
}

let seq = 0;
function lensPanel(
  grid: { x: number; y: number; w: number; h: number },
  title: string,
  visualizationType: string,
  columns: Record<string, Col>,
  visualization: (layerId: string) => Record<string, unknown>,
  filter?: string
): Panel {
  const panelIndex = `p${++seq}`;
  const layerId = `l${seq}`;
  const refName = `indexpattern-datasource-layer-${layerId}`;
  return {
    json: {
      type: 'lens',
      panelIndex,
      gridData: { ...grid, i: panelIndex },
      title,
      embeddableConfig: {
        enhancements: {},
        // metric tiles carry their own label
        ...(visualizationType === 'lnsMetric' ? { hidePanelTitles: true } : {}),
        attributes: {
          title,
          description: '',
          visualizationType,
          type: 'lens',
          references: [{ type: 'index-pattern', id: DATA_VIEW_ID, name: refName }],
          state: {
            visualization: visualization(layerId),
            // a panel-wide filter, so tables only list matching rows
            query: { query: filter ?? '', language: 'kuery' },
            filters: [],
            datasourceStates: {
              // Lens expects bucket columns before metric columns
              formBased: {
                layers: {
                  [layerId]: {
                    columns,
                    columnOrder: [...Object.keys(columns).filter((k) => columns[k].isBucketed), ...Object.keys(columns).filter((k) => !columns[k].isBucketed)],
                    incompleteColumns: {},
                    sampling: 1,
                  },
                },
              },
            },
            internalReferences: [],
            adHocDataViews: {},
          },
        },
      },
    },
    refs: [{ type: 'index-pattern', id: DATA_VIEW_ID, name: `${panelIndex}:${refName}` }],
  };
}

const metricViz = (accessor: string) => (layerId: string) => ({ layerId, layerType: 'data', metricAccessor: accessor });
const tableViz = (ids: string[]) => (layerId: string) => ({ layerId, layerType: 'data', columns: ids.map((columnId) => ({ columnId })) });
const barViz = (x: string, y: string[], split?: string) => (layerId: string) => ({
  legend: { isVisible: true, position: 'right', legendSize: 'large' },
  valueLabels: 'hide',
  preferredSeriesType: 'bar_stacked',
  fittingFunction: 'None',
  layers: [{ layerId, accessors: y, position: 'top', seriesType: 'bar_stacked', showGridlines: false, layerType: 'data', xAccessor: x, ...(split ? { splitAccessor: split } : {}) }],
});
const donutViz = (group: string, m: string) => (layerId: string) => ({
  shape: 'donut',
  layers: [{ layerId, primaryGroups: [group], metrics: [m], numberDisplay: 'percent', categoryDisplay: 'default', legendDisplay: 'default', nestedLegend: false, layerType: 'data' }],
});

function dashboardAttrs(title: string, description: string, panels: Panel[]) {
  return {
    attributes: {
      title,
      description,
      panelsJSON: JSON.stringify(panels.map((p) => p.json)),
      optionsJSON: JSON.stringify({ useMargins: true, syncColors: false, syncCursor: true, syncTooltips: false, hidePanelTitles: false }),
      timeRestore: true,
      timeFrom: 'now-30d',
      timeTo: 'now',
      refreshInterval: { pause: true, value: 60000 },
      kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ query: { query: '', language: 'kuery' }, filter: [] }) },
    },
    references: panels.flatMap((p) => p.refs),
  };
}

export async function installDashboards(so: SavedObjectsClientContract, dataStream: string, lang: Lang, spacePrefix: string) {
  void lang;
  const t = T.en;
  seq = 0;

  await so.create(
    'index-pattern',
    {
      title: dataStream,
      name: t.dv,
      timeFieldName: '@timestamp',
      allowNoIndex: true,
      allowHidden: true,
      // event names without the "tocharian_ai." prefix, so chart legends stay readable
      runtimeFieldMap: JSON.stringify({
        [EVENT_FIELD]: {
          type: 'keyword',
          script: {
            source: "def a = doc['event.action']; if (a.size() > 0) { String v = a.value; emit(v.startsWith('tocharian_ai.') ? v.substring(13) : v); }",
          },
        },
      }),
    },
    { id: DATA_VIEW_ID, overwrite: true }
  );

  await so.create(
    'search',
    {
      title: t.events,
      description: '',
      columns: ['user.name', 'event.action', 'event.outcome', 'tocharian_ai.target', 'tocharian_ai.tool', 'tocharian_ai.detail'],
      sort: [['@timestamp', 'desc']],
      grid: {},
      hideChart: false,
      isTextBasedQuery: false,
      timeRestore: false,
      kibanaSavedObjectMeta: {
        searchSourceJSON: JSON.stringify({ query: { query: '', language: 'kuery' }, filter: [], indexRefName: 'kibanaSavedObjectMeta.searchSourceJSON.index' }),
      },
    },
    { id: SEARCH_ID, overwrite: true, references: [{ type: 'index-pattern', id: DATA_VIEW_ID, name: 'kibanaSavedObjectMeta.searchSourceJSON.index' }] }
  );

  // ---------- audit ----------
  const audit: Panel[] = [
    lensPanel({ x: 0, y: 0, w: 12, h: 7 }, t.asks, 'lnsMetric', { m: count(t.asks, ASK) }, metricViz('m')),
    lensPanel({ x: 12, y: 0, w: 12, h: 7 }, t.users, 'lnsMetric', { m: metric('unique_count', 'user.name', t.users, 0, ASK) }, metricViz('m')),
    lensPanel({ x: 24, y: 0, w: 12, h: 7 }, t.writes, 'lnsMetric', { m: count(t.writes, CHANGE) }, metricViz('m')),
    lensPanel({ x: 36, y: 0, w: 12, h: 7 }, t.failures, 'lnsMetric', { m: count(t.failures, 'event.outcome : "failure"') }, metricViz('m')),
    lensPanel(
      { x: 0, y: 7, w: 48, h: 12 },
      t.overTime,
      'lnsXY',
      { x: dateHist(), m: count(t.eventCount), s: terms(EVENT_FIELD, t.action, 'm', 8) },
      barViz('x', ['m'], 's')
    ),
    lensPanel({ x: 0, y: 19, w: 16, h: 13 }, t.byUser, 'lnsDatatable', { u: terms('user.name', t.user, 'm', 20), m: count(t.asks) }, tableViz(['u', 'm']), ASK),
    lensPanel(
      { x: 16, y: 19, w: 16, h: 13 },
      t.byDataset,
      'lnsDatatable',
      { d: terms('tocharian_ai.target', t.dataset, 'm', 20), m: count(t.queries) },
      tableViz(['d', 'm']),
      'event.action : "tocharian_ai.tool_call"'
    ),
    lensPanel(
      { x: 32, y: 19, w: 16, h: 13 },
      t.changes,
      'lnsDatatable',
      { u: terms('user.name', t.user, 'm', 20), a: terms('tocharian_ai.target', t.target, 'm', 20), m: count(t.writes) },
      tableViz(['u', 'a', 'm']),
      CHANGE
    ),
  ];
  const eventsPanel: Panel = {
    json: { type: 'search', panelIndex: 'events', gridData: { x: 0, y: 32, w: 48, h: 18, i: 'events' }, title: t.events, embeddableConfig: { enhancements: {} }, panelRefName: 'panel_events' },
    refs: [{ type: 'search', id: SEARCH_ID, name: 'panel_events' }],
  };
  const a = dashboardAttrs(t.auditTitle, t.auditDesc, [...audit, eventsPanel]);
  await so.create('dashboard', a.attributes, { id: AUDIT_DASHBOARD_ID, overwrite: true, references: a.references });

  // ---------- usage & cost ----------
  const usage: Panel[] = [
    lensPanel({ x: 0, y: 0, w: 10, h: 7 }, t.asks, 'lnsMetric', { m: count(t.asks, ASK) }, metricViz('m')),
    lensPanel({ x: 10, y: 0, w: 10, h: 7 }, t.tokens, 'lnsMetric', { m: metric('sum', 'tocharian_ai.tokens.total', t.tokens) }, metricViz('m')),
    lensPanel({ x: 20, y: 0, w: 10, h: 7 }, t.cost, 'lnsMetric', { m: metric('sum', 'tocharian_ai.cost_usd', t.cost, 4) }, metricViz('m')),
    lensPanel({ x: 30, y: 0, w: 9, h: 7 }, t.avgMs, 'lnsMetric', { m: metric('average', 'tocharian_ai.duration_ms', t.avgMs, 0, ASK) }, metricViz('m')),
    lensPanel({ x: 39, y: 0, w: 9, h: 7 }, t.masked, 'lnsMetric', { m: metric('sum', 'tocharian_ai.masked_values', t.masked) }, metricViz('m')),
    lensPanel(
      { x: 0, y: 7, w: 32, h: 13 },
      t.tokensOverTime,
      'lnsXY',
      { x: dateHist(), m: metric('sum', 'tocharian_ai.tokens.total', t.tokens), s: terms('tocharian_ai.model', t.model, 'm', 6) },
      barViz('x', ['m'], 's')
    ),
    lensPanel({ x: 32, y: 7, w: 16, h: 13 }, t.byKind, 'lnsPie', { g: terms('tocharian_ai.kind', t.kind, 'm', 5), m: count(t.asks, ASK) }, donutViz('g', 'm')),
    lensPanel(
      { x: 0, y: 20, w: 48, h: 14 },
      t.perUser,
      'lnsDatatable',
      {
        u: terms('user.name', t.user, 'q', 50),
        q: count(t.asks),
        i: metric('sum', 'tocharian_ai.tokens.input', t.tokensIn),
        o: metric('sum', 'tocharian_ai.tokens.output', t.tokensOut),
        c: metric('sum', 'tocharian_ai.cost_usd', t.cost, 4),
        d: metric('average', 'tocharian_ai.duration_ms', t.avgMs, 0),
      },
      tableViz(['u', 'q', 'i', 'o', 'c', 'd']),
      ASK
    ),
  ];
  const u = dashboardAttrs(t.usageTitle, t.usageDesc, usage);
  await so.create('dashboard', u.attributes, { id: USAGE_DASHBOARD_ID, overwrite: true, references: u.references });

  return {
    audit: `${spacePrefix}/app/dashboards#/view/${AUDIT_DASHBOARD_ID}`,
    usage: `${spacePrefix}/app/dashboards#/view/${USAGE_DASHBOARD_ID}`,
  };
}

export async function dashboardsInstalled(so: SavedObjectsClientContract) {
  try {
    const r = await so.bulkGet([
      { type: 'dashboard', id: AUDIT_DASHBOARD_ID },
      { type: 'dashboard', id: USAGE_DASHBOARD_ID },
    ]);
    return (r.saved_objects as any[]).every((o) => !o.error);
  } catch {
    return false;
  }
}
