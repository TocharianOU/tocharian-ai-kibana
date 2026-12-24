/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * The charts on the page, with the numbers they show right now.
 *
 * Kibana asks every action attached to the panel notification trigger (the
 * badge trigger from 9.6) whether it applies when a panel renders; our (never
 * shown) action uses that to keep
 * a list of the live panels of the page, on dashboards and in any app that
 * renders panels. A panel's data is read from its inspector adapters: the
 * "tables" adapter is the table the chart draws (after formulas, time shifts
 * and other post-processing), so the AI quotes exactly what the user sees.
 */

import { attachUiAction, registerUiAction } from './compat';

const live = new Set<any>();

export function registerPanelWatcher(uiActions: any) {
  try {
    registerUiAction(uiActions, {
      id: 'TOCHARIAN_PANEL_WATCH',
      type: 'TOCHARIAN_PANEL_WATCH',
      order: 0,
      getDisplayName: () => '',
      getIconType: () => undefined,
      isCompatible: async ({ embeddable }: any) => {
        if (embeddable) {
          // drop panels that left the page, so closed dashboards are not kept in memory
          for (const api of live) if (api !== embeddable && !onPage(api)) live.delete(api);
          live.add(embeddable);
        }
        return false;
      },
      execute: async () => undefined,
    });
    // from 9.6 there is no notification trigger; panels ask the badge trigger the same way
    attachUiAction(uiActions, 'panelNotification', 'TOCHARIAN_PANEL_WATCH') || attachUiAction(uiActions, 'panelBadge', 'TOCHARIAN_PANEL_WATCH');
  } catch {
    // older / newer Kibana without this trigger: the panel action still passes its own panel
  }
}

const onPage = (api: any) => {
  const uuid = api?.uuid;
  return Boolean(uuid && document.querySelector(`[data-test-embeddable-id="${CSS.escape(String(uuid))}"]`));
};

/** Panels that are on the page now. */
export function currentPanels(): any[] {
  const out: any[] = [];
  for (const api of live) {
    if (!onPage(api)) {
      live.delete(api);
      continue;
    }
    out.push(api);
  }
  // in page order
  const pos = (a: any) => {
    const r = document.querySelector(`[data-test-embeddable-id="${CSS.escape(String(a.uuid))}"]`)?.getBoundingClientRect();
    return r ? r.top * 10000 + r.left : 0;
  };
  return out.sort((a, b) => pos(a) - pos(b));
}

export function panelTitleOf(api: any): string {
  // hidden / empty panel titles fall back to the visualization's own title
  return String(
    api?.panelTitle?.value ||
      api?.title$?.value ||
      api?.defaultPanelTitle?.value ||
      api?.getTitle?.() ||
      api?.getSavedVis?.()?.title ||
      api?.attributes$?.value?.title ||
      api?.getFullAttributes?.()?.title ||
      api?.serializeState?.()?.rawState?.attributes?.title ||
      api?.serializeState?.()?.rawState?.savedVis?.title ||
      api?.serializeState?.()?.rawState?.title ||
      api?.type ||
      'panel'
  );
}

let fieldFormats: any;
let timeZone: string | undefined;

/** Kibana's field formatters, so values are written the way the chart writes them. */
export function setFieldFormats(ff: any) {
  fieldFormats = ff;
}

const cell = (v: any): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(8)));
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 80);
  const s = String(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};

/** A date the way the user sees it: in Kibana's time zone (dateFormat:tz). */
const dateText = (ms: number): string => {
  try {
    const parts = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ms));
    return parts.replace(/:00$/, '');
  } catch {
    return new Date(ms).toISOString();
  }
};

/** The value as the chart labels it (bytes, percent, duration…), with the raw number when they differ. */
const shown = (col: any, v: number): string => {
  const raw = cell(v);
  try {
    const f = col?.meta?.params && fieldFormats?.deserialize ? fieldFormats.deserialize(col.meta.params) : undefined;
    const txt = f ? String(f.convert(v, 'text')) : '';
    if (txt && txt !== raw && txt.replace(/,/g, '') !== raw) return `${txt} (${raw})`;
  } catch {
    /* raw only */
  }
  return raw;
};

/** A label (category, series) the way the chart names it: empty and missing values, "Other" buckets, ranges… */
const label = (col: any, v: any): string => {
  try {
    const f = col?.meta?.params && fieldFormats?.deserialize ? fieldFormats.deserialize(col.meta.params) : undefined;
    const txt = f ? String(f.convert(v, 'text')) : '';
    if (txt) return txt.length > 80 ? `${txt.slice(0, 80)}…` : txt;
  } catch {
    /* raw */
  }
  const raw = cell(v);
  return raw === '' ? '(empty)' : raw;
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Facts about exactly the rows the chart draws, computed here so nobody has to
 * scan or add up points: totals, minimum and maximum with where they are, the
 * highest points, points far above the usual level, and for split (stacked)
 * time charts the per-time totals. Every row is used, also rows cut below.
 */
function facts(cols: any[], rows: any[], percentDecimals = 2): string[] {
  const out: string[] = [];
  const dateCol = cols.find((c) => c.meta?.type === 'date');
  const numCols = cols.filter((c) => c.meta?.type === 'number');
  const labelCols = cols.filter((c) => c !== dateCol && !numCols.includes(c));
  const where = (r: any) =>
    [...labelCols.map((c) => label(c, r[c.id])), ...(dateCol && typeof r[dateCol.id] === 'number' ? [dateText(r[dateCol.id])] : [])].filter(Boolean).join(' / ');
  if (!numCols.length || !rows.length) return out;
  for (const c of numCols) {
    const pts = rows.filter((r) => typeof r[c.id] === 'number' && isFinite(r[c.id]));
    if (!pts.length) continue;
    const vals = pts.map((r) => r[c.id] as number);
    const sum = vals.reduce((a, b) => a + b, 0);
    let hi = 0;
    let lo = 0;
    vals.forEach((v, i) => {
      if (v > vals[hi]) hi = i;
      if (v < vals[lo]) lo = i;
    });
    if (pts.length === 1) {
      out.push(`${c.name}: ${shown(c, vals[0])}${where(pts[0]) ? ` (${where(pts[0])})` : ''}`);
      continue;
    }
    out.push(
      `${c.name} over all ${pts.length} point(s): total ${shown(c, sum)}; highest ${shown(c, vals[hi])} at ${where(pts[hi]) || `row ${hi + 1}`}; lowest ${shown(c, vals[lo])} at ${where(pts[lo]) || `row ${lo + 1}`}; average ${shown(c, sum / vals.length)}`
    );
    if (pts.length > 3) {
      const top = vals
        .map((v, i) => ({ v, i }))
        .sort((a, b) => b.v - a.v)
        .slice(0, 5);
      out.push(`${c.name} highest 5 (largest first): ${top.map((x) => `${shown(c, x.v)} at ${where(pts[x.i]) || `row ${x.i + 1}`}`).join('; ')}`);
    }
    // points far above / below the usual level (robust: median and median absolute deviation), largest first
    if (dateCol && pts.length >= 8 && !labelCols.length) {
      const med = median(vals);
      const scale = Math.max(1.4826 * median(vals.map((v) => Math.abs(v - med))), Math.abs(med) * 0.1, 1e-9);
      const ups = vals
        .map((v, i) => ({ v, i }))
        .filter((x) => (x.v - med) / scale >= 4 && (med > 0 ? x.v >= med * 2 : x.v > 0))
        .sort((a, b) => b.v - a.v);
      const downs = vals.map((v, i) => ({ v, i })).filter((x) => med > 0 && (x.v - med) / scale <= -4 && x.v <= med * 0.3);
      out.push(
        `${c.name} usual level (median) ${shown(c, med)}; points far above it: ${
          ups.length ? ups.slice(0, 8).map((x) => `${shown(c, x.v)} at ${where(pts[x.i])}`).join('; ') + (ups.length > 8 ? `; and ${ups.length - 8} more` : '') : 'none'
        }${downs.length ? `; points far below it: ${downs.slice(0, 5).map((x) => `${shown(c, x.v)} at ${where(pts[x.i])}`).join('; ')}` : ''}`
      );
    }
    // categories (bars, pie slices, table rows): each one's share of what the chart shows, rounded like a pie chart does
    if (!dateCol && labelCols.length && pts.length > 1 && vals.every((v) => v >= 0) && sum > 0) {
      const share = pts
        .map((r, i) => ({ k: where(r), v: vals[i] }))
        .sort((a, b) => b.v - a.v)
        .slice(0, 20)
        .map((x) => `${x.k} ${((x.v / sum) * 100).toFixed(percentDecimals)}%`);
      out.push(`${c.name} share of this chart's total ${shown(c, sum)} (only the ${pts.length} categories the chart shows): ${share.join('; ')}${pts.length > 20 ? '; …' : ''}`);
    }
    // split time chart: what each time adds up to (a stacked bar's height) and the biggest series
    if (dateCol && labelCols.length) {
      const perTime = new Map<number, number>();
      const perSeries = new Map<string, number>();
      for (const r of pts) {
        perTime.set(r[dateCol.id], (perTime.get(r[dateCol.id]) ?? 0) + r[c.id]);
        const k = labelCols.map((l) => label(l, r[l.id])).join(' / ');
        perSeries.set(k, (perSeries.get(k) ?? 0) + r[c.id]);
      }
      const times = [...perTime.entries()].sort((a, b) => b[1] - a[1]);
      if (times.length > 1)
        out.push(`${c.name} summed per time (all series together): highest ${times.slice(0, 5).map(([t, v]) => `${shown(c, v)} at ${dateText(t)}`).join('; ')}; lowest ${shown(c, times[times.length - 1][1])} at ${dateText(times[times.length - 1][0])}`);
      const series = [...perSeries.entries()].sort((a, b) => b[1] - a[1]);
      out.push(`${c.name} per series (total, largest first): ${series.slice(0, 10).map(([k, v]) => `${k || '(empty)'} ${shown(c, v)}`).join('; ')}${series.length > 10 ? `; and ${series.length - 10} more` : ''}`);
    }
  }
  return out;
}

/**
 * The data a panel shows: first the facts (never cut), then the rows as compact
 * CSV (column names first), cut to `maxRows` rows / `maxChars` characters.
 */
export function panelTable(api: any, maxRows = 120, maxChars = 3500): { facts: string; rows: string } | undefined {
  try {
    // a pie chart rounds its percentages to its own setting (2 decimals by default)
    let decimals = 2;
    try {
      const attrs = api?.getSavedVis?.() ?? api?.attributes$?.value ?? api?.serializeState?.()?.rawState?.attributes;
      const d = attrs?.state?.visualization?.layers?.[0]?.percentDecimals;
      if (typeof d === 'number' && d >= 0 && d <= 10) decimals = d;
    } catch {
      /* default */
    }
    const adapters = api?.getInspectorAdapters?.() ?? api?.adapters$?.value;
    const tables = adapters?.tables?.tables ?? adapters?.tables;
    const factLines: string[] = [];
    const parts: string[] = [];
    if (tables && typeof tables === 'object') {
      for (const tb of Object.values<any>(tables).slice(0, 3)) {
        if (!tb?.columns || !tb?.rows) continue;
        const cols: any[] = tb.columns.filter((c: any) => !String(c.name ?? '').startsWith('Part of'));
        factLines.push(...facts(cols, tb.rows, decimals));
        const head = cols.map((c) => c.name ?? c.id).join(',');
        const dc = cols.find((c) => c.meta?.type === 'date');
        const ordered = dc ? [...tb.rows].sort((a: any, b: any) => (a[dc.id] ?? 0) - (b[dc.id] ?? 0)) : tb.rows;
        const rows = ordered.slice(0, maxRows).map((r: any) =>
          cols
            .map((c) => {
              const v = r[c.id];
              if (c.meta?.type === 'date' && typeof v === 'number') return dateText(v);
              if (c.meta?.type === 'number') return cell(v);
              return label(c, v).replace(/,/g, ';');
            })
            .join(',')
        );
        parts.push([head, ...rows, ...(tb.rows.length > maxRows ? [`… ${tb.rows.length - maxRows} more row(s) (included in the facts above)`] : [])].join('\n'));
      }
    }
    if (!parts.length) {
      // not a Lens panel: fall back to the raw responses of its requests
      const requests = adapters?.requests?.getRequests?.() ?? [];
      for (const r of requests.slice(0, 2)) {
        const raw = r?.response?.json?.rawResponse ?? r?.response?.json;
        if (!raw) continue;
        if (raw.columns && raw.values) parts.push([raw.columns.map((c: any) => c.name).join(','), ...raw.values.slice(0, maxRows).map((v: any[]) => v.map(cell).join(','))].join('\n'));
        else if (raw.aggregations) parts.push(`aggregations ${JSON.stringify(raw.aggregations).slice(0, maxChars)}`);
        else if (raw.hits?.total !== undefined) parts.push(`total hits ${raw.hits.total?.value ?? raw.hits.total}`);
      }
    }
    if (!parts.length && !factLines.length) return undefined;
    const s = parts.join('\n\n');
    return { facts: factLines.join('\n'), rows: s.length > maxChars ? `${s.slice(0, maxChars)}\n… (rows cut: size limit; the facts above cover every row)` : s };
  } catch {
    return undefined;
  }
}

/** All charts on the page with their current data, within a total budget. */
export function liveCharts(budget = 24000, savedTitles?: Map<string, string>, tz?: string): { text?: string; count: number; titles: string[] } {
  timeZone = tz;
  const panels = currentPanels();
  const blocks: string[] = [];
  const titles: string[] = [];
  let used = 0;
  for (const p of panels) {
    const own = panelTitleOf(p);
    const data = panelTable(p, 120, Math.min(3500, Math.max(900, Math.floor(budget / Math.max(1, panels.length)))));
    const generic = own === p.type || own === 'panel' || own === 'lens' || own === 'visualization';
    // untitled panels: the saved title if any, else the labels the chart itself shows (its value columns)
    const labels = (data?.rows && !/^(aggregations|total hits)/.test(data.rows) ? data.rows : undefined)
      ?.split('\n')[0]
      ?.split(',')
      .filter((c) => c && !/per \d+ ?\w+$|@timestamp|^Static value/i.test(c))
      .slice(0, 3)
      .join(', ');
    const title = generic ? savedTitles?.get(String(p.uuid)) || (labels ? `untitled: ${labels}` : own) : own;
    titles.push(title);
    const head = `[${title}] (${p.type ?? 'panel'})`;
    const factBlock = data?.facts ? `Facts (computed from every row this chart draws):\n${data.facts}` : '';
    const block = data ? [head, factBlock, data.rows ? `Rows:\n${data.rows}` : ''].filter(Boolean).join('\n') : `${head}\n(no chart data: a text or markdown panel, or a chart that has not rendered yet, e.g. below the visible part of the page)`;
    if (used + block.length > budget) {
      // over the limit: keep the facts, leave out the rows
      const short = factBlock ? `${head}\n${factBlock}\n(rows left out: size limit)` : `${head} (left out: size limit)`;
      blocks.push(short);
      used += short.length;
      continue;
    }
    used += block.length;
    blocks.push(block);
  }
  let offset = '';
  try {
    offset = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value ?? '';
  } catch {
    offset = '';
  }
  const tzNote = `(Times below are in ${tz ?? 'the browser time zone'}${offset ? `, ${offset.replace('GMT', 'UTC')}` : ''}, as the charts show them.)`;
  return { text: blocks.length ? `${tzNote}\n\n${blocks.join('\n\n')}` : undefined, count: panels.length, titles };
}

/**
 * Dashboard state that is not in the search bar: control selections, the time
 * slider and (Kibana 9) ES|QL control variables. Kibana 8 keeps controls in a
 * control group API; Kibana 9 publishes them on the dashboard API itself.
 */
export function dashboardExtras(): {
  controlFilters?: unknown[];
  timeslice?: [number, number];
  dashboardId?: string;
  esqlVariables?: Array<{ key: string; value: unknown; type?: string }>;
} {
  for (const p of currentPanels()) {
    const parent = p?.parentApi;
    if (!parent) continue;
    const cg = parent.controlGroupApi$?.value;
    const filters = cg?.filters$?.value ?? parent.publishedChildFilters$?.value;
    const timeslice = cg?.timeslice$?.value ?? parent.publishedTimeslice$?.value ?? parent.timeslice$?.value;
    const vars = parent.esqlVariables$?.value ?? cg?.esqlVariables$?.value;
    return {
      controlFilters: Array.isArray(filters) && filters.length ? filters.map((f: any) => ({ meta: { ...f.meta, value: undefined, controlledBy: f.meta?.controlledBy ?? 'control' }, query: f.query })) : undefined,
      timeslice: Array.isArray(timeslice) ? ([timeslice[0], timeslice[1]] as [number, number]) : undefined,
      dashboardId: parent.savedObjectId?.value ?? parent.savedObjectId$?.value,
      esqlVariables: Array.isArray(vars) && vars.length ? vars.slice(0, 50).map((v: any) => ({ key: String(v.key), value: v.value, type: v.type })) : undefined,
    };
  }
  return {};
}
