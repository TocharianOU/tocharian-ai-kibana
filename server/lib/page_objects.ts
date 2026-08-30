/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Details of the objects the user is looking at (ML job, APM service, alert,
 * rule, case, host). The browser only sends their ids (read from the URL);
 * everything here is loaded with the current user's own clients, so a user
 * never gets details of something they could not open themselves.
 */

import type { ElasticsearchClient, Logger } from '@kbn/core/server';
import dateMath from '@kbn/datemath';
import { fromKueryExpression, toElasticsearchQuery } from '@kbn/es-query';
import type { Evidence, PageObject } from '../../common';
import type { KibanaCtx } from './kibana_tools';
import type { Masker } from './masking';

export interface ObjectDeps {
  es: ElasticsearchClient;
  kibana?: KibanaCtx;
  mask: Masker;
  timeRange?: { from: string; to: string };
  evId: () => string;
  logger: Logger;
}

export interface ObjectDetails {
  /** one block per object, for the model */
  text: string[];
  evidence: Evidence[];
}

const TIMEOUT = '10s';

/** Absolute bounds of a Kibana time range ("now-15m" → ISO); default: last 24 hours. */
export function resolveRange(tr?: { from: string; to: string }, fallback = 'now-24h'): { from: string; to: string; fromMs: number; toMs: number } {
  const from = dateMath.parse(tr?.from ?? fallback) ?? dateMath.parse(fallback)!;
  const to = dateMath.parse(tr?.to ?? 'now', { roundUp: true }) ?? dateMath.parse('now')!;
  return { from: from.toISOString(), to: to.toISOString(), fromMs: from.valueOf(), toMs: to.valueOf() };
}

const rangeFilter = (r: { from: string; to: string }, field = '@timestamp') => ({ range: { [field]: { gte: r.from, lte: r.to, format: 'strict_date_optional_time' } } });

function kql(q?: string | number): any | undefined {
  if (!q || typeof q !== 'string') return undefined;
  try {
    return toElasticsearchQuery(fromKueryExpression(q));
  } catch {
    return undefined;
  }
}

const reason = (e: any) => e?.meta?.body?.error?.reason ?? e?.meta?.body?.error?.type ?? e?.message ?? String(e);
const fmt = (n: any, d = 1) => (typeof n === 'number' && isFinite(n) ? (Math.abs(n) >= 100 ? Math.round(n).toLocaleString('en') : n.toFixed(d)) : '-');

export async function describePageObjects(objects: PageObject[], deps: ObjectDeps): Promise<ObjectDetails> {
  const out: ObjectDetails = { text: [], evidence: [] };
  for (const o of objects.slice(0, 4)) {
    const t0 = Date.now();
    try {
      const r = await HANDLERS[o.kind]?.(o, deps);
      if (!r) continue;
      for (const ev of r.evidence) ev.durationMs = ev.durationMs || Date.now() - t0;
      out.text.push(r.text);
      out.evidence.push(...r.evidence);
    } catch (e: any) {
      // typically a missing privilege or license (e.g. ML): tell the model, so it does not guess
      out.text.push(`${o.kind} "${o.id}": details could not be loaded (${reason(e)}).`);
      deps.logger.debug(`tocharian-ai: page object ${o.kind} ${o.id}: ${reason(e)}`);
    }
  }
  return out;
}

type Handler = (o: PageObject, d: ObjectDeps) => Promise<{ text: string; evidence: Evidence[] } | undefined>;

function ev(d: ObjectDeps, purpose: string, dataset: string, query: string, extra: Partial<Evidence>): Evidence {
  return {
    id: d.evId(),
    kind: 'dsl',
    purpose,
    dataset,
    query,
    language: 'Query DSL',
    hits: 0,
    source: 'Elasticsearch',
    durationMs: 0,
    ts: new Date().toISOString(),
    ...extra,
  };
}

// ---------------------------------------------------------------- ML job
const mlJob: Handler = async (o, d) => {
  const t0 = Date.now();
  const jobs: any = await d.es.ml.getJobs({ job_id: o.id } as any);
  const job = jobs.jobs?.[0];
  if (!job) return { text: `ML job "${o.id}": not found.`, evidence: [] };
  const stats: any = await d.es.ml.getJobStats({ job_id: o.id } as any).catch(() => undefined);
  const st = stats?.jobs?.[0];
  const p = o.params ?? {};
  const window = p.selectedFrom ? { from: String(p.selectedFrom), to: String(p.selectedTo ?? p.selectedFrom) } : undefined;
  const r = window ? { ...resolveRange(), from: window.from, to: window.to } : resolveRange(d.timeRange, 'now-7d');
  const body = { start: r.from, end: r.to, sort: 'record_score', desc: true, exclude_interim: true, page: { from: 0, size: 15 } };
  const rec: any = await d.es.ml.getRecords({ job_id: o.id, ...body } as any);
  const records = (rec.records ?? []).map((x: any) => ({
    timestamp: new Date(x.timestamp).toISOString(),
    record_score: Math.round(x.record_score),
    detector_index: x.detector_index,
    function: x.function,
    field_name: x.field_name,
    by: x.by_field_value,
    partition: x.partition_field_value,
    over: x.over_field_value,
    actual: x.actual,
    typical: x.typical,
    influencers: (x.influencers ?? []).map((i: any) => `${i.influencer_field_name}=${(i.influencer_field_values ?? []).slice(0, 3).join('|')}`).join('; '),
  }));
  const e = ev(d, `ML job ${o.id}: top anomalies`, '.ml-anomalies-*', `GET _ml/anomaly_detectors/${o.id}/results/records\n${JSON.stringify(body, null, 2)}`, {
    hits: rec.count ?? records.length,
    docs: records,
    source: 'Machine Learning',
    durationMs: Date.now() - t0,
    timeFilter: `${r.from} → ${r.to}`,
  });
  const ac = job.analysis_config ?? {};
  const detectors = (ac.detectors ?? []).map((x: any, i: number) => `#${i} ${x.detector_description ?? `${x.function}(${x.field_name ?? ''})`}`).join('; ');
  const indices = job.datafeed_config?.indices?.join(', ');
  // for the model: the values with the names of their fields, so the masking rules of those fields apply
  const shown = d.mask.maskDoc((rec.records ?? []).slice(0, 10).map(mlRecordForModel));
  return {
    evidence: [e],
    text: [
      `ML anomaly detection job "${o.id}"${job.description ? ` — ${job.description}` : ''} (page: ${p.view === 'timeseriesexplorer' ? 'single metric viewer' : 'anomaly explorer'}).`,
      `Detectors: ${detectors}; bucket span ${ac.bucket_span}; influencers ${(ac.influencers ?? []).join(', ') || '-'}; source ${indices ?? '-'}${job.datafeed_config?.query ? `; datafeed query ${JSON.stringify(job.datafeed_config.query).slice(0, 300)}` : ''}.`,
      st ? `State ${st.state}; datafeed records up to ${st.data_counts?.latest_record_timestamp ? new Date(st.data_counts.latest_record_timestamp).toISOString() : '-'}; memory ${st.model_size_stats?.memory_status ?? '-'}.` : '',
      p.detectorIndex !== undefined ? `The user views detector #${p.detectorIndex}${p.entities ? ` for ${p.entities}` : ''}.` : '',
      window ? `The user selected the swim lane cell ${window.from} → ${window.to}${p.selectedLanes ? ` (${p.viewBy ?? 'lane'}: ${p.selectedLanes})` : ''}; the anomalies below are for that cell.` : '',
      `Evidence ${e.id}: ${rec.count ?? records.length} anomaly record(s) ${r.from} → ${r.to}, highest scores first (score 75+ critical, 50+ major, 25+ minor): ${JSON.stringify(shown).slice(0, 4000)}`,
      `To look at the source data around an anomaly, query ${indices ?? 'the source indices'} for that time and entity.`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
};

// ---------------------------------------------------------------- APM service
const APM_TRACES = 'traces-apm*,apm-*';
const APM_ERRORS = 'logs-apm.error*,apm-*';
const apmService: Handler = async (o, d) => {
  const p = o.params ?? {};
  const r = resolveRange(d.timeRange, 'now-15m');
  const base: any[] = [{ term: { 'service.name': o.id } }, rangeFilter(r)];
  if (p.environment && p.environment !== 'ENVIRONMENT_ALL') {
    base.push(p.environment === 'ENVIRONMENT_NOT_DEFINED' ? { bool: { must_not: { exists: { field: 'service.environment' } } } } : { term: { 'service.environment': p.environment } });
  }
  const kq = kql(p.kuery);
  if (kq) base.push(kq);
  const tx: any[] = [...base, { term: { 'processor.event': 'transaction' } }];
  if (p.transactionType) tx.push({ term: { 'transaction.type': p.transactionType } });
  if (p.transactionName) tx.push({ term: { 'transaction.name': p.transactionName } });
  const txBody = {
    size: 0,
    track_total_hits: true,
    timeout: TIMEOUT,
    query: { bool: { filter: tx } },
    aggs: {
      latency: { percentiles: { field: 'transaction.duration.us', percents: [50, 95, 99] } },
      failed: { filter: { term: { 'event.outcome': 'failure' } } },
      outcome: { filter: { terms: { 'event.outcome': ['success', 'failure'] } } },
      types: { terms: { field: 'transaction.type', size: 3 } },
      top: {
        terms: { field: 'transaction.name', size: 8 },
        aggs: { p95: { percentiles: { field: 'transaction.duration.us', percents: [95] } }, failed: { filter: { term: { 'event.outcome': 'failure' } } } },
      },
    },
  };
  const t0 = Date.now();
  const txr: any = await d.es.search({ index: APM_TRACES, ignore_unavailable: true, allow_no_indices: true, ...txBody } as any);
  const total = txr.hits?.total?.value ?? 0;
  const minutes = Math.max(1, (r.toMs - r.fromMs) / 60000);
  const a = txr.aggregations ?? {};
  const pct = (x: any, k: string) => (x?.values?.[k] ?? null) as number | null;
  const failRate = a.outcome?.doc_count ? (a.failed.doc_count / a.outcome.doc_count) * 100 : undefined;
  const top = (a.top?.buckets ?? []).map(
    (b: any) => `${b.key}: ${b.doc_count} (${fmt(b.doc_count / minutes)}/min), p95 ${fmt((pct(b.p95, '95.0') ?? 0) / 1000)} ms, failed ${b.failed.doc_count}`
  );
  const e1 = ev(d, `APM ${o.id}: transactions`, APM_TRACES, `GET ${APM_TRACES}/_search\n${JSON.stringify(txBody, null, 2)}`, {
    hits: total,
    aggregations: a,
    source: 'APM',
    durationMs: Date.now() - t0,
    timeFilter: `${r.from} → ${r.to}`,
  });

  const er: any[] = [...base, { term: { 'processor.event': 'error' } }];
  if (p.errorGroupId) er.push({ term: { 'error.grouping_key': p.errorGroupId } });
  const erBody = {
    size: 0,
    track_total_hits: true,
    timeout: TIMEOUT,
    query: { bool: { filter: er } },
    aggs: {
      groups: {
        terms: { field: 'error.grouping_key', size: 6 },
        aggs: { sample: { top_hits: { size: 1, sort: [{ '@timestamp': 'desc' }], _source: ['@timestamp', 'error.exception.message', 'error.exception.type', 'error.log.message', 'error.culprit', 'transaction.name'] } } },
      },
    },
  };
  const t1 = Date.now();
  const err: any = await d.es.search({ index: APM_ERRORS, ignore_unavailable: true, allow_no_indices: true, ...erBody } as any).catch(() => undefined);
  const groups = (err?.aggregations?.groups?.buckets ?? []).map((b: any) => {
    const s = b.sample?.hits?.hits?.[0]?._source ?? {};
    const ex = s.error?.exception;
    const msg = (Array.isArray(ex) ? ex[0]?.message : ex?.message) ?? s.error?.log?.message ?? '';
    const type = (Array.isArray(ex) ? ex[0]?.type : ex?.type) ?? '';
    return { group: b.key, count: b.doc_count, type, message: String(msg).slice(0, 200), culprit: s.error?.culprit, transaction: s.transaction?.name, last: s['@timestamp'] };
  });
  const evs = [e1];
  let errLine = '';
  if (err) {
    const e2 = ev(d, `APM ${o.id}: errors`, APM_ERRORS, `GET ${APM_ERRORS}/_search\n${JSON.stringify(erBody, null, 2)}`, {
      hits: err.hits?.total?.value ?? 0,
      docs: groups,
      source: 'APM',
      durationMs: Date.now() - t1,
      timeFilter: `${r.from} → ${r.to}`,
    });
    evs.push(e2);
    errLine = `Evidence ${e2.id}: ${err.hits?.total?.value ?? 0} error(s)${p.errorGroupId ? ` in error group ${p.errorGroupId} (the one the user has open)` : ''}; top groups: ${JSON.stringify(d.mask.maskDoc(groups)).slice(0, 2500)}`;
  }
  return {
    evidence: evs,
    text: [
      `APM service "${o.id}"${p.environment ? `, environment ${p.environment}` : ''}${p.tab ? `, page ${p.tab}` : ''}${p.transactionName ? `, transaction "${p.transactionName}"` : ''}${p.kuery ? `, filter ${p.kuery}` : ''}; ${r.from} → ${r.to}.`,
      !total
        ? `Evidence ${e1.id}: no transactions of this service in ${APM_TRACES} in this time range (latency and failure rate cannot be computed).`
        : `Evidence ${e1.id}: ${total} transaction(s) (${fmt(total / minutes)}/min); latency p50 ${fmt((pct(a.latency, '50.0') ?? 0) / 1000)} ms, p95 ${fmt((pct(a.latency, '95.0') ?? 0) / 1000)} ms, p99 ${fmt((pct(a.latency, '99.0') ?? 0) / 1000)} ms; failed transaction rate ${failRate === undefined ? '-' : `${fmt(failRate, 2)} %`}; types ${(a.types?.buckets ?? []).map((b: any) => b.key).join(', ')}.`,
      top.length ? `Busiest transactions: ${top.join('; ')}` : '',
      errLine,
      `APM data is in ${APM_TRACES} (transactions, spans) and ${APM_ERRORS} (errors); durations are in microseconds (transaction.duration.us).`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
};

// ---------------------------------------------------------------- alert
const ALERT_FIELDS = [
  '@timestamp',
  'kibana.alert.rule.name',
  'kibana.alert.rule.uuid',
  'kibana.alert.rule.category',
  'kibana.alert.reason',
  'kibana.alert.severity',
  'kibana.alert.risk_score',
  'kibana.alert.status',
  'kibana.alert.workflow_status',
  'kibana.alert.start',
  'kibana.alert.original_time',
  'kibana.alert.evaluation.value',
  'kibana.alert.evaluation.threshold',
  'kibana.alert.threat',
  'host.name',
  'user.name',
  'source.ip',
  'destination.ip',
  'process.name',
  'process.command_line',
  'file.path',
  'event.action',
  'event.category',
  'service.name',
  'message',
];

function pick(src: any, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    let v: any = src?.[f];
    if (v === undefined) v = f.split('.').reduce((x: any, k) => (x == null ? undefined : x[k]), src);
    if (v !== undefined && v !== null && v !== '') out[f] = typeof v === 'string' ? v.slice(0, 500) : v;
  }
  return out;
}

const alert: Handler = async (o, d) => {
  const t0 = Date.now();
  const index = String(o.params?.index ?? '.alerts-*');
  const body = { size: 1, query: { ids: { values: [o.id] } } };
  const res: any = await d.es.search({ index, expand_wildcards: ['open', 'hidden'], ignore_unavailable: true, allow_no_indices: true, ...body } as any);
  const hit = res.hits?.hits?.[0];
  if (!hit) return { text: `Alert "${o.id}": not found or not readable with the user's privileges.`, evidence: [] };
  const doc = pick(hit._source, ALERT_FIELDS);
  const e = ev(d, `alert ${o.id}`, '.alerts-*', `GET ${hit._index}/_doc/${o.id}`, { hits: 1, docs: [{ _index: hit._index, _id: hit._id, ...doc }], source: 'Kibana alerts', durationMs: Date.now() - t0 });

  // how often the same rule fired recently, and on which hosts
  const ruleId = (doc['kibana.alert.rule.uuid'] as string) ?? undefined;
  let related = '';
  if (ruleId) {
    const rb = {
      size: 0,
      track_total_hits: true,
      timeout: TIMEOUT,
      query: { bool: { filter: [{ term: { 'kibana.alert.rule.uuid': ruleId } }, { range: { '@timestamp': { gte: 'now-7d' } } }] } },
      aggs: { hosts: { terms: { field: 'host.name', size: 5 } }, per_day: { date_histogram: { field: '@timestamp', calendar_interval: 'day', min_doc_count: 0 } } },
    };
    const t1 = Date.now();
    const rr: any = await d.es.search({ index: '.alerts-*', expand_wildcards: ['open', 'hidden'], ignore_unavailable: true, allow_no_indices: true, ...rb } as any).catch(() => undefined);
    if (rr) {
      const e2 = ev(d, 'alerts of the same rule, last 7 days', '.alerts-*', `GET .alerts-*/_search\n${JSON.stringify(rb, null, 2)}`, {
        hits: rr.hits?.total?.value ?? 0,
        aggregations: rr.aggregations,
        source: 'Kibana alerts',
        durationMs: Date.now() - t1,
      });
      e.durationMs = Date.now() - t0;
      related = `Evidence ${e2.id}: the same rule created ${rr.hits?.total?.value ?? 0} alert(s) in the last 7 days; per day ${(rr.aggregations?.per_day?.buckets ?? []).map((b: any) => b.doc_count).join(', ')}; hosts ${(rr.aggregations?.hosts?.buckets ?? []).map((b: any) => `${d.mask.maskText(String(b.key))} ${b.doc_count}`).join(', ') || '-'}.`;
      return { evidence: [e, e2], text: [`The user has alert ${o.id} open (evidence ${e.id}): ${JSON.stringify(d.mask.maskDoc(doc)).slice(0, 3500)}`, related].join('\n') };
    }
  }
  return { evidence: [e], text: `The user has alert ${o.id} open (evidence ${e.id}): ${JSON.stringify(d.mask.maskDoc(doc)).slice(0, 3500)}` };
};

// ---------------------------------------------------------------- rule
const rule: Handler = async (o, d) => {
  if (!d.kibana?.rules) return { text: `Rule "${o.id}": alerting is not available.`, evidence: [] };
  const t0 = Date.now();
  const x: any = await d.kibana.rules.get({ id: o.id });
  const params = JSON.stringify(x.params ?? {});
  const r = resolveRange(d.timeRange, 'now-7d');
  const ab = {
    size: 0,
    track_total_hits: true,
    timeout: TIMEOUT,
    query: { bool: { filter: [{ term: { 'kibana.alert.rule.uuid': o.id } }, rangeFilter(r)] } },
    aggs: {
      status: { terms: { field: 'kibana.alert.status', size: 4 } },
      workflow: { terms: { field: 'kibana.alert.workflow_status', size: 4 } },
      hosts: { terms: { field: 'host.name', size: 5 } },
    },
  };
  const ar: any = await d.es.search({ index: '.alerts-*', expand_wildcards: ['open', 'hidden'], ignore_unavailable: true, allow_no_indices: true, ...ab } as any).catch(() => undefined);
  const e = ev(d, `rule ${x.name}: alerts`, '.alerts-*', `GET .alerts-*/_search\n${JSON.stringify(ab, null, 2)}`, {
    hits: ar?.hits?.total?.value ?? 0,
    aggregations: ar?.aggregations,
    source: 'Kibana alerting',
    durationMs: Date.now() - t0,
    timeFilter: `${r.from} → ${r.to}`,
  });
  const terms = (k: string) => (ar?.aggregations?.[k]?.buckets ?? []).map((b: any) => `${d.mask.maskText(String(b.key))} ${b.doc_count}`).join(', ') || '-';
  return {
    evidence: [e],
    text: [
      `The user has rule "${x.name}" open (id ${o.id}, type ${x.alertTypeId ?? x.ruleTypeId}, ${x.enabled ? 'enabled' : 'disabled'}${x.muteAll ? ', muted' : ''}, every ${x.schedule?.interval}, ${x.actions?.length ?? 0} action(s)${x.tags?.length ? `, tags ${x.tags.join(', ')}` : ''}).`,
      `Last run: ${x.lastRun?.outcome ?? x.executionStatus?.status ?? '-'}${x.lastRun?.outcomeMsg?.length ? ` — ${String(x.lastRun.outcomeMsg.join(' ')).slice(0, 300)}` : ''}${x.executionStatus?.error?.message ? ` — ${String(x.executionStatus.error.message).slice(0, 300)}` : ''}${x.executionStatus?.lastExecutionDate ? ` at ${new Date(x.executionStatus.lastExecutionDate).toISOString()}` : ''}.`,
      `Parameters: ${d.mask.maskText(params.slice(0, 1800))}`,
      `Evidence ${e.id}: ${ar?.hits?.total?.value ?? 0} alert(s) from this rule ${r.from} → ${r.to}; status ${terms('status')}; workflow ${terms('workflow')}; hosts ${terms('hosts')}.`,
    ].join('\n'),
  };
};

// ---------------------------------------------------------------- case
const kase: Handler = async (o, d) => {
  if (!d.kibana?.cases) return { text: `Case "${o.id}": cases are not available.`, evidence: [] };
  const c: any = await d.kibana.cases.cases.get({ id: o.id, includeComments: true });
  const comments = (c.comments ?? []).slice(-15).map((x: any) => {
    if (x.type === 'user') return `- ${x.created_by?.username ?? ''} ${x.created_at}: ${d.mask.maskText(String(x.comment ?? '').slice(0, 400))}`;
    if (x.type === 'alert') return `- alert(s) attached: ${[].concat(x.alertId ?? []).slice(0, 5).join(', ')} (rule ${x.rule?.name ?? '-'})`;
    return `- ${x.type} attachment`;
  });
  return {
    evidence: [],
    text: [
      `The user has case "${d.mask.maskText(String(c.title))}" open (id ${o.id}, owner ${c.owner}, status ${c.status}, severity ${c.severity}, ${c.totalAlerts ?? 0} alert(s), ${c.totalComment ?? 0} comment(s), created ${c.created_at} by ${c.created_by?.username ?? '-'}${c.tags?.length ? `, tags ${c.tags.join(', ')}` : ''}${c.assignees?.length ? `, ${c.assignees.length} assignee(s)` : ''}).`,
      `Description: ${d.mask.maskText(String(c.description ?? '').slice(0, 1500))}`,
      comments.length ? `Latest comments and attachments:\n${comments.join('\n')}` : '',
      'Use alerts_search or query .alerts-* to look at the attached alerts.',
    ]
      .filter(Boolean)
      .join('\n'),
  };
};

// ---------------------------------------------------------------- host
const host: Handler = async (o, d) => {
  const r = resolveRange(d.timeRange, 'now-1h');
  const f = [{ term: { 'host.name': o.id } }, rangeFilter(r)];
  const mb = {
    size: 0,
    track_total_hits: true,
    timeout: TIMEOUT,
    query: { bool: { filter: f } },
    aggs: {
      cpu: { avg: { field: 'system.cpu.total.norm.pct' } },
      cpu_max: { max: { field: 'system.cpu.total.norm.pct' } },
      mem: { avg: { field: 'system.memory.actual.used.pct' } },
      load: { avg: { field: 'system.load.1' } },
      disk: { max: { field: 'system.filesystem.used.pct' } },
      os: { terms: { field: 'host.os.name', size: 1 } },
    },
  };
  const lb = {
    size: 0,
    track_total_hits: true,
    timeout: TIMEOUT,
    query: { bool: { filter: f } },
    aggs: { level: { terms: { field: 'log.level', size: 6 } }, datasets: { terms: { field: 'data_stream.dataset', size: 6 } } },
  };
  const t0 = Date.now();
  const [m, l]: any[] = await Promise.all([
    d.es.search({ index: 'metrics-*,metricbeat-*', ignore_unavailable: true, allow_no_indices: true, ...mb } as any).catch(() => undefined),
    d.es.search({ index: 'logs-*,filebeat-*', ignore_unavailable: true, allow_no_indices: true, ...lb } as any).catch(() => undefined),
  ]);
  const pctv = (v: any) => (typeof v === 'number' ? `${(v * 100).toFixed(1)} %` : '-');
  const a = m?.aggregations ?? {};
  const evs: Evidence[] = [];
  const lines = [`The user is looking at host "${d.mask.maskText(o.id)}"; ${r.from} → ${r.to}.`];
  if (m) {
    const e = ev(d, `host ${o.id}: metrics`, 'metrics-*', `GET metrics-*,metricbeat-*/_search\n${JSON.stringify(mb, null, 2)}`, { hits: m.hits?.total?.value ?? 0, aggregations: a, durationMs: Date.now() - t0, timeFilter: `${r.from} → ${r.to}` });
    evs.push(e);
    lines.push(
      `Evidence ${e.id}: ${m.hits?.total?.value ?? 0} metric document(s); CPU avg ${pctv(a.cpu?.value)}, max ${pctv(a.cpu_max?.value)}; memory used avg ${pctv(a.mem?.value)}; load(1m) avg ${fmt(a.load?.value, 2)}; fullest disk ${pctv(a.disk?.value)}; OS ${a.os?.buckets?.[0]?.key ?? '-'}.`
    );
  }
  if (l) {
    const e = ev(d, `host ${o.id}: logs`, 'logs-*', `GET logs-*,filebeat-*/_search\n${JSON.stringify(lb, null, 2)}`, { hits: l.hits?.total?.value ?? 0, aggregations: l.aggregations, durationMs: Date.now() - t0, timeFilter: `${r.from} → ${r.to}` });
    evs.push(e);
    const t = (k: string) => (l.aggregations?.[k]?.buckets ?? []).map((b: any) => `${b.key} ${b.doc_count}`).join(', ') || '-';
    lines.push(`Evidence ${e.id}: ${l.hits?.total?.value ?? 0} log line(s); by level ${t('level')}; by dataset ${t('datasets')}.`);
  }
  return { evidence: evs, text: lines.join('\n') };
};

const HANDLERS: Record<PageObject['kind'], Handler> = { ml_job: mlJob, apm_service: apmService, alert, rule, case: kase, host };

/** An anomaly record for the model: values stay next to the names of their fields (see Masker.maskDoc). */
export function mlRecordForModel(x: any) {
  return {
    timestamp: new Date(x.timestamp).toISOString(),
    record_score: Math.round(x.record_score),
    detector_index: x.detector_index,
    function: x.function,
    field_name: x.field_name,
    by_field_name: x.by_field_name,
    by_field_value: x.by_field_value,
    partition_field_name: x.partition_field_name,
    partition_field_value: x.partition_field_value,
    over_field_name: x.over_field_name,
    over_field_value: x.over_field_value,
    actual: x.actual,
    typical: x.typical,
    influencers: (x.influencers ?? []).map((i: any) => ({
      influencer_field_name: i.influencer_field_name,
      influencer_field_values: (i.influencer_field_values ?? []).slice(0, 3),
    })),
  };
}
