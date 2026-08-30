/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { CHANGE_AREAS, DEFAULT_SETTINGS, WRITE_TOOL_AREAS, changeAreaOf, readWriteAccess, type WriteKind } from '../../common';
import { registerAdminRoutes } from '../routes/admin';
import { whoFrom } from './owner';

const on = { allowReadWrite: true, readWriteRoles: [] as string[], readWriteChanges: [...CHANGE_AREAS] };

describe('read-write access', () => {
  it('is off until an administrator switches it on', () => {
    expect(DEFAULT_SETTINGS.allowReadWrite).toBe(false);
    expect(readWriteAccess(DEFAULT_SETTINGS, ['superuser'])).toEqual({ allowed: false, reason: 'disabled', changes: [] });
  });
  it('allows everyone with access and every change by default', () => {
    expect(readWriteAccess({ ...DEFAULT_SETTINGS, allowReadWrite: true }, [])).toEqual({ allowed: true, changes: CHANGE_AREAS });
  });
  it('allows only the listed roles', () => {
    const s = { ...on, readWriteRoles: ['ops'] };
    expect(readWriteAccess(s, ['ops', 'viewer']).allowed).toBe(true);
    expect(readWriteAccess(s, ['viewer'])).toEqual({ allowed: false, reason: 'role', changes: [] });
    expect(readWriteAccess(s, undefined).allowed).toBe(false);
    expect(readWriteAccess(s, ['superuser']).allowed).toBe(false);
  });
  it('limits what can be changed', () => {
    expect(readWriteAccess({ ...on, readWriteChanges: ['cases', 'documents'] }, []).changes).toEqual(['documents', 'cases']);
    expect(readWriteAccess({ ...on, readWriteChanges: [] }, [])).toEqual({ allowed: false, reason: 'changes', changes: [] });
  });
  it('maps every kind of change and every write tool to an area', () => {
    const kinds: Record<WriteKind, string> = {
      index: 'documents',
      dashboard: 'dashboards',
      case: 'cases',
      case_comment: 'cases',
      case_update: 'cases',
      case_alerts: 'cases',
      case_push: 'cases',
      alerts_update: 'alerts',
      rule: 'rules',
      detection_rule: 'rules',
      rule_manage: 'rules',
    };
    for (const [k, a] of Object.entries(kinds)) expect(changeAreaOf(k as WriteKind)).toBe(a);
    expect(changeAreaOf(undefined)).toBe('documents');
    expect(Object.keys(WRITE_TOOL_AREAS).sort()).toEqual(
      [
        'index_documents',
        'create_dashboard',
        'modify_dashboard',
        'create_case',
        'add_case_comment',
        'update_case',
        'attach_alerts_to_case',
        'push_case',
        'update_alerts',
        'create_rule',
        'create_detection_rule',
        'manage_rule',
      ].sort()
    );
  });
  it('reads the roles of the signed-in user', async () => {
    const who = await whoFrom({ username: 'a', roles: ['ops', 'viewer'], authentication_realm: { name: 'native1' } });
    expect(who.roles).toEqual(['ops', 'viewer']);
    expect((await whoFrom({ username: 'a' })).roles).toEqual([]);
  });
});

describe('read-write settings and the license', () => {
  // the settings route with stand-ins for Kibana and the services
  const setup = (features: string[]) => {
    const handlers: Record<string, any> = {};
    const router: any = {
      get: (o: any, h: any) => (handlers[`GET ${o.path}`] = h),
      put: (o: any, h: any) => (handlers[`PUT ${o.path}`] = h),
      post: () => undefined,
      delete: () => undefined,
    };
    let stored: any = { ...DEFAULT_SETTINGS, allowReadWrite: true, readWriteRoles: ['ops'] };
    const saved: any[] = [];
    const s: any = {
      settings: {
        get: async () => stored,
        save: async (next: any) => {
          saved.push(next);
          stored = { ...stored, ...next };
          return stored;
        },
        secretStatus: async () => ({}),
        secretStatuses: async () => ({}),
        choices: () => [],
      },
      license: { state: async () => ({ status: features.length ? 'active' : 'none', features, frozen: [] }) },
      audit: { log: async () => undefined },
      spaceOf: () => 'default',
      migration: { status: { done: true } },
      config: {},
      esVersion: async () => '9.5.0',
      encryptionKeyConfigured: true,
    };
    registerAdminRoutes(router, () => s);
    const ctx: any = {
      core: Promise.resolve({
        security: { authc: { getCurrentUser: () => ({ username: 'admin', roles: ['viewer'], authentication_realm: { name: 'native1' } }) } },
        elasticsearch: { client: { asCurrentUser: {} } },
      }),
    };
    const res: any = { ok: (r: any) => r, forbidden: (r: any) => r, badRequest: (r: any) => r };
    const put = (body: any) => handlers['PUT /internal/tocharian_ai/config'](ctx, { body }, res);
    const get = () => handlers['GET /internal/tocharian_ai/config'](ctx, {}, res);
    return { put, get, saved };
  };

  it('without a license, the switch changes but restrictions cannot be added', async () => {
    const { put, saved } = setup([]);
    await put({ allowReadWrite: false, readWriteRoles: ['sec'], readWriteChanges: ['cases'] });
    expect(saved[0]).toEqual({ allowReadWrite: false });
  });
  it('without a license, restrictions left by an earlier license can be lifted', async () => {
    const { put, saved } = setup([]);
    await put({ readWriteRoles: [], readWriteChanges: [...CHANGE_AREAS] });
    expect(saved[0]).toEqual({ readWriteRoles: [], readWriteChanges: CHANGE_AREAS });
  });
  it('with a license, the roles and changes are saved', async () => {
    const { put, saved } = setup(['rw']);
    await put({ readWriteRoles: ['ops', 'sec'], readWriteChanges: ['cases'] });
    expect(saved[0]).toEqual({ readWriteRoles: ['ops', 'sec'], readWriteChanges: ['cases'] });
  });
  it('tells the user whether read-write mode is open to them', async () => {
    const { get } = setup([]);
    const r = await get();
    // saved restrictions stay in force without a license: viewer is not one of the roles
    expect(r.body.readWrite).toEqual({ allowed: false, reason: 'role', changes: [] });
  });
});
