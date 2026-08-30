/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Charts shown with an answer, drawn in the browser by Kibana itself with the user's privileges:
 *  - a panel of an existing dashboard (any panel type): the browser loads the real dashboard with
 *    Kibana's dashboard renderer and keeps only that panel, so it looks and behaves as on the
 *    dashboard (controls, panel menu, the panel's own settings). Preferred whenever a panel fits.
 *  - a temporary Lens chart, preferably of an ES|QL evidence of the conversation: the same query
 *    over the same time window, so the chart shows exactly the numbers the answer quotes. A chart
 *    the model describes from scratch is the last resort.
 * Time ranges are made absolute when the answer is written.
 */

import crypto from 'crypto';
import type { ElasticsearchClient } from '@kbn/core/server';
import type { Evidence, PageContext, Visual } from '../../common';
import { chartAttributes, esqlSource, normalizePanel, validate, type Preview, type TimeFieldFor } from './dashboard_builder';
import type { KibanaCtx } from './kibana_tools';
import { resolveRange } from './page_objects';

/** at most this many charts per answer */
export const MAX_VISUALS = 4;

const absolute = (tr: { from: string; to: string }) => {
  const r = resolveRange(tr);
  return { from: r.from, to: r.to };
};

const panelTitle = (p: any) => String(p.embeddableConfig?.title ?? p.title ?? p.embeddableConfig?.attributes?.title ?? p.embeddableConfig?.savedVis?.title ?? '').trim();

/** 1-based position, panel id, or title (exact, then contained), case-insensitive. */
export function findPanelIndex(panels: Array<{ id?: string; title: string }>, key: string): number {
  const k = key.trim().toLowerCase();
  if (!k) return -1;
  const n = Number(k);
  if (Number.isInteger(n) && n >= 1 && n <= panels.length) return n - 1;
  const byId = panels.findIndex((p) => p.id && p.id.toLowerCase() === k);
  if (byId >= 0) return byId;
  const exact = panels.findIndex((p) => p.title.toLowerCase() === k);
  if (exact >= 0) return exact;
  return panels.findIndex((p) => p.title && (p.title.toLowerCase().includes(k) || k.includes(p.title.toLowerCase())));
}

// ---------------------------------------------------------------- data-aware default window
const H = 36e5;
const MAX_SPAN = 7 * 24 * H;

/**
 * When the default window holds none of the panel's data (a dataset no longer written to, or a
 * historical one), the window that shows what the data looks like: its last part (at most 7 days)
 * and, when the data stopped not long ago, the empty stretch up to the window's end, so the stop
 * shows. null: keep the window (it has data, or nothing is known).
 */
export function fitWindow(win: { fromMs: number; toMs: number }, ext?: { minMs: number; maxMs: number }): { fromMs: number; toMs: number } | null {
  if (!ext || !isFinite(ext.minMs) || !isFinite(ext.maxMs)) return null;
  if (ext.maxMs >= win.fromMs && ext.minMs <= win.toMs) return null;
  const show = Math.max(Math.min(ext.maxMs - ext.minMs, MAX_SPAN), H);
  if (ext.minMs > win.toMs) {
    // data only after the window (future-dated): its first part
    const pad = show * 0.05;
    return { fromMs: ext.minMs - pad, toMs: ext.minMs + show + pad };
  }
  const start = Math.max(ext.minMs, ext.maxMs - show);
  const gap = win.toMs - ext.maxMs;
  if (gap <= show) return { fromMs: start, toMs: win.toMs };
  const pad = show * 0.05;
  return { fromMs: start - pad, toMs: ext.maxMs + pad };
}

// per Elasticsearch client, that is per user request: what one user may see is never served to another
const extentCaches = new WeakMap<object, Map<string, { at: number; value: Promise<{ minMs: number; maxMs: number } | undefined> }>>();

/** Oldest and newest value of the time field (one min/max aggregation, as the user; cached 1 minute within the user's turn). */
export function dataExtent(es: ElasticsearchClient, index: string, timeField: string): Promise<{ minMs: number; maxMs: number } | undefined> {
  let extentCache = extentCaches.get(es);
  if (!extentCache) extentCaches.set(es, (extentCache = new Map()));
  const key = `${index}|${timeField}`;
  const hit = extentCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const value = (async () => {
    try {
      const r: any = await es.search(
        { index, size: 0, ignore_unavailable: true, allow_no_indices: true, timeout: '5s', aggs: { min: { min: { field: timeField } }, max: { max: { field: timeField } } } } as any,
        { requestTimeout: 8000 }
      );
      const minMs = Number(r?.aggregations?.min?.value);
      const maxMs = Number(r?.aggregations?.max?.value);
      return isFinite(minMs) && isFinite(maxMs) && r?.aggregations?.max?.value !== null ? { minMs, maxMs } : undefined;
    } catch {
      return undefined;
    }
  })();
  extentCache.set(key, { at: Date.now(), value });
  return value;
}

const parseJson = (s: any) => {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

/** The index pattern and time field a dashboard panel reads (first data layer), when known. */
export async function panelDataSource(k: KibanaCtx, d: any, p: any, timeFieldFor?: TimeFieldFor): Promise<{ index: string; timeField?: string } | undefined> {
  const cfg = p.embeddableConfig ?? {};
  const refs: any[] = d.references ?? [];
  let attrs = cfg.attributes;
  const prefix = `${p.panelIndex}:`;
  const own = refs.filter((r) => String(r.name).startsWith(prefix)).map((r) => ({ ...r, name: String(r.name).slice(prefix.length) }));
  // by value: the dashboard's references for the panel are the current ones (as Kibana injects them)
  let attrRefs: any[] = own.length ? own : cfg.attributes?.references ?? [];
  const byRef = own.find((r) => r.type === p.type) ?? (p.panelRefName ? refs.find((r) => r.name === p.panelRefName) : undefined);
  if (!attrs && byRef) {
    const o: any = await k.so.get(byRef.type, byRef.id).catch(() => undefined);
    attrs = o?.attributes;
    attrRefs = o?.references ?? [];
  }
  const dataView = async (id?: string, adHoc?: any) => {
    if (!id) return undefined;
    if (adHoc?.[id]) return { index: String(adHoc[id].title), timeField: adHoc[id].timeFieldName };
    const o: any = await k.so.get('index-pattern', id).catch(() => undefined);
    return o?.attributes?.title ? { index: String(o.attributes.title), timeField: o.attributes.timeFieldName as string | undefined } : undefined;
  };
  const esql = async (q: string, tf?: string) => {
    const index = esqlSource(q);
    if (!index) return undefined;
    return { index, timeField: tf ?? (timeFieldFor ? await timeFieldFor(index).catch(() => undefined) : undefined) ?? '@timestamp' };
  };
  if (p.type === 'lens') {
    const st = attrs?.state ?? {};
    const text = Object.values<any>(st.datasourceStates?.textBased?.layers ?? {});
    const q = st.query?.esql ?? text.find((l) => l.query?.esql)?.query?.esql;
    if (q) return esql(String(q), text.find((l) => l.timeField)?.timeField);
    const all = [...attrRefs, ...(st.internalReferences ?? [])];
    const r = all.find((x) => /^indexpattern-datasource-layer-/.test(String(x.name))) ?? all.find((x) => x.type === 'index-pattern');
    const layers = st.datasourceStates?.formBased?.layers ?? st.datasourceStates?.indexpattern?.layers ?? {};
    const first: any = Object.values(layers)[0];
    return dataView(r?.id ?? first?.indexPatternId, st.adHocDataViews);
  }
  if (p.type === 'visualization' || p.type === 'search') {
    const ss = cfg.savedVis?.data?.searchSource ?? parseJson(attrs?.kibanaSavedObjectMeta?.searchSourceJSON) ?? {};
    if (ss.query?.esql) return esql(String(ss.query.esql));
    const r = attrRefs.find((x) => x.type === 'index-pattern' || x.type === 'search');
    if (r?.type === 'search') {
      const o: any = await k.so.get('search', r.id).catch(() => undefined);
      const sss = parseJson(o?.attributes?.kibanaSavedObjectMeta?.searchSourceJSON) ?? {};
      return dataView(o?.references?.find((x: any) => x.type === 'index-pattern')?.id ?? sss.index);
    }
    return dataView(r?.id ?? ss.index);
  }
  return undefined;
}

export async function dashboardPanelVisual(k: KibanaCtx, args: any, page?: PageContext, timeFieldFor?: TimeFieldFor): Promise<{ visual?: Visual; content: string }> {
  const id = String(args?.dashboard ?? args?.id ?? page?.dashboard?.id ?? '').trim();
  if (!id) return { content: 'Missing "dashboard" (an id from kibana_find_objects or the page).' };
  const d = await k.so.get<any>('dashboard', id);
  const panels: any[] = JSON.parse(d.attributes?.panelsJSON ?? '[]');
  const title = String(d.attributes?.title ?? id);
  const link = `${k.spacePrefix}/app/dashboards#/view/${encodeURIComponent(id)}`;
  const named = panels.map((p, i) => ({ id: p.panelIndex, title: panelTitle(p) || `panel ${i + 1}` }));
  const i = findPanelIndex(named, String(args?.panel ?? ''));
  if (i < 0) {
    return { content: `No panel "${args?.panel ?? ''}" on dashboard "${title}". Panels: ${named.map((p, n) => `${n + 1}. ${p.title} [${panels[n].type}]`).join('; ')}` };
  }
  const p = panels[i];
  const ptitle = named[i].title;
  if (!p.panelIndex) return { content: `Panel "${ptitle}" has no panel id, so it cannot be shown alone. Give the user the dashboard link: ${link}` };
  const here = page?.dashboard?.id === id;
  // as Kibana opens a dashboard: an explicit window, what the user sees on it, its saved time, the global time
  const tr =
    (args?.timeFrom ? { from: String(args.timeFrom), to: String(args.timeTo ?? 'now') } : undefined) ??
    (here ? page?.timeBounds ?? page?.timeRange : undefined) ??
    (d.attributes?.timeRestore && d.attributes?.timeFrom ? { from: d.attributes.timeFrom, to: d.attributes.timeTo ?? 'now' } : undefined) ??
    page?.timeBounds ??
    page?.timeRange ?? { from: 'now-24h', to: 'now' };
  let timeRange = absolute(tr);
  // no explicit window and the panel has no time range of its own: when the window holds none of
  // the panel's data, show the stretch where its data is
  let fitted: string | undefined;
  if (!args?.timeFrom && !p.embeddableConfig?.timeRange && k.es) {
    try {
      const src = await panelDataSource(k, d, p, timeFieldFor);
      if (src?.timeField) {
        const ext = await dataExtent(k.es, src.index, src.timeField);
        const w = fitWindow({ fromMs: Date.parse(timeRange.from), toMs: Date.parse(timeRange.to) }, ext);
        if (w && ext) {
          timeRange = { from: new Date(w.fromMs).toISOString(), to: new Date(w.toMs).toISOString() };
          fitted = `${src.index} has no data in the default window; its data on ${src.timeField} runs ${new Date(ext.minMs).toISOString()} → ${new Date(ext.maxMs).toISOString()}, so the panel shows ${timeRange.from} → ${timeRange.to}`;
        }
      }
    } catch {
      /* keep the window */
    }
  }
  const visual: Visual = {
    id: crypto.randomUUID(),
    source: 'dashboard',
    title: ptitle,
    panelId: String(p.panelIndex),
    panelType: String(p.type ?? ''),
    timeRange,
    dashboard: { id, title, link },
  };
  if (fitted) visual.fittedToData = true;
  // on that dashboard: its query and filters as the user has them; elsewhere the dashboard keeps its own
  if (here && page?.query !== undefined && page?.query !== '') visual.query = { query: String(page.query), language: 'kuery' };
  if (here && Array.isArray(page?.filters) && page!.filters.length) visual.filters = page!.filters;
  return {
    visual,
    content: `Shown to the user: panel "${ptitle}" (${p.type}) of dashboard "${title}", rendered by Kibana's dashboard itself, ${visual.timeRange.from} → ${visual.timeRange.to}${fitted ? ` (${fitted}; say so to the user)` : ''}${p.embeddableConfig?.timeRange ? ' (the panel has its own saved time range, which Kibana applies)' : ''}. It shows live data; you have not seen its numbers, so to talk about them query the data yourself over the same window. Do not describe the chart's look.`,
  };
}

const previewText = (pv?: Preview) => {
  if (!pv) return '';
  const cols = pv.columns ?? [];
  const rows: any[] = pv.sample ?? [];
  const first = rows[0] ? cols.map((c, i) => `${c} = ${rows[0][i]}`).join(', ') : '';
  return `${pv.rows ?? rows.length} row(s)${first ? `, first: ${first}` : ''}${pv.summary ? ` (${pv.summary})` : ''}${pv.warning ? ` [warning: ${pv.warning}]` : ''}`;
};

export async function chartVisual(
  es: ElasticsearchClient,
  k: KibanaCtx,
  args: any,
  page?: PageContext,
  timeFieldFor?: TimeFieldFor,
  findEvidence?: (id: string) => Evidence | undefined
): Promise<{ visual?: Visual; content: string }> {
  // a chart of an evidence: its exact query and time window
  let ev: Evidence | undefined;
  if (args?.evidence) {
    ev = findEvidence?.(String(args.evidence).trim());
    if (!ev) return { content: `No evidence "${args.evidence}" in this conversation.` };
    if (ev.kind !== 'esql') return { content: `Evidence ${ev.id} is a ${ev.language} result; charts need an ES|QL evidence. Run the query as ES|QL (run_esql) and chart that evidence.` };
  }
  const spec = normalizePanel(ev ? { ...args, esql: ev.query, dataset: undefined, metrics: undefined, timeField: undefined } : args);
  if (typeof spec === 'string') return { content: `Rejected, fix and call again: ${spec}` };
  if (spec.chart === 'markdown' || spec.chart === 'saved_search') return { content: 'Rejected: show_chart draws Lens charts only (not markdown or saved_search).' };
  if (!spec.title) spec.title = ev?.purpose || spec.chart;
  let timeRange: { from: string; to: string };
  let opts: Parameters<typeof validate>[5];
  if (ev) {
    // the evidence's automatic time filter, or none when its query sets the time itself
    timeRange = ev.timeRange ? { from: ev.timeRange.from, to: ev.timeRange.to } : absolute({ from: 'now-24h', to: 'now' });
    opts = { fixedTimeField: ev.timeRange?.field ?? null };
  } else {
    const tr = args?.timeFrom ? { from: String(args.timeFrom), to: String(args.timeTo ?? 'now') } : page?.timeBounds ?? page?.timeRange ?? { from: 'now-24h', to: 'now' };
    timeRange = absolute(tr);
    opts = { timeFieldFor };
  }
  const v = await validate(es, k.so, [spec], undefined, timeRange, opts);
  if (v.errors.length) return { content: `Rejected, fix and call again:\n${v.errors.join('\n')}` };
  const res = v.resolved.panels[0] ?? {};
  const visual: Visual = {
    id: crypto.randomUUID(),
    source: 'chart',
    title: spec.title,
    chart: spec.chart,
    timeRange,
    timeField: res.timeField,
    attributes: chartAttributes(spec, res),
  };
  if (ev) visual.evidenceId = ev.id;
  const window = res.timeField ? `${timeRange.from} → ${timeRange.to} on ${res.timeField}` : 'time set by the query itself';
  return {
    visual,
    content: `Shown to the user: a temporary Lens chart "${spec.title}" (${spec.chart})${ev ? ` of evidence ${ev.id} (same query and time window)` : ''}, ${window}; not saved (the user can open it in Lens to save it). Its query was run just now: ${previewText(v.previews[0])}. Quote numbers only from this or from your evidence; do not describe the chart's look.`,
  };
}
