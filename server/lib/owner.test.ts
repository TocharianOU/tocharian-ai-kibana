/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { isLegacyOwner, kqlString, legacyName, ownerKey, owns, whoFrom } from './owner';
import { ConversationService } from './conversations';

const native = (name: string) => ({ username: name, authentication_realm: { name: 'native1' }, lookup_realm: { name: 'native1' }, authentication_type: 'realm' });
const ldap = (name: string) => ({ username: name, authentication_realm: { name: 'ldap1' }, lookup_realm: { name: 'ldap1' }, authentication_type: 'realm' });

describe('owner', () => {
  it('keys a user by realm and name', async () => {
    const a = await whoFrom(native('admin'));
    const b = await whoFrom(ldap('admin'));
    expect(a.name).toBe('admin');
    expect(a.key).not.toBe(b.key);
    expect(owns(a.key, a)).toBe(true);
    expect(owns(a.key, b)).toBe(false);
  });

  it('uses the lookup realm (run as)', async () => {
    const w = await whoFrom({ username: 'bob', authentication_realm: { name: 'native1' }, lookup_realm: { name: 'ldap1' } });
    expect(w.key).toBe(ownerKey('ldap1', 'bob'));
  });

  it('gives a request with an API key to the user who created the key', async () => {
    const es: any = { security: { getApiKey: jest.fn().mockResolvedValue({ api_keys: [{ id: 'k1', realm: 'native1' }] }) } };
    const me = { username: 'admin', authentication_realm: { name: '_es_api_key' }, lookup_realm: { name: '_es_api_key' }, authentication_type: 'api_key', api_key: { id: 'k1' } };
    expect((await whoFrom(me, es)).key).toBe((await whoFrom(native('admin'))).key);
    // looked up once per key
    await whoFrom(me, es);
    expect(es.security.getApiKey).toHaveBeenCalledTimes(1);
  });

  it('keeps an API key apart when its creator cannot be read', async () => {
    const es: any = { security: { getApiKey: jest.fn().mockRejectedValue(new Error('403')) } };
    const me = { username: 'admin', authentication_realm: { name: '_es_api_key' }, authentication_type: 'api_key', api_key: { id: 'k2' } };
    const w = await whoFrom(me, es);
    expect(w.key).toBe(ownerKey('_es_api_key', 'admin'));
    expect(w.key).not.toBe((await whoFrom(native('admin'))).key);
  });

  it('lets a user take over data of earlier versions by name, never by a name that looks like a key', async () => {
    const a = await whoFrom(native('admin'));
    expect(owns('admin', a)).toBe(true);
    expect(isLegacyOwner('admin', a)).toBe(true);
    expect(isLegacyOwner(a.key, a)).toBe(false);
    const sneaky = { name: a.key, key: ownerKey('ldap1', a.key) };
    expect(legacyName(sneaky)).toBeUndefined();
    expect(owns(a.key, sneaky)).toBe(false);
    // no key: may read old data but not take it over
    expect(isLegacyOwner('admin', { name: 'admin', key: '' })).toBe(false);
    expect(owns('', { name: '', key: '' })).toBe(false);
  });

  it('escapes KQL strings', () => {
    expect(kqlString('a"b\\c')).toBe('a\\"b\\\\c');
  });
});

describe('ConversationService ownership', () => {
  const attrs = (user: string) => ({ user, title: 't', createdAt: '', updatedAt: '', messages: '[]', evidence: '[]', llmHistory: '[]' });
  const repo = (docs: Record<string, any>) => ({
    get: jest.fn(async (_t: string, id: string) => {
      if (!docs[id]) throw Object.assign(new Error('nf'), { output: { statusCode: 404 } });
      return { id, attributes: docs[id], version: 'v1' };
    }),
    update: jest.fn(async (_t: string, id: string, a: any) => {
      Object.assign(docs[id], a);
      return { id, version: 'v2' };
    }),
    find: jest.fn(async () => ({ saved_objects: Object.entries(docs).map(([id, a]) => ({ id, attributes: a, version: 'v1' })) })),
  });

  it('opens a conversation for its owner only', async () => {
    const a = await whoFrom(native('admin'));
    const b = await whoFrom(ldap('admin'));
    const r = repo({ c1: attrs(a.key) });
    const svc = new ConversationService(r as any);
    expect(await svc.get('c1', a, 'default')).toBeDefined();
    expect(await svc.get('c1', b, 'default')).toBeUndefined();
  });

  it('rekeys a conversation of an earlier version to the user who opens it', async () => {
    const a = await whoFrom(native('admin'));
    const b = await whoFrom(ldap('admin'));
    const docs = { c1: attrs('admin') };
    const r = repo(docs);
    const svc = new ConversationService(r as any);
    const c = await svc.get('c1', a, 'default');
    expect(c?.version).toBe('v2');
    expect(r.update).toHaveBeenCalledWith(expect.anything(), 'c1', { user: a.key }, expect.objectContaining({ version: 'v1' }));
    expect(docs.c1.user).toBe(a.key);
    // now only that user's
    expect(await svc.get('c1', b, 'default')).toBeUndefined();
  });

  it('reads old data without a key, and leaves its owner as it is', async () => {
    const r = repo({ c1: attrs('admin') });
    const svc = new ConversationService(r as any);
    const c = await svc.get('c1', { name: 'admin', key: '' }, 'default');
    expect(c?.user).toBe('admin');
    expect(r.update).not.toHaveBeenCalled();
  });

  it('lists by key and by name in data of earlier versions', async () => {
    const a = await whoFrom(native('admin'));
    const r = repo({ c1: attrs('admin') });
    const svc = new ConversationService(r as any);
    await svc.list(a, 'default');
    const filter = (r.find.mock.calls[0] as any)[0].filter as string;
    expect(filter).toContain(`attributes.user: "${kqlString(a.key)}"`);
    expect(filter).toContain('attributes.user: "admin"');
    expect(r.update).toHaveBeenCalledTimes(1);
  });
});
