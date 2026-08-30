/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Dashboards from a compact specification. The model never writes Lens JSON:
 * it describes panels (chart type + an ES|QL query, or a dataset with metrics
 * and a grouping); every panel is validated by running its query with the
 * user's privileges; the saved objects are generated here in the exact shape
 * Kibana 8.17 saves itself (by-value Lens panels with ad hoc data views,
 * Markdown, saved searches, controls). Nothing is written before the user
 * confirms; the confirmed specification is compiled again at that moment.
 */

import crypto from 'crypto';
import type { ElasticsearchClient, SavedObjectsClientContract } from '@kbn/core/server';
import { fromKueryExpression, toElasticsearchQuery } from '@kbn/es-query';
import type { PendingWrite } from '../../common';
import { resolveRange } from './page_objects';

// ------------------------------------------------------------------ specification
export const CHARTS = ['line', 'area', 'bar', 'bar_stacked', 'bar_horizontal', 'metric', 'table', 'pie', 'donut', 'treemap', 'gauge', 'heatmap', 'tagcloud', 'markdown', 'saved_search'] as const;
export type Chart = (typeof CHARTS)[number];
export const OPS = ['count', 'sum', 'average', 'min', 'max', 'unique_count', 'median', 'percentile', 'last_value'] as const;
type Op = (typeof OPS)[number];

export interface MetricSpec {
  op: Op;
  field?: string;
  label?: string;
  percentile?: number;
  /** KQL, applied to this metric only */
  filter?: string;
}

export interface PanelSpec {
  title: string;
  chart: Chart;
  /** ES|QL mode */
  esql?: string;
  x?: string;
  y?: string[];
  breakdown?: string;
  /** dataset mode */
  dataset?: string;
  timeField?: string;
  metrics?: MetricSpec[];
  groupBy?: { field: string; size?: number };
  /** dataset mode: split the series by this field (line/area/bar over time) */
  split?: { field: string; size?: number };
  /** dataset mode: x axis is time */
  overTime?: boolean;
  /** KQL for this panel (dataset mode, saved search) */
  query?: string;
  markdown?: string;
  /** saved search columns */
  columns?: string[];
  size?: 'small' | 'medium' | 'large' | 'full';
}

export interface ControlSpec {
  dataset: string;
  field: string;
  type?: 'options' | 'range';
  label?: string;
}

export interface DashboardSpec {
  title: string;
  description?: string;
  timeFrom?: string;
  timeTo?: string;
  /** KQL for the whole dashboard */
  query?: string;
  controls?: ControlSpec[];
  panels: PanelSpec[];
}

export interface ModifySpec {
  id: string;
  title?: string;
  description?: string;
  timeFrom?: string;
  timeTo?: string;
  add?: PanelSpec[];
  /** panel title (or 1-based position) → new panel */
  replace?: Array<{ panel: string; with: PanelSpec }>;
  remove?: string[];
  controls?: ControlSpec[];
}

/** What validation found out and the compiler needs (column types, time fields, data views). */
export interface Resolved {
  /** per panel (same order as the spec list it came from) */
  panels: Array<{ columns?: Array<{ name: string; type: string; esType: string }>; timeField?: string; fieldTypes?: Record<string, string> }>;
  /** index pattern → existing data view id (controls, saved searches) */
  dataViews: Record<string, { id?: string; timeField?: string }>;
}

export interface Preview {
  title: string;
  type: string;
  rows?: number;
  columns?: string[];
  sample?: unknown[][];
  summary?: string;
  warning?: string;
}

const isNum = (t: string) => /^(long|integer|short|byte|double|float|half_float|scaled_float|unsigned_long|counter_\w+)$/.test(t);
const isDate = (t: string) => t === 'date' || t === 'date_nanos';
const esqlMeta = (esType: string): string => (isNum(esType) ? 'number' : isDate(esType) ? 'date' : esType === 'boolean' ? 'boolean' : esType === 'ip' ? 'ip' : 'string');

function kql(q?: string): any {
  if (!q) return undefined;
  return toElasticsearchQuery(fromKueryExpression(q));
}

const SIZES: Record<NonNullable<PanelSpec['size']>, { w: number; h: number }> = {
  small: { w: 12, h: 8 },
  medium: { w: 24, h: 12 },
  large: { w: 24, h: 16 },
  full: { w: 48, h: 14 },
};
const defaultSize = (p: PanelSpec): NonNullable<PanelSpec['size']> =>
  p.size ?? (p.chart === 'metric' || p.chart === 'gauge' ? 'small' : p.chart === 'table' || p.chart === 'saved_search' ? 'full' : p.chart === 'markdown' ? 'full' : 'medium');

// ------------------------------------------------------------------ normalisation
function str(v: any, max = 500): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s.slice(0, max) : undefined;
}

export function normalizePanel(a: any): PanelSpec | string {
  const chart = String(a?.chart ?? '').toLowerCase() as Chart;
  if (!CHARTS.includes(chart)) return `chart must be one of ${CHARTS.join(', ')}`;
  const title = str(a?.title, 200) ?? '';
  const p: PanelSpec = { title, chart, size: ['small', 'medium', 'large', 'full'].includes(a?.size) ? a.size : undefined };
  if (chart === 'markdown') {
    p.markdown = str(a?.markdown, 20000);
    if (!p.markdown) return 'markdown panels need "markdown"';
    return p;
  }
  if (a?.esql) {
    if (chart === 'saved_search') return 'saved_search panels use "dataset" (and "columns"), not ES|QL';
    p.esql = String(a.esql).trim();
    if (!/^from\s/i.test(p.esql)) return 'esql must start with FROM';
    p.x = str(a.x, 200);
    p.y = Array.isArray(a.y) ? a.y.map((v: any) => String(v)).slice(0, 6) : a.y ? [String(a.y)] : undefined;
    p.breakdown = str(a.breakdown, 200);
    p.timeField = str(a?.timeField, 200);
  } else {
    p.dataset = str(a?.dataset, 500);
    if (!p.dataset) return 'each panel needs "esql" or "dataset"';
    p.timeField = str(a?.timeField, 200);
    p.query = str(a?.query, 2000);
    if (chart === 'saved_search') {
      p.columns = Array.isArray(a?.columns) ? a.columns.map(String).slice(0, 20) : [];
      return p;
    }
    const ms: any[] = Array.isArray(a?.metrics) && a.metrics.length ? a.metrics : [{ op: 'count' }];
    p.metrics = [];
    for (const m of ms.slice(0, 6)) {
      const op = String(m?.op ?? 'count') as Op;
      if (!OPS.includes(op)) return `metric op must be one of ${OPS.join(', ')} (use ES|QL for calculations)`;
      if (op !== 'count' && !m?.field) return `metric ${op} needs a field`;
      p.metrics.push({ op, field: str(m.field, 200), label: str(m.label, 120), percentile: op === 'percentile' ? Number(m.percentile ?? 95) : undefined, filter: str(m.filter, 1000) });
    }
    if (a?.groupBy?.field) p.groupBy = { field: String(a.groupBy.field), size: Math.min(Math.max(Number(a.groupBy.size ?? 10), 1), 100) };
    if (a?.split?.field) p.split = { field: String(a.split.field), size: Math.min(Math.max(Number(a.split.size ?? 5), 1), 20) };
    p.overTime = a?.overTime !== undefined ? Boolean(a.overTime) : ['line', 'area'].includes(chart) || (['bar', 'bar_stacked'].includes(chart) && !p.groupBy);
  }
  return p;
}

export function normalizeDashboard(a: any): DashboardSpec | string {
  const title = str(a?.title, 200);
  if (!title) return 'title is required';
  const panels: PanelSpec[] = [];
  const errs: string[] = [];
  (Array.isArray(a?.panels) ? a.panels : []).slice(0, 40).forEach((x: any, i: number) => {
    const p = normalizePanel(x);
    if (typeof p === 'string') errs.push(`panel ${i + 1}${x?.title ? ` "${x.title}"` : ''}: ${p}`);
    else panels.push(p);
  });
  if (errs.length) return errs.join('\n');
  if (!panels.length) return 'at least one panel is required';
  return {
    title,
    description: str(a?.description, 2000),
    timeFrom: str(a?.timeFrom, 50) ?? 'now-24h',
    timeTo: str(a?.timeTo, 50) ?? 'now',
    query: str(a?.query, 2000),
    controls: normalizeControls(a?.controls),
    panels,
  };
}

function normalizeControls(a: any): ControlSpec[] | undefined {
  if (!Array.isArray(a) || !a.length) return undefined;
  return a
    .slice(0, 8)
    .filter((c: any) => c?.dataset && c?.field)
    .map((c: any) => ({ dataset: String(c.dataset), field: String(c.field), type: c.type === 'range' ? 'range' : 'options', label: str(c.label, 100) }));
}

/** index pattern of an ES|QL query's FROM ("" if none) */
export const esqlSource = (esql: string) => (esql.match(/^\s*from\s+([^|]+?)(?:\s+metadata\s+[^|]*)?\s*(?:\||$)/i)?.[1] ?? '').replace(/\s+/g, '');

// ------------------------------------------------------------------ validation and preview
export async function validate(
  es: ElasticsearchClient,
  so: SavedObjectsClientContract,
  panels: PanelSpec[],
  controls: ControlSpec[] | undefined,
  time: { from?: string; to?: string },
  opts: {
    timeFieldFor?: (pattern: string) => Promise<string | undefined>;
    /** ES|QL panels: use exactly this time field (null: no time filter), e.g. a chart of an evidence query */
    fixedTimeField?: string | null;
  } = {}
): Promise<{ errors: string[]; previews: Preview[]; resolved: Resolved }> {
  const errors: string[] = [];
  const previews: Preview[] = [];
  const resolved: Resolved = { panels: [], dataViews: {} };
  const range = resolveRange({ from: time.from ?? 'now-24h', to: time.to ?? 'now' });
  const caps = new Map<string, Record<string, { type: string; aggregatable: boolean }>>();
  const fieldsOf = async (pattern: string) => {
    if (!caps.has(pattern)) {
      const r: any = await es.fieldCaps({ index: pattern, fields: '*', ignore_unavailable: true, allow_no_indices: false, expand_wildcards: ['open', 'hidden'] } as any);
      const out: Record<string, { type: string; aggregatable: boolean }> = {};
      for (const [f, types] of Object.entries<any>(r.fields ?? {})) {
        const t = Object.keys(types).filter((x) => x !== 'unmapped');
        if (!t.length) continue;
        out[f] = { type: t[0], aggregatable: t.every((x) => types[x].aggregatable) };
      }
      caps.set(pattern, out);
    }
    return caps.get(pattern)!;
  };
  // time field of a pattern: the one the model named, else the Kibana data view's, else the dataset
  // profile's, else @timestamp, else the first date field; only date fields count
  const tfCache = new Map<string, string | undefined>();
  const timeFieldOf = async (pattern: string, explicit?: string): Promise<string | undefined> => {
    const key = `${pattern}\u0000${explicit ?? ''}`;
    if (tfCache.has(key)) return tfCache.get(key);
    const fields = await fieldsOf(pattern).catch(() => ({}) as Record<string, { type: string; aggregatable: boolean }>);
    const ok = (f?: string) => !!f && !!fields[f] && isDate(fields[f].type);
    let tf: string | undefined = ok(explicit) ? explicit : undefined;
    if (!tf) {
      let dvTf: string | undefined;
      try {
        const r = await so.find<any>({ type: 'index-pattern', search: `"${pattern}"`, searchFields: ['title'], perPage: 20 });
        dvTf = r.saved_objects.find((o) => o.attributes?.title === pattern)?.attributes?.timeFieldName;
      } catch {
        // no data view lookup
      }
      if (ok(dvTf)) tf = dvTf;
    }
    if (!tf && opts.timeFieldFor) {
      const pf = await opts.timeFieldFor(pattern).catch(() => undefined);
      if (ok(pf)) tf = pf;
    }
    if (!tf) tf = ok('@timestamp') ? '@timestamp' : Object.keys(fields).find((f) => isDate(fields[f].type));
    tfCache.set(key, tf);
    return tf;
  };

  for (const [i, p] of panels.entries()) {
    const name = `panel ${i + 1} "${p.title || p.chart}"`;
    const pv: Preview = { title: p.title || p.chart, type: p.chart };
    previews.push(pv);
    const res: Resolved['panels'][number] = {};
    resolved.panels.push(res);
    try {
      if (p.chart === 'markdown') {
        pv.summary = `${p.markdown!.length} characters of text`;
        continue;
      }
      if (p.esql) {
        const params: any[] = [];
        if (/\?_tstart/.test(p.esql)) params.push({ _tstart: range.from });
        if (/\?_tend/.test(p.esql)) params.push({ _tend: range.to });
        let r: any;
        const run = (filter?: any) => es.esql.query({ query: p.esql, format: 'json', ...(filter ? { filter } : {}), ...(params.length ? { params } : {}) } as any, { requestTimeout: 20000 });
        const pattern = esqlSource(p.esql);
        const fixed = opts.fixedTimeField !== undefined;
        const tf = fixed ? opts.fixedTimeField ?? undefined : pattern ? await timeFieldOf(pattern, p.timeField) : undefined;
        if (!fixed && p.timeField && tf !== p.timeField) errors.push(`${name}: "${p.timeField}" is not a date field of ${pattern || 'the query source'}${tf ? ` (its time field is ${tf})` : ''}`);
        try {
          r = await run(tf ? { range: { [tf]: { gte: range.from, lte: range.to } } } : undefined);
          res.timeField = tf;
        } catch (e: any) {
          if (!tf || fixed || !/unknown|verification|cannot be found/i.test(reason(e))) throw e;
          r = await run();
          res.timeField = undefined;
        }
        const cols: Array<{ name: string; type: string }> = r.columns ?? [];
        res.columns = cols.map((c) => ({ name: c.name, type: esqlMeta(c.type), esType: c.type }));
        // check the requested columns, infer missing roles
        const has = (n?: string) => !n || cols.some((c) => c.name === n);
        for (const n of [p.x, p.breakdown, ...(p.y ?? [])]) if (!has(n)) errors.push(`${name}: the query has no column "${n}" (columns: ${cols.map((c) => c.name).join(', ')})`);
        const numCols = cols.filter((c) => isNum(c.type)).map((c) => c.name);
        const dateCol = cols.find((c) => isDate(c.type))?.name;
        const catCols = cols.filter((c) => !isNum(c.type) && !isDate(c.type)).map((c) => c.name);
        const single = ['metric', 'gauge', 'pie', 'donut', 'treemap', 'tagcloud', 'heatmap'].includes(p.chart);
        const candidates = numCols.filter((n) => n !== p.x && n !== p.breakdown);
        if (!p.y?.length && single && candidates.length > 1) errors.push(`${name}: several numeric columns (${candidates.join(', ')}); set "y" to the one to show`);
        if (!p.y?.length) p.y = candidates.slice(0, single ? 1 : 4);
        if (['line', 'area', 'bar', 'bar_stacked', 'bar_horizontal', 'heatmap'].includes(p.chart) && !p.x) p.x = dateCol ?? catCols[0];
        if (['pie', 'donut', 'treemap', 'tagcloud'].includes(p.chart) && !p.x && !p.breakdown) p.x = catCols[0];
        if (['line', 'area', 'bar', 'bar_stacked', 'bar_horizontal'].includes(p.chart) && !p.breakdown) p.breakdown = catCols.find((c) => c !== p.x);
        if (p.chart === 'heatmap' && !p.breakdown) p.breakdown = catCols.find((c) => c !== p.x);
        const typeOf = (n?: string) => cols.find((c) => c.name === n)?.type ?? '';
        if (p.chart !== 'table') {
          if (!p.y?.length) errors.push(`${name}: needs a numeric column to show (the query returns ${cols.map((c) => `${c.name}:${c.type}`).join(', ')})`);
          for (const y of p.y ?? []) if (has(y) && !isNum(typeOf(y))) errors.push(`${name}: column "${y}" is ${typeOf(y)}, not numeric`);
        }
        if (['line', 'area', 'bar', 'bar_stacked', 'bar_horizontal', 'heatmap', 'pie', 'donut', 'treemap', 'tagcloud'].includes(p.chart) && !p.x)
          errors.push(`${name}: needs a column for the x axis / categories (add BY … to STATS)`);
        if (p.chart === 'heatmap' && !p.breakdown) errors.push(`${name}: a heatmap needs two grouping columns (x and breakdown) and a value`);
        if (['line', 'area'].includes(p.chart) && p.x && !isDate(typeOf(p.x))) errors.push(`${name}: a ${p.chart} chart needs a date column on x (e.g. STATS … BY t = BUCKET(${res.timeField ?? '<time field>'}, 50, ?_tstart, ?_tend))`);
        const rows: any[][] = r.values ?? [];
        pv.rows = rows.length;
        pv.columns = cols.map((c) => c.name);
        pv.sample = rows.slice(0, 5);
        if (!rows.length) pv.warning = 'no rows in the dashboard time range';
        if (p.chart === 'metric' && rows.length > 1 && !p.breakdown) pv.warning = `${rows.length} rows: the tile shows the first one; aggregate to one row or set "breakdown"`;
        continue;
      }
      // dataset mode
      const fields = await fieldsOf(p.dataset!).catch((e) => {
        throw new Error(`dataset ${p.dataset} not found or not readable (${reason(e)})`);
      });
      if (!Object.keys(fields).length) throw new Error(`dataset ${p.dataset} has no fields (does it exist?)`);
      const tf = await timeFieldOf(p.dataset!, p.timeField);
      if (p.timeField && tf !== p.timeField) errors.push(`${name}: "${p.timeField}" is not a date field of ${p.dataset}${tf ? ` (its time field is ${tf})` : ''}`);
      res.timeField = tf;
      res.fieldTypes = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.type]));
      const need = (f: string | undefined, what: string, check?: (t: string, agg: boolean) => string | undefined) => {
        if (!f) return;
        const c = fields[f];
        if (!c) errors.push(`${name}: field "${f}" (${what}) does not exist in ${p.dataset}${suggest(f, fields)}`);
        else if (check) {
          const m = check(c.type, c.aggregatable);
          if (m) errors.push(`${name}: field "${f}" ${m}`);
        }
      };
      if (p.chart === 'saved_search') {
        for (const c of p.columns ?? []) need(c, 'column');
      } else {
        for (const m of p.metrics ?? []) {
          need(m.field, m.op, (t, agg) =>
            ['sum', 'average', 'min', 'max', 'median', 'percentile'].includes(m.op) && !isNum(t) ? `is ${t}; ${m.op} needs a number` : !agg && m.op !== 'last_value' ? 'is not aggregatable' : undefined
          );
          if (m.op === 'last_value' && !tf) errors.push(`${name}: last_value needs a time field`);
          if (m.filter) tryKql(m.filter, `${name}: metric filter`, errors);
        }
        need(p.groupBy?.field, 'group by', (t, agg) => (!agg ? `is ${t} and not aggregatable (use the .keyword sub-field if there is one)` : undefined));
        need(p.split?.field, 'split', (t, agg) => (!agg ? `is ${t} and not aggregatable` : undefined));
        if (p.overTime && !tf) errors.push(`${name}: ${p.dataset} has no time field for a chart over time`);
        if (['pie', 'donut', 'treemap', 'tagcloud', 'heatmap'].includes(p.chart) && !p.groupBy) errors.push(`${name}: a ${p.chart} needs "groupBy"`);
        if (p.chart === 'heatmap' && !p.overTime && !p.split) errors.push(`${name}: a heatmap needs two dimensions (groupBy and overTime or split)`);
      }
      if (p.query) tryKql(p.query, `${name}: query`, errors);
      if (errors.some((e) => e.startsWith(name))) continue;
      // preview: run the panel's aggregation once
      const filter: any[] = [];
      if (tf) filter.push({ range: { [tf]: { gte: range.from, lte: range.to, format: 'strict_date_optional_time' } } });
      if (p.query) filter.push(kql(p.query));
      if (p.chart === 'saved_search') {
        const r: any = await es.search({ index: p.dataset, size: 3, track_total_hits: true, query: { bool: { filter } }, ...(tf ? { sort: [{ [tf]: 'desc' }] } : {}), _source: p.columns?.length ? p.columns : true } as any);
        pv.rows = r.hits?.total?.value ?? 0;
        pv.columns = p.columns?.length ? p.columns : undefined;
        pv.sample = (r.hits?.hits ?? []).map((h: any) => (p.columns?.length ? p.columns.map((c) => getPath(h._source, c)) : [JSON.stringify(h._source).slice(0, 200)]));
      } else {
        const ms: Record<string, any> = {};
        (p.metrics ?? []).forEach((m, k) => {
          const agg = m.op === 'count' ? undefined : metricAgg(m, tf);
          ms[`m${k}`] = m.filter ? { filter: kql(m.filter), ...(agg ? { aggs: { v: agg } } : {}) } : agg ?? { value_count: { field: '_index' } };
        });
        const aggs: any = p.groupBy ? { g: { terms: { field: p.groupBy.field, size: Math.min(p.groupBy.size ?? 10, 10) }, aggs: ms } } : ms;
        const r: any = await es.search({ index: p.dataset, size: 0, track_total_hits: true, query: { bool: { filter } }, aggs } as any, { requestTimeout: 20000 });
        pv.rows = r.hits?.total?.value ?? 0;
        const val = (b: any, k: number) => {
          const m = p.metrics![k];
          let n = b?.[`m${k}`];
          if (m.op === 'count') return m.filter ? n?.doc_count : b?.doc_count ?? r.hits?.total?.value;
          if (m.filter) n = n?.v;
          if (m.op === 'last_value') return n?.top?.[0]?.metrics?.[m.field!];
          if (m.op === 'median' || m.op === 'percentile') return Object.values(n?.values ?? {})[0];
          return n?.value;
        };
        const labels = (p.metrics ?? []).map((m) => m.label ?? `${m.op}${m.field ? `(${m.field})` : ''}`);
        if (p.groupBy) {
          pv.columns = [p.groupBy.field, ...labels];
          pv.sample = (r.aggregations?.g?.buckets ?? []).slice(0, 5).map((b: any) => [b.key_as_string ?? b.key, ...labels.map((_, k) => round(val(b, k)))]);
        } else {
          pv.columns = labels;
          pv.sample = [labels.map((_, k) => round(val(r.aggregations, k)))];
        }
        if (!pv.rows) pv.warning = 'no documents in the dashboard time range';
      }
    } catch (e: any) {
      errors.push(`${name}: ${reason(e)}`);
    }
  }

  // data views for controls and saved searches (existing ones are reused; missing ones are created on confirm)
  const patterns = new Set<string>([...(controls ?? []).map((c) => c.dataset), ...panels.filter((p) => p.chart === 'saved_search').map((p) => p.dataset!)]);
  for (const pattern of patterns) {
    const r = await so.find<any>({ type: 'index-pattern', search: `"${pattern}"`, searchFields: ['title'], perPage: 20 });
    const dv = r.saved_objects.find((o) => o.attributes?.title === pattern);
    let timeField = dv?.attributes?.timeFieldName;
    if (!dv) timeField = await timeFieldOf(pattern);
    resolved.dataViews[pattern] = { id: dv?.id, timeField };
  }
  for (const [i, c] of (controls ?? []).entries()) {
    const f = await fieldsOf(c.dataset).catch(() => undefined);
    if (!f) errors.push(`control ${i + 1}: dataset ${c.dataset} not found`);
    else if (!f[c.field]) errors.push(`control ${i + 1}: field "${c.field}" does not exist in ${c.dataset}${suggest(c.field, f)}`);
    else if (c.type === 'range' && !isNum(f[c.field].type)) errors.push(`control ${i + 1}: a range control needs a numeric field ("${c.field}" is ${f[c.field].type})`);
    else if (!f[c.field].aggregatable) errors.push(`control ${i + 1}: field "${c.field}" is not aggregatable`);
  }
  return { errors, previews, resolved };
}

function tryKql(q: string, where: string, errors: string[]) {
  try {
    fromKueryExpression(q);
  } catch (e: any) {
    errors.push(`${where}: invalid KQL (${String(e?.message ?? e).split('\n')[0]})`);
  }
}

function suggest(f: string, fields: Record<string, unknown>): string {
  const low = f.toLowerCase();
  const near = Object.keys(fields)
    .filter((k) => k.toLowerCase().includes(low.split('.').pop()!) || low.includes(k.toLowerCase().split('.').pop()!))
    .slice(0, 5);
  return near.length ? ` (similar: ${near.join(', ')})` : '';
}

function metricAgg(m: MetricSpec, tf?: string): any {
  switch (m.op) {
    case 'sum':
      return { sum: { field: m.field } };
    case 'average':
      return { avg: { field: m.field } };
    case 'min':
      return { min: { field: m.field } };
    case 'max':
      return { max: { field: m.field } };
    case 'unique_count':
      return { cardinality: { field: m.field } };
    case 'median':
      return { percentiles: { field: m.field, percents: [50] } };
    case 'percentile':
      return { percentiles: { field: m.field, percents: [m.percentile ?? 95] } };
    case 'last_value':
      return { top_metrics: { metrics: [{ field: m.field }], sort: { [tf ?? '@timestamp']: 'desc' } } };
    default:
      return undefined;
  }
}

const round = (v: any) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v ?? null);
const getPath = (o: any, p: string) => (o?.[p] !== undefined ? o[p] : p.split('.').reduce((x: any, k) => (x == null ? undefined : x[k]), o));
const reason = (e: any) => e?.meta?.body?.error?.reason ?? e?.meta?.body?.error?.caused_by?.reason ?? e?.message ?? String(e);

// ------------------------------------------------------------------ compiling to saved objects
const uid = () => crypto.randomUUID();
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

interface Built {
  json: any;
  refs: Array<{ type: string; id: string; name: string }>;
}

function adHocSpec(id: string, title: string, timeField?: string, esql = false) {
  return {
    id,
    title,
    name: title,
    timeFieldName: timeField,
    sourceFilters: [],
    fieldFormats: {},
    runtimeFieldMap: {},
    fieldAttrs: {},
    allowNoIndex: false,
    allowHidden: false,
    ...(esql ? { type: 'esql' } : {}),
  };
}

const VIZ_TYPE: Record<string, string> = {
  line: 'lnsXY',
  area: 'lnsXY',
  bar: 'lnsXY',
  bar_stacked: 'lnsXY',
  bar_horizontal: 'lnsXY',
  metric: 'lnsMetric',
  table: 'lnsDatatable',
  pie: 'lnsPie',
  donut: 'lnsPie',
  treemap: 'lnsPie',
  gauge: 'lnsGauge',
  heatmap: 'lnsHeatmap',
  tagcloud: 'lnsTagcloud',
};

/** Lens visualization state for a chart, given column ids by role. */
function vizState(chart: Chart, layerId: string, r: { x?: string; y: string[]; breakdown?: string }): any {
  switch (chart) {
    case 'line':
    case 'area':
    case 'bar':
    case 'bar_stacked':
    case 'bar_horizontal': {
      const seriesType =
        chart === 'line' ? 'line' : chart === 'area' ? (r.breakdown ? 'area_stacked' : 'area') : chart === 'bar_horizontal' ? (r.breakdown ? 'bar_horizontal_stacked' : 'bar_horizontal') : chart === 'bar' && !r.breakdown ? 'bar' : 'bar_stacked';
      return {
        legend: { isVisible: true, position: 'right' },
        valueLabels: 'hide',
        preferredSeriesType: seriesType,
        fittingFunction: chart === 'line' ? 'Linear' : 'None',
        axisTitlesVisibilitySettings: { x: true, yLeft: true, yRight: true },
        layers: [{ layerId, accessors: r.y, position: 'top', seriesType, showGridlines: false, layerType: 'data', xAccessor: r.x, ...(r.breakdown ? { splitAccessor: r.breakdown } : {}) }],
      };
    }
    case 'metric':
      return { layerId, layerType: 'data', metricAccessor: r.y[0], ...(r.y[1] ? { secondaryMetricAccessor: r.y[1] } : {}), ...(r.breakdown ? { breakdownByAccessor: r.breakdown, maxCols: 5 } : {}) };
    case 'table':
      return { layerId, layerType: 'data', columns: [...(r.x ? [r.x] : []), ...(r.breakdown ? [r.breakdown] : []), ...r.y].map((columnId) => ({ columnId })) };
    case 'pie':
    case 'donut':
    case 'treemap':
      return {
        shape: chart,
        layers: [
          {
            layerId,
            primaryGroups: [r.x ?? r.breakdown].filter(Boolean),
            metrics: [r.y[0]],
            numberDisplay: 'percent',
            categoryDisplay: 'default',
            legendDisplay: 'default',
            nestedLegend: false,
            layerType: 'data',
          },
        ],
      };
    case 'gauge':
      return { layerId, layerType: 'data', shape: 'arc', metricAccessor: r.y[0], ticksPosition: 'auto', labelMajorMode: 'auto' };
    case 'heatmap':
      return {
        layerId,
        layerType: 'data',
        shape: 'heatmap',
        xAccessor: r.x,
        yAccessor: r.breakdown,
        valueAccessor: r.y[0],
        legend: { isVisible: true, position: 'right', type: 'heatmap_legend' },
        gridConfig: { type: 'heatmap_grid', isCellLabelVisible: false, isYAxisLabelVisible: true, isXAxisLabelVisible: true, isYAxisTitleVisible: false, isXAxisTitleVisible: false },
      };
    case 'tagcloud':
      return { layerId, layerType: 'data', tagAccessor: r.x, valueAccessor: r.y[0], maxFontSize: 72, minFontSize: 18, orientation: 'single', showLabel: true };
    default:
      throw new Error(`no Lens visualization for ${chart}`);
  }
}

function lensAttrs(title: string, chart: Chart, state: any): any {
  return { title, description: '', visualizationType: VIZ_TYPE[chart], type: 'lens', references: [], state };
}

function esqlPanel(p: PanelSpec, res: Resolved['panels'][number]): any {
  const layerId = uid();
  const pattern = esqlSource(p.esql!);
  const adId = sha(`esql-${pattern}`);
  const ids: Record<string, string> = {};
  const columns = (res.columns ?? []).map((c) => {
    ids[c.name] = uid();
    return { columnId: ids[c.name], fieldName: c.name, meta: { type: c.type, esType: c.esType }, ...(p.y?.includes(c.name) ? { inMetricDimension: true } : {}) };
  });
  const used = p.chart === 'table' ? columns : columns.filter((c) => [p.x, p.breakdown, ...(p.y ?? [])].includes(c.fieldName));
  const viz =
    p.chart === 'table'
      ? { layerId, layerType: 'data', columns: columns.map((c) => ({ columnId: c.columnId })) }
      : vizState(p.chart, layerId, { x: p.x ? ids[p.x] : undefined, y: (p.y ?? []).map((n) => ids[n]), breakdown: p.breakdown ? ids[p.breakdown] : undefined });
  return lensAttrs(p.title, p.chart, {
    visualization: viz,
    query: { esql: p.esql },
    filters: [],
    datasourceStates: { textBased: { layers: { [layerId]: { index: adId, query: { esql: p.esql }, columns: used, timeField: res.timeField } } } },
    internalReferences: [{ type: 'index-pattern', id: adId, name: `textBasedLanguages-datasource-layer-${layerId}` }],
    adHocDataViews: { [adId]: adHocSpec(adId, pattern, res.timeField, true) },
  });
}

function formColumn(m: MetricSpec, fieldType: string | undefined, tf?: string): any {
  const label = m.label ?? (m.op === 'count' ? 'Count of records' : m.op === 'percentile' ? `${m.percentile}th percentile of ${m.field}` : `${OP_LABEL[m.op]} of ${m.field}`);
  const base: any = {
    label,
    customLabel: Boolean(m.label),
    dataType: m.op === 'last_value' ? (isNum(fieldType ?? '') ? 'number' : isDate(fieldType ?? '') ? 'date' : 'string') : 'number',
    operationType: m.op,
    isBucketed: false,
    scale: 'ratio',
    sourceField: m.op === 'count' ? '___records___' : m.field,
    params: m.op === 'percentile' ? { percentile: m.percentile ?? 95 } : m.op === 'last_value' ? { sortField: tf ?? '@timestamp', showArrayValues: false } : { emptyAsNull: m.op !== 'count' },
    ...(m.filter ? { filter: { query: m.filter, language: 'kuery' } } : {}),
  };
  return base;
}
const OP_LABEL: Record<Op, string> = {
  count: 'Count',
  sum: 'Sum',
  average: 'Average',
  min: 'Minimum',
  max: 'Maximum',
  unique_count: 'Unique count',
  median: 'Median',
  percentile: 'Percentile',
  last_value: 'Last value',
};

function datasetPanel(p: PanelSpec, res: Resolved['panels'][number]): any {
  const layerId = uid();
  const tf = res.timeField;
  const adId = sha(`tocharian-${p.dataset}-${tf ?? ''}`);
  const cols: Record<string, any> = {};
  const metricIds = (p.metrics ?? []).map((m) => {
    const id = uid();
    cols[id] = formColumn(m, res.fieldTypes?.[m.field ?? ''], tf);
    return id;
  });
  // an "Other" bucket dwarfs top-N bars and tables; parts of a whole keep it
  const other = ['pie', 'donut', 'treemap'].includes(p.chart);
  const terms = (field: string, size: number) => ({
    label: `Top ${size} values of ${field}`,
    dataType: isNum(res.fieldTypes?.[field] ?? '') ? 'number' : 'string',
    operationType: 'terms',
    scale: 'ordinal',
    sourceField: field,
    isBucketed: true,
    params: { size, orderBy: { type: 'column', columnId: metricIds[0] }, orderDirection: 'desc', otherBucket: other, missingBucket: false, parentFormat: { id: 'terms' }, include: [], exclude: [], includeIsRegex: false, excludeIsRegex: false },
  });
  let x: string | undefined;
  let breakdown: string | undefined;
  const bucketOrder: string[] = [];
  if (p.groupBy) {
    const id = uid();
    cols[id] = terms(p.groupBy.field, p.groupBy.size ?? 10);
    bucketOrder.push(id);
    if (p.overTime || ['line', 'area'].includes(p.chart)) breakdown = id;
    else x = id;
  }
  if (p.split) {
    const id = uid();
    cols[id] = terms(p.split.field, p.split.size ?? 5);
    bucketOrder.push(id);
    if (p.chart === 'heatmap' && x) breakdown = id;
    else breakdown = breakdown ?? id;
  }
  if (p.overTime && tf) {
    const id = uid();
    cols[id] = { label: tf, dataType: 'date', operationType: 'date_histogram', sourceField: tf, isBucketed: true, scale: 'interval', params: { interval: 'auto', includeEmptyRows: true, dropPartials: false } };
    // time first for charts over time
    bucketOrder.unshift(id);
    if (x && p.chart === 'heatmap') breakdown = x;
    x = id;
  }
  if (p.chart === 'metric' || p.chart === 'gauge') {
    // a tile: grouping becomes the breakdown
    breakdown = x && !p.overTime ? x : breakdown;
    x = undefined;
  }
  const viz = vizState(p.chart, layerId, { x, y: metricIds, breakdown });
  const filterQuery = p.query ?? '';
  return lensAttrs(p.title, p.chart, {
    visualization: viz,
    query: { query: filterQuery, language: 'kuery' },
    filters: [],
    datasourceStates: {
      formBased: { layers: { [layerId]: { columns: cols, columnOrder: [...bucketOrder, ...metricIds], incompleteColumns: {}, sampling: 1 } } },
    },
    internalReferences: [{ type: 'index-pattern', id: adId, name: `indexpattern-datasource-layer-${layerId}` }],
    adHocDataViews: { [adId]: adHocSpec(adId, p.dataset!, tf) },
  });
}

function buildPanel(p: PanelSpec, res: Resolved['panels'][number], grid: { x: number; y: number; w: number; h: number }, savedSearchId?: string): Built {
  const panelIndex = uid();
  const gridData = { ...grid, i: panelIndex };
  if (p.chart === 'markdown') {
    return {
      json: {
        type: 'visualization',
        panelIndex,
        gridData,
        title: p.title,
        embeddableConfig: {
          enhancements: {},
          ...(p.title ? {} : { hidePanelTitles: true }),
          savedVis: { title: p.title, description: '', type: 'markdown', params: { fontSize: 12, openLinksInNewTab: false, markdown: p.markdown }, uiState: {}, data: { aggs: [], searchSource: {} } },
        },
      },
      refs: [],
    };
  }
  if (p.chart === 'saved_search') {
    return {
      json: { type: 'search', panelIndex, gridData, title: p.title, embeddableConfig: { enhancements: {} }, panelRefName: `panel_${panelIndex}` },
      refs: [{ type: 'search', id: savedSearchId!, name: `${panelIndex}:panel_${panelIndex}` }],
    };
  }
  const attributes = p.esql ? esqlPanel(p, res) : datasetPanel(p, res);
  return { json: { type: 'lens', panelIndex, gridData, title: p.title, embeddableConfig: { enhancements: {}, attributes } }, refs: [] };
}

/** Lens by-value attributes of one chart panel (temporary charts shown in an answer). */
export function chartAttributes(p: PanelSpec, res: Resolved['panels'][number]): any {
  return p.esql ? esqlPanel(p, res) : datasetPanel(p, res);
}

/** Places panels left to right, top to bottom below `startY`. */
function layout(panels: PanelSpec[], startY: number): Array<{ x: number; y: number; w: number; h: number }> {
  const out: Array<{ x: number; y: number; w: number; h: number }> = [];
  let x = 0;
  let y = startY;
  let rowH = 0;
  for (const p of panels) {
    const s = { ...SIZES[defaultSize(p)] };
    // text panels: full width unless asked otherwise, height from the text
    if (p.chart === 'markdown') {
      if (!p.size || p.size === 'large') s.w = 48;
      const lines = (p.markdown ?? '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / (s.w * 3))), 0);
      s.h = Math.min(Math.max(3, Math.ceil(lines * 0.9) + 2), 14);
    }
    if (x + s.w > 48) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    out.push({ x, y, w: s.w, h: s.h });
    x += s.w;
    rowH = Math.max(rowH, s.h);
  }
  return out;
}

async function ensureDataViews(so: SavedObjectsClientContract, resolved: Resolved): Promise<string[]> {
  const created: string[] = [];
  for (const [pattern, dv] of Object.entries(resolved.dataViews)) {
    if (dv.id) continue;
    const o = await so.create('index-pattern', { title: pattern, name: pattern, timeFieldName: dv.timeField, allowNoIndex: true }, { id: uid() });
    dv.id = o.id;
    created.push(pattern);
  }
  return created;
}

async function savedSearch(so: SavedObjectsClientContract, p: PanelSpec, dv: { id?: string; timeField?: string }): Promise<string> {
  const o = await so.create(
    'search',
    {
      title: p.title || `${p.dataset} documents`,
      description: '',
      columns: p.columns?.length ? p.columns : [],
      sort: dv.timeField ? [[dv.timeField, 'desc']] : [],
      grid: {},
      hideChart: false,
      isTextBasedQuery: false,
      kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ query: { query: p.query ?? '', language: 'kuery' }, filter: [], indexRefName: 'kibanaSavedObjectMeta.searchSourceJSON.index' }) },
    },
    { references: [{ type: 'index-pattern', id: dv.id!, name: 'kibanaSavedObjectMeta.searchSourceJSON.index' }] }
  );
  return o.id;
}

function controlGroup(controls: ControlSpec[] | undefined, resolved: Resolved): { input?: any; refs: Built['refs'] } {
  if (!controls?.length) return { refs: [] };
  const panels: Record<string, any> = {};
  const refs: Built['refs'] = [];
  controls.forEach((c, i) => {
    const id = uid();
    const range = c.type === 'range';
    panels[id] = {
      order: i,
      width: 'medium',
      grow: true,
      type: range ? 'rangeSliderControl' : 'optionsListControl',
      explicitInput: { id, fieldName: c.field, title: c.label ?? c.field, ...(range ? {} : { selectedOptions: [], singleSelect: false }), enhancements: {} },
    };
    refs.push({ type: 'index-pattern', id: resolved.dataViews[c.dataset].id!, name: `controlGroup_${id}:${range ? 'rangeSliderDataView' : 'optionsListDataView'}` });
  });
  return {
    input: {
      chainingSystem: 'HIERARCHICAL',
      controlStyle: 'oneLine',
      ignoreParentSettingsJSON: JSON.stringify({ ignoreFilters: false, ignoreQuery: false, ignoreTimerange: false, ignoreValidations: false }),
      panelsJSON: JSON.stringify(panels),
    },
    refs,
  };
}

async function buildPanels(so: SavedObjectsClientContract, panels: PanelSpec[], resolved: Resolved, startY: number): Promise<Built[]> {
  const grids = layout(panels, startY);
  const out: Built[] = [];
  for (const [i, p] of panels.entries()) {
    const ss = p.chart === 'saved_search' ? await savedSearch(so, p, resolved.dataViews[p.dataset!]) : undefined;
    out.push(buildPanel(p, resolved.panels[i] ?? {}, grids[i], ss));
  }
  return out;
}

const searchSource = (query?: string) => JSON.stringify({ query: { query: query ?? '', language: 'kuery' }, filter: [] });

// ------------------------------------------------------------------ proposals
const dashLink = (prefix: string, id: string) => `${prefix}/app/dashboards#/view/${id}`;

export type TimeFieldFor = (pattern: string) => Promise<string | undefined>;

export async function proposeDashboard(es: ElasticsearchClient, so: SavedObjectsClientContract, args: any, timeFieldFor?: TimeFieldFor): Promise<PendingWrite | string> {
  const spec = normalizeDashboard(args);
  if (typeof spec === 'string') return `Rejected, fix and call again:\n${spec}`;
  const v = await validate(es, so, spec.panels, spec.controls, { from: spec.timeFrom, to: spec.timeTo }, { timeFieldFor });
  if (v.errors.length) return `Rejected, fix and call again:\n${v.errors.join('\n')}`;
  const newViews = Object.entries(v.resolved.dataViews).filter(([, d]) => !d.id).map(([p]) => p);
  return {
    id: '',
    kind: 'dashboard',
    index: '',
    documents: [],
    payload: { op: 'create', spec, resolved: v.resolved },
    summary: spec.title,
    reason: args.reason,
    status: 'pending',
    details: [
      { label: 'Title', value: spec.title },
      ...(spec.description ? [{ label: 'Description', value: spec.description }] : []),
      { label: 'Time range', value: `${spec.timeFrom} → ${spec.timeTo}` },
      ...(spec.query ? [{ label: 'Query', value: spec.query }] : []),
      ...(spec.controls?.length ? [{ label: 'Controls', value: spec.controls.map((c) => `${c.label ?? c.field} (${c.type})`).join(', ') }] : []),
      ...(newViews.length ? [{ label: 'New data views', value: newViews.join(', ') }] : []),
    ],
    preview: v.previews,
  };
}

function findPanel(panels: any[], key: string): number {
  const n = Number(key);
  if (Number.isInteger(n) && n >= 1 && n <= panels.length) return n - 1;
  const k = key.trim().toLowerCase();
  return panels.findIndex((p) => String(p.title ?? p.embeddableConfig?.title ?? p.embeddableConfig?.attributes?.title ?? '').trim().toLowerCase() === k);
}

export async function proposeModify(es: ElasticsearchClient, so: SavedObjectsClientContract, prefix: string, args: any, timeFieldFor?: TimeFieldFor): Promise<PendingWrite | string> {
  const id = str(args?.id, 300);
  if (!id) return 'id of the dashboard is required (find it with kibana_find_objects).';
  const d = await so.get<any>('dashboard', id).catch(() => undefined);
  if (!d) return `Dashboard ${id} not found or not readable.`;
  const existing: any[] = JSON.parse(d.attributes?.panelsJSON ?? '[]');
  const errs: string[] = [];
  const add: PanelSpec[] = [];
  for (const [i, x] of (Array.isArray(args.add) ? args.add : []).entries()) {
    const p = normalizePanel(x);
    if (typeof p === 'string') errs.push(`add ${i + 1}: ${p}`);
    else add.push(p);
  }
  const replace: Array<{ index: number; with: PanelSpec; old: string }> = [];
  for (const [i, x] of (Array.isArray(args.replace) ? args.replace : []).entries()) {
    const at = findPanel(existing, String(x?.panel ?? ''));
    const p = normalizePanel(x?.with);
    if (at < 0) errs.push(`replace ${i + 1}: no panel "${x?.panel}" (panels: ${existing.map((e, k) => `${k + 1} "${e.title ?? e.embeddableConfig?.attributes?.title ?? ''}"`).join(', ')})`);
    else if (typeof p === 'string') errs.push(`replace ${i + 1}: ${p}`);
    else replace.push({ index: at, with: p, old: String(existing[at].title ?? existing[at].embeddableConfig?.attributes?.title ?? `panel ${at + 1}`) });
  }
  const remove: Array<{ index: number; old: string }> = [];
  for (const key of Array.isArray(args.remove) ? args.remove : []) {
    const at = findPanel(existing, String(key));
    if (at < 0) errs.push(`remove: no panel "${key}"`);
    else remove.push({ index: at, old: String(existing[at].title ?? existing[at].embeddableConfig?.attributes?.title ?? `panel ${at + 1}`) });
  }
  const controls = normalizeControls(args.controls);
  if (errs.length) return `Rejected, fix and call again:\n${errs.join('\n')}`;
  if (!add.length && !replace.length && !remove.length && !controls && !args.title && !args.description && !args.timeFrom) return 'Nothing to change.';
  const all = [...replace.map((r) => r.with), ...add];
  const v = await validate(es, so, all, controls, { from: args.timeFrom ?? d.attributes?.timeFrom, to: args.timeTo ?? d.attributes?.timeTo }, { timeFieldFor });
  if (v.errors.length) return `Rejected, fix and call again:\n${v.errors.join('\n')}`;
  const title = str(args.title, 200);
  return {
    id: '',
    kind: 'dashboard',
    index: '',
    documents: [],
    payload: {
      op: 'modify',
      id,
      version: d.version,
      title,
      description: str(args.description, 2000),
      timeFrom: str(args.timeFrom, 50),
      timeTo: str(args.timeTo, 50),
      add,
      replace: replace.map((r) => ({ index: r.index, with: r.with })),
      remove: remove.map((r) => r.index),
      controls,
      resolved: v.resolved,
    },
    summary: `${d.attributes?.title}: ${[add.length ? `+${add.length}` : '', replace.length ? `~${replace.length}` : '', remove.length ? `-${remove.length}` : ''].filter(Boolean).join(' ')}`,
    reason: args.reason,
    status: 'pending',
    link: dashLink(prefix, id),
    details: [
      { label: 'Dashboard', value: String(d.attributes?.title) },
      ...(title ? [{ label: 'New title', value: title }] : []),
      ...(add.length ? [{ label: 'Add', value: add.map((p) => p.title || p.chart).join(', ') }] : []),
      ...(replace.length ? [{ label: 'Replace', value: replace.map((r) => `${r.old} → ${r.with.title || r.with.chart}`).join(', ') }] : []),
      ...(remove.length ? [{ label: 'Remove', value: remove.map((r) => r.old).join(', ') }] : []),
      ...(controls ? [{ label: 'Controls', value: controls.map((c) => `${c.label ?? c.field} (${c.type})`).join(', ') }] : []),
      ...(args.timeFrom ? [{ label: 'Time range', value: `${args.timeFrom} → ${args.timeTo ?? 'now'}` }] : []),
    ],
    preview: v.previews,
  };
}

// ------------------------------------------------------------------ execution (after confirmation)
export async function executeDashboard(so: SavedObjectsClientContract, prefix: string, payload: any): Promise<{ result: string; link: string }> {
  const resolved: Resolved = payload.resolved;
  const newViews = await ensureDataViews(so, resolved);
  const note = newViews.length ? ` (new data view${newViews.length > 1 ? 's' : ''}: ${newViews.join(', ')})` : '';
  if (payload.op === 'create') {
    const spec: DashboardSpec = payload.spec;
    const built = await buildPanels(so, spec.panels, resolved, 0);
    const cg = controlGroup(spec.controls, resolved);
    const o = await so.create(
      'dashboard',
      {
        title: spec.title,
        description: spec.description ?? '',
        panelsJSON: JSON.stringify(built.map((b) => b.json)),
        optionsJSON: JSON.stringify({ useMargins: true, syncColors: false, syncCursor: true, syncTooltips: false, hidePanelTitles: false }),
        timeRestore: true,
        timeFrom: spec.timeFrom,
        timeTo: spec.timeTo,
        refreshInterval: { pause: true, value: 60000 },
        ...(cg.input ? { controlGroupInput: cg.input } : {}),
        kibanaSavedObjectMeta: { searchSourceJSON: searchSource(spec.query) },
      },
      { references: [...built.flatMap((b) => b.refs), ...cg.refs] }
    );
    return { result: `Dashboard created: ${spec.title}${note}`, link: dashLink(prefix, o.id) };
  }
  // modify
  const d = await so.get<any>('dashboard', payload.id);
  if (payload.version && d.version && d.version !== payload.version) throw new Error('The dashboard was changed by someone else since this was proposed; ask again.');
  let panels: any[] = JSON.parse(d.attributes?.panelsJSON ?? '[]');
  let refs: any[] = [...(d.references ?? [])];
  const specs: PanelSpec[] = [...payload.replace.map((r: any) => r.with), ...payload.add];
  const repl: Array<{ index: number }> = payload.replace;
  // replacements keep the old panel's place and size
  const replBuilt: Built[] = [];
  for (const [k, r] of repl.entries()) {
    const old = panels[r.index];
    const ss = specs[k].chart === 'saved_search' ? await savedSearch(so, specs[k], resolved.dataViews[specs[k].dataset!]) : undefined;
    const b = buildPanel(specs[k], resolved.panels[k] ?? {}, { x: old.gridData.x, y: old.gridData.y, w: old.gridData.w, h: old.gridData.h }, ss);
    replBuilt.push(b);
  }
  const dropRefsOf = (p: any) => {
    refs = refs.filter((r) => !String(r.name).startsWith(`${p.panelIndex}:`));
  };
  for (const [k, r] of repl.entries()) {
    dropRefsOf(panels[r.index]);
    panels[r.index] = replBuilt[k].json;
    refs.push(...replBuilt[k].refs);
  }
  const removeSet = new Set<number>(payload.remove ?? []);
  for (const i of removeSet) dropRefsOf(panels[i]);
  panels = panels.filter((_, i) => !removeSet.has(i));
  const bottom = panels.reduce((m, p) => Math.max(m, (p.gridData?.y ?? 0) + (p.gridData?.h ?? 0)), 0);
  const added = await buildPanels(so, payload.add, { ...resolved, panels: resolved.panels.slice(repl.length) }, bottom);
  panels.push(...added.map((b) => b.json));
  refs.push(...added.flatMap((b) => b.refs));
  const attrs: any = { panelsJSON: JSON.stringify(panels) };
  if (payload.title) attrs.title = payload.title;
  if (payload.description) attrs.description = payload.description;
  if (payload.timeFrom) Object.assign(attrs, { timeRestore: true, timeFrom: payload.timeFrom, timeTo: payload.timeTo ?? 'now' });
  if (payload.controls) {
    refs = refs.filter((r) => !String(r.name).startsWith('controlGroup_'));
    const cg = controlGroup(payload.controls, resolved);
    attrs.controlGroupInput = cg.input;
    refs.push(...cg.refs);
  }
  await so.update('dashboard', payload.id, attrs, { references: refs, version: d.version });
  return { result: `Dashboard updated: ${payload.title ?? d.attributes?.title}${note}`, link: dashLink(prefix, payload.id) };
}
