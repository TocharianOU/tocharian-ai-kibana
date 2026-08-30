import type { CoreStart } from '@kbn/core/public';
import rison from '@kbn/rison';
import { decompressFromBase64 } from 'lz-string';
import type { PageContext, PageObject } from '../common';
import { readScreen } from './screen';
import { dashboardExtras, liveCharts } from './live_panels';

/** the data plugin's query service (time filter, filter manager, query string), set at start */
let queryService: any;
export function setQueryService(q: any) {
  queryService = q;
}

function hashParams(): URLSearchParams {
  const h = window.location.hash || '';
  const q = h.includes('?') ? h.slice(h.indexOf('?') + 1) : '';
  const search = window.location.search.startsWith('?') ? window.location.search.slice(1) : '';
  return new URLSearchParams([q, search].filter(Boolean).join('&'));
}

function decode(v: string | null): any {
  if (!v) return undefined;
  try {
    return rison.decode(v);
  } catch {
    return undefined;
  }
}

/**
 * Builds the page context from what is publicly observable: the current app id
 * and the URL state (Discover and dashboards keep their state in the URL).
 */
export async function readPageContext(core: CoreStart, dataViews?: any, currentAppId?: string): Promise<PageContext | undefined> {
  const app = currentAppId;
  if (!app || app === 'tocharianAi') return undefined;
  const params = hashParams();
  const g = decode(params.get('_g'));
  const a = decode(params.get('_a'));
  const path = stripBase(core, window.location.pathname);
  const ctx: PageContext = { app, url: window.location.pathname };
  const time = g?.time ?? a?.time;
  if (time?.from) ctx.timeRange = { from: String(time.from), to: String(time.to ?? 'now') };
  // APM, synthetics and other observability apps keep the time range in plain query parameters
  const rangeFrom = params.get('rangeFrom');
  if (!ctx.timeRange && rangeFrom) ctx.timeRange = { from: rangeFrom, to: params.get('rangeTo') ?? 'now' };
  // Security: its page filter controls (status, severity, user, host…) are in the URL too
  const pageFilters = decode(params.get('pageFilters'));
  if (Array.isArray(pageFilters)) {
    const fs = pageFilters
      .filter((f: any) => f?.fieldName && (f.selectedOptions?.length || f.existsSelected))
      .map((f: any) => {
        const q = f.existsSelected ? { exists: { field: f.fieldName } } : { terms: { [f.fieldName]: f.selectedOptions } };
        return { meta: { key: f.fieldName, negate: Boolean(f.exclude), controlledBy: 'securityPageFilter', params: f.selectedOptions }, query: f.exclude ? { bool: { must_not: q } } : q };
      });
    if (fs.length) ctx.filters = [...(ctx.filters ?? []), ...fs];
  }
  // Security keeps its global time range in its own URL parameter
  const secTime = decode(params.get('timerange'))?.global?.timerange;
  if (!ctx.timeRange && secTime) ctx.timeRange = { from: String(secTime.fromStr ?? secTime.from), to: String(secTime.toStr ?? secTime.to ?? 'now') };
  // apps built on the shared search bar: its live state (also covers unsaved edits not yet in the URL)
  if (SEARCH_BAR_APPS.has(app) && queryService) {
    try {
      const tm = queryService.timefilter?.timefilter?.getTime?.();
      if (tm?.from) ctx.timeRange = { from: String(tm.from), to: String(tm.to ?? 'now') };
      const fs = (queryService.filterManager?.getFilters?.() ?? []).filter((f: any) => !f?.meta?.disabled);
      if (fs.length) ctx.filters = fs.slice(0, 30).map((f: any) => ({ meta: { ...f.meta, value: undefined }, query: f.query })).filter((f: any) => JSON.stringify(f).length < 4000);
      ctx.filtersCount = fs.length;
    } catch {
      /* fall back to the URL */
    }
  }
  const objects = pageObjects(path, params, g, a);
  if (objects.length) ctx.objects = objects;

  // absolute time and time zone, so the server queries exactly the same range as the page
  try {
    const tzSetting = core.uiSettings.get('dateFormat:tz');
    ctx.timeZone = !tzSetting || tzSetting === 'Browser' ? Intl.DateTimeFormat().resolvedOptions().timeZone : String(tzSetting);
    ctx.barTarget = Number(core.uiSettings.get('histogram:barTarget')) || 50;
    if (ctx.timeRange && queryService?.timefilter?.timefilter?.calculateBounds) {
      const b = queryService.timefilter.timefilter.calculateBounds(ctx.timeRange);
      if (b?.min && b?.max) ctx.timeBounds = { from: b.min.toISOString(), to: b.max.toISOString() };
    }
  } catch {
    /* relative time only */
  }

  if (app === 'discover') {
    ctx.appTitle = 'Discover';
    const q = a?.query;
    if (q?.esql) ctx.esql = String(q.esql);
    else if (q?.query) ctx.query = `${q.language ?? 'kuery'}: ${q.query}`;
    if (Array.isArray(a?.filters) && ctx.filtersCount === undefined) ctx.filtersCount = a.filters.length;
    const dvId = a?.dataSource?.dataViewId ?? a?.index;
    if (dvId && dataViews && !ctx.esql) {
      try {
        const dv = await dataViews.get(dvId);
        ctx.dataView = { id: dv.id, title: dv.getIndexPattern?.() ?? dv.title, timeField: dv.timeFieldName };
      } catch {
        /* ad hoc data view */
      }
    }
    const doc = openDiscoverDocument();
    if (doc) ctx.selection = doc;
  } else if (app === 'dashboards') {
    ctx.appTitle = 'Dashboard';
    const m = (window.location.hash || '').match(/#\/view\/([^?/]+)/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      try {
        ctx.dashboard = await describeDashboard(core, dataViews, id);
      } catch {
        ctx.dashboard = { id };
      }
    }
    const q = queryService?.queryString?.getQuery?.() ?? a?.query;
    if (q?.query) ctx.query = `${q.language ?? 'kuery'}: ${q.query}`;
  } else if (app === 'management') {
    const m = window.location.pathname.match(/index_details.*|indices\/index_details/);
    const idx = new URLSearchParams(window.location.search).get('indexName');
    ctx.appTitle = 'Stack Management';
    if (m && idx) ctx.selection = { index: idx };
  }
  // charts on the page with the numbers they show (dashboards and any app rendering panels);
  // on dashboards the saved panel titles name charts whose title is hidden
  const titles = new Map<string, string>((ctx.dashboard?.panels ?? []).filter((x) => x.id && x.title).map((x) => [String(x.id), String(x.title)]));
  const charts = liveCharts(24000, titles, ctx.timeZone);
  if (charts.count) {
    ctx.liveChartCount = charts.count;
    ctx.liveCharts = charts.text;
  }
  if (app === 'dashboards') {
    const ex = dashboardExtras();
    if (ex.controlFilters?.length) ctx.filters = [...(ctx.filters ?? []), ...ex.controlFilters];
    if (ex.timeslice) ctx.timeslice = ex.timeslice;
    if (ex.esqlVariables) ctx.esqlVariables = ex.esqlVariables;
  }

  // the route the page providers match on (path + hash route, no query)
  const hashPath = (window.location.hash || '').replace(/^#/, '').split('?')[0];
  ctx.route = `${path}${hashPath && hashPath !== '/' ? `#${hashPath}` : ''}`;
  if (app === 'home' || app === 'kibanaOverview') {
    try {
      ctx.recent = (core.chrome.recentlyAccessed.get() ?? []).slice(0, 10).map((r: any) => ({ title: r.label, link: r.link }));
    } catch {
      /* ignore */
    }
  }

  // what the page shows (every page)
  ctx.screen = readScreen();

  if (!ctx.appTitle && objects.length) ctx.appTitle = APP_TITLES[objects[0].kind];
  return ctx;
}

/** apps that use the shared search bar / time filter */
const SEARCH_BAR_APPS = new Set(['discover', 'dashboards', 'lens', 'visualize', 'maps', 'graph', 'canvas']);

const APP_TITLES: Record<PageObject['kind'], string> = {
  ml_job: 'Machine Learning',
  apm_service: 'APM',
  alert: 'Alert',
  rule: 'Rule',
  case: 'Case',
  host: 'Infrastructure',
};

function stripBase(core: CoreStart, pathname: string): string {
  let p = pathname;
  try {
    p = core.http.basePath.remove(p);
  } catch {
    /* ignore */
  }
  return p.replace(/^\/s\/[^/]+/, '');
}

const seg = (v: string) => decodeURIComponent(v);

/**
 * Objects the user is looking at, identified from the URL (Kibana 8.17 routes).
 * Only ids go to the server; it loads the details with the user's privileges.
 */
export function pageObjects(path: string, params: URLSearchParams, g: any, a: any): PageObject[] {
  const out: PageObject[] = [];
  let m: RegExpMatchArray | null;

  // Machine Learning: anomaly explorer and single metric viewer
  if ((m = path.match(/^\/app\/ml\/(explorer|timeseriesexplorer)/))) {
    const jobIds: string[] = g?.ml?.jobIds ?? [];
    const ts = a?.timeseriesexplorer?.mlTimeSeriesExplorer ?? {};
    const sw = a?.explorer?.mlExplorerSwimlane ?? {};
    const sel: number[] | undefined = Array.isArray(sw.selectedTimes) ? sw.selectedTimes : undefined;
    for (const id of jobIds.slice(0, 3)) {
      out.push({
        kind: 'ml_job',
        id: String(id),
        params: {
          view: m[1],
          detectorIndex: ts.detectorIndex,
          entities: ts.entities ? JSON.stringify(ts.entities).slice(0, 300) : undefined,
          // a selected swim lane cell: [start, end] in seconds
          selectedFrom: sel ? new Date(sel[0] * 1000).toISOString() : undefined,
          selectedTo: sel ? new Date((sel[1] ?? sel[0]) * 1000).toISOString() : undefined,
          selectedLanes: Array.isArray(sw.selectedLanes) ? sw.selectedLanes.slice(0, 5).join(', ') : undefined,
          viewBy: sw.viewByFieldName,
        },
      });
    }
  }

  // APM service pages
  if ((m = path.match(/^\/app\/apm\/services\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?/))) {
    out.push({
      kind: 'apm_service',
      id: seg(m[1]),
      params: {
        tab: m[2],
        environment: params.get('environment') ?? undefined,
        kuery: params.get('kuery') || undefined,
        transactionName: params.get('transactionName') ?? undefined,
        transactionType: params.get('transactionType') ?? undefined,
        errorGroupId: m[2] === 'errors' && m[3] ? seg(m[3]) : undefined,
      },
    });
  }

  // alert details (observability) and the alert flyout (security; the expandable flyout keeps its state in the URL)
  if ((m = path.match(/^\/app\/observability\/alerts\/(?!rules(?:\/|$))([^/]+)$/))) out.push({ kind: 'alert', id: seg(m[1]) });
  for (const [, v] of params) {
    if (!v.startsWith('(')) continue;
    const f = decode(v);
    const p = f?.right?.params ?? f?.right?.[0]?.params;
    if (f?.right && p?.id && (p.indexName || p.index)) out.push({ kind: 'alert', id: String(p.id), params: { index: String(p.indexName ?? p.index) } });
  }

  // rules: security detection rules, observability rules, stack management rules
  if ((m = path.match(/^\/app\/security\/rules\/id\/([^/]+)/))) out.push({ kind: 'rule', id: seg(m[1]) });
  if ((m = path.match(/^\/app\/observability\/alerts\/rules\/(?!logs(?:\/|$))([^/]+)/))) out.push({ kind: 'rule', id: seg(m[1]) });
  // Kibana 9 rules app
  if ((m = path.match(/^\/app\/rules\/rule\/([^/]+)/))) out.push({ kind: 'rule', id: seg(m[1]) });
  if ((m = path.match(/^\/app\/management\/insightsAndAlerting\/triggersActions\/rule\/([^/]+)/))) out.push({ kind: 'rule', id: seg(m[1]) });

  // cases (security, observability, stack management)
  if ((m = path.match(/^\/app\/(?:security|observability|management\/insightsAndAlerting)\/cases\/(?!create(?:\/|$)|configure(?:\/|$))([^/]+)/))) out.push({ kind: 'case', id: seg(m[1]) });

  // infrastructure: host details
  if ((m = path.match(/^\/app\/metrics\/detail\/host\/([^/]+)/))) out.push({ kind: 'host', id: seg(m[1]) });
  // hosts view with a host opened in the flyout
  if (path.startsWith('/app/metrics/hosts')) {
    const ad = decode(params.get('assetDetails'));
    const name = ad?.name ?? ad?.assetName ?? ad?.entityId;
    if (name) out.push({ kind: 'host', id: String(name) });
  }

  const seen = new Set<string>();
  return out.filter((o) => {
    const k = `${o.kind}:${o.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const APP_NAMES: Record<string, string> = {
  // Kibana 9
  streams: 'Streams',
  workflows: 'Workflows',
  agent_builder: 'Agent Builder',
  rules: 'Rules',
  inbox: 'Inbox',
  'ingest-hub': 'Ingest hub',
  elasticsearch: 'Elasticsearch',
  ml: 'Machine Learning',
  securitySolutionUI: 'Security',
  'observability-overview': 'Observability',
  'observability-logs-explorer': 'Logs Explorer',
  logs: 'Logs',
  metrics: 'Infrastructure',
  apm: 'APM',
  ux: 'User Experience',
  slo: 'SLOs',
  synthetics: 'Synthetics',
  uptime: 'Uptime',
  inventory: 'Inventory',
  management: 'Stack Management',
  fleet: 'Fleet',
  integrations: 'Integrations',
  osquery: 'Osquery',
  monitoring: 'Stack Monitoring',
  dev_tools: 'Dev Tools',
  home: 'Home',
  kibanaOverview: 'Kibana',
  visualize: 'Visualize Library',
  lens: 'Lens',
  maps: 'Maps',
  canvas: 'Canvas',
  graph: 'Graph',
  enterpriseSearch: 'Search',
  enterpriseSearchContent: 'Search content',
  enterpriseSearchApplications: 'Search applications',
  searchInferenceEndpoints: 'Inference endpoints',
};

const OBJECT_LABEL: Record<PageObject['kind'], string> = { ml_job: 'ML job', apm_service: 'service', alert: 'alert', rule: 'rule', case: 'case', host: 'host' };

export function contextLabel(c?: PageContext): string[] {
  if (!c) return [];
  const out: string[] = [];
  // always at least the app, so the context row (and "What Tocharian AI sees") is there on every page
  if (c.appTitle) out.push(c.appTitle);
  else if (c.app) out.push(APP_NAMES[c.app] ?? c.app.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]/g, ' ').replace(/^./, (x) => x.toUpperCase()));
  if (c.dataView?.title) out.push(c.dataView.title);
  if (c.esql) out.push(c.esql.length > 60 ? `${c.esql.slice(0, 60)}…` : c.esql);
  if (c.query) out.push(c.query.length > 40 ? `${c.query.slice(0, 40)}…` : c.query);
  if (c.timeRange) out.push(`${c.timeRange.from} → ${c.timeRange.to}`);
  if (c.dashboard?.title) out.push(c.dashboard.title);
  if (c.panel?.title) out.push(c.panel.title);
  if (c.selection?.field) out.push(`${c.selection.field}: ${c.selection.value}`);
  else if (c.selection?.docId) out.push(`doc ${c.selection.docId}`);
  else if (c.selection?.source === 'discover_flyout' && c.selection.doc) out.push('doc');
  else if (c.selection?.index) out.push(c.selection.index);
  for (const o of c.objects ?? []) out.push(`${OBJECT_LABEL[o.kind]}: ${o.id.length > 40 ? `${o.id.slice(0, 40)}…` : o.id}`);
  return out;
}

/**
 * The document the user has open in Discover's document flyout, if any.
 * The flyout's "View single document" link carries the index and _id (share
 * locator redirect URL, lz-compressed params); the server fetches the full
 * document with the user's privileges. Without the link (ES|QL mode), the
 * visible field rows of the flyout's table are used.
 */
function openDiscoverDocument(): PageContext['selection'] | undefined {
  const flyout = document.querySelector('[data-test-subj="docViewerFlyout"]');
  if (!flyout) return undefined;
  const link = flyout.querySelector<HTMLAnchorElement>('a[data-test-subj="docTableRowAction"][href]');
  if (link) {
    try {
      const u = new URL(link.href, window.location.origin);
      const lz = u.searchParams.get('lz');
      const params = lz ? JSON.parse(decompressFromBase64(lz) ?? '{}') : undefined;
      if (params?.rowId && params?.rowIndex) {
        return { index: String(params.rowIndex), docId: String(params.rowId), source: 'discover_flyout' };
      }
    } catch {
      /* fall through */
    }
  }
  const rows = flyout.querySelectorAll<HTMLElement>('[data-test-subj^="tableDocViewRow-"][data-test-subj$="-value"]');
  if (!rows.length) return { source: 'discover_flyout' };
  const doc: Record<string, string> = {};
  rows.forEach((el) => {
    const field = (el.getAttribute('data-test-subj') ?? '').replace(/^tableDocViewRow-/, '').replace(/-value$/, '');
    if (field && Object.keys(doc).length < 120) doc[field] = (el.innerText ?? '').trim().slice(0, 300);
  });
  const index = doc._index;
  const docId = doc._id;
  return { index, docId, doc: JSON.stringify(doc).slice(0, 6000), source: 'discover_flyout' };
}

/**
 * What each dashboard panel shows: data view, metrics, breakdowns, filters,
 * ES|QL query. Read from the dashboard saved object (by-value panels) and the
 * referenced Lens / visualization / search saved objects (by-reference panels).
 */
async function describeDashboard(core: CoreStart, dataViews: any, id: string): Promise<NonNullable<PageContext['dashboard']>> {
  const so: any = await core.http.get(`/api/saved_objects/dashboard/${encodeURIComponent(id)}`);
  const panels: any[] = JSON.parse(so.attributes?.panelsJSON ?? '[]').slice(0, 40);
  const refs: any[] = so.references ?? [];

  // by-reference panels → load the saved objects
  const byRef = panels
    .map((p) => {
      const r = p.panelRefName ? refs.find((x) => x.name === p.panelRefName || x.name === `${p.panelIndex}:${p.panelRefName}`) : undefined;
      return r ? { type: r.type, id: r.id } : undefined;
    })
    .filter(Boolean) as Array<{ type: string; id: string }>;
  const loaded = new Map<string, any>();
  if (byRef.length) {
    try {
      const res: any = await core.http.post('/api/saved_objects/_bulk_get', { body: JSON.stringify(byRef.map((r) => ({ type: r.type, id: r.id }))) });
      for (const o of res.saved_objects ?? []) if (!o.error) loaded.set(`${o.type}:${o.id}`, o);
    } catch {
      /* ignore */
    }
  }

  const dvTitles = new Map<string, string>();
  const dvTitle = async (dvId?: string): Promise<string | undefined> => {
    if (!dvId) return undefined;
    if (dvTitles.has(dvId)) return dvTitles.get(dvId);
    let title: string | undefined;
    try {
      const dv = await dataViews?.get(dvId);
      title = dv?.getIndexPattern?.() ?? dv?.title;
    } catch {
      try {
        const o: any = await core.http.get(`/api/saved_objects/index-pattern/${encodeURIComponent(dvId)}`);
        title = o.attributes?.title;
      } catch {
        title = undefined;
      }
    }
    if (title) dvTitles.set(dvId, title);
    return title;
  };

  const out: NonNullable<PageContext['dashboard']>['panels'] = [];
  for (const p of panels) {
    const cfg = p.embeddableConfig ?? {};
    const ref = p.panelRefName ? refs.find((x) => x.name === p.panelRefName || x.name === `${p.panelIndex}:${p.panelRefName}`) : undefined;
    const savedObj = ref ? loaded.get(`${ref.type}:${ref.id}`) : undefined;
    let attrs: any = cfg.attributes ?? savedObj?.attributes;
    let attrRefs: any[] = cfg.attributes?.references ?? savedObj?.references ?? [];
    const prefix = `${p.panelIndex}:`;
    if (!attrRefs.length) attrRefs = refs.filter((r) => String(r.name).startsWith(prefix)).map((r) => ({ ...r, name: String(r.name).slice(prefix.length) }));
    let detail: string | undefined;
    let index: string | undefined;
    const type = p.type;
    if (type === 'lens' && attrs) {
      const d = describeLens(attrs, attrRefs);
      detail = d.detail;
      index = [...d.adHocTitles, ...(await Promise.all(d.dataViewIds.map(dvTitle)))].filter(Boolean).join(', ') || d.esqlSource;
    } else if (type === 'visualization') {
      const vis = cfg.savedVis ?? (attrs?.visState ? safeJson(attrs.visState) : undefined);
      if (vis?.type === 'markdown') detail = `markdown: ${String(vis.params?.markdown ?? '').slice(0, 300)}`;
      else if (vis) {
        detail = `${vis.type}${vis.aggs ? ` aggs: ${(vis.aggs ?? vis.data?.aggs ?? []).map((a: any) => `${a.type}(${a.params?.field ?? ''})`).join(', ')}` : ''}`;
        const dvRef = attrRefs.find((r) => r.type === 'index-pattern');
        index = await dvTitle(dvRef?.id);
      }
    } else if (type === 'search') {
      const dvRef = attrRefs.find((r) => r.type === 'index-pattern');
      index = await dvTitle(dvRef?.id);
      const ss = safeJson(attrs?.kibanaSavedObjectMeta?.searchSourceJSON);
      if (ss?.query?.esql) detail = `ES|QL: ${ss.query.esql}`;
      else if (ss?.query?.query) detail = `query: ${ss.query.query}`;
    }
    out.push({ id: p.panelIndex, title: p.title || cfg.title || attrs?.title || savedObj?.attributes?.title || undefined, type, index, detail });
  }
  const sources = [...new Set(out.map((x) => x.index).filter(Boolean) as string[])];
  return { id, title: so.attributes?.title, dataSources: sources, panels: out };
}

function safeJson(s: any): any {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function filterText(f: any): string | undefined {
  const m = f?.meta ?? {};
  if (m.disabled) return undefined;
  if (m.type === 'combined' && Array.isArray(m.params)) {
    const parts = m.params.map(filterText).filter(Boolean);
    return parts.length ? `(${parts.join(m.relation === 'OR' ? ' OR ' : ' AND ')})` : undefined;
  }
  const neg = m.negate ? 'NOT ' : '';
  if (m.type === 'phrase') return `${neg}${m.key}: "${m.params?.query ?? m.value ?? ''}"`;
  if (m.type === 'phrases') return `${neg}${m.key}: (${(m.params ?? []).join(' OR ')})`;
  if (m.type === 'exists') return `${neg}${m.key}: *`;
  if (m.type === 'range') return `${neg}${m.key}: ${JSON.stringify(m.params)}`;
  if (f?.query) return `${neg}${JSON.stringify(f.query).slice(0, 200)}`;
  return m.key ? `${neg}${m.key}` : undefined;
}

function describeLens(attrs: any, refs: any[]): { detail: string; dataViewIds: string[]; adHocTitles: string[]; esqlSource?: string } {
  const st = attrs.state ?? {};
  const parts: string[] = [attrs.visualizationType ? String(attrs.visualizationType).replace(/^lns/, '') : 'lens'];
  const dataViewIds = new Set<string>();
  const adHocTitles = new Set<string>();
  let esqlSource: string | undefined;
  const layers = st.datasourceStates?.formBased?.layers ?? st.datasourceStates?.indexpattern?.layers ?? {};
  for (const [layerId, layer] of Object.entries<any>(layers)) {
    const all = [...refs, ...(st.internalReferences ?? [])];
    const r = all.find((x) => x.name === `indexpattern-datasource-layer-${layerId}`) ?? all.find((x) => x.type === 'index-pattern');
    const adHoc = r?.id ? st.adHocDataViews?.[r.id]?.title : undefined;
    if (adHoc) adHocTitles.add(adHoc);
    else if (r?.id) dataViewIds.add(r.id);
    const cols = Object.values<any>(layer.columns ?? {}).filter((c) => !c.isBucketed || c.operationType);
    const metrics = cols.filter((c) => !c.isBucketed && c.operationType !== 'formula' && !String(c.label ?? '').startsWith('Part of')).map((c) => colText(c));
    const formulas = cols.filter((c) => c.operationType === 'formula').map((c) => `${c.label ?? ''}=${c.params?.formula ?? ''}`);
    const buckets = cols.filter((c) => c.isBucketed).map((c) => colText(c));
    if (metrics.length || formulas.length) parts.push(`metrics: ${[...formulas, ...metrics.filter((m) => !formulas.length || !m.startsWith('Part of'))].slice(0, 6).join('; ')}`);
    if (buckets.length) parts.push(`by: ${buckets.slice(0, 4).join('; ')}`);
  }
  const text = st.datasourceStates?.textBased?.layers ?? {};
  for (const layer of Object.values<any>(text)) {
    if (layer.query?.esql) {
      parts.push(`ES|QL: ${layer.query.esql}`);
      esqlSource = String(layer.query.esql).match(/from\s+([^\s|]+)/i)?.[1];
    }
  }
  if (st.query?.query) parts.push(`query: ${st.query.query}`);
  const filters = (st.filters ?? []).map(filterText).filter(Boolean);
  if (filters.length) parts.push(`filters: ${filters.join(' AND ')}`);
  for (const r of refs) if (r.type === 'index-pattern' && !dataViewIds.size && !adHocTitles.size) dataViewIds.add(r.id);
  return { detail: parts.join(' | ').slice(0, 700), dataViewIds: [...dataViewIds], adHocTitles: [...adHocTitles], esqlSource };
}

function colText(c: any): string {
  const f = c.sourceField && c.sourceField !== '___records___' ? c.sourceField : '';
  const filter = c.filter?.query ? ` where ${c.filter.query}` : '';
  if (c.operationType === 'terms') return `top ${c.params?.size ?? ''} ${f}`;
  if (c.operationType === 'date_histogram') return `${f} per ${c.params?.interval ?? 'auto'}`;
  return `${c.operationType}(${f})${filter}${c.label && !c.customLabel ? '' : c.label ? ` "${c.label}"` : ''}`;
}

/** Page context + what an entry point passed explicitly (a panel, a cell, a document). */
export function mergeContext(page: PageContext | undefined, explicit: (PageContext & { dashboardLive?: string }) | undefined): PageContext | undefined {
  if (!explicit) return page;
  const { dashboardLive, ...rest } = explicit;
  const out: PageContext = { ...(page ?? {}), ...rest };
  if (dashboardLive) out.dashboard = { ...(page?.dashboard ?? {}), liveData: dashboardLive };
  return out;
}
