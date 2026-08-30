/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { ProfileService } from './profiles';

const logger: any = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

// the profile index as the scanning user left it: samples of two fields
const store: any = {
  search: jest.fn(async (req: any) => {
    if (req.query?.term?.kind === 'note' || req.query?.bool) return { hits: { hits: [] } };
    return {
      hits: {
        hits: [
          { _source: { kind: 'dataset', dataset_id: 'logs', pattern: 'logs-*', backing_indices: ['logs-1', 'logs-2'] } },
          { _source: { kind: 'field', field: 'user.name', field_type: 'keyword', confidence: 'auto', top_values: ['alice', 'bob', 'carol'] } },
          { _source: { kind: 'field', field: 'event.outcome', field_type: 'keyword', confidence: 'auto', top_values: ['success', 'failure'] } },
          { _source: { kind: 'field', field: 'flag', field_type: 'boolean', confidence: 'auto', top_values: ['true'] } },
        ],
      },
    };
  }),
};

describe('profile samples per user', () => {
  it('shows only the samples the viewer can find (document level security)', async () => {
    const p = new ProfileService('idx', logger, store);
    const es: any = {
      search: jest.fn(async (req: any) => {
        expect(req.index).toBe('logs-2'); // newest member, like the scan
        expect(req.aggs.v0.terms.include).toEqual(['alice', 'bob', 'carol']);
        return {
          aggregations: {
            v0: { buckets: [{ key: 'alice' }] },
            v1: { buckets: [{ key: 'success' }, { key: 'failure' }] },
            v2: { buckets: [{ key: 1, key_as_string: 'true' }] },
          },
        };
      }),
    };
    const prof = await p.getProfile('logs', undefined, ['global'], { es, owner: 'u1' });
    const f = (n: string) => prof!.fields.find((x) => x.field === n)!;
    expect(f('user.name').topValues).toEqual(['alice']);
    expect(f('event.outcome').topValues).toEqual(['success', 'failure']);
    expect(f('flag').topValues).toEqual(['true']);
  });

  it('shows no samples when the check fails', async () => {
    const p = new ProfileService('idx', logger, store);
    const es: any = { search: jest.fn().mockRejectedValue(new Error('security_exception')) };
    const prof = await p.getProfile('logs', undefined, ['global'], { es, owner: 'u2' });
    expect(prof!.fields.every((x) => !x.topValues)).toBe(true);
  });

  it('keeps the result per viewer for a while', async () => {
    const p = new ProfileService('idx', logger, store);
    const es: any = { search: jest.fn(async () => ({ aggregations: {} })) };
    await p.getProfile('logs', undefined, ['global'], { es, owner: 'u3' });
    await p.getProfile('logs', undefined, ['global'], { es, owner: 'u3' });
    expect(es.search).toHaveBeenCalledTimes(1);
    await p.getProfile('logs', undefined, ['global'], { es, owner: 'u4' });
    expect(es.search).toHaveBeenCalledTimes(2);
  });
});
