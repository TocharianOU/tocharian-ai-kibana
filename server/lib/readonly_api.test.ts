/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { ES_EXAMPLES, KB_EXAMPLES, closestPaths, esAllowed, kbAllowed, readApi } from './readonly_api';

describe('read-only Elasticsearch API', () => {
  it('allows state and configuration', () => {
    expect(esAllowed('GET /_ml/datafeeds/feed-1')).toBe(true);
    expect(esAllowed('_transform/t1/_stats')).toBe(true);
    expect(esAllowed('_cluster/health')).toBe(true);
  });
  it('refuses sub-paths that return documents (they would skip the masking rules)', () => {
    expect(esAllowed('GET /_ml/datafeeds/feed-1/_preview')).toBe(false);
    expect(esAllowed('_transform/t1/_preview')).toBe(false);
    expect(esAllowed('_application/search_application/app/_search')).toBe(false);
    expect(esAllowed('_application/search_application/app/_render_query')).toBe(true);
  });
});

describe('refused paths', () => {
  it('suggests only allowed paths', () => {
    expect(ES_EXAMPLES.filter((p) => !esAllowed(p))).toEqual([]);
    expect(KB_EXAMPLES.filter((p) => !kbAllowed(p))).toEqual([]);
  });
  it('suggests the closest allowed path', () => {
    expect(closestPaths('kibana', 'api/space_management/spaces')[0]).toBe('api/spaces/space');
    expect(closestPaths('kibana', 'api/data_view/list')[0]).toBe('api/data_views');
    expect(closestPaths('elasticsearch', '_ml/anomaly_detectors')[0]).toBe('_ml/anomaly_detectors/_stats');
  });
  it('tells a wrong path from a missing permission', async () => {
    const kibanaGet = jest.fn();
    const wrong = await readApi({ es: {} as any, kibanaGet }, { target: 'kibana', path: 'api/space_management/spaces' });
    expect(wrong.ok).toBe(false);
    expect(wrong.content).toContain('not a missing permission');
    expect(wrong.content).toContain('api/spaces/space');
    expect(kibanaGet).not.toHaveBeenCalled();

    const denied = await readApi(
      { es: {} as any, kibanaGet: async () => Promise.reject(Object.assign(new Error('Kibana 403: Forbidden'), { statusCode: 403 })) },
      { target: 'kibana', path: 'api/spaces/space' }
    );
    expect(denied.content).toMatch(/^No permission \(403\)/);
  });
});
