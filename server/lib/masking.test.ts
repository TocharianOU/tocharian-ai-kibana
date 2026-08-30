/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { esqlColumnSources, Masker, redactKnown } from './masking';
import { mlRecordForModel } from './page_objects';

const masker = (enabled = true) =>
  new Masker({ enabled, fieldRules: new Map([['user.email', { action: 'pseudonymize' }], ['card', { action: 'drop' }]]), contentScan: true, salt: 's', map: {} });

describe('Masker', () => {
  it('replaces sensitive values with stable code names and restores them', () => {
    const m = masker();
    const t = m.maskText('mail alice@example.com and alice@example.com again');
    expect(t).not.toContain('alice@example.com');
    const tokens = t.match(/EMAIL_[0-9a-f]{8}/g)!;
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toBe(tokens[1]);
    expect(m.restore(t)).toBe('mail alice@example.com and alice@example.com again');
  });
  it('masks a field by rule and drops "drop" columns', () => {
    const m = masker();
    const r = m.maskTable(['user.email', 'card', 'n'], [['bob@example.org', '4111111111111111', 5]]);
    expect(r.columns).toEqual(['user.email', 'n']);
    expect(String(r.rows[0][0])).toMatch(/^EMAIL_/);
    expect(r.rows[0][1]).toBe(5);
  });
  it('finds API keys in free text', () => {
    expect(masker().maskText('key sk-proj-' + 'abcdefghijklmnopqrstuvwx1234')).toMatch(/SECRET_[0-9a-f]{8}/);
  });
  it('unmasks code names in tool arguments', () => {
    const m = masker();
    const t = m.maskText('alice@example.com');
    expect(m.unmask({ query: `FROM x | WHERE user.email == "${t}"` })).toEqual({ query: 'FROM x | WHERE user.email == "alice@example.com"' });
  });
  it('changes nothing when off', () => {
    expect(masker(false).maskText('alice@example.com')).toBe('alice@example.com');
  });
});

describe('Masker: values that change their column or shape', () => {
  const rules = new Map<string, any>([
    ['user.name', { action: 'pseudonymize' }],
    ['user.email', { action: 'pseudonymize' }],
    ['user.password', { action: 'drop' }],
  ]);
  const m = () => new Masker({ enabled: true, fieldRules: rules, contentScan: true, salt: 's', map: {} });

  it('follows ES|QL aliases (RENAME, EVAL, STATS, unnamed STATS) and keeps counts', () => {
    const q = 'FROM logs | RENAME user.name AS u | EVAL x = CONCAT(u, "-") | STATS users = VALUES(x), c = COUNT(*), VALUES(user.email) BY host.name';
    expect(esqlColumnSources(q).get('users')).toEqual(['user.name']);
    const r = m().maskTable(['users', 'c', 'VALUES(user.email)', 'host.name'], [[['alice-', 'bob-'], 3, ['a@x.io'], 'web-1']], q);
    expect(JSON.stringify(r.rows)).not.toMatch(/alice|bob|a@x\.io/);
    expect(r.rows[0][1]).toBe(3);
    expect(r.rows[0][3]).toBe('web-1');
  });
  it('drops a column computed from a dropped field', () => {
    const r = m().maskTable(['p', 'k'], [['secret', 'x']], 'FROM a | EVAL p = user.password | KEEP p, k');
    expect(r.columns).toEqual(['k']);
  });
  it('DISSECT keys of a sensitive field are masked', () => {
    const r = m().maskTable(['first', 'n'], [['alice', 1]], 'FROM a | DISSECT user.name "%{first} %{last}"');
    expect(r.rows[0][0]).toMatch(/^VALUE_/);
  });
  it('replaces known values only as whole tokens', () => {
    const x = m();
    x.maskFieldValue('user.name', '1001');
    const t = x.maskText('10010 events, user 1001 failed');
    expect(t).toContain('10010 events');
    expect(t).not.toMatch(/\b1001\b/);
  });
  it('masks top_hits fields, highlight and sort, composite, multi_terms and top_metrics', () => {
    const out = m().maskAggs(
      {
        t: { hits: { hits: [{ _source: { user: { name: 'alice' } }, fields: { 'user.email': ['a@b.cd'] }, highlight: { 'user.name': ['<em>alice</em>'] }, sort: ['alice'] }] } },
        c: { after_key: { u: 'bob' }, buckets: [{ key: { u: 'bob', h: 'web' }, doc_count: 1 }] },
        mt: { buckets: [{ key: ['carol', 'web'], key_as_string: 'carol|web', doc_count: 2 }] },
        tm: { top: [{ sort: [1], metrics: { 'user.name': 'dave' } }] },
      },
      {
        t: { top_hits: { sort: [{ 'user.name': 'asc' }] } },
        c: { composite: { sources: [{ u: { terms: { field: 'user.name' } } }, { h: { terms: { field: 'host.name' } } }] } },
        mt: { multi_terms: { terms: [{ field: 'user.name' }, { field: 'host.name' }] } },
        tm: { top_metrics: { metrics: { field: 'user.name' }, sort: { ts: 'desc' } } },
      }
    );
    const s = JSON.stringify(out);
    for (const v of ['alice', 'bob', 'carol', 'dave', 'a@b.cd']) expect(s).not.toContain(v);
    expect(s).toContain('"web"');
  });
});

describe('machine learning results', () => {
  const m = () =>
    new Masker({ enabled: true, fieldRules: new Map([['user.name', { action: 'pseudonymize' }], ['host.name', { action: 'drop' }]]), contentScan: true, salt: 's', map: {} });
  const record = {
    timestamp: 1700000000000,
    record_score: 91.2,
    function: 'high_count',
    by_field_name: 'user.name',
    by_field_value: 'jsmith',
    partition_field_name: 'host.name',
    partition_field_value: 'srv-01',
    over_field_name: 'event.action',
    over_field_value: 'logon',
    influencers: [
      { influencer_field_name: 'user.name', influencer_field_values: ['jsmith', 'adoe'] },
      { influencer_field_name: 'host.name', influencer_field_values: ['srv-01'] },
    ],
  };
  it('masks values by the field they name', () => {
    const k = m();
    const out = k.maskDoc(mlRecordForModel(record));
    const s = JSON.stringify(out);
    for (const v of ['jsmith', 'adoe', 'srv-01']) expect(s).not.toContain(v);
    expect(out.by_field_value).toMatch(/^VALUE_[0-9a-f]{8}$/);
    expect(out.partition_field_value).toBeUndefined();
    expect(out.over_field_value).toBe('logon');
    expect(out.influencers[0].influencer_field_values).toHaveLength(2);
    expect(out.influencers[1].influencer_field_values).toBeUndefined();
    expect(k.restore(out.by_field_value)).toBe('jsmith');
  });
  it('masks influencer results as stored in the results index', () => {
    const out = m().maskDoc({ result_type: 'influencer', influencer_field_name: 'user.name', influencer_field_value: 'jsmith', influencer_score: 80 });
    expect(out.influencer_field_value).not.toBe('jsmith');
    expect(out.influencer_score).toBe(80);
  });
});

describe('redactKnown', () => {
  it('removes values the conversation masked, and code names', () => {
    const map = { VALUE_0123abcd: 'jsmith', EMAIL_89abcdef: 'a@b.example' };
    expect(redactKnown('jsmith logs in from a@b.example; jsmithx is another user; see VALUE_0123abcd', map)).toBe(
      '[masked] logs in from [masked]; jsmithx is another user; see [masked]'
    );
  });
  it('leaves text without masked values alone', () => {
    expect(redactKnown('event.action logon means a sign-in', {})).toBe('event.action logon means a sign-in');
  });
});
