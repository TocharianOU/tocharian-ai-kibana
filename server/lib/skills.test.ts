/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { SKILL_MAX_CHARS, SKILLS, skillCatalog, skillForRoute } from './skills';

describe('working modes', () => {
  it('every skill stays short (prompts must not grow unnoticed)', () => {
    for (const [id, s] of Object.entries(SKILLS)) {
      expect({ id, chars: s.text.length <= SKILL_MAX_CHARS }).toEqual({ id, chars: true });
      expect(s.summary.length).toBeLessThan(120);
    }
  });
  it('skills do not assume ECS field names without sending the model to the profile', () => {
    for (const s of Object.values(SKILLS)) expect(s.text).toMatch(/profile|read_api/);
  });
  it('the page picks the default mode', () => {
    expect(skillForRoute('/app/security/alerts')).toBe('security');
    expect(skillForRoute('/app/security/hosts/name/web-1')).toBe('security');
    expect(skillForRoute('/app/apm/services')).toBe('observability');
    expect(skillForRoute('/app/metrics/hosts')).toBe('observability');
    expect(skillForRoute('/app/slos')).toBe('observability');
    expect(skillForRoute('/app/management/data/index_management/indices')).toBe('platform');
    expect(skillForRoute('/app/dev_tools#/console')).toBe('platform');
    expect(skillForRoute('/app/fleet/agents')).toBe('platform');
    expect(skillForRoute('/app/management/insightsAndAlerting/cases')).toBe('analysis');
    expect(skillForRoute('/app/dashboards#/view/x')).toBe('analysis');
    expect(skillForRoute('/app/discover')).toBe('analysis');
    expect(skillForRoute(undefined, 'security')).toBe('security');
    expect(skillForRoute()).toBe('analysis');
  });
  it('the catalog lists the other modes only', () => {
    const c = skillCatalog(['security']);
    expect(c).not.toMatch(/^- security/m);
    expect(c).toMatch(/^- observability: /m);
  });
});
