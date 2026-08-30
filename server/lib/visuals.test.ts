/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { chartVisual, dashboardPanelVisual, dataExtent, findPanelIndex, fitWindow } from './visuals';

const lensAttrs = { title: 'Requests', visualizationType: 'lnsXY', type: 'lens', references: [{ type: 'index-pattern', id: 'old', name: 'indexpattern-datasource-layer-l1' }], state: { query: { query: '', language: 'kuery' } } };
const dashboard = {
  id: 'd1',
  attributes: {
    title: 'Web traffic',
    timeRestore: true,
    timeFrom: 'now-7d',
    timeTo: 'now',
    kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ query: { query: 'response:503', language: 'kuery' }, filter: [{ meta: { indexRefName: 'kibanaSavedObjectMeta.searchSourceJSON.filter[0].meta.index', key: 'host' }, query: { match_phrase: { host: 'a' } } }] }) },
    panelsJSON: JSON.stringify([
      { type: 'lens', panelIndex: 'p1', embeddableConfig: { attributes: lensAttrs } },
      { type: 'lens', panelIndex: 'p2', title: 'Saved bytes', panelRefName: 'panel_p2', embeddableConfig: {} },
      { type: 'visualization', panelIndex: 'p3', title: 'Notes', embeddableConfig: { savedVis: { type: 'markdown' } } },
      { type: 'lens', panelIndex: 'p4', embeddableConfig: { attributes: { ...lensAttrs, title: 'Errors' }, timeRange: { from: 'now-1h', to: 'now' } } },
    ]),
  },
  references: [
    { type: 'index-pattern', id: 'dv-logs', name: 'p1:indexpattern-datasource-layer-l1' },
    { type: 'lens', id: 'lens-9', name: 'p2:panel_p2' },
    { type: 'index-pattern', id: 'dv-logs', name: 'kibanaSavedObjectMeta.searchSourceJSON.filter[0].meta.index' },
  ],
};
const kctx = (d: any = dashboard): any => ({ so: { get: jest.fn(async () => d) }, spacePrefix: '/s/ops' });

describe('findPanelIndex', () => {
  const panels = [{ id: 'a', title: 'Requests over time' }, { id: 'b', title: 'Errors' }];
  it('finds by position, id, exact and partial title', () => {
    expect(findPanelIndex(panels, '2')).toBe(1);
    expect(findPanelIndex(panels, 'a')).toBe(0);
    expect(findPanelIndex(panels, 'errors')).toBe(1);
    expect(findPanelIndex(panels, 'requests')).toBe(0);
    expect(findPanelIndex(panels, 'latency')).toBe(-1);
    expect(findPanelIndex(panels, '')).toBe(-1);
  });
});

describe('dashboardPanelVisual', () => {
  it('points at the panel inside the real dashboard, with the saved time made absolute', async () => {
    const r = await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: '1' });
    const v = r.visual!;
    expect(v.source).toBe('dashboard');
    expect(v.title).toBe('Requests');
    expect(v.panelId).toBe('p1');
    expect(v.panelType).toBe('lens');
    expect(v.attributes).toBeUndefined();
    expect(v.query).toBeUndefined(); // the dashboard applies its own saved query and filters
    expect(v.filters).toBeUndefined();
    expect(v.dashboard).toEqual({ id: 'd1', title: 'Web traffic', link: '/s/ops/app/dashboards#/view/d1' });
    expect(v.timeRange.from).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Math.round((Date.parse(v.timeRange.to) - Date.parse(v.timeRange.from)) / 864e5)).toBe(7);
  });
  it('shows any panel type, by-reference ones too', async () => {
    expect((await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: 'Saved bytes' })).visual!.panelId).toBe('p2');
    const md = (await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: 'Notes' })).visual!;
    expect(md.panelId).toBe('p3');
    expect(md.panelType).toBe('visualization');
  });
  it('an explicit window wins (questions about a past period)', async () => {
    const v = (await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: '1', timeFrom: '2025-03-01T00:00:00Z', timeTo: '2025-03-02T00:00:00Z' })).visual!;
    expect(v.timeRange).toEqual({ from: '2025-03-01T00:00:00.000Z', to: '2025-03-02T00:00:00.000Z' });
  });
  it('on that dashboard, uses what the user sees (time, query, filters)', async () => {
    const page: any = { dashboard: { id: 'd1' }, timeBounds: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-02T00:00:00.000Z' }, query: 'host:b', filters: [{ meta: {} }] };
    const v = (await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: '1' }, page)).visual!;
    expect(v.timeRange).toEqual(page.timeBounds);
    expect(v.query).toEqual({ query: 'host:b', language: 'kuery' });
    expect(v.filters).toBe(page.filters);
  });
  it('elsewhere: saved time if the dashboard restores time, else the current time range', async () => {
    const page: any = { timeBounds: { from: '2026-07-01T00:00:00.000Z', to: '2026-07-02T00:00:00.000Z' } };
    const saved = (await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: '1' }, page)).visual!;
    expect(Math.round((Date.parse(saved.timeRange.to) - Date.parse(saved.timeRange.from)) / 864e5)).toBe(7);
    const noRestore = { ...dashboard, attributes: { ...dashboard.attributes, timeRestore: false } };
    expect((await dashboardPanelVisual(kctx(noRestore), { dashboard: 'd1', panel: '1' }, page)).visual!.timeRange).toEqual(page.timeBounds);
  });
  it('unknown panels get the panel list', async () => {
    const none = await dashboardPanelVisual(kctx(), { dashboard: 'd1', panel: 'Latency' });
    expect(none.visual).toBeUndefined();
    expect(none.content).toMatch(/Panels: 1\. Requests \[lens\]; 2\. Saved bytes/);
  });
});

describe('chartVisual', () => {
  const es: any = {
    fieldCaps: jest.fn(async () => ({ fields: {} })),
    esql: { query: jest.fn(async () => ({ columns: [{ name: 'requests', type: 'long' }, { name: 'time', type: 'date' }], values: [[5, '2026-08-26T10:00:00Z']] })) },
  };
  it('validates the query, builds Lens attributes and fixes the time range', async () => {
    const r = await chartVisual(es, kctx(), { title: 'Requests', chart: 'line', esql: 'FROM logs | STATS requests = COUNT(*) BY time = BUCKET(@timestamp, 50, ?_tstart, ?_tend)', x: 'time', y: ['requests'], timeFrom: 'now-6h' });
    const v = r.visual!;
    expect(v.source).toBe('chart');
    expect((v.attributes as any).visualizationType).toBe('lnsXY');
    expect((v.attributes as any).state.query.esql).toContain('FROM logs');
    expect(Math.round((Date.parse(v.timeRange.to) - Date.parse(v.timeRange.from)) / 36e5)).toBe(6);
    expect(r.content).toMatch(/1 row\(s\), first: requests = 5/);
    const call = es.esql.query.mock.calls[0][0];
    expect(call.params).toEqual([{ _tstart: v.timeRange.from }, { _tend: v.timeRange.to }]);
  });
  it('rejects markdown and missing columns', async () => {
    expect((await chartVisual(es, kctx(), { title: 'x', chart: 'markdown', markdown: 'hi' })).visual).toBeUndefined();
    const bad = await chartVisual(es, kctx(), { title: 'x', chart: 'bar', esql: 'FROM logs | STATS requests = COUNT(*)', y: ['nope'] });
    expect(bad.visual).toBeUndefined();
    expect(bad.content).toMatch(/no column "nope"/);
  });
  it('uses the data view time field, then the profile one, not a hard-wired @timestamp', async () => {
    const es2: any = {
      fieldCaps: jest.fn(async () => ({ fields: { 'event.created': { date: { type: 'date', aggregatable: true } }, 'order_date': { date: { type: 'date', aggregatable: true } } } })),
      esql: { query: jest.fn(async () => ({ columns: [{ name: 'orders', type: 'long' }, { name: 't', type: 'date' }], values: [[3, '2026-08-26T10:00:00Z']] })) },
    };
    const spec = { title: 'Orders', chart: 'line', esql: 'FROM shop | STATS orders = COUNT(*) BY t = BUCKET(order_date, 50, ?_tstart, ?_tend)', x: 't', y: ['orders'] };
    // Kibana data view says order_date
    const withDv: any = { ...kctx(), so: { get: jest.fn(), find: jest.fn(async () => ({ saved_objects: [{ id: 'dv', attributes: { title: 'shop', timeFieldName: 'order_date' } }] })) } };
    const a = (await chartVisual(es2, withDv, spec, undefined, async () => 'event.created')).visual!;
    expect(es2.esql.query.mock.calls[0][0].filter.range).toHaveProperty('order_date');
    const layer: any = Object.values((a.attributes as any).state.datasourceStates.textBased.layers)[0];
    expect(layer.timeField).toBe('order_date');
    expect(Object.values((a.attributes as any).state.adHocDataViews as any)[0]).toMatchObject({ timeFieldName: 'order_date' });
    // no data view: the profile's
    const noDv: any = { ...kctx(), so: { get: jest.fn(), find: jest.fn(async () => ({ saved_objects: [] })) } };
    const b = await chartVisual(es2, noDv, spec, undefined, async () => 'event.created');
    expect(es2.esql.query.mock.calls[1][0].filter.range).toHaveProperty(['event.created']);
    expect(b.content).toMatch(/on event\.created;/);
    // the model may pick another date field; a non-date one is rejected
    await chartVisual(es2, noDv, { ...spec, timeField: 'order_date' }, undefined, async () => 'event.created');
    expect(es2.esql.query.mock.calls[2][0].filter.range).toHaveProperty('order_date');
    const bad = await chartVisual(es2, noDv, { ...spec, timeField: 'customer' });
    expect(bad.visual).toBeUndefined();
    expect(bad.content).toMatch(/"customer" is not a date field of shop/);
  });
  it('charts an evidence: its exact query and time window, the evidence time field fixed', async () => {
    const es3: any = {
      fieldCaps: jest.fn(async () => ({ fields: {} })),
      esql: { query: jest.fn(async () => ({ columns: [{ name: 'orders', type: 'long' }, { name: 'day', type: 'date' }], values: [[7, '2025-03-01T00:00:00Z']] })) },
    };
    const ev: any = { id: 'E2', kind: 'esql', language: 'ES|QL', purpose: 'Orders per day', query: 'FROM shop | STATS orders = COUNT(*) BY day = DATE_TRUNC(1 day, order_date)', timeRange: { field: 'order_date', from: '2025-03-01T00:00:00.000Z', to: '2025-03-08T00:00:00.000Z' } };
    const find = (id: string) => (id === 'E2' ? ev : undefined);
    const r = await chartVisual(es3, kctx(), { evidence: 'E2', title: 'Orders', chart: 'bar', x: 'day', y: ['orders'], timeFrom: 'now-1h', esql: 'FROM other' }, undefined, async () => 'x', find);
    const v = r.visual!;
    expect(v.evidenceId).toBe('E2');
    expect(v.timeRange).toEqual({ from: ev.timeRange.from, to: ev.timeRange.to });
    expect(v.timeField).toBe('order_date');
    expect((v.attributes as any).state.query.esql).toBe(ev.query);
    expect(es3.esql.query.mock.calls[0][0].filter).toEqual({ range: { order_date: { gte: ev.timeRange.from, lte: ev.timeRange.to } } });
    expect(r.content).toMatch(/of evidence E2/);
  });
  it('an evidence whose query sets its own time gets no extra time filter', async () => {
    const es4: any = { fieldCaps: jest.fn(async () => ({ fields: {} })), esql: { query: jest.fn(async () => ({ columns: [{ name: 'c', type: 'long' }, { name: 'h', type: 'keyword' }], values: [[1, 'a']] })) } };
    const ev: any = { id: 'E1', kind: 'esql', language: 'ES|QL', query: 'FROM logs | WHERE @timestamp >= "2024-01-01" | STATS c = COUNT(*) BY h = host' };
    const v = (await chartVisual(es4, kctx(), { evidence: 'E1', title: 'Hosts', chart: 'bar', x: 'h', y: ['c'] }, undefined, undefined, () => ev)).visual!;
    expect(es4.esql.query.mock.calls[0][0].filter).toBeUndefined();
    expect(v.timeField).toBeUndefined();
    const layer: any = Object.values((v.attributes as any).state.datasourceStates.textBased.layers)[0];
    expect(layer.timeField).toBeUndefined();
  });
  it('rejects unknown and non-ES|QL evidence', async () => {
    expect((await chartVisual(es, kctx(), { evidence: 'E9', title: 'x', chart: 'bar' }, undefined, undefined, () => undefined)).content).toMatch(/No evidence "E9"/);
    const dsl: any = { id: 'E3', kind: 'dsl', language: 'Query DSL', query: '{}' };
    expect((await chartVisual(es, kctx(), { evidence: 'E3', title: 'x', chart: 'bar' }, undefined, undefined, () => dsl)).content).toMatch(/charts need an ES\|QL evidence/);
  });
});

describe('fitWindow (data-aware default window)', () => {
  const D = 864e5;
  const now = Date.parse('2026-08-29T12:00:00Z');
  const win = { fromMs: now - 15 * 6e4, toMs: now };
  it('keeps a window that has data, or when nothing is known', () => {
    expect(fitWindow(win, { minMs: now - 30 * D, maxMs: now - 6e4 })).toBeNull();
    expect(fitWindow(win, undefined)).toBeNull();
  });
  it('a historical dataset: shows where its data is (at most 7 days)', () => {
    const ext = { minMs: Date.parse('2025-11-30T00:00:00Z'), maxMs: Date.parse('2025-12-06T23:00:00Z') };
    const w = fitWindow(win, ext)!;
    expect(w.fromMs).toBeLessThanOrEqual(ext.minMs);
    expect(w.toMs).toBeGreaterThanOrEqual(ext.maxMs);
    expect(w.toMs - w.fromMs).toBeLessThan(8 * D);
  });
  it('data that stopped recently: its last stretch plus the empty part up to now', () => {
    const ext = { minMs: now - 60 * D, maxMs: now - 2 * D };
    const w = fitWindow(win, ext)!;
    expect(w.toMs).toBe(now);
    expect(w.fromMs).toBe(ext.maxMs - 7 * D);
  });
});

describe('dashboardPanelVisual data-aware window', () => {
  const old = { minMs: Date.parse('2025-11-30T00:00:00Z'), maxMs: Date.parse('2025-12-06T23:00:00Z') };
  const so = (d: any) => ({
    get: jest.fn(async (type: string, id: string) => (type === 'dashboard' ? d : type === 'index-pattern' ? { attributes: { title: `idx-${id}`, timeFieldName: 'event.time' } } : { attributes: lensAttrs, references: lensAttrs.references })),
  });
  const es = (ext: any) => ({ search: jest.fn(async () => ({ aggregations: { min: { value: ext.minMs }, max: { value: ext.maxMs } } })) });
  it('moves the window to the data when the default window has none, on the data view time field', async () => {
    const noRestore = { ...dashboard, attributes: { ...dashboard.attributes, timeRestore: false } };
    const e = es(old);
    const r = await dashboardPanelVisual({ so: so(noRestore), es: e, spacePrefix: '' } as any, { dashboard: 'd1', panel: '1' }, { timeBounds: { from: new Date(Date.now() - 9e5).toISOString(), to: new Date().toISOString() } } as any);
    expect((e.search.mock.calls[0] as any)[0]).toMatchObject({ index: 'idx-dv-logs', aggs: { min: { min: { field: 'event.time' } } } });
    expect(r.visual!.fittedToData).toBe(true);
    expect(Date.parse(r.visual!.timeRange.from)).toBeLessThanOrEqual(old.minMs);
    expect(r.content).toMatch(/no data in the default window/);
  });
  it('an explicit window or a panel time range is never moved', async () => {
    const e = es({ minMs: Date.parse('2025-11-30T00:00:00Z'), maxMs: Date.parse('2025-12-06T23:00:00Z') + 1 });
    const k: any = { so: so(dashboard), es: e, spacePrefix: '' };
    const v = (await dashboardPanelVisual(k, { dashboard: 'd1', panel: '1', timeFrom: '2026-01-01T00:00:00Z', timeTo: '2026-01-02T00:00:00Z' })).visual!;
    expect(v.fittedToData).toBeUndefined();
    expect((await dashboardPanelVisual(k, { dashboard: 'd1', panel: 'Errors' })).visual!.fittedToData).toBeUndefined();
    expect(e.search).not.toHaveBeenCalled();
  });
});

describe('dataExtent', () => {
  const client = (max: number | null) => ({ search: jest.fn(async () => ({ aggregations: { min: { value: max === null ? null : 1 }, max: { value: max } } })) } as any);

  it('asks once per user request and never serves one user what another may see', async () => {
    const alice = client(2000);
    const bob = client(null); // may not read the data: sees nothing
    expect(await dataExtent(alice, 'tt-x', '@timestamp')).toEqual({ minMs: 1, maxMs: 2000 });
    expect(await dataExtent(alice, 'tt-x', '@timestamp')).toEqual({ minMs: 1, maxMs: 2000 });
    expect(alice.search).toHaveBeenCalledTimes(1);
    expect(await dataExtent(bob, 'tt-x', '@timestamp')).toBeUndefined();
    expect(bob.search).toHaveBeenCalledTimes(1);
  });
});
