/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { esAllowed } from './readonly_api';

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
