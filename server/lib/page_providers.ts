/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Page providers: for every page of the inventory (docs/page-awareness.md),
 * the data behind the page, including what is related but not on the screen.
 * A provider is a route pattern and a list of read-only calls (Elasticsearch
 * APIs and searches, Kibana APIs, saved objects, rules / cases clients) run as
 * the current user; each result is shaped and size-limited. Calls that fail
 * (missing privilege or feature) are reported as such, never guessed.
 */

import type { ElasticsearchClient, Logger } from '@kbn/core/server';
import type { Evidence, PageContext } from '../../common';
import type { KibanaCtx } from './kibana_tools';
import { compact, esGet, stripSecrets } from './readonly_api';
import { resolveRange } from './page_objects';

interface PCtx {
  es: ElasticsearchClient;
  k?: KibanaCtx;
  page: PageContext;
  from: string;
  to: string;
  tz?: string;
  m: string[];
  secIndex: () => Promise<string[]>;
}

interface Call {
  label: string;
  /** shown as the evidence query */
  query: (c: PCtx) => string;
  run: (c: PCtx) => Promise<any>;
  shape?: (r: any, c: PCtx) => any;
  max?: number;
}

interface Provider {
  id: string;
  match: RegExp;
  title: string;
  calls: Call[];
  /** extra guidance for the model on this page */
  hint?: string;
  /** time range when the page has none (no time picker) */
  defaultRange?: string;
}

// ------------------------------------------------------------------ call builders
const fill = (s: string, c: PCtx) =>
  s
    .replace(/\{from\}/g, encodeURIComponent(c.from))
    .replace(/\{to\}/g, encodeURIComponent(c.to))
    .replace(/\{(\d)\}/g, (_, i) => encodeURIComponent(c.m[Number(i)] ?? ''));

const es = (label: string, path: string, shape?: Call['shape'], max?: number): Call => ({
  label,
  query: (c) => `GET ${fill(path, c)}`,
  run: (c) => esGet(c.es, fill(path, c)),
  shape,
  max,
});

const kb = (label: string, path: string, shape?: Call['shape'], max?: number): Call => ({
  label,
  query: (c) => `GET (Kibana) /${fill(path, c)}`,
  run: async (c) => {
    if (!c.k?.kibanaGet) throw new Error('Kibana API not available');
    return c.k.kibanaGet(fill(path, c));
  },
  shape,
  max,
});

const search = (label: string, index: string | ((c: PCtx) => Promise<string> | string), body: (c: PCtx) => any, shape?: Call['shape'], max?: number): Call => ({
  label,
  query: () => `POST ${typeof index === 'string' ? index : '<index>'}/_search`,
  run: async (c) => {
    const idx = typeof index === 'string' ? index : await index(c);
    return c.es.search({ index: idx, ignore_unavailable: true, allow_no_indices: true, expand_wildcards: ['open', 'hidden'], size: 0, timeout: '15s', ...body(c) } as any, { requestTimeout: 20000 });
  },
  shape,
  max,
});

const so = (label: string, type: string, fields: string[], perPage = 50, shape?: Call['shape']): Call => ({
  label,
  query: () => `saved objects: ${type}`,
  run: async (c) => {
    if (!c.k) throw new Error('saved objects not available');
    return c.k.so.find<any>({ type, perPage, fields, sortField: 'updated_at', sortOrder: 'desc' } as any);
  },
  shape:
    shape ??
    ((r) => ({
      total: r.total,
      items: r.saved_objects.map((o: any) => ({ id: o.id, ...Object.fromEntries(fields.map((f) => [f, o.attributes?.[f]])), updated: o.updated_at })),
    })),
});

const fn = (label: string, query: string, run: (c: PCtx) => Promise<any>, shape?: Call['shape']): Call => ({ label, query: () => query, run, shape });

// ------------------------------------------------------------------ shaping helpers
const time = (c: PCtx, field = '@timestamp') => ({ range: { [field]: { gte: c.from, lte: c.to, format: 'strict_date_optional_time' } } });
const terms = (field: string, size = 10, extra: any = {}) => ({ terms: { field, size, ...extra } });
const buckets = (a: any) => (a?.buckets ?? []).map((b: any) => ({ key: b.key_as_string ?? b.key, count: b.doc_count, ...sub(b) }));
function sub(b: any) {
  const out: any = {};
  for (const [k, v] of Object.entries<any>(b)) {
    if (k === 'key' || k === 'doc_count' || k === 'key_as_string') continue;
    if (v?.buckets) out[k] = buckets(v);
    else if (v?.value !== undefined) out[k] = typeof v.value === 'number' ? Math.round(v.value * 1000) / 1000 : v.value;
    else if (v?.values) out[k] = Object.fromEntries(Object.entries<any>(v.values).map(([p, x]) => [p, typeof x === 'number' ? Math.round(x) : x]));
    else if (v?.hits?.hits) out[k] = v.hits.hits.map((h: any) => h._source);
    else if (v?.doc_count !== undefined) out[k] = v.doc_count;
  }
  return out;
}
const aggShape = (r: any) => ({ total: r.hits?.total?.value ?? r.hits?.total, ...sub(r.aggregations ?? {}) });

/** Kibana filter objects of the page (search bar, controls, Security page filters) as query clauses. */
const pageFilterClauses = (c: PCtx) => ((c.page.filters ?? []) as any[]).map((f) => f?.query).filter((q) => q && typeof q === 'object');

const alertsAgg = (index: string, label = 'alerts in the time range (with the page filters)') =>
  search(label, index, (c) => ({
    track_total_hits: true,
    query: {
      bool: {
        filter: [time(c), ...pageFilterClauses(c)],
        // the Security alerts page hides building block alerts unless the user turns them on
        ...(index.includes('security') ? { must_not: [{ exists: { field: 'kibana.alert.building_block_type' } }] } : {}),
      },
    },
    aggs: {
      by_status: terms('kibana.alert.workflow_status', 5),
      by_severity: terms('kibana.alert.severity', 5),
      by_rule: { terms: { field: 'kibana.alert.rule.name', size: 15 }, aggs: { severity: terms('kibana.alert.severity', 3) } },
      by_host: terms('host.name', 10),
      by_user: terms('user.name', 10),
      per_day: { date_histogram: { field: '@timestamp', calendar_interval: 'day', min_doc_count: 0, ...(c.tz ? { time_zone: c.tz } : {}) } },
    },
  }), aggShape);

/** Counts over all rules (aggregation, not a page of results) plus the failing ones with their errors. */
const rulesSummary = (label: string, filter?: string) =>
  fn(label, `rules client aggregate + find failing${filter ? ` (${filter})` : ''}`, async (c) => {
    if (!c.k?.rules) throw new Error('alerting not available');
    const [agg, failing, warning]: any[] = await Promise.all([
      c.k.rules.aggregate({
        options: { ...(filter ? { filter } : {}) },
        aggs: {
          enabled: { terms: { field: 'alert.attributes.enabled' } },
          outcome: { terms: { field: 'alert.attributes.lastRun.outcome' } },
          muted: { terms: { field: 'alert.attributes.muteAll' } },
          types: { terms: { field: 'alert.attributes.alertTypeId', size: 15 } },
        },
      }),
      c.k.rules.find({ options: { perPage: 15, filter: `${filter ? `${filter} and ` : ''}alert.attributes.lastRun.outcome:failed`, fields: ['name', 'lastRun', 'executionStatus', 'enabled'] } }),
      c.k.rules.find({ options: { perPage: 10, filter: `${filter ? `${filter} and ` : ''}alert.attributes.lastRun.outcome:warning`, fields: ['name', 'lastRun'] } }),
    ]);
    return { agg, failing, warning };
  }, (r) => {
    const t = (k: string) => Object.fromEntries((r.agg?.[k]?.buckets ?? []).map((b: any) => [b.key_as_string ?? String(b.key), b.doc_count]));
    return {
      enabled: t('enabled'),
      last_run: t('outcome'),
      muted: t('muted'),
      by_type: t('types'),
      failing_total: r.failing?.total,
      failing: (r.failing?.data ?? []).map((x: any) => ({ name: x.name, id: x.id, enabled: x.enabled, error: String(x.lastRun?.outcomeMsg?.join(' ') ?? x.executionStatus?.error?.message ?? '').slice(0, 200) })),
      warnings_total: r.warning?.total,
      warnings: (r.warning?.data ?? []).map((x: any) => ({ name: x.name, message: String(x.lastRun?.outcomeMsg?.join(' ') ?? '').slice(0, 200) })),
    };
  });

const casesSummary = (owner?: string) =>
  fn('cases', 'cases client search', async (c) => {
    if (!c.k?.cases) throw new Error('cases not available');
    return c.k.cases.cases.search({ perPage: 10, page: 1, sortField: 'updatedAt', sortOrder: 'desc', ...(owner ? { owner } : {}) });
  }, (r) => ({
    total: r.total,
    open: r.count_open_cases,
    in_progress: r.count_in_progress_cases,
    closed: r.count_closed_cases,
    latest: (r.cases ?? []).map((x: any) => ({ id: x.id, title: x.title, status: x.status, severity: x.severity, alerts: x.totalAlerts, comments: x.totalComment, updated: x.updated_at })),
  }));

const secIndex = async (c: PCtx) => (await c.secIndex()).join(',');
const secTop = (label: string, filter: any[] | ((c: PCtx) => any[]), aggs: any) =>
  search(label, secIndex, (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c), ...(typeof filter === 'function' ? filter(c) : filter)] } }, aggs }), aggShape);

const mlJobsStats = es('anomaly detection jobs', '_ml/anomaly_detectors/_stats', (r) =>
  (r.jobs ?? []).map((j: any) => ({
    job: j.job_id,
    state: j.state,
    processed: j.data_counts?.processed_record_count,
    latest_record: j.data_counts?.latest_record_timestamp ? new Date(j.data_counts.latest_record_timestamp).toISOString() : null,
    missing_fields: j.data_counts?.missing_field_count || undefined,
    out_of_order: j.data_counts?.out_of_order_timestamp_count || undefined,
    memory: j.model_size_stats?.memory_status,
    categorization: j.model_size_stats?.categorization_status,
    node: j.node?.name,
    reason: j.assignment_explanation || undefined,
  }))
);
const mlDatafeeds = es('datafeeds', '_ml/datafeeds/_stats', (r) =>
  (r.datafeeds ?? []).map((d: any) => ({
    datafeed: d.datafeed_id,
    state: d.state,
    search_count: d.timing_stats?.search_count,
    avg_search_ms: d.timing_stats?.average_search_time_per_bucket_ms ? Math.round(d.timing_stats.average_search_time_per_bucket_ms) : undefined,
    exponential_avg_ms: d.timing_stats?.exponential_average_search_time_per_hour_ms ? Math.round(d.timing_stats.exponential_average_search_time_per_hour_ms) : undefined,
    running: d.running_state ? { realtime: d.running_state.real_time_configured, searching: d.running_state.search_interval } : undefined,
    reason: d.assignment_explanation || undefined,
  }))
);
const mlTopAnomalies = fn('highest anomaly records per job in the time range', 'GET _ml/anomaly_detectors/<job>/results/records?record_score=25', async (c) => {
  const stats: any = await esGet(c.es, '_ml/anomaly_detectors/_stats?filter_path=jobs.job_id,jobs.state,jobs.data_counts.latest_record_timestamp');
  const jobs = (stats.jobs ?? [])
    .sort((a: any, b: any) => (b.data_counts?.latest_record_timestamp ?? 0) - (a.data_counts?.latest_record_timestamp ?? 0))
    .slice(0, 12);
  const out: any[] = [];
  await Promise.all(
    jobs.map(async (j: any) => {
      const r: any = await esGet(
        c.es,
        `_ml/anomaly_detectors/${encodeURIComponent(j.job_id)}/results/records?start=${encodeURIComponent(c.from)}&end=${encodeURIComponent(c.to)}&record_score=25&sort=record_score&desc=true&size=3&exclude_interim=true`
      ).catch(() => ({ records: [] }));
      out.push({
        job: j.job_id,
        anomalies: r.count ?? 0,
        top: (r.records ?? []).map((x: any) => ({
          time: new Date(x.timestamp).toISOString(),
          score: Math.round(x.record_score),
          function: x.function,
          field: x.field_name,
          entity: [x.partition_field_value, x.by_field_value, x.over_field_value].filter(Boolean).join(' / ') || undefined,
          actual: x.actual,
          typical: x.typical,
        })),
      });
    })
  );
  return out.sort((a, b) => (b.top[0]?.score ?? 0) - (a.top[0]?.score ?? 0));
});
const mlNotifications = search('ML notifications (errors and warnings)', '.ml-notifications*', (c) => ({
  size: 20,
  sort: [{ timestamp: 'desc' }],
  query: { bool: { filter: [{ range: { timestamp: { gte: c.from, lte: c.to } } }, { terms: { level: ['error', 'warning'] } }] } },
}), (r) => (r.hits?.hits ?? []).map((h: any) => ({ time: new Date(h._source.timestamp).toISOString(), job: h._source.job_id, level: h._source.level, message: String(h._source.message).slice(0, 300) })));

const apmServices = search('APM services (transactions)', 'traces-apm*,apm-*', (c) => ({
  track_total_hits: true,
  query: { bool: { filter: [time(c), { term: { 'processor.event': 'transaction' } }] } },
  aggs: {
    services: {
      terms: { field: 'service.name', size: 30 },
      aggs: {
        p95_us: { percentiles: { field: 'transaction.duration.us', percents: [95] } },
        failed: { filter: { term: { 'event.outcome': 'failure' } } },
        env: terms('service.environment', 3),
        agent: terms('agent.name', 1),
      },
    },
  },
}), aggShape);

// ------------------------------------------------------------------ providers (inventory order)
const P: Provider[] = [
  // ---------- analytics
  { id: 'home', match: /^\/app\/(home|kibana_overview)/, title: 'Home', calls: [es('indices with most documents', '_cat/indices?h=index,health,docs.count,store.size&bytes=b&s=docs.count:desc&format=json', (r) => (r ?? []).filter((x: any) => !String(x.index).startsWith('.')).slice(0, 15))] },
  { id: 'dashboards-list', match: /^\/app\/dashboards(#\/list)?$/, title: 'Dashboards', calls: [so('dashboards', 'dashboard', ['title', 'description'], 50)] },
  { id: 'discover-saved', match: /^\/app\/discover#\/view\/([^/]+)/, title: 'Saved search', calls: [fn('saved search', 'saved object search', async (c) => c.k!.so.get('search', c.m[1]), (r) => ({ title: r.attributes?.title, columns: r.attributes?.columns, sort: r.attributes?.sort, search: r.attributes?.kibanaSavedObjectMeta?.searchSourceJSON }))] },
  { id: 'visualize-list', match: /^\/app\/visualize(#\/)?$/, title: 'Visualize library', calls: [so('visualizations', 'visualization', ['title', 'description'], 40), so('lens visualizations', 'lens', ['title', 'visualizationType'], 40)] },
  { id: 'lens-edit', match: /^\/app\/lens#\/edit\/([^/]+)/, title: 'Lens visualization', calls: [fn('saved Lens visualization', 'saved object lens', async (c) => c.k!.so.get('lens', c.m[1]), (r) => compact({ title: r.attributes?.title, type: r.attributes?.visualizationType, state: r.attributes?.state }, { maxArray: 15, maxDepth: 7 }))] },
  { id: 'maps-list', match: /^\/app\/maps(\/)?$/, title: 'Maps', calls: [so('maps', 'map', ['title', 'description'], 40)] },
  { id: 'map', match: /^\/app\/maps\/map\/([^/#]+)/, title: 'Map', calls: [fn('map definition', 'saved object map', async (c) => c.k!.so.get('map', c.m[1]), (r) => ({ title: r.attributes?.title, layers: (JSON.parse(r.attributes?.layerListJSON ?? '[]') as any[]).map((l) => ({ label: l.label, type: l.type, source: l.sourceDescriptor?.type, index: l.sourceDescriptor?.indexPatternId, geoField: l.sourceDescriptor?.geoField, query: l.query?.query })), mapState: compact(JSON.parse(r.attributes?.mapStateJSON ?? '{}')) }))] },
  { id: 'canvas', match: /^\/app\/canvas#\/workpad\/([^/]+)/, title: 'Canvas workpad', calls: [fn('workpad', 'saved object canvas-workpad', async (c) => c.k!.so.get('canvas-workpad', c.m[1]), (r) => ({ name: r.attributes?.name, pages: (r.attributes?.pages ?? []).map((p: any) => ({ elements: (p.elements ?? []).slice(0, 15).map((e: any) => String(e.expression).slice(0, 300)) })) }))] },
  { id: 'canvas-list', match: /^\/app\/canvas(#\/)?$/, title: 'Canvas', calls: [so('workpads', 'canvas-workpad', ['name'], 40)] },
  { id: 'graph', match: /^\/app\/graph#\/workspace\/([^/]+)/, title: 'Graph workspace', calls: [fn('workspace', 'saved object graph-workspace', async (c) => c.k!.so.get('graph-workspace', c.m[1]), (r) => compact({ title: r.attributes?.title, ws: JSON.parse(r.attributes?.wsState ?? '{}') }, { maxArray: 20 }))] },
  { id: 'graph-list', match: /^\/app\/graph(#\/home)?$/, title: 'Graph', calls: [so('graph workspaces', 'graph-workspace', ['title'], 40)] },

  // ---------- machine learning
  { id: 'ml-overview', match: /^\/app\/(ml\/(overview|jobs|notifications)?|management\/insightsAndAlerting\/jobsListLink)\/?$/, title: 'Machine Learning', defaultRange: 'now-7d', hint: 'For job and datafeed state use these results or read_api on _ml APIs; never infer job state from .ml-anomalies documents.', calls: [mlJobsStats, mlDatafeeds, mlTopAnomalies, es('data frame analytics', '_ml/data_frame/analytics/_stats?size=50', (r) => (r.data_frame_analytics ?? []).map((d: any) => ({ id: d.id, state: d.state, progress: d.progress, reason: d.failure_reason || undefined }))), es('trained models', '_ml/trained_models/_stats?size=50', (r) => (r.trained_model_stats ?? []).map((m: any) => ({ model: m.model_id, pipelines: m.pipeline_count, deployment: m.deployment_stats ? { state: m.deployment_stats.state, allocations: m.deployment_stats.allocation_status?.state, inferences: m.deployment_stats.nodes?.reduce((n: number, x: any) => n + (x.inference_count ?? 0), 0) } : undefined }))), mlNotifications] },
  { id: 'ml-dfa', match: /^\/app\/ml\/data_frame_analytics/, title: 'Data frame analytics', calls: [es('jobs', '_ml/data_frame/analytics?size=50&filter_path=data_frame_analytics.id,data_frame_analytics.source.index,data_frame_analytics.dest.index,data_frame_analytics.analysis', (r) => compact(r.data_frame_analytics ?? [], { maxDepth: 5 })), es('job stats', '_ml/data_frame/analytics/_stats?size=50', (r) => (r.data_frame_analytics ?? []).map((d: any) => ({ id: d.id, state: d.state, progress: d.progress, memory: d.memory_usage?.status, reason: d.failure_reason || undefined })))] },
  { id: 'ml-models', match: /^\/app\/ml\/(trained_models|nodes|memory_usage)/, title: 'ML models and memory', calls: [es('trained models', '_ml/trained_models?size=50&filter_path=trained_model_configs.model_id,trained_model_configs.model_type,trained_model_configs.inference_config,trained_model_configs.fully_defined', (r) => compact(r.trained_model_configs ?? [], { maxDepth: 3 })), es('model stats', '_ml/trained_models/_stats?size=50', (r) => (r.trained_model_stats ?? []).map((m: any) => ({ model: m.model_id, pipelines: m.pipeline_count, deployment: m.deployment_stats?.state, memory_bytes: m.model_size_stats?.model_size_bytes }))), es('ML memory', '_ml/memory/_stats', (r) => compact(r, { maxDepth: 5 }))] },
  { id: 'ml-settings', match: /^\/app\/ml\/settings/, title: 'ML settings', calls: [es('calendars', '_ml/calendars?size=50', (r) => r.calendars), es('filter lists', '_ml/filters?size=50', (r) => (r.filters ?? []).map((f: any) => ({ id: f.filter_id, items: f.items?.length, description: f.description })))] },
  { id: 'ml-tools', match: /^\/app\/ml\/(aiops|datavisualizer|filedatavisualizer|data_drift|supplied_configurations|jobs\/new_job)/, title: 'ML tools', calls: [mlJobsStats] },

  // ---------- security
  { id: 'sec-alerts', match: /^\/app\/security\/(alerts|overview|detection_response)/, title: 'Security alerts', calls: [alertsAgg('.alerts-security.alerts-*'), rulesSummary('detection rules health', 'alert.attributes.consumer:siem'), casesSummary('securitySolution')] },
  { id: 'sec-rules', match: /^\/app\/security\/(rules|rules_coverage_overview)/, title: 'Detection rules', calls: [rulesSummary('detection rules', 'alert.attributes.consumer:siem'), fn('MITRE ATT&CK coverage from rule tags', 'rules client find (tags)', async (c) => c.k!.rules.find({ options: { perPage: 2000, filter: 'alert.attributes.consumer:siem', fields: ['tags', 'enabled'] } }), (r) => {
    const m: Record<string, { enabled: number; disabled: number }> = {};
    for (const x of r.data ?? []) for (const t of x.tags ?? []) if (String(t).startsWith('Tactic:')) { m[t] = m[t] ?? { enabled: 0, disabled: 0 }; m[t][x.enabled ? 'enabled' : 'disabled']++; }
    return m;
  }), kb('prebuilt rules status', 'api/detection_engine/rules/prepackaged/_status')] },
  { id: 'sec-hosts', match: /^\/app\/security\/hosts(\/(allHosts|events))?$/, title: 'Hosts', calls: [secTop('hosts', [], { hosts: { terms: { field: 'host.name', size: 25 }, aggs: { last_seen: { max: { field: '@timestamp' } }, os: terms('host.os.name', 1) } }, by_category: terms('event.category', 10) }), alertsAgg('.alerts-security.alerts-*', 'alerts per host')] },
  { id: 'sec-uncommon', match: /^\/app\/security\/hosts\/uncommonProcesses/, title: 'Uncommon processes', calls: [secTop('rare processes', [{ exists: { field: 'process.name' } }], { rare: { rare_terms: { field: 'process.name', max_doc_count: 3 }, aggs: { hosts: terms('host.name', 3) } } })] },
  { id: 'sec-anomalies', match: /^\/app\/security\/(hosts|network|users)\/anomalies/, title: 'Security ML anomalies', calls: [es('security ML jobs', '_ml/anomaly_detectors/_stats', (r) => (r.jobs ?? []).filter((j: any) => /security|siem|auth|network|process|windows|linux/i.test(j.job_id)).map((j: any) => ({ job: j.job_id, state: j.state, latest: j.data_counts?.latest_record_timestamp }))), mlTopAnomalies] },
  { id: 'sec-host-risk', match: /^\/app\/security\/(hosts\/hostRisk|users\/userRisk|entity_analytics)/, title: 'Entity risk', calls: [search('host risk', 'risk-score.risk-score-latest-*', () => ({ size: 15, sort: [{ 'host.risk.calculated_score_norm': { order: 'desc', unmapped_type: 'float' } }], query: { exists: { field: 'host.name' } } }), (r) => (r.hits?.hits ?? []).map((h: any) => ({ host: h._source.host?.name, score: h._source.host?.risk?.calculated_score_norm, level: h._source.host?.risk?.calculated_level }))), search('user risk', 'risk-score.risk-score-latest-*', () => ({ size: 15, sort: [{ 'user.risk.calculated_score_norm': { order: 'desc', unmapped_type: 'float' } }], query: { exists: { field: 'user.name' } } }), (r) => (r.hits?.hits ?? []).map((h: any) => ({ user: h._source.user?.name, score: h._source.user?.risk?.calculated_score_norm, level: h._source.user?.risk?.calculated_level }))), kb('risk engine', 'internal/risk_score/engine/status')] },
  { id: 'sec-sessions', match: /^\/app\/security\/hosts\/sessions/, title: 'Sessions', calls: [secTop('session leaders', [{ exists: { field: 'process.entry_leader.entity_id' } }], { leaders: { terms: { field: 'process.entry_leader.name', size: 15 }, aggs: { hosts: terms('host.name', 3), users: terms('user.name', 3) } } })] },
  { id: 'sec-network', match: /^\/app\/security\/network(\/(flows|events))?$/, title: 'Network', calls: [secTop('top talkers', [], { sources: { terms: { field: 'source.ip', size: 15 }, aggs: { bytes: { sum: { field: 'source.bytes' } } } }, destinations: { terms: { field: 'destination.ip', size: 15 }, aggs: { bytes: { sum: { field: 'destination.bytes' } } } }, countries: terms('source.geo.country_iso_code', 10) })] },
  { id: 'sec-dns', match: /^\/app\/security\/network\/dns/, title: 'DNS', calls: [secTop('DNS', [{ exists: { field: 'dns.question.name' } }], { domains: { terms: { field: 'dns.question.registered_domain', size: 20 }, aggs: { unique_names: { cardinality: { field: 'dns.question.name' } } } }, types: terms('dns.question.type', 8) })] },
  { id: 'sec-http', match: /^\/app\/security\/network\/http/, title: 'HTTP', calls: [secTop('HTTP', [{ exists: { field: 'http.request.method' } }], { domains: terms('url.domain', 15), paths: terms('url.path', 15), status: terms('http.response.status_code', 10), methods: terms('http.request.method', 6) })] },
  { id: 'sec-tls', match: /^\/app\/security\/network\/tls/, title: 'TLS', calls: [secTop('TLS', [{ exists: { field: 'tls.version' } }], { issuers: terms('tls.server.issuer', 15), subjects: terms('tls.server.subject', 15), ja3: terms('tls.client.ja3', 10), versions: terms('tls.version', 5) })] },
  { id: 'sec-users', match: /^\/app\/security\/users(\/(allUsers|authentications|events))?$/, title: 'Users', calls: [secTop('users and authentications', [], { users: { terms: { field: 'user.name', size: 20 }, aggs: { auth_success: { filter: { bool: { filter: [{ term: { 'event.category': 'authentication' } }, { term: { 'event.outcome': 'success' } }] } } }, auth_failure: { filter: { bool: { filter: [{ term: { 'event.category': 'authentication' } }, { term: { 'event.outcome': 'failure' } }] } } }, hosts: terms('host.name', 3) } } }), alertsAgg('.alerts-security.alerts-*', 'alerts per user')] },
  { id: 'sec-host-detail', match: /^\/app\/security\/hosts\/name\/([^/]+)/, title: 'Host details', calls: [secTop('host activity', [], { categories: terms('event.category', 10), users: terms('user.name', 10), processes: terms('process.name', 15), last_seen: { max: { field: '@timestamp' } } }), search('alerts on the host', '.alerts-security.alerts-*', (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c), { term: { 'host.name': c.m[1] } }] } }, aggs: { rules: terms('kibana.alert.rule.name', 10), severity: terms('kibana.alert.severity', 4) } }), aggShape)] },
  { id: 'sec-user-detail', match: /^\/app\/security\/users\/name\/([^/]+)/, title: 'User details', calls: [search('user activity', secIndex, (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c), { term: { 'user.name': c.m[1] } }] } }, aggs: { hosts: terms('host.name', 10), categories: terms('event.category', 10), outcome: terms('event.outcome', 3) } }), aggShape), search('alerts for the user', '.alerts-security.alerts-*', (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c), { term: { 'user.name': c.m[1] } }] } }, aggs: { rules: terms('kibana.alert.rule.name', 10) } }), aggShape)] },
  { id: 'sec-ip-detail', match: /^\/app\/security\/network\/ip\/([^/]+)/, title: 'IP details', calls: [search('IP activity', secIndex, (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c)], should: [{ term: { 'source.ip': c.m[1] } }, { term: { 'destination.ip': c.m[1] } }], minimum_should_match: 1 } }, aggs: { peers_dst: terms('destination.ip', 10), peers_src: terms('source.ip', 10), ports: terms('destination.port', 10), domains: terms('destination.domain', 10) } }), aggShape)] },
  { id: 'sec-cases', match: /^\/app\/security\/cases\/?$/, title: 'Cases', calls: [casesSummary('securitySolution')] },
  { id: 'sec-timelines', match: /^\/app\/security\/timelines/, title: 'Timelines', calls: [so('timelines', 'siem-ui-timeline', ['title', 'description', 'status', 'timelineType'], 40)] },
  { id: 'sec-notes', match: /^\/app\/security\/administration\/notes/, title: 'Notes', calls: [so('notes', 'siem-ui-timeline-note', ['note', 'eventId', 'timelineId'], 40)] },
  { id: 'sec-intel', match: /^\/app\/security\/threat_intelligence/, title: 'Threat intelligence', calls: [search('indicators', 'logs-ti_*', (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c)] } }, aggs: { types: terms('threat.indicator.type', 10), feeds: terms('threat.feed.name', 10) } }), aggShape)] },
  { id: 'sec-attack-discovery', match: /^\/app\/security\/attack_discovery/, title: 'Attack discovery', calls: [search('discoveries', '.alerts-security.attack.discovery.alerts-*,.adhoc.alerts-security.attack.discovery.alerts-*', () => ({ size: 10, sort: [{ '@timestamp': 'desc' }], _source: ['@timestamp', 'kibana.alert.attack_discovery.title', 'kibana.alert.attack_discovery.alert_ids', 'kibana.alert.attack_discovery.mitre_attack_tactics'] }), (r) => (r.hits?.hits ?? []).map((h: any) => ({ time: h._source['@timestamp'], title: h._source['kibana.alert.attack_discovery.title'], alerts: (h._source['kibana.alert.attack_discovery.alert_ids'] ?? []).length, tactics: h._source['kibana.alert.attack_discovery.mitre_attack_tactics'] })))] },
  { id: 'sec-findings', match: /^\/app\/security\/cloud_security_posture\/(findings|dashboard|benchmarks)/, title: 'Cloud security posture', calls: [search('findings', 'logs-cloud_security_posture.findings_latest-*', () => ({ track_total_hits: true, aggs: { result: terms('result.evaluation', 3), failed_rules: { filter: { term: { 'result.evaluation': 'failed' } }, aggs: { rules: terms('rule.name', 15), benchmark: terms('rule.benchmark.name', 5) } } } }), aggShape)] },
  { id: 'sec-vulns', match: /^\/app\/security\/cloud_security_posture\/vulnerability_dashboard/, title: 'Vulnerabilities', calls: [search('vulnerabilities', 'logs-cloud_security_posture.vulnerabilities_latest-*', () => ({ track_total_hits: true, aggs: { severity: terms('vulnerability.severity', 5), top: terms('vulnerability.id', 15), images: terms('resource.name', 10) } }), aggShape)] },
  { id: 'sec-endpoints', match: /^\/app\/security\/administration\/(endpoints|policy)/, title: 'Endpoints', calls: [kb('endpoints', 'api/endpoint/metadata?pageSize=50', (r) => ({ total: r.total, endpoints: (r.data ?? []).map((e: any) => ({ host: e.metadata?.host?.hostname, os: e.metadata?.host?.os?.name, status: e.host_status, policy: e.metadata?.Endpoint?.policy?.applied?.name, policy_status: e.metadata?.Endpoint?.policy?.applied?.status, isolated: e.metadata?.Endpoint?.state?.isolation, version: e.metadata?.agent?.version, last_seen: e.last_checkin })) }))] },
  { id: 'sec-artifacts', match: /^\/app\/security\/administration\/(trusted_apps|event_filters|host_isolation_exceptions|blocklist)/, title: 'Endpoint artifacts', calls: [fn('artifact entries', 'exception list items', async (c) => {
    const list = ({ trusted_apps: 'endpoint_trusted_apps', event_filters: 'endpoint_event_filters', host_isolation_exceptions: 'endpoint_host_isolation_exceptions', blocklist: 'endpoint_blocklists' } as any)[c.m[1]];
    return c.k!.kibanaGet!(`api/exception_lists/items/_find?list_id=${list}&namespace_type=agnostic&per_page=50`);
  }, (r) => ({ total: r.total, items: (r.data ?? []).map((x: any) => ({ name: x.name, description: x.description, entries: compact(x.entries, { maxArray: 5 }), tags: x.tags })) }))] },
  { id: 'sec-response', match: /^\/app\/security\/administration\/response_actions_history/, title: 'Response actions', calls: [kb('response actions', 'api/endpoint/action?pageSize=20', (r) => ({ total: r.total, actions: (r.data ?? []).map((a: any) => ({ command: a.command, hosts: Object.values(a.hosts ?? {}).map((h: any) => h.name), status: a.status, by: a.createdBy, at: a.startedAt, errors: a.errors })) }))] },
  { id: 'sec-exceptions', match: /^\/app\/security\/exceptions/, title: 'Exception lists', calls: [kb('lists', 'api/exception_lists/_find?per_page=50&namespace_type=single,agnostic', (r) => ({ total: r.total, lists: (r.data ?? []).map((l: any) => ({ name: l.name, list_id: l.list_id, type: l.type, namespace: l.namespace_type })) }))] },
  { id: 'sec-entity-store', match: /^\/app\/security\/(entity_analytics_management|entity_analytics_entity_store)/, title: 'Entity store and risk engine', calls: [kb('entity store', 'api/entity_store/status'), kb('risk engine', 'internal/risk_score/engine/status')] },
  { id: 'sec-get-started', match: /^\/app\/security\/(get_started|dashboards|kubernetes|data_quality|cloud_defend)/, title: 'Security data', calls: [fn('security data sources', 'security default index', async (c) => c.secIndex()), es('indices of the security data view', '_cat/indices/logs-*,auditbeat-*,winlogbeat-*,filebeat-*,packetbeat-*,endgame-*?h=index,docs.count,store.size&bytes=b&s=docs.count:desc&format=json', (r) => (r ?? []).slice(0, 20))] },

  // ---------- observability
  { id: 'obs-overview', match: /^\/app\/observability\/?(overview)?$/, title: 'Observability overview', calls: [alertsAgg('.alerts-observability.*'), kb('SLOs', 'api/observability/slos?perPage=50', sloShape), apmServices, search('hosts reporting metrics', 'metrics-*,metricbeat-*', (c) => ({ query: { bool: { filter: [time(c)] } }, aggs: { hosts: { cardinality: { field: 'host.name' } } } }), aggShape)] },
  { id: 'obs-alerts', match: /^\/app\/(observability\/alerts\/?$|management\/insightsAndAlerting\/triggersActionsAlerts)/, title: 'Alerts', calls: [alertsAgg('.alerts-*'), rulesSummary('rules')] },
  { id: 'obs-rules', match: /^\/app\/(observability\/alerts\/rules\/?$|management\/insightsAndAlerting\/triggersActions\/?(rules)?$)/, title: 'Rules', calls: [rulesSummary('rules')] },
  // ---------- Kibana 9 apps (the providers simply find nothing on Kibana 8)
  { id: 'rules-app', match: /^\/app\/rules\/?$/, title: 'Rules', calls: [rulesSummary('rules')] },
  { id: 'rule-app', match: /^\/app\/rules\/rule\/([^/?#]+)/, title: 'Rule', calls: [kb('rule', 'api/alerting/rule/{1}', (r) => compact({ name: r.name, rule_type_id: r.rule_type_id, enabled: r.enabled, schedule: r.schedule, params: r.params, actions: (r.actions ?? []).length, execution_status: r.execution_status, last_run: r.last_run, mute_all: r.mute_all, snooze_schedule: r.snooze_schedule }, { maxDepth: 5 }))] },
  {
    id: 'streams',
    match: /^\/app\/streams\/?$/,
    title: 'Streams',
    calls: [
      kb('streams', 'api/streams', (r) => ({ total: (r.streams ?? []).length, streams: (r.streams ?? []).slice(0, 80).map((x: any) => ({ name: x.name, type: x.type, description: x.description || undefined, lifecycle: x.ingest?.lifecycle, processing_steps: (x.ingest?.processing?.steps ?? x.ingest?.processing ?? []).length || undefined, routing: (x.ingest?.wired?.routing ?? []).map((t: any) => t.destination).slice(0, 10) })) })),
      kb('streams status', 'api/streams/_status'),
      es('stream data streams', '_cat/indices/logs*?h=index,docs.count,store.size&bytes=b&s=store.size:desc&format=json', (r) => (r ?? []).slice(0, 25)),
    ],
  },
  {
    id: 'stream',
    match: /^\/app\/streams\/([^/?#]+)/,
    title: 'Stream',
    calls: [
      kb('stream', 'api/streams/{1}', (r) => compact(r, { maxDepth: 6 })),
      kb('stream ingest settings', 'api/streams/{1}/_ingest', (r) => compact(r, { maxDepth: 6 })),
      search('documents in the time range', (c) => decodeURIComponent(c.m[1] ?? ''), (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c)] } }, aggs: { degraded: { filter: { exists: { field: '_ignored' } } }, levels: terms('log.level', 8), services: terms('service.name', 10) } }), aggShape),
    ],
  },
  { id: 'workflows', match: /^\/app\/workflows/, title: 'Workflows', calls: [kb('workflows', 'api/workflows?size=50', (r) => ({ total: r.total ?? r.results?.length, workflows: (r.results ?? r.workflows ?? []).slice(0, 50).map((w: any) => ({ id: w.id, name: w.name, enabled: w.enabled, valid: w.valid, triggers: (w.definition?.triggers ?? []).map((t: any) => t.type), last_run: w.history?.[0]?.status })) }))] },
  { id: 'agent-builder', match: /^\/app\/agent_builder/, title: 'Agent Builder', calls: [kb('agents', 'api/agent_builder/agents', (r) => (r.results ?? r ?? []).map?.((a: any) => ({ id: a.id, name: a.name, description: a.description, tools: (a.configuration?.tools ?? []).length }))), kb('tools', 'api/agent_builder/tools', (r) => (r.results ?? r ?? []).map?.((t: any) => ({ id: t.id, type: t.type, description: String(t.description ?? '').slice(0, 120) })))] },
  { id: 'search-relevance', match: /^\/app\/elasticsearch\/(query_rules|synonyms)/, title: 'Query rules and synonyms', calls: [es('query rulesets', '_query_rules?size=50'), es('synonym sets', '_synonyms?size=50')] },
  { id: 'cases', match: /^\/app\/(observability|management\/insightsAndAlerting)\/cases\/?$/, title: 'Cases', calls: [casesSummary()] },
  { id: 'slo-list', match: /^\/app\/slos\/?$/, title: 'SLOs', calls: [kb('SLOs', 'api/observability/slos?perPage=100', sloShape)] },
  { id: 'slo', match: /^\/app\/slos\/([^/]+)/, title: 'SLO', calls: [kb('SLO', 'api/observability/slos/{1}', (r) => compact({ name: r.name, indicator: r.indicator, objective: r.objective, timeWindow: r.timeWindow, budgetingMethod: r.budgetingMethod, summary: r.summary, groupBy: r.groupBy, instanceId: r.instanceId }, { maxDepth: 6 }))] },
  { id: 'synthetics', match: /^\/app\/synthetics/, title: 'Synthetics', calls: [kb('monitors', 'api/synthetics/monitors?perPage=100', (r) => ({ total: r.total, monitors: (r.monitors ?? []).map((m: any) => ({ id: m.id ?? m.config_id, name: m.name, type: m.type, enabled: m.enabled, schedule: m.schedule?.number ? `${m.schedule.number}${m.schedule.unit}` : m.schedule, locations: (m.locations ?? []).map((l: any) => l.label ?? l.id) })) })), search('latest status per monitor', 'synthetics-*', (c) => ({ query: { bool: { filter: [time(c), { exists: { field: 'summary' } }] } }, aggs: { monitors: { terms: { field: 'monitor.name', size: 50 }, aggs: { latest: { top_hits: { size: 1, sort: [{ '@timestamp': 'desc' }], _source: ['@timestamp', 'monitor.status', 'error.message', 'observer.geo.name', 'url.full'] } }, down: { filter: { term: { 'monitor.status': 'down' } } } } } } }), aggShape), search('TLS certificates expiring', 'synthetics-*,heartbeat-*', (c) => ({ query: { bool: { filter: [time(c), { exists: { field: 'tls.server.x509.not_after' } }] } }, aggs: { certs: { terms: { field: 'tls.server.x509.subject.common_name', size: 20 }, aggs: { expires: { min: { field: 'tls.server.x509.not_after' } } } } } }), aggShape)] },
  { id: 'uptime', match: /^\/app\/uptime/, title: 'Uptime', calls: [search('monitors (heartbeat)', 'heartbeat-*,synthetics-*', (c) => ({ query: { bool: { filter: [time(c), { exists: { field: 'monitor.id' } }] } }, aggs: { monitors: { terms: { field: 'monitor.id', size: 50 }, aggs: { latest: { top_hits: { size: 1, sort: [{ '@timestamp': 'desc' }], _source: ['@timestamp', 'monitor.status', 'monitor.name', 'url.full', 'error.message'] } }, down: { filter: { term: { 'monitor.status': 'down' } } } } } } }), aggShape)] },
  { id: 'logs-explorer', match: /^\/app\/(observability-logs-explorer|logs\/stream|logs\/?$|observability-log-explorer|last-used-logs-viewer)/, title: 'Logs', calls: [search('logs in the time range', 'logs-*,filebeat-*', (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c)] } }, aggs: { datasets: terms('data_stream.dataset', 15), levels: terms('log.level', 8), hosts: terms('host.name', 10), degraded: { filter: { exists: { field: '_ignored' } } } } }), aggShape)] },
  { id: 'logs-ml', match: /^\/app\/logs\/(anomalies|log-categories)/, title: 'Log anomalies and categories', calls: [es('log ML jobs', '_ml/anomaly_detectors/_stats', (r) => (r.jobs ?? []).filter((j: any) => /logs-ui|log-entry/i.test(j.job_id)).map((j: any) => ({ job: j.job_id, state: j.state, latest: j.data_counts?.latest_record_timestamp, categorization: j.model_size_stats?.categorization_status }))), mlTopAnomalies] },
  { id: 'infra-hosts', match: /^\/app\/metrics\/(hosts|inventory|explorer)/, title: 'Infrastructure', calls: [search('hosts', 'metrics-*,metricbeat-*', (c) => ({ query: { bool: { filter: [time(c), { exists: { field: 'host.name' } }] } }, aggs: { hosts: { terms: { field: 'host.name', size: 50 }, aggs: { cpu: { avg: { field: 'system.cpu.total.norm.pct' } }, memory: { avg: { field: 'system.memory.actual.used.pct' } }, load1: { avg: { field: 'system.load.1' } }, disk_max: { max: { field: 'system.filesystem.used.pct' } }, rx: { max: { field: 'host.network.ingress.bytes' } }, last: { max: { field: '@timestamp' } } } } } }), aggShape), search('alerts per host', '.alerts-*', (c) => ({ query: { bool: { filter: [time(c), { exists: { field: 'host.name' } }] } }, aggs: { hosts: terms('host.name', 20) } }), aggShape)] },
  { id: 'infra-asset', match: /^\/app\/metrics\/detail\/(pod|container|awsEC2|awsRDS|awsS3|awsSQS)\/([^/?]+)/, title: 'Asset details', calls: [search('asset metrics', 'metrics-*,metricbeat-*', (c) => {
    const f = ({ pod: 'kubernetes.pod.uid', container: 'container.id', awsEC2: 'cloud.instance.id', awsRDS: 'aws.rds.db_instance.identifier', awsS3: 'aws.s3.bucket.name', awsSQS: 'aws.sqs.queue.name' } as any)[c.m[1]];
    return { track_total_hits: true, query: { bool: { filter: [time(c), { term: { [f]: c.m[2] } }] } }, aggs: { pod_cpu: { avg: { field: 'kubernetes.pod.cpu.usage.node.pct' } }, pod_mem: { avg: { field: 'kubernetes.pod.memory.usage.node.pct' } }, container_cpu: { avg: { field: 'container.cpu.usage' } }, container_mem: { avg: { field: 'container.memory.usage' } }, ec2_cpu: { avg: { field: 'aws.ec2.cpu.total.pct' } }, datasets: terms('data_stream.dataset', 10), last: { max: { field: '@timestamp' } } } };
  }, aggShape)] },
  { id: 'entities', match: /^\/app\/inventory/, title: 'Inventory', calls: [search('entities', '.entities.v1.latest.*', () => ({ track_total_hits: true, aggs: { types: terms('entity.type', 10) } }), aggShape)] },
  { id: 'apm-services', match: /^\/app\/apm\/(services|service-groups)\/?$/, title: 'APM services', calls: [apmServices, search('errors per service', 'logs-apm.error*,apm-*', (c) => ({ query: { bool: { filter: [time(c), { term: { 'processor.event': 'error' } }] } }, aggs: { services: { terms: { field: 'service.name', size: 30 }, aggs: { groups: terms('error.grouping_name', 3) } } } }), aggShape), so('service groups', 'apm-service-group', ['groupName', 'kuery'], 30)] },
  { id: 'apm-traces', match: /^\/app\/apm\/traces/, title: 'APM traces', calls: [search('top transactions', 'traces-apm*,apm-*', (c) => ({ query: { bool: { filter: [time(c), { term: { 'processor.event': 'transaction' } }] } }, aggs: { transactions: { terms: { field: 'transaction.name', size: 20 }, aggs: { service: terms('service.name', 1), p95_us: { percentiles: { field: 'transaction.duration.us', percents: [95] } }, failed: { filter: { term: { 'event.outcome': 'failure' } } } } } } }), aggShape)] },
  { id: 'apm-deps', match: /^\/app\/apm\/(service-map|dependencies)/, title: 'APM dependencies', calls: [search('dependencies', 'traces-apm*,apm-*', (c) => ({ query: { bool: { filter: [time(c), { term: { 'processor.event': 'span' } }, { exists: { field: 'span.destination.service.resource' } }] } }, aggs: { deps: { terms: { field: 'span.destination.service.resource', size: 25 }, aggs: { callers: terms('service.name', 5), avg_us: { avg: { field: 'span.duration.us' } }, failed: { filter: { term: { 'event.outcome': 'failure' } } } } } } }), aggShape)] },
  { id: 'apm-storage', match: /^\/app\/apm\/(storage-explorer|settings|tutorial)/, title: 'APM storage and settings', calls: [es('APM data streams', '_cat/indices/*apm*?h=index,docs.count,store.size&bytes=b&s=store.size:desc&format=json', (r) => (r ?? []).slice(0, 25)), kb('agent configurations', 'api/apm/settings/agent-configuration', (r) => (r.configurations ?? r ?? []).map?.((c: any) => ({ service: c.service, settings: c.settings, applied: c.applied_by_agent })))] },
  { id: 'ux', match: /^\/app\/ux/, title: 'User experience', calls: [search('page loads', 'traces-apm*,apm-*', (c) => ({ track_total_hits: true, query: { bool: { filter: [time(c), { term: { 'transaction.type': 'page-load' } }] } }, aggs: { duration_us: { percentiles: { field: 'transaction.duration.us', percents: [50, 75, 95] } }, pages: { terms: { field: 'url.full', size: 15 }, aggs: { p75: { percentiles: { field: 'transaction.duration.us', percents: [75] } } } }, browsers: terms('user_agent.name', 6), countries: terms('client.geo.country_iso_code', 8) } }), aggShape)] },

  // ---------- stack management
  { id: 'indices', match: /^\/app\/management\/data\/index_management\/?(indices)?\/?$/, title: 'Indices', calls: [es('indices by size', '_cat/indices?h=index,health,status,docs.count,store.size,pri,rep&bytes=b&s=store.size:desc&format=json', (r) => ({ count: (r ?? []).length, red: (r ?? []).filter((x: any) => x.health === 'red').map((x: any) => x.index), yellow: (r ?? []).filter((x: any) => x.health === 'yellow').length, largest: (r ?? []).slice(0, 25) })), es('cluster health', '_cluster/health')] },
  { id: 'index-detail', match: /^\/app\/management\/data\/index_management\/indices\/index_details/, title: 'Index details', calls: [fn('index', 'GET <index>/_stats, _settings, _ilm/explain, _cat/shards', async (c) => {
    const idx = c.page.selection?.index;
    if (!idx) throw new Error('no index in the URL');
    const [st, set, ilm, sh]: any[] = await Promise.all([
      esGet(c.es, `${encodeURIComponent(idx)}/_stats/docs,store,indexing,search`).catch((e: any) => ({ error: e.message })),
      esGet(c.es, `${encodeURIComponent(idx)}/_settings?filter_path=*.settings.index.number_of_shards,*.settings.index.number_of_replicas,*.settings.index.lifecycle,*.settings.index.codec,*.settings.index.refresh_interval`).catch(() => undefined),
      esGet(c.es, `${encodeURIComponent(idx)}/_ilm/explain`).catch(() => undefined),
      esGet(c.es, `_cat/shards/${encodeURIComponent(idx)}?h=shard,prirep,state,docs,store,node,unassigned.reason&format=json`).catch(() => undefined),
    ]);
    return { stats: st?._all?.primaries ?? st, settings: set, ilm: ilm?.indices, shards: sh };
  }, (r) => compact(r, { maxDepth: 6 }))] },
  { id: 'data-streams', match: /^\/app\/management\/data\/index_management\/data_streams/, title: 'Data streams', calls: [es('data streams', '_data_stream?filter_path=data_streams.name,data_streams.status,data_streams.template,data_streams.ilm_policy,data_streams.indices.index_name', (r) => (r.data_streams ?? []).map((d: any) => ({ name: d.name, status: d.status, template: d.template, ilm: d.ilm_policy, backing: d.indices?.length }))), es('data stream sizes', '_data_stream/*/_stats', (r) => compact({ total: r.data_stream_count, bytes: r.total_store_size_bytes, largest: (r.data_streams ?? []).sort((a: any, b: any) => b.store_size_bytes - a.store_size_bytes).slice(0, 15) }))] },
  { id: 'templates', match: /^\/app\/management\/data\/index_management\/(templates|component_templates|enrich_policies)/, title: 'Templates', calls: [es('index templates', '_index_template?filter_path=index_templates.name,index_templates.index_template.index_patterns,index_templates.index_template.composed_of,index_templates.index_template.data_stream', (r) => compact(r.index_templates ?? [], { maxArray: 60 })), es('component templates', '_component_template?filter_path=component_templates.name', (r) => (r.component_templates ?? []).map((x: any) => x.name)), es('enrich policies', '_enrich/policy')] },
  { id: 'ilm', match: /^\/app\/management\/data\/index_lifecycle_management/, title: 'Index lifecycle', calls: [es('policies', '_ilm/policy?filter_path=*.policy.phases.*.min_age,*.in_use_by.indices', (r) => Object.fromEntries(Object.entries<any>(r ?? {}).map(([k, v]) => [k, { phases: Object.fromEntries(Object.entries<any>(v.policy?.phases ?? {}).map(([p, x]) => [p, x.min_age])), indices: v.in_use_by?.indices?.length ?? 0 }]))), es('indices with lifecycle errors', '*/_ilm/explain?only_errors=true&filter_path=indices.*.policy,indices.*.step,indices.*.failed_step,indices.*.step_info.reason,indices.*.step_info.type', (r) => compact(r.indices ?? {}, { maxArray: 30 })), es('ILM status', '_ilm/status')] },
  { id: 'data-quality', match: /^\/app\/management\/data\/data_quality/, title: 'Data set quality', calls: [search('degraded documents per data stream', 'logs-*', (c) => ({ query: { bool: { filter: [time(c)] } }, aggs: { datasets: { terms: { field: 'data_stream.dataset', size: 30 }, aggs: { degraded: { filter: { exists: { field: '_ignored' } } }, ignored_fields: { filter: { exists: { field: '_ignored' } }, aggs: { f: terms('_ignored', 5) } } } } } }), aggShape)] },
  { id: 'snapshots', match: /^\/app\/management\/data\/snapshot_restore/, title: 'Snapshot and restore', calls: [es('repositories', '_snapshot', (r) => Object.fromEntries(Object.entries<any>(r ?? {}).map(([k, v]) => [k, v.type]))), es('SLM policies', '_slm/policy', (r) => Object.fromEntries(Object.entries<any>(r ?? {}).map(([k, v]) => [k, { schedule: v.policy?.schedule, repository: v.policy?.repository, last_success: v.last_success?.time_string ?? v.last_success?.time, last_failure: v.last_failure ? { time: v.last_failure.time_string ?? v.last_failure.time, details: String(v.last_failure.details ?? '').slice(0, 300) } : undefined, next: v.next_execution }]))), es('SLM stats', '_slm/stats', (r) => compact(r, { maxArray: 10 }))] },
  { id: 'transforms', match: /^\/app\/management\/data\/transform/, title: 'Transforms', calls: [es('transforms', '_transform/_stats?size=100', (r) => (r.transforms ?? []).map((t: any) => ({ id: t.id, state: t.state, health: t.health?.status, reason: t.reason || t.health?.issues?.[0]?.issue, behind: t.checkpointing?.operations_behind, indexed: t.stats?.documents_indexed, failures: t.stats?.index_failures || t.stats?.search_failures || undefined })))] },
  { id: 'rollups', match: /^\/app\/management\/data\/rollup_jobs/, title: 'Rollup jobs', calls: [es('rollup jobs', '_rollup/job/_all', (r) => (r.jobs ?? []).map((j: any) => ({ id: j.config?.id, index: j.config?.index_pattern, state: j.status?.job_state })))] },
  { id: 'remote', match: /^\/app\/management\/data\/(remote_clusters|cross_cluster_replication)/, title: 'Remote clusters and replication', calls: [es('remote clusters', '_remote/info'), es('replication', '_ccr/stats', (r) => compact(r, { maxDepth: 5 }))] },
  { id: 'pipelines', match: /^\/app\/management\/ingest\/ingest_pipelines/, title: 'Ingest pipelines', calls: [es('pipelines', '_ingest/pipeline?filter_path=*.description', (r) => ({ count: Object.keys(r ?? {}).length, names: Object.keys(r ?? {}).slice(0, 80) })), es('pipeline failures', '_nodes/stats/ingest?filter_path=nodes.*.ingest.pipelines.*.count,nodes.*.ingest.pipelines.*.failed', (r) => {
    const agg: Record<string, { count: number; failed: number }> = {};
    for (const n of Object.values<any>(r.nodes ?? {})) for (const [p, s] of Object.entries<any>(n.ingest?.pipelines ?? {})) { agg[p] = agg[p] ?? { count: 0, failed: 0 }; agg[p].count += s.count ?? 0; agg[p].failed += s.failed ?? 0; }
    return Object.entries(agg).filter(([, v]) => v.failed > 0).sort((a, b) => b[1].failed - a[1].failed).slice(0, 20).map(([p, v]) => ({ pipeline: p, ...v }));
  })] },
  { id: 'connectors', match: /^\/app\/management\/insightsAndAlerting\/triggersActionsConnectors/, title: 'Connectors', calls: [kb('connectors', 'api/actions/connectors', (r) => (r ?? []).map((c: any) => ({ id: c.id, name: c.name, type: c.connector_type_id, missing_secrets: c.is_missing_secrets || undefined, preconfigured: c.is_preconfigured || undefined, referenced_by: c.referenced_by_count })))] },
  { id: 'maintenance', match: /^\/app\/management\/insightsAndAlerting\/maintenanceWindows/, title: 'Maintenance windows', calls: [kb('maintenance windows', 'internal/alerting/rules/maintenance_window/_find', (r) => (r.data ?? r ?? []).map?.((m: any) => ({ title: m.title, status: m.status, enabled: m.enabled, duration_ms: m.duration, rrule: m.r_rule ?? m.rRule, events: (m.events ?? []).slice(0, 3) })))] },
  { id: 'watcher', match: /^\/app\/management\/insightsAndAlerting\/watcher/, title: 'Watcher', calls: [fn('watches', 'POST _watcher/_query/watches', async (c) => (c.es as any).watcher.queryWatches({ size: 50 }), (r) => (r.watches ?? []).map((w: any) => ({ id: w._id, active: w.status?.state?.active, last_checked: w.status?.last_checked, last_met: w.status?.last_met_condition, actions: Object.fromEntries(Object.entries<any>(w.status?.actions ?? {}).map(([k, a]) => [k, a.last_execution?.successful === false ? `failed: ${a.last_execution?.reason}` : a.ack?.state])) }))), es('watcher stats', '_watcher/stats')] },
  { id: 'reporting', match: /^\/app\/management\/insightsAndAlerting\/reporting/, title: 'Reporting', calls: [kb('report jobs', 'internal/reporting/jobs/list?page=0&size=20', (r) => (r ?? []).map((j: any) => ({ title: j.payload?.title, type: j.jobtype, status: j.status, created: j.created_at, error: j.output?.error_code ?? j.output?.warnings?.[0] })))] },
  { id: 'sec-users-mgmt', match: /^\/app\/management\/security\/users/, title: 'Users', calls: [es('users', '_security/user', (r) => Object.entries<any>(r ?? {}).slice(0, 80).map(([k, v]) => ({ user: k, roles: v.roles, enabled: v.enabled, reserved: v.metadata?._reserved || undefined })))] },
  { id: 'roles', match: /^\/app\/management\/security\/roles/, title: 'Roles', calls: [es('roles', '_security/role', (r) => Object.entries<any>(r ?? {}).slice(0, 100).map(([k, v]) => ({ role: k, cluster: v.cluster, indices: (v.indices ?? []).map((i: any) => `${(i.names ?? []).join(',')}: ${(i.privileges ?? []).join(',')}`), kibana: (v.applications ?? []).filter((a: any) => a.application === 'kibana-.kibana').map((a: any) => `${(a.privileges ?? []).join(',')} @ ${(a.resources ?? []).join(',')}`), reserved: v.metadata?._reserved || undefined })))] },
  { id: 'role-mappings', match: /^\/app\/management\/security\/role_mappings/, title: 'Role mappings', calls: [es('role mappings', '_security/role_mapping', (r) => compact(r, { maxDepth: 5 }))] },
  { id: 'api-keys', match: /^\/app\/management\/security\/api_keys/, title: 'API keys', calls: [fn('API keys (names and expiry only)', 'GET _security/api_key (metadata)', async (c) => (c.es as any).security.getApiKey({ owner: false }).catch(() => (c.es as any).security.getApiKey({ owner: true })), (r) => (r.api_keys ?? []).slice(0, 80).map((k: any) => ({ name: k.name, owner: k.username, realm: k.realm, created: k.creation ? new Date(k.creation).toISOString() : undefined, expires: k.expiration ? new Date(k.expiration).toISOString() : 'never', invalidated: k.invalidated, type: k.type })))] },
  { id: 'spaces', match: /^\/app\/management\/kibana\/spaces/, title: 'Spaces', calls: [kb('spaces', 'api/spaces/space', (r) => (r ?? []).map((s: any) => ({ id: s.id, name: s.name, disabled: s.disabledFeatures?.length ? s.disabledFeatures : undefined, solution: s.solution })))] },
  { id: 'files', match: /^\/app\/management\/kibana\/filesManagement/, title: 'Files', calls: [so('files', 'file', ['name', 'mimeType', 'size', 'FileKind'], 40)] },
  { id: 'advanced-settings', match: /^\/app\/management\/kibana\/settings/, title: 'Advanced settings', calls: [fn('settings changed from their defaults', 'uiSettings getUserProvided', async (c) => c.k!.uiSettings.getUserProvided(), (r) => Object.fromEntries(Object.entries<any>(r ?? {}).map(([k, v]) => [k, compact(v.userValue)])))] },
  { id: 'search-sessions', match: /^\/app\/management\/kibana\/search_sessions/, title: 'Search sessions', calls: [so('search sessions', 'search-session', ['name', 'appId', 'status', 'expires'], 40)] },
  { id: 'tags', match: /^\/app\/management\/kibana\/tags/, title: 'Tags', calls: [so('tags', 'tag', ['name', 'description'], 80)] },
  { id: 'saved-objects', match: /^\/app\/management\/kibana\/objects/, title: 'Saved objects', calls: [fn('saved objects per type', 'saved objects find per type', async (c) => {
    const types = ['dashboard', 'visualization', 'lens', 'search', 'index-pattern', 'map', 'canvas-workpad', 'tag', 'query', 'graph-workspace', 'tocharian-ai-conversation'];
    const out: Record<string, number> = {};
    await Promise.all(types.map(async (t) => (out[t] = (await c.k!.so.find({ type: t, perPage: 1 } as any).catch(() => ({ total: undefined }) as any)).total)));
    return out;
  })] },
  { id: 'data-views', match: /^\/app\/management\/kibana\/dataViews\/?$/, title: 'Data views', calls: [so('data views', 'index-pattern', ['title', 'name', 'timeFieldName'], 100)] },
  { id: 'license', match: /^\/app\/management\/stack\/license_management/, title: 'License', calls: [es('license', '_license', (r) => ({ type: r.license?.type, status: r.license?.status, expiry: r.license?.expiry_date, issued_to: r.license?.issued_to }))] },
  { id: 'upgrade', match: /^\/app\/management\/stack\/upgrade_assistant/, title: 'Upgrade assistant', calls: [kb('upgrade status', 'api/upgrade_assistant/status'), es('deprecations', '_migration/deprecations', (r) => compact(r, { maxArray: 15, maxDepth: 5 }))] },
  { id: 'logstash', match: /^\/app\/management\/ingest\/pipelines/, title: 'Logstash pipelines', calls: [fn('centrally managed pipelines', 'GET _logstash/pipeline', async (c) => (c.es as any).logstash.getPipeline({}), (r) => Object.entries<any>(r ?? {}).map(([k, v]) => ({ id: k, description: v.description, modified: v.last_modified, workers: v.pipeline_settings?.['pipeline.workers'] })))] },

  // ---------- fleet and integrations
  { id: 'fleet-agents', match: /^\/app\/fleet\/?(agents)?\/?$/, title: 'Fleet agents', calls: [kb('agent status', 'api/fleet/agent_status'), kb('agents', 'api/fleet/agents?perPage=50&showInactive=false', (r) => ({ total: r.total, agents: (r.items ?? []).map((a: any) => ({ id: a.id, host: a.local_metadata?.host?.hostname, status: a.status, version: a.local_metadata?.elastic?.agent?.version, policy: a.policy_id, last_checkin: a.last_checkin, unhealthy: a.last_checkin_message || undefined, components: (a.components ?? []).filter((c: any) => c.status !== 'HEALTHY').map((c: any) => `${c.id}: ${c.status} ${c.message ?? ''}`) })) }))] },
  { id: 'fleet-agent', match: /^\/app\/fleet\/agents\/([^/]+)/, title: 'Fleet agent', calls: [kb('agent', 'api/fleet/agents/{1}', (r) => compact(r.item ?? r, { maxDepth: 5, maxArray: 15 }))] },
  { id: 'fleet-policies', match: /^\/app\/fleet\/policies/, title: 'Agent policies', calls: [kb('agent policies', 'api/fleet/agent_policies?perPage=50', (r) => (r.items ?? []).map((p: any) => ({ id: p.id, name: p.name, agents: p.agents, integrations: (p.package_policies ?? []).map((x: any) => x.package?.name), revision: p.revision, updated: p.updated_at })))] },
  { id: 'fleet-tokens', match: /^\/app\/fleet\/(enrollment-tokens|uninstall-tokens)/, title: 'Fleet tokens', calls: [kb('enrollment tokens (names only)', 'api/fleet/enrollment_api_keys?perPage=50', (r) => (r.items ?? r.list ?? []).map((k: any) => ({ name: k.name, policy: k.policy_id, active: k.active, created: k.created_at }))), kb('uninstall tokens (policies only)', 'api/fleet/uninstall_tokens?perPage=50', (r) => (r.items ?? []).map((k: any) => ({ policy: k.policy_id, policy_name: k.policy_name, created: k.created_at })))] },
  { id: 'fleet-datastreams', match: /^\/app\/fleet\/data-streams/, title: 'Fleet data streams', calls: [es('data streams', '_data_stream/logs-*,metrics-*,traces-*,synthetics-*,profiling-*?filter_path=data_streams.name,data_streams.status,data_streams.ilm_policy,data_streams._meta.package.name,data_streams.indices.index_name', (r) => (r.data_streams ?? []).map((d: any) => ({ name: d.name, status: d.status, package: d._meta?.package?.name, ilm: d.ilm_policy, backing: d.indices?.length })).slice(0, 80)), es('sizes and last activity', '_data_stream/logs-*,metrics-*,traces-*,synthetics-*/_stats', (r) => (r.data_streams ?? []).sort((a: any, b: any) => b.store_size_bytes - a.store_size_bytes).slice(0, 40).map((d: any) => ({ name: d.data_stream, bytes: d.store_size_bytes, last_activity: d.maximum_timestamp ? new Date(d.maximum_timestamp).toISOString() : undefined })))] },
  { id: 'fleet-settings', match: /^\/app\/fleet\/settings/, title: 'Fleet settings', calls: [kb('outputs', 'api/fleet/outputs', (r) => (r.items ?? []).map((o: any) => ({ name: o.name, type: o.type, hosts: o.hosts, default: o.is_default }))), kb('Fleet server hosts', 'api/fleet/fleet_server_hosts', (r) => (r.items ?? []).map((h: any) => ({ name: h.name, hosts: h.host_urls, default: h.is_default })))] },
  { id: 'integrations', match: /^\/app\/integrations/, title: 'Integrations', calls: [kb('installed integrations', 'api/fleet/epm/packages/installed?perPage=100', (r) => ({ total: r.total, items: (r.items ?? []).map((p: any) => ({ name: p.name, version: p.version, status: p.status, data_streams: (p.dataStreams ?? []).length })) }))] },
  { id: 'osquery', match: /^\/app\/osquery/, title: 'Osquery', calls: [kb('live queries', 'api/osquery/live_queries?pageSize=10', (r) => compact(r.data?.items ?? r.items ?? r, { maxArray: 10, maxDepth: 5 })), kb('saved queries', 'api/osquery/saved_queries?pageSize=20', (r) => (r.data ?? []).map((q: any) => ({ id: q.id, description: q.description, query: String(q.query ?? '').slice(0, 200) }))), kb('packs', 'api/osquery/packs?pageSize=20', (r) => (r.data ?? []).map((p: any) => ({ name: p.name, enabled: p.enabled, queries: Object.keys(p.queries ?? {}).length })))] },

  // ---------- operations
  { id: 'monitoring', match: /^\/app\/monitoring/, title: 'Stack monitoring', calls: [es('cluster health', '_cluster/health'), es('nodes', '_cat/nodes?h=name,node.role,heap.percent,ram.percent,cpu,load_1m,disk.used_percent,version&format=json'), es('unassigned shards', '_cat/shards?h=index,shard,prirep,state,unassigned.reason&format=json', (r) => (r ?? []).filter((s: any) => s.state !== 'STARTED').slice(0, 30)), es('thread pool queues and rejections', '_cat/thread_pool?h=node_name,name,active,queue,rejected&format=json', (r) => (r ?? []).filter((t: any) => Number(t.queue) > 0 || Number(t.rejected) > 0).slice(0, 30)), es('pending tasks', '_cluster/pending_tasks', (r) => (r.tasks ?? []).slice(0, 10))] },
  { id: 'status', match: /^\/status/, title: 'Kibana status', calls: [kb('status', 'api/status', (r) => ({ overall: r.status?.overall?.level, version: r.version?.number, degraded: Object.entries<any>(r.status?.plugins ?? {}).filter(([, v]) => v.level !== 'available').map(([k, v]) => ({ plugin: k, level: v.level, summary: v.summary })) }))] },

  // ---------- elasticsearch / search
  { id: 'search-connectors', match: /^\/app\/enterprise_search\/content\/(connectors|crawlers|search_indices)/, title: 'Search content', calls: [es('connectors', '_connector?size=50', (r) => (r.results ?? []).map((x: any) => ({ id: x.id, name: x.name, index: x.index_name, type: x.service_type, status: x.status, last_sync: x.last_sync_status, last_sync_error: x.last_sync_error, error: x.error }))), es('search indices', '_cat/indices/search-*?h=index,docs.count,store.size&bytes=b&format=json')] },
  { id: 'search-apps', match: /^\/app\/enterprise_search\/(applications|analytics|elasticsearch|vector_search|semantic_search|ai_search|overview)|^\/app\/elasticsearch\/relevance/, title: 'Search', calls: [es('search applications', '_application/search_application', (r) => (r.results ?? []).map((a: any) => ({ name: a.name, indices: a.indices }))), es('analytics collections', '_application/analytics'), es('inference endpoints', '_inference/_all', (r) => (r.endpoints ?? []).map((e: any) => ({ id: e.inference_id, task: e.task_type, service: e.service })))] },
];

function sloShape(r: any) {
  const items = r.results ?? r.items ?? [];
  return {
    total: r.total ?? items.length,
    by_status: items.reduce((m: any, s: any) => ((m[s.summary?.status ?? 'unknown'] = (m[s.summary?.status ?? 'unknown'] ?? 0) + 1), m), {}),
    slos: items.slice(0, 40).map((s: any) => ({ id: s.id, name: s.name, status: s.summary?.status, sli: s.summary?.sliValue, budget_remaining: s.summary?.errorBudget?.remaining, objective: s.objective?.target, instance: s.instanceId !== '*' ? s.instanceId : undefined })),
  };
}

// ------------------------------------------------------------------ run
export interface ProviderResult {
  title: string;
  text: string;
  evidence: Evidence[];
}

const PROVIDER_BUDGET = 14000;

export function providerFor(route?: string): Provider | undefined {
  if (!route) return undefined;
  return P.find((p) => p.match.test(route));
}

/** Runs the provider of the user's page; every call as the user, each result size-limited. */
export async function runProvider(
  deps: { es: ElasticsearchClient; kibana?: KibanaCtx; page: PageContext; evId: () => string; logger: Logger }
): Promise<ProviderResult | undefined> {
  const route = deps.page.route;
  const p = providerFor(route);
  if (!p) return undefined;
  const m = route!.match(p.match) ?? [];
  const r = deps.page.timeBounds ?? (deps.page.timeRange ? resolveRange(deps.page.timeRange) : resolveRange(undefined, p.defaultRange ?? 'now-24h'));
  let secCache: string[] | undefined;
  const c: PCtx = {
    es: deps.es,
    k: deps.kibana,
    page: deps.page,
    from: r.from,
    to: r.to,
    tz: deps.page.timeZone,
    m: Array.from(m).map((x) => (x ? decodeURIComponent(x) : x)),
    secIndex: async () => {
      if (secCache) return secCache;
      const v = await deps.kibana?.uiSettings?.get?.('securitySolution:defaultIndex').catch(() => undefined);
      secCache = Array.isArray(v) && v.length ? v.map(String) : ['logs-*', 'auditbeat-*', 'winlogbeat-*', 'filebeat-*', 'packetbeat-*'];
      return secCache;
    },
  };
  const per = Math.floor(PROVIDER_BUDGET / Math.max(1, p.calls.length));
  const evidence: Evidence[] = [];
  const blocks: string[] = [];
  await Promise.all(
    p.calls.map(async (call, i) => {
      const t0 = Date.now();
      try {
        const raw = await call.run(c);
        const shaped = call.shape ? call.shape(raw, c) : compact(stripSecrets(raw));
        const clean = compact(stripSecrets(shaped));
        let json = JSON.stringify(clean);
        const max = call.max ?? per;
        if (json.length > max) json = `${json.slice(0, max)}… (cut)`;
        const ev: Evidence = {
          id: '',
          kind: 'api',
          purpose: `${p.title}: ${call.label}`,
          dataset: p.title,
          query: call.query(c),
          language: 'API',
          hits: Array.isArray(clean) ? clean.length : clean?.total ?? 1,
          docs: [clean],
          source: 'Page context',
          durationMs: Date.now() - t0,
          timeFilter: `${c.from} → ${c.to}`,
          ts: new Date().toISOString(),
        };
        blocks[i] = `${call.label}: ${json}`;
        evidence[i] = ev;
      } catch (e: any) {
        const reason = e?.meta?.body?.error?.reason ?? e?.meta?.body?.error?.type ?? e?.message ?? String(e);
        // a missing privilege or feature: say so, so the model does not guess
        blocks[i] = `${call.label}: not available (${String(reason).slice(0, 200)})`;
        deps.logger.debug(`tocharian-ai: provider ${p.id} / ${call.label}: ${reason}`);
      }
    })
  );
  // evidence ids in call order
  const evs = evidence.filter(Boolean);
  for (const ev of evs) ev.id = deps.evId();
  const texts = blocks.map((b, i) => (evidence[i] ? `${b} [${evidence[i].id}]` : b)).filter(Boolean);
  return {
    title: p.title,
    evidence: evs,
    text: [`Data behind this page (${p.title}; loaded now with the user's privileges, time range ${c.from} → ${c.to}; cite the evidence ids):`, ...texts, ...(p.hint ? [p.hint] : [])].join('\n'),
  };
}

/** For the inventory check: which routes have a provider. */
export const PROVIDERS = P.map((p) => ({ id: p.id, title: p.title, match: String(p.match) }));
