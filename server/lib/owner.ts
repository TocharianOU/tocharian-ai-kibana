/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import type { ElasticsearchClient } from '@kbn/core/server';

/**
 * Who a request belongs to. Conversations, personal notes and per-user caches are keyed by
 * `key`: the user's realm and name, so two users of the same name in different realms (a native
 * "admin" and an LDAP "admin") are different people. `name` is for display and audit.
 */
export interface Who {
  name: string;
  key: string;
  /** Elasticsearch roles of the user (empty for API keys) */
  roles?: string[];
}

const PREFIX = 'o1:';

export const ownerKey = (realm: string, name: string) => PREFIX + JSON.stringify([realm, name]);

/**
 * Data of earlier versions is keyed by the user name only. The user of that name may take it over
 * (it is then rekeyed to them). A name that looks like a key never matches old data.
 */
export const legacyName = (who: Who): string | undefined => (who.name.startsWith(PREFIX) ? undefined : who.name);

/** Is a stored owner value this user's (their key, or their name in data of an earlier version)? */
export function owns(stored: string | undefined, who: Who): boolean {
  if (stored === undefined || stored === '') return false;
  return stored === who.key || stored === legacyName(who);
}

/** A stored owner value of an earlier version that the user should take over now. */
export const isLegacyOwner = (stored: string | undefined, who: Who) => !!who.key && stored !== who.key && stored === legacyName(who);

// API key id → realm of the user who created it; looked up once per key
const apiKeyRealms = new Map<string, string>();

/**
 * The owner of an authenticated user as Kibana or Elasticsearch reports it (getCurrentUser,
 * _security/_authenticate). Requests with an API key belong to the user who created the key
 * (looked up with the key itself, which may always read its own details), so an investigation
 * started by a workflow or with the public API opens in that user's chat.
 */
export async function whoFrom(me: any, es?: ElasticsearchClient): Promise<Who> {
  const name: string = me?.username || 'anonymous';
  let realm: string = me?.lookup_realm?.name ?? me?.authentication_realm?.name ?? '';
  const keyId: string | undefined = me?.api_key?.id;
  if (keyId && (realm === '_es_api_key' || me?.authentication_type === 'api_key')) {
    let owner = apiKeyRealms.get(keyId);
    if (!owner && es) {
      try {
        const r: any = await es.security.getApiKey({ id: keyId } as any);
        owner = r?.api_keys?.[0]?.realm;
        if (owner) {
          if (apiKeyRealms.size > 1000) apiKeyRealms.clear();
          apiKeyRealms.set(keyId, owner);
        }
      } catch {
        /* not readable: the key stays an owner of its own */
      }
    }
    realm = owner ?? '_es_api_key';
  }
  return { name, key: ownerKey(realm, name), roles: Array.isArray(me?.roles) ? me.roles.map(String) : [] };
}

/** KQL string literal content: backslash and quote escaped. */
export const kqlString = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
