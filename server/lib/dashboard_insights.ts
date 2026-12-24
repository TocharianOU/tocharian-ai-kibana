/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Dashboard data awareness without screenshots: every panel's query is read
 * from its saved definition and re-run here with the dashboard's current time
 * range, query and filters, with the current user's privileges. Simple robust
 * statistics then point out spikes, drops, level shifts and changes against
 * the previous period of the same length. The model gets the findings (and
 * the queries as evidence), not thousands of numbers.
 *
 * Re-run: Lens (form based and ES|QL), aggregation based visualizations and
 * saved searches. Not re-run (reported as skipped): formulas, time shifts,
 * TSVB, Vega, Timelion, maps, markdown and other panel types.
 */

import crypto from 'crypto';
import type { ElasticsearchClient, Logger, SavedObjectsClientContract } from '@kbn/core/server';
import { buildEsQuery } from '@kbn/es-query';
import type { DashboardFinding, DashboardInsights, Evidence } from '../../common';
import { resolveRange } from './page_objects';

export type EsqlVariable = { key: string; value: unknown; type?: string };

/** The selections of the dashboard's saved ES|QL controls (Kibana 9 "esqlControl" panels). */
function savedEsqlVariables(cg: any): EsqlVariable[] {
  try {
    const panels = typeof cg?.panelsJSON === 'string' ? JSON.parse(cg.panelsJSON) : cg?.panels ?? {};
    const out: EsqlVariable[] = [];
    for (const p of Object.values<any>(panels)) {
      const e = p?.explicitInput ?? p;
      if (p?.type !== 'esqlControl' || !e?.variableName) continue;
      const sel = Array.isArray(e.selectedOptions) ? e.selectedOptions : [];
      if (!sel.length) continue;
      out.push({ key: String(e.variableName), value: e.singleSelect === false || e.variableType === 'multi_values' ? sel : sel[0], type: e.variableType });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * ES|QL parameters for the control variables a query uses: "?name" is a value
 * (a list for multi-value controls), "??name" a field or function name.
 */
function esqlParams(query: string, vars?: EsqlVariable[]): any[] {
  const out: any[] = [];
  for (const v of vars ?? []) {
    const name = String(v.key).replace(/^\?+/, '');
    if (!name || name === '_tstart' || name === '_tend') continue;
    const asIdentifier = new RegExp(`\\?\\?${name}\\b`).test(query);
    const asValue = new RegExp(`(^|[^?])\\?${name}\\b`).test(query);
    if (asIdentifier) out.push({ [name]: { identifier: String(Array.isArray(v.value) ? v.value[0] : v.value) } });
    else if (asValue) out.push({ [name]: v.value });
  }
  return out;
}

export interface InsightsRequest {
  dashboardId: string;
  timeRange?: { from: string; to: string };
  /** "kuery: …" / "lucene: …" as in PageContext.query, or a query object */
  query?: string | { query: string; language: string };
  filters?: any[];
  /** the page's resolved range and time zone (same buckets as the panels) */
  timeBounds?: { from: string; to: string };
  timeZone?: string;
  barTarget?: number;
  /** ES|QL control variables (Kibana 9) as the page has them; else the dashboard's saved selections */
  esqlVariables?: Array<{ key: string; value: unknown; type?: string }>;
}

interface Metric {
  name: string;
  label: string;
  op: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'cardinality' | 'percentile' | 'last' | 'formula';
  field?: string;
  percentile?: number;
  filter?: { query: string; language: string };
  /** formula: its parts (plain metrics) and the expression over their names */
  parts?: Metric[];
  ast?: any;
}

interface PanelSpec {
  title: string;
  type: string;
  index?: string;
  timeField?: string;
  metrics: Metric[];
  dateBucket?: boolean;
  /** the panel's own date histogram interval ('auto' when not set) */
  interval?: string;
  split?: { field: string; size: number };
  query?: { query: string; language: string };
  filters?: any[];
  esql?: string;
  skipped?: string;
  /** Lens layer setting: dashboard query and filters do not apply */
  ignoreGlobalFilters?: boolean;
  /** Lens sampling probability (< 1: Kibana shows sampled values) */
  sampling?: number;
  /** size of the panel's own terms grouping */
  termsSize?: number;
}

/** What one re-run panel produced; turned into evidence by the caller (ids are per conversation). */
export interface PanelRun {
  title: string;
  index: string;
  query: string;
  language: 'Query DSL' | 'ES|QL';
  hits: number;
  aggregations?: unknown;
  columns?: string[];
  rows?: unknown[][];
  ms: number;
}

export interface InsightsResult {
  insights: DashboardInsights;
  runs: PanelRun[];
  /** finding index → index into runs */
  findingRun: number[];
}

const MAX_PANELS = 30;
const BUDGET_MS = 30_000;
const SEARCH_TIMEOUT = '10s';
const REQUEST_TIMEOUT = 15_000;

// ---------------------------------------------------------------- cache
const cache = new Map<string, { at: number; value: Promise<InsightsResult> }>();
const TTL = 120_000;

export function dashboardInsights(
  /** user: the owner key (see owner.ts), only to keep cached results per user */
  deps: { es: ElasticsearchClient; so: SavedObjectsClientContract; logger: Logger; user: string; space: string },
  req: InsightsRequest
): Promise<InsightsResult> {
  const key = crypto.createHash('sha1').update(JSON.stringify([deps.user, deps.space, req.dashboardId, req.timeRange, req.timeBounds, req.timeZone, req.query, req.filters, req.esqlVariables])).digest('hex');
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at > TTL) cache.delete(k);
  const hit = cache.get(key);
  if (hit) return hit.value;
  const value = compute(deps, req).catch((e) => {
    cache.delete(key);
    throw e;
  });
  cache.set(key, { at: now, value });
  if (cache.size > 50) cache.delete(cache.keys().next().value!);
  return value;
}

async function compute(deps: { es: ElasticsearchClient; so: SavedObjectsClientContract; logger: Logger }, req: InsightsRequest): Promise<InsightsResult> {
  const t0 = Date.now();
  const range = req.timeBounds
    ? { from: req.timeBounds.from, to: req.timeBounds.to, fromMs: Date.parse(req.timeBounds.from), toMs: Date.parse(req.timeBounds.to) }
    : resolveRange(req.timeRange, 'now-15m');
  const tz = req.timeZone;
  const barTarget = req.barTarget ?? 50;
  const specs = await panelSpecs(deps.so, req.dashboardId);
  const vars = req.esqlVariables?.length ? req.esqlVariables : specs.esqlVariables;
  const dashQuery = toQuery(req.query);
  const insights: DashboardInsights = { dashboardId: req.dashboardId, title: specs.title, timeRange: { from: range.from, to: range.to }, findings: [], panels: [], ms: 0 };
  const runs: PanelRun[] = [];
  const findingRun: number[] = [];

  const todo = specs.panels.slice(0, MAX_PANELS);
  for (const p of specs.panels.slice(MAX_PANELS)) insights.panels.push({ title: p.title, status: 'skipped', reason: `more than ${MAX_PANELS} panels` });
  const results: Array<{ spec: PanelSpec; out?: { run: PanelRun; findings: DashboardFinding[]; summary: string }; error?: string; skipped?: string }> = todo.map((spec) => ({ spec }));

  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const i = next++;
      const r = results[i];
      if (r.spec.skipped) {
        r.skipped = r.spec.skipped;
        continue;
      }
      if (Date.now() - t0 > BUDGET_MS) {
        r.skipped = 'time budget used up';
        continue;
      }
      try {
        r.out = r.spec.esql
          ? await runEsql(deps.es, r.spec, range, vars)
          : await runDsl(deps.es, r.spec, range, r.spec.ignoreGlobalFilters ? undefined : dashQuery, r.spec.ignoreGlobalFilters ? [] : req.filters ?? [], tz, barTarget);
      } catch (e: any) {
        r.error = e?.meta?.body?.error?.reason ?? e?.meta?.body?.error?.caused_by?.reason ?? e?.message ?? String(e);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  for (const r of results) {
    if (r.out) {
      const ri = runs.push(r.out.run) - 1;
      insights.panels.push({ title: r.spec.title, status: 'ok', summary: r.out.summary });
      for (const f of r.out.findings) {
        insights.findings.push(f);
        findingRun.push(ri);
      }
    } else insights.panels.push({ title: r.spec.title, status: r.error ? 'error' : 'skipped', reason: r.error ?? r.skipped });
  }
  // strongest first
  const order = insights.findings.map((f, i) => ({ f, i, w: weight(f) })).sort((a, b) => b.w - a.w).slice(0, 8);
  insights.findings = order.map((x) => x.f);
  const fr = order.map((x) => findingRun[x.i]);
  insights.ms = Date.now() - t0;
  return { insights, runs, findingRun: fr };
}

function weight(f: DashboardFinding): number {
  const b = Math.abs(f.baseline ?? 0);
  const v = Math.abs(f.value ?? 0);
  const ratio = b > 0 ? Math.max(v / b, b / Math.max(v, 1e-9)) : v > 0 ? 10 : 1;
  return Math.min(ratio, 100) + (f.kind === 'spike' || f.kind === 'drop' ? 1 : 0);
}

function toQuery(q?: InsightsRequest['query']): { query: string; language: string } | undefined {
  if (!q) return undefined;
  if (typeof q === 'object') return q.query ? q : undefined;
  const m = q.match(/^(kuery|lucene):\s?([\s\S]*)$/);
  return m ? (m[2].trim() ? { language: m[1], query: m[2] } : undefined) : { language: 'kuery', query: q };
}

// ---------------------------------------------------------------- panel definitions
async function panelSpecs(so: SavedObjectsClientContract, id: string): Promise<{ title?: string; panels: PanelSpec[]; esqlVariables: EsqlVariable[] }> {
  const d = await so.get<any>('dashboard', id);
  const esqlVariables = savedEsqlVariables(d.attributes?.controlGroupInput);
  const panels: any[] = JSON.parse(d.attributes?.panelsJSON ?? '[]');
  const refs: any[] = d.references ?? [];
  const byRef = panels.map((p) => (p.panelRefName ? refs.find((r) => r.name === p.panelRefName || r.name === `${p.panelIndex}:${p.panelRefName}`) : undefined)).filter(Boolean);
  const loaded = new Map<string, any>();
  if (byRef.length) {
    const r = await so.bulkGet<any>(byRef.map((x: any) => ({ type: x.type, id: x.id })));
    for (const o of r.saved_objects as any[]) if (!o.error) loaded.set(`${o.type}:${o.id}`, o);
  }
  const dvCache = new Map<string, { title?: string; timeField?: string }>();
  const dataView = async (dvId?: string, adHoc?: any) => {
    if (!dvId) return {};
    if (adHoc?.[dvId]) return { title: adHoc[dvId].title, timeField: adHoc[dvId].timeFieldName };
    if (!dvCache.has(dvId)) {
      const o: any = await so.get('index-pattern', dvId).catch(() => undefined);
      dvCache.set(dvId, { title: o?.attributes?.title, timeField: o?.attributes?.timeFieldName });
    }
    return dvCache.get(dvId)!;
  };

  const out: PanelSpec[] = [];
  for (const p of panels) {
    const cfg = p.embeddableConfig ?? {};
    const ref = p.panelRefName ? refs.find((r) => r.name === p.panelRefName || r.name === `${p.panelIndex}:${p.panelRefName}`) : undefined;
    const saved = ref ? loaded.get(`${ref.type}:${ref.id}`) : undefined;
    const attrs = cfg.attributes ?? saved?.attributes ?? {};
    let attrRefs: any[] = cfg.attributes?.references ?? saved?.references ?? [];
    const prefix = `${p.panelIndex}:`;
    if (!attrRefs.length) attrRefs = refs.filter((r) => String(r.name).startsWith(prefix)).map((r) => ({ ...r, name: String(r.name).slice(prefix.length) }));
    const title = String(p.title || cfg.title || attrs.title || saved?.attributes?.title || '');
    try {
      if (p.type === 'lens') out.push(await lensSpec(title, attrs, attrRefs, dataView));
      else if (p.type === 'visualization') out.push(await visSpec(title, cfg, attrs, attrRefs, dataView));
      else if (p.type === 'search') out.push(await searchSpec(title, attrs, attrRefs, dataView));
      else if (/markdown|^links$|^image$/i.test(String(p.type))) out.push({ title, type: p.type, metrics: [], skipped: `markdown text panel (${p.type})` });
      else out.push({ title, type: p.type, metrics: [], skipped: `panel type ${p.type} is not re-run` });
    } catch (e: any) {
      out.push({ title, type: p.type, metrics: [], skipped: `definition not readable: ${e?.message}` });
    }
    // untitled panels (title hidden on the dashboard): name them after their first metric
    const last = out[out.length - 1];
    if (!last.title) last.title = last.metrics.map((m) => m.label).filter(Boolean).slice(0, 2).join(', ') || last.esql?.slice(0, 60) || String(p.type);
  }
  return { title: d.attributes?.title, esqlVariables, panels: out.filter((x) => !(x.skipped && /markdown|input_control|image|links/i.test(x.skipped))) };
}

type DvLookup = (id?: string, adHoc?: any) => Promise<{ title?: string; timeField?: string }>;

const LENS_OPS: Record<string, Metric['op']> = {
  count: 'count',
  sum: 'sum',
  average: 'avg',
  min: 'min',
  max: 'max',
  unique_count: 'cardinality',
  median: 'percentile',
  percentile: 'percentile',
  last_value: 'last',
};

/** A plain Lens metric column → Metric, or the reason it is not supported. */
function lensMetric(c: any, name: string): Metric | string {
  // these change what the number means; better skip the panel than report a wrong value
  if (c.timeShift) return 'time shift';
  if (c.reducedTimeRange) return 'reduced time range';
  if (c.timeScale) return 'per-time-unit normalisation';
  if (c.window) return 'time window';
  const op = LENS_OPS[c.operationType];
  if (!op) return c.operationType;
  return {
    name,
    label: c.customLabel ? c.label : c.label ?? `${c.operationType}(${c.sourceField ?? ''})`,
    op,
    field: c.sourceField && c.sourceField !== '___records___' ? c.sourceField : undefined,
    percentile: c.operationType === 'median' ? 50 : c.params?.percentile,
    filter: c.filter?.query ? c.filter : undefined,
  };
}

/** Formula column → metric with parts, if every part is a plain metric. */
function lensFormula(c: any, cols: Record<string, any>, name: string): Metric | string {
  const ref = cols[c.references?.[0]];
  if (!ref) return 'formula';
  if (c.timeScale || c.timeShift || c.reducedTimeRange) return 'formula with time scaling';
  const ast = ref.operationType === 'math' ? ref.params?.tinymathAst : c.references[0];
  const ids = new Set<string>();
  const walk = (n: any) => {
    if (typeof n === 'string') ids.add(n);
    else if (n?.type === 'function') (n.args ?? []).forEach(walk);
    else if (n?.type === 'variable') ids.add(n.value);
  };
  walk(ast);
  const parts: Metric[] = [];
  const map: Record<string, string> = {};
  for (const id of ids) {
    const col = cols[id];
    if (!col) return 'formula';
    const m = lensMetric(col, `${name}_${parts.length}`);
    if (typeof m === 'string') return `formula with ${m}`;
    parts.push(m);
    map[id] = m.name;
  }
  const rename = (n: any): any =>
    typeof n === 'string' ? map[n] ?? n : n?.type === 'variable' ? map[n.value] : n?.type === 'function' ? { ...n, args: (n.args ?? []).map(rename) } : n;
  return { name, label: c.customLabel || !c.params?.formula ? c.label : c.params.formula, op: 'formula', parts, ast: rename(ast) };
}

async function lensSpec(title: string, attrs: any, refs: any[], dv: DvLookup): Promise<PanelSpec> {
  const st = attrs.state ?? {};
  const type = `lens/${String(attrs.visualizationType ?? '').replace(/^lns/, '')}`;
  const base = { title, type, query: st.query?.query ? st.query : undefined, filters: (st.filters ?? []).filter((f: any) => !f?.meta?.disabled) };
  const text = Object.values<any>(st.datasourceStates?.textBased?.layers ?? {});
  const esql = st.query?.esql ?? text.find((l) => l.query?.esql)?.query?.esql;
  if (esql) return { ...base, query: undefined, metrics: [], esql: String(esql), timeField: text.find((l) => l.timeField)?.timeField };

  const layers = st.datasourceStates?.formBased?.layers ?? st.datasourceStates?.indexpattern?.layers ?? {};
  let lastUnsupported = '';
  for (const [layerId, layer] of Object.entries<any>(layers)) {
    const cols: Record<string, any> = layer.columns ?? {};
    const order: string[] = layer.columnOrder ?? Object.keys(cols);
    const metrics: Metric[] = [];
    let dateBucket = false;
    let split: PanelSpec['split'];
    let unsupported = '';
    // columns that only feed another column (e.g. the max under counter_rate) are not metrics of their own
    let interval: string | undefined;
    const fed = new Set<string>(Object.values<any>(cols).flatMap((c) => c?.references ?? []));
    for (const cid of order) {
      const c = cols[cid];
      if (!c) continue;
      if (fed.has(cid) && !c.isBucketed) continue;
      if (c.isBucketed) {
        if (c.operationType === 'date_histogram') {
          dateBucket = true;
          interval = c.params?.interval;
        }
        else if (c.operationType === 'terms' && !split) split = { field: c.sourceField, size: Math.min(Number(c.params?.size ?? 5), 20) };
        continue;
      }
      if (String(c.label ?? '').startsWith('Part of') || c.operationType === 'math' || c.operationType === 'static_value') continue;
      const m = c.operationType === 'formula' ? lensFormula(c, cols, `m${metrics.length}`) : lensMetric(c, `m${metrics.length}`);
      if (typeof m === 'string') unsupported = m;
      else metrics.push(m);
    }
    if (!metrics.length) {
      if (unsupported) lastUnsupported = unsupported;
      continue;
    }
    // by-value panels with an ad hoc data view keep the link in internalReferences
    const all = [...refs, ...(st.internalReferences ?? [])];
    const r = all.find((x) => x.name === `indexpattern-datasource-layer-${layerId}`) ?? all.find((x) => x.type === 'index-pattern');
    const v = await dv(r?.id ?? layer.indexPatternId, st.adHocDataViews);
    if (!v.title) return { ...base, metrics: [], skipped: 'data view not found' };
    return {
      ...base,
      index: v.title,
      timeField: v.timeField,
      metrics: metrics.slice(0, 4),
      dateBucket,
      interval,
      split,
      termsSize: split?.size,
      ignoreGlobalFilters: Boolean(layer.ignoreGlobalFilters),
      sampling: typeof layer.sampling === 'number' && layer.sampling < 1 ? layer.sampling : undefined,
    };
  }
  return { ...base, metrics: [], skipped: `not re-run: ${lastUnsupported || 'formula or unsupported operation'}` };
}

const VIS_OPS: Record<string, Metric['op']> = { count: 'count', sum: 'sum', avg: 'avg', min: 'min', max: 'max', cardinality: 'cardinality', median: 'percentile' };

async function visSpec(title: string, cfg: any, attrs: any, refs: any[], dv: DvLookup): Promise<PanelSpec> {
  const vis = cfg.savedVis ?? safeJson(attrs.visState) ?? {};
  const type = `visualization/${vis.type ?? '?'}`;
  if (['markdown', 'input_control_vis', 'metrics', 'vega', 'timelion', 'tagcloud_text', 'image'].includes(vis.type)) return { title, type, metrics: [], skipped: `${vis.type} panels are not re-run` };
  const aggs: any[] = vis.data?.aggs ?? vis.aggs ?? [];
  const metrics: Metric[] = [];
  let dateBucket = false;
  let interval: string | undefined;
  let split: PanelSpec['split'];
  for (const a of aggs) {
    if (a.enabled === false) continue;
    if (a.schema === 'metric' || a.schema === 'radius') {
      const op = VIS_OPS[a.type];
      if (op) metrics.push({ name: `m${metrics.length}`, label: a.params?.customLabel || `${a.type}(${a.params?.field ?? ''})`, op, field: a.params?.field, percentile: a.type === 'median' ? 50 : undefined });
    } else if (a.type === 'date_histogram') {
      dateBucket = true;
      interval = a.params?.interval;
    }
    else if (a.type === 'terms' && !split && a.params?.field) split = { field: a.params.field, size: Math.min(Number(a.params.size ?? 5), 5) };
  }
  if (!metrics.length) return { title, type, metrics: [], skipped: 'no supported metric' };
  const ss = cfg.savedVis?.data?.searchSource ?? safeJson(attrs.kibanaSavedObjectMeta?.searchSourceJSON) ?? {};
  const r = refs.find((x) => x.type === 'index-pattern');
  const v = await dv(r?.id ?? ss.index);
  if (!v.title) return { title, type, metrics: [], skipped: 'data view not found' };
  return { title, type, index: v.title, timeField: v.timeField, metrics: metrics.slice(0, 4), dateBucket, interval, split, query: ss.query?.query ? ss.query : undefined, filters: ss.filter };
}

async function searchSpec(title: string, attrs: any, refs: any[], dv: DvLookup): Promise<PanelSpec> {
  const ss = safeJson(attrs.kibanaSavedObjectMeta?.searchSourceJSON) ?? {};
  if (ss.query?.esql) return { title, type: 'search/esql', metrics: [], esql: String(ss.query.esql) };
  const r = refs.find((x) => x.type === 'index-pattern');
  const v = await dv(r?.id ?? ss.index);
  if (!v.title) return { title, type: 'search', metrics: [], skipped: 'data view not found' };
  return { title, type: 'search', index: v.title, timeField: v.timeField, metrics: [{ name: 'm0', label: 'Count', op: 'count' }], dateBucket: true, query: ss.query?.query ? ss.query : undefined, filters: ss.filter };
}

function safeJson(s: any): any {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- running
/**
 * Kibana's "auto" interval: the nice interval whose bucket count is nearest to
 * histogram:barTarget (default 50), so buckets line up with the panels'.
 */
const NICE: Array<[string, number, boolean]> = [
  ['1s', 1e3, false],
  ['5s', 5e3, false],
  ['10s', 1e4, false],
  ['30s', 3e4, false],
  ['1m', 6e4, false],
  ['5m', 3e5, false],
  ['10m', 6e5, false],
  ['30m', 18e5, false],
  ['1h', 36e5, false],
  ['3h', 108e5, false],
  ['12h', 432e5, false],
  ['1d', 864e5, true],
  ['1w', 6048e5, true],
  ['1M', 2592e6, true],
  ['1y', 31536e6, true],
];
const UNIT_MS: Record<string, number> = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5, M: 2592e6, q: 7776e6, y: 31536e6 };

/**
 * The interval the panel's chart uses: its own fixed interval ("30m", "1h", "d"…)
 * when set, else Kibana's auto interval; a fixed interval that would give more
 * buckets than Kibana draws (histogram:maxBars, 100 by default) is scaled up like Kibana does.
 */
function panelInterval(own: string | undefined, spanMs: number, barTarget: number): [string, number, boolean] {
  const m = String(own ?? '').match(/^(\d*)(ms|s|m|h|d|w|M|q|y)$/);
  if (!m) return autoInterval(spanMs, barTarget);
  const n = Number(m[1] || 1);
  const unit = m[2];
  const ms = n * UNIT_MS[unit];
  if (spanMs / ms > 1000) return autoInterval(spanMs, barTarget);
  const calendar = n === 1 && ['d', 'w', 'M', 'q', 'y'].includes(unit);
  return [calendar ? `1${unit}` : unit === 'd' || unit === 'w' || unit === 'M' || unit === 'q' || unit === 'y' ? `${Math.round(ms / 864e5)}d` : `${n}${unit}`, ms, calendar];
}

function autoInterval(spanMs: number, barTarget: number): [string, number, boolean] {
  const target = spanMs / Math.max(1, barTarget);
  let best = NICE[0];
  for (const n of NICE) if (Math.abs(Math.log(n[1]) - Math.log(target)) < Math.abs(Math.log(best[1]) - Math.log(target))) best = n;
  return best;
}

function metricAggs(metrics: Metric[], tf?: string): Record<string, any> {
  const out: Record<string, any> = {};
  for (const m of metrics) {
    if (m.op === 'formula') {
      Object.assign(out, metricAggs(m.parts ?? [], tf));
      continue;
    }
    let agg: any;
    if (m.op === 'last') agg = { top_metrics: { metrics: [{ field: m.field }], sort: tf ? { [tf]: 'desc' } : '_score', size: 1 } };
    else if (m.op === 'count') agg = m.filter ? undefined : null;
    else if (m.op === 'percentile') agg = { percentiles: { field: m.field, percents: [m.percentile ?? 50] } };
    else agg = { [m.op]: { field: m.field } };
    if (m.filter) {
      const q = buildEsQuery(undefined, [m.filter as any], [], { allowLeadingWildcards: true, queryStringOptions: {}, ignoreFilterIfFieldNotInIndex: false });
      out[m.name] = { filter: q, ...(agg ? { aggs: { v: agg } } : {}) };
    } else if (agg) out[m.name] = agg;
  }
  return out;
}

function metricValue(bucket: any, m: Metric): number | null {
  if (!bucket) return null;
  if (m.op === 'formula') {
    const vals: Record<string, number | null> = {};
    for (const p of m.parts ?? []) vals[p.name] = metricValue(bucket, p);
    const v = evalMath(m.ast, vals);
    return typeof v === 'number' && isFinite(v) ? v : null;
  }
  if (m.op === 'count' && !m.filter) return bucket.doc_count ?? null;
  let node = bucket[m.name];
  if (m.filter) {
    if (m.op === 'count') return node?.doc_count ?? null;
    node = node?.v;
  }
  if (!node) return null;
  if (m.op === 'last') {
    const v = node.top?.[0]?.metrics?.[m.field ?? ''];
    return typeof v === 'number' ? v : null;
  }
  if (m.op === 'percentile') {
    const vals = node.values ?? {};
    const k = Object.keys(vals)[0];
    return k ? vals[k] : null;
  }
  return typeof node.value === 'number' ? node.value : null;
}

/** Lens formula expressions (tinymath AST) over metric values. */
function evalMath(n: any, vals: Record<string, number | null>): number | null {
  if (typeof n === 'number') return n;
  if (typeof n === 'string') return n in vals ? vals[n] : null;
  if (n?.type !== 'function') return null;
  const a = (n.args ?? []).map((x: any) => evalMath(x, vals));
  if (n.name === 'defaults') return a[0] ?? a[1] ?? null;
  if (a.some((x: number | null) => x === null)) return null;
  const [x, y, z] = a as number[];
  switch (n.name) {
    case 'add':
      return a.reduce((s: number, v: number) => s + v, 0);
    case 'subtract':
      return x - y;
    case 'multiply':
      return a.reduce((s: number, v: number) => s * v, 1);
    case 'divide':
      return y === 0 ? null : x / y;
    case 'abs':
      return Math.abs(x);
    case 'sqrt':
      return Math.sqrt(x);
    case 'pow':
      return Math.pow(x, y);
    case 'round':
      return y ? Math.round(x * 10 ** y) / 10 ** y : Math.round(x);
    case 'floor':
      return Math.floor(x);
    case 'ceil':
      return Math.ceil(x);
    case 'mod':
      return x % y;
    case 'pick_max':
      return Math.max(...a);
    case 'pick_min':
      return Math.min(...a);
    case 'clamp':
      return Math.min(Math.max(x, y), z);
    case 'log':
      return y ? Math.log(x) / Math.log(y) : Math.log(x);
    case 'exp':
      return Math.exp(x);
    case 'square':
      return x * x;
    case 'cube':
      return x * x * x;
    default:
      return null;
  }
}

async function runDsl(
  es: ElasticsearchClient,
  p: PanelSpec,
  range: { from: string; to: string; fromMs: number; toMs: number },
  dashQuery: { query: string; language: string } | undefined,
  dashFilters: any[],
  tz?: string,
  barTarget = 50
): Promise<{ run: PanelRun; findings: DashboardFinding[]; summary: string }> {
  const span = range.toMs - range.fromMs;
  const prevFrom = new Date(range.fromMs - span).toISOString();
  const queries = [dashQuery, p.query].filter(Boolean) as any[];
  const filters = [...(dashFilters ?? []), ...(p.filters ?? [])].filter((f: any) => !f?.meta?.disabled);
  const q: any = buildEsQuery(undefined, queries, filters, { allowLeadingWildcards: true, queryStringOptions: {}, ignoreFilterIfFieldNotInIndex: false });
  const tf = p.timeField;
  if (tf) q.bool.filter = [...(q.bool.filter ?? []), { range: { [tf]: { gte: prevFrom, lte: range.to, format: 'strict_date_optional_time' } } }];
  const ms = metricAggs(p.metrics, tf);
  const [iv, ivMs, calendar] = panelInterval(p.interval, span, barTarget);
  const hist = (sub: Record<string, any>) => ({
    date_histogram: {
      field: tf,
      ...(calendar ? { calendar_interval: iv } : { fixed_interval: iv }),
      ...(tz ? { time_zone: tz } : {}),
      min_doc_count: 0,
      extended_bounds: { min: range.fromMs, max: range.toMs },
    },
    ...(Object.keys(sub).length ? { aggs: sub } : {}),
  });
  const aggs: any = {
    period: {
      filters: { filters: tf ? { cur: { range: { [tf]: { gte: range.from, lte: range.to } } }, prev: { range: { [tf]: { gte: prevFrom, lt: range.from } } } } : { cur: { match_all: {} } } },
      aggs: { ...ms, ...(p.split ? { split: { terms: { field: p.split.field, size: p.split.size }, ...(Object.keys(ms).length ? { aggs: ms } : {}) } } : {}) },
    },
  };
  if (tf) {
    aggs.cur = {
      filter: { range: { [tf]: { gte: range.from, lte: range.to } } },
      aggs: {
        t: hist(ms),
        ...(p.split && p.dateBucket ? { split: { terms: { field: p.split.field, size: p.split.size }, aggs: { t: hist(ms) } } } : {}),
      },
    };
  }
  const body = { size: 0, track_total_hits: false, timeout: SEARCH_TIMEOUT, query: q, aggs };
  const t0 = Date.now();
  const res: any = await es.search({ index: p.index, ignore_unavailable: true, allow_no_indices: true, ...body } as any, { requestTimeout: REQUEST_TIMEOUT });
  const a = res.aggregations ?? {};
  const run: PanelRun = { title: p.title, index: p.index!, query: `GET ${p.index}/_search\n${JSON.stringify(body, null, 2)}`, language: 'Query DSL', hits: a.period?.buckets?.cur?.doc_count ?? 0, aggregations: a, ms: Date.now() - t0 };

  const findings: DashboardFinding[] = [];
  const m0 = p.metrics[0];
  const cur = a.period?.buckets?.cur;
  const prev = a.period?.buckets?.prev;
  const summaryParts: string[] = [];

  // time series (overall, and per split value when the panel splits its series)
  if (tf && a.cur?.t?.buckets) {
    const lastPartial = range.toMs > Date.now() - ivMs;
    const series = (buckets: any[], name?: string) => {
      // counts are 0 in empty buckets; other metrics have no value there (no data, not zero)
      const all = buckets.map((b: any) => ({ t: b.key as number, v: metricValue(b, m0) }));
      const pts = (m0.op === 'count' && !m0.filter ? all.map((x) => ({ ...x, v: x.v ?? 0 })) : all.filter((x) => x.v !== null)) as Array<{ t: number; v: number }>;
      // the first bucket usually starts before the range (partial), the last one may still be filling up
      let usable = pts.filter((x) => x.t >= range.fromMs);
      if (lastPartial && usable.length && usable[usable.length - 1].t === all[all.length - 1]?.t) usable = usable.slice(0, -1);
      for (const ev of detect(usable.map((x) => x.v), usable.map((x) => x.t), ivMs)) findings.push(finding(p, m0, ev, name));
      return pts;
    };
    const overall = series(a.cur.t.buckets);
    if (a.cur.split?.buckets) for (const sb of a.cur.split.buckets) series(sb.t?.buckets ?? [], String(sb.key));
    const vals = overall.map((x) => x.v);
    if (vals.length) {
      const peak = Math.max(...vals);
      const pi = vals.indexOf(peak);
      summaryParts.push(`${m0.label} per ${iv}: min ${fmt(Math.min(...vals))}, max ${fmt(peak)} at ${new Date(overall[pi].t).toISOString()}, last ${fmt(vals[vals.length - 1])}`);
    } else summaryParts.push('no data in this time range');
  }

  // current vs previous period
  for (const m of p.metrics) {
    const c = metricValue(cur, m);
    const pv = metricValue(prev, m);
    if (c !== null) summaryParts.push(`${m.label}: ${fmt(c)}${pv !== null && tf ? ` (previous period ${fmt(pv)})` : ''}`);
    if (c !== null && pv !== null && tf && m === m0) {
      const big = m.op === 'count' ? Math.max(c, pv) >= 20 : true;
      if (pv > 0 && big && (c / pv >= 1.5 || c / pv <= 0.5))
        findings.push({ panel: p.title, kind: 'change', text: `${p.title}: ${m.label} ${fmt(c)} vs ${fmt(pv)} in the previous period of the same length (${pctChange(c, pv)})`, value: c, baseline: pv, from: range.from, to: range.to });
      else if (pv === 0 && c > 0 && big) findings.push({ panel: p.title, kind: 'new', text: `${p.title}: ${m.label} ${fmt(c)}, previous period 0`, value: c, baseline: 0 });
    }
  }
  if (p.split && cur?.split?.buckets) {
    const curB: any[] = cur.split.buckets;
    const prevMap = new Map<string, number>((prev?.split?.buckets ?? []).map((b: any) => [String(b.key), metricValue(b, m0) ?? 0]));
    const curTotal = curB.reduce((s, b) => s + (metricValue(b, m0) ?? 0), 0) || 1;
    summaryParts.push(`top ${p.split.field}: ${curB.slice(0, 5).map((b) => `${b.key} ${fmt(metricValue(b, m0))}`).join(', ')}`);
    if (prev?.split && tf) {
      for (const b of curB) {
        const v = metricValue(b, m0) ?? 0;
        const before = prevMap.get(String(b.key));
        if (v / curTotal < 0.1) continue;
        if (before === undefined && (prev?.doc_count ?? 0) > 0)
          findings.push({ panel: p.title, kind: 'new', series: String(b.key), text: `${p.title}: ${p.split.field} "${b.key}" is new in the top values (${fmt(v)}; not in the previous period's top)`, value: v, baseline: 0 });
        else if (before !== undefined && before > 0 && (v / before >= 3 || v / before <= 0.33))
          findings.push({ panel: p.title, kind: 'change', series: String(b.key), text: `${p.title}: ${p.split.field} "${b.key}" ${fmt(v)} vs ${fmt(before)} in the previous period (${pctChange(v, before)})`, value: v, baseline: before });
      }
      const curKeys = new Set(curB.map((b) => String(b.key)));
      const prevTotal = [...prevMap.values()].reduce((s, v) => s + v, 0) || 1;
      for (const [k, v] of prevMap) {
        if (!curKeys.has(k) && v / prevTotal >= 0.2) findings.push({ panel: p.title, kind: 'gone', series: k, text: `${p.title}: ${p.split.field} "${k}" dropped out of the top values (previous period ${fmt(v)})`, value: 0, baseline: v });
      }
    }
  }
  if (p.sampling) summaryParts.push(`Kibana shows this panel sampled at ${Math.round(p.sampling * 100)} %; values here are exact`);
  if (p.ignoreGlobalFilters) summaryParts.push('the panel ignores the dashboard query and filters');
  return { run, findings: dedupe(findings), summary: summaryParts.join('; ').slice(0, 700) };
}

async function runEsql(es: ElasticsearchClient, p: PanelSpec, range: { from: string; to: string; fromMs: number; toMs: number }, vars?: EsqlVariable[]): Promise<{ run: PanelRun; findings: DashboardFinding[]; summary: string }> {
  const query = p.esql!;
  const params: any[] = [];
  if (/\?_tstart/.test(query)) params.push({ _tstart: range.from });
  if (/\?_tend/.test(query)) params.push({ _tend: range.to });
  params.push(...esqlParams(query, vars));
  const tf = p.timeField ?? '@timestamp';
  const t0 = Date.now();
  const call = (filter?: any) =>
    es.esql.query({ query, format: 'json', ...(filter ? { filter } : {}), ...(params.length ? { params } : {}) } as any, { requestTimeout: REQUEST_TIMEOUT }) as Promise<any>;
  let res: any;
  try {
    res = await call({ range: { [tf]: { gte: range.from, lte: range.to } } });
  } catch (e: any) {
    // the source may have no such time field: run as defined
    if (/unknown|verification|no such/i.test(e?.message ?? '')) res = await call();
    else throw e;
  }
  const cols: Array<{ name: string; type: string }> = res.columns ?? [];
  const rows: any[][] = res.values ?? [];
  const run: PanelRun = { title: p.title, index: (query.match(/from\s+([^\s|]+)/i)?.[1] ?? 'ES|QL'), query, language: 'ES|QL', hits: rows.length, columns: cols.map((c) => c.name), rows: rows.slice(0, 200), ms: Date.now() - t0 };
  const ti = cols.findIndex((c) => c.type === 'date');
  const ni = cols.findIndex((c, i) => i !== ti && /long|integer|double|float|unsigned|counter/.test(c.type));
  const ki = cols.findIndex((c, i) => i !== ti && i !== ni && /keyword|text|ip/.test(c.type));
  const findings: DashboardFinding[] = [];
  const label = ni >= 0 ? cols[ni].name : 'value';
  const m: Metric = { name: 'm0', label, op: 'sum' };
  if (ti >= 0 && ni >= 0) {
    const groups = new Map<string, Array<{ t: number; v: number }>>();
    for (const r of rows) {
      const k = ki >= 0 ? String(r[ki]) : '';
      const t = Date.parse(r[ti]);
      if (!isFinite(t)) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push({ t, v: Number(r[ni]) || 0 });
    }
    for (const [k, pts] of [...groups].slice(0, 6)) {
      pts.sort((x, y) => x.t - y.t);
      const step = pts.length > 1 ? pts[1].t - pts[0].t : 0;
      const lastPartial = step > 0 && range.toMs > Date.now() - step;
      const usable = lastPartial ? pts.slice(0, -1) : pts;
      for (const ev of detect(usable.map((x) => x.v), usable.map((x) => x.t), step)) findings.push(finding(p, m, ev, k || undefined));
    }
  }
  const summary = ni >= 0 && rows.length ? `${rows.length} row(s); ${label}: min ${fmt(Math.min(...rows.map((r) => Number(r[ni]) || 0)))}, max ${fmt(Math.max(...rows.map((r) => Number(r[ni]) || 0)))}` : `${rows.length} row(s)`;
  return { run, findings: dedupe(findings), summary };
}

// ---------------------------------------------------------------- statistics
interface Event {
  kind: 'spike' | 'drop' | 'shift';
  from: number;
  to: number;
  value: number;
  baseline: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Spikes / drops: points far from the median (robust z-score on the median
 * absolute deviation) that are also at least 2× (or at most 0.3×) the median.
 * Level shift: the last quarter's mean is at least 2× or at most half the
 * mean of the rest. Needs at least 8 points.
 */
export function detect(values: number[], times: number[], stepMs: number): Event[] {
  const n = values.length;
  if (n < 8) return [];
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med)));
  const scale = Math.max(1.4826 * mad, Math.abs(med) * 0.1, 1e-9);
  const flag = values.map((v) => {
    const z = (v - med) / scale;
    if (z >= 4 && (med > 0 ? v >= med * 2 : v >= Math.max(5, Math.max(...values) * 0.5))) return 1;
    if (z <= -4 && med > 0 && v <= med * 0.3) return -1;
    return 0;
  });
  const out: Event[] = [];
  for (let i = 0; i < n; i++) {
    if (!flag[i]) continue;
    let j = i;
    while (j + 1 < n && flag[j + 1] === flag[i]) j++;
    const seg = values.slice(i, j + 1);
    const value = flag[i] > 0 ? Math.max(...seg) : Math.min(...seg);
    // a "spike" covering most of the range is a level change, reported below
    if (j - i + 1 <= n / 3) out.push({ kind: flag[i] > 0 ? 'spike' : 'drop', from: times[i], to: times[j] + stepMs, value, baseline: med });
    i = j;
  }
  if (n >= 12) {
    const cut = Math.floor(n * 0.75);
    const mean = (xs: number[]) => xs.reduce((s, v) => s + v, 0) / (xs.length || 1);
    const before = mean(values.slice(0, cut));
    const after = mean(values.slice(cut));
    const covered = out.some((e) => e.to >= times[cut]);
    if (!covered && before > 0 && (after / before >= 2 || after / before <= 0.5)) out.push({ kind: 'shift', from: times[cut], to: times[n - 1] + stepMs, value: after, baseline: before });
  }
  // the strongest first (not the earliest)
  return out.sort((a, b) => Math.abs(b.value - b.baseline) / Math.max(Math.abs(b.baseline), 1e-9) - Math.abs(a.value - a.baseline) / Math.max(Math.abs(a.baseline), 1e-9)).slice(0, 5);
}

function finding(p: PanelSpec, m: Metric, e: Event, series?: string): DashboardFinding {
  const from = new Date(e.from).toISOString();
  const to = new Date(e.to).toISOString();
  const who = series ? ` for "${series}"` : '';
  const ratio = e.baseline > 0 ? ` (${fmtRatio(e.value / e.baseline)} the usual ${fmt(e.baseline)})` : '';
  const text =
    e.kind === 'spike'
      ? `${p.title}: ${m.label}${who} spiked to ${fmt(e.value)} between ${from} and ${to}${ratio}`
      : e.kind === 'drop'
        ? `${p.title}: ${m.label}${who} dropped to ${fmt(e.value)} between ${from} and ${to}${ratio}`
        : `${p.title}: ${m.label}${who} changed level from about ${fmt(e.baseline)} to ${fmt(e.value)} since ${from}`;
  return { panel: p.title, kind: e.kind, series, text, from, to, value: e.value, baseline: e.baseline };
}

function dedupe(fs: DashboardFinding[]): DashboardFinding[] {
  const seen = new Set<string>();
  return fs.filter((f) => {
    const k = `${f.kind}|${f.series ?? ''}|${f.from ?? ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const fmt = (n: any) => (typeof n === 'number' && isFinite(n) ? (Math.abs(n) >= 100 ? Math.round(n).toLocaleString('en') : Number(n.toFixed(2)).toString()) : '-');
const fmtRatio = (r: number) => (r >= 1 ? `${r >= 10 ? Math.round(r) : r.toFixed(1)}×` : `${Math.round(r * 100)} % of`);
const pctChange = (c: number, p: number) => `${c >= p ? '+' : ''}${Math.round(((c - p) / p) * 100)} %`;

/** Evidence for the re-run panels (ids are per conversation). */
export function runsToEvidence(runs: PanelRun[], evId: () => string, range: { from: string; to: string }): Evidence[] {
  return runs.map((r) => ({
    id: evId(),
    kind: r.language === 'ES|QL' ? 'esql' : 'dsl',
    purpose: `dashboard panel "${r.title}" (re-run)`,
    dataset: r.index,
    query: r.query,
    language: r.language,
    hits: r.hits,
    columns: r.columns,
    rows: r.rows,
    aggregations: r.aggregations,
    source: 'Dashboard panel',
    durationMs: r.ms,
    timeFilter: `${range.from} → ${range.to}`,
    ts: new Date().toISOString(),
  }));
}
