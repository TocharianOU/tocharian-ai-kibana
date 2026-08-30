/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { constrainsTime, runDsl, runEsql, timeFilterFor } from './query';

const settings: any = { maxTimeRangeDays: 7 };
const page: any = { timeRange: { from: '2026-08-25T00:00:00.000Z', to: '2026-08-26T00:00:00.000Z' } };

describe('constrainsTime (ES|QL)', () => {
  it.each([
    ['FROM logs | WHERE @timestamp > NOW() - 1 hour | STATS c = COUNT(*)', true],
    ['FROM logs | where `@timestamp` >= "2026-01-01"', true],
    ['FROM logs | STATS last_seen = MAX(@timestamp) BY host.name', false],
    ['FROM logs | SORT @timestamp DESC | LIMIT 10', false],
    ['FROM logs | STATS c = COUNT(*) BY t = BUCKET(@timestamp, 1 hour)', false],
    ['FROM logs | WHERE host.name == "a" | STATS MAX(@timestamp)', false],
    ['FROM logs | WHERE event.@timestamp_x > 1', false],
  ])('%s → %s', (q, want) => expect(constrainsTime('@timestamp', q)).toBe(want));
});

describe('constrainsTime (Query DSL)', () => {
  it('sees a range on the field, also nested in bool', () => {
    expect(constrainsTime('@timestamp', { query: { bool: { filter: [{ range: { '@timestamp': { gte: 'now-1h' } } }] } } })).toBe(true);
  });
  it('ignores sorting and aggregations on the field', () => {
    expect(
      constrainsTime('@timestamp', {
        query: { match_all: {} },
        sort: [{ '@timestamp': 'desc' }],
        aggs: { t: { date_histogram: { field: '@timestamp', fixed_interval: '1h' } }, last: { max: { field: '@timestamp' } } },
      })
    ).toBe(false);
  });
  it('ignores a range inside aggregations', () => {
    expect(constrainsTime('@timestamp', { aggs: { f: { filter: { range: { '@timestamp': { gte: 'now-1h' } } } } } })).toBe(false);
  });
  it('sees the field in a query_string', () => {
    expect(constrainsTime('@timestamp', { query: { query_string: { query: '@timestamp:[now-1h TO now]' } } })).toBe(true);
  });
});

describe('timeFilterFor', () => {
  it('applies the page / workflow time range to MAX(@timestamp)', () => {
    const tf = timeFilterFor({ field: '@timestamp' }, 'FROM logs | STATS MAX(@timestamp) BY host.name', { page, settings });
    expect(tf).toMatchObject({ field: '@timestamp', from: page.timeRange.from, to: page.timeRange.to, auto: false });
  });
  it('adds nothing when the query has its own time condition', () => {
    expect(timeFilterFor({ field: '@timestamp' }, 'FROM logs | WHERE @timestamp > NOW() - 1 day', { page, settings })).toBeUndefined();
  });
  it('without a page range: default window, marked auto', () => {
    const tf = timeFilterFor({ field: '@timestamp', max: new Date().toISOString() }, 'FROM logs', { settings } as any);
    expect(tf).toMatchObject({ from: 'now-7d', to: 'now', auto: true });
  });
  it('without a page range: no cap for datasets whose data is all older than the window', () => {
    expect(timeFilterFor({ field: '@timestamp', max: '2020-01-01T00:00:00Z' }, 'FROM logs', { settings } as any)).toBeUndefined();
  });
  it('nothing for datasets without a time field', () => {
    expect(timeFilterFor(undefined, 'FROM x', { page, settings })).toBeUndefined();
  });
});

describe('running queries', () => {
  const settings: any = { timeoutSec: 30, maxRows: 100, maxTimeRangeDays: 30 };
  const ctxWith = (es: any, timeFields: Record<string, string | undefined>): any => ({
    es,
    settings,
    page: { timeRange: { from: 'now-1d', to: 'now' } },
    timeFieldFor: async (index: string) => (timeFields[index] ? { field: timeFields[index] } : undefined),
    knownFields: async () => new Map([['user.name', ['keyword']], ['@timestamp', ['date']]]),
    nextEvidenceId: () => 'E1',
  });

  it('no automatic time filter when the sources use different time fields', async () => {
    const bodies: any[] = [];
    const es = { transport: { request: async (r: any) => (bodies.push(r.body), { columns: [{ name: 'n' }], values: [[1]] }) } };
    const out = await runEsql(ctxWith(es, { logs: '@timestamp', orders: 'order_date' }), 'FROM logs, orders | STATS n = COUNT(*)');
    expect(out.ok).toBe(true);
    expect(bodies[0].filter).toBeUndefined();
    expect(out.forModel).toMatch(/different time fields/);
  });
  it('one time filter when the sources share the time field', async () => {
    const bodies: any[] = [];
    const es = { transport: { request: async (r: any) => (bodies.push(r.body), { columns: [{ name: 'n' }], values: [[1]] }) } };
    await runEsql(ctxWith(es, { a: '@timestamp', b: '@timestamp' }), 'FROM a, b | STATS n = COUNT(*)');
    expect(bodies[0].filter.range['@timestamp']).toBeDefined();
  });
  it('a case fix changes only the condition it checked', async () => {
    const queries: string[] = [];
    const es = {
      transport: { request: async (r: any) => (queries.push(r.body.query), queries.length > 1 ? { columns: [{ name: 'x' }], values: [[1]] } : { columns: [{ name: 'x' }], values: [] }) },
      search: async () => ({ aggregations: { v: { buckets: [{ key: 'Alice' }] } } }),
    };
    await runEsql(ctxWith(es, { logs: undefined }), 'FROM logs | WHERE user.name == "alice" | EVAL note = "alice"');
    expect(queries[1]).toContain('user.name == "Alice"');
    expect(queries[1]).toContain('note = "alice"');
  });
  it('the search runs on the validated index, without scroll or point in time', async () => {
    const reqs: any[] = [];
    const es = { indices: { validateQuery: async () => ({ valid: true }) }, search: async (r: any) => (reqs.push(r), { hits: { total: { value: 1 }, hits: [] } }) };
    await runDsl(ctxWith(es, {}), 'logs', { index: 'secret-*', scroll: '10m', pit: { id: 'x' }, query: { match_all: {} } });
    expect(reqs[0].index).toBe('logs');
    expect(reqs[0].scroll).toBeUndefined();
    expect(reqs[0].pit).toBeUndefined();
  });
});
