/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * One-time move of data stored under the pre-rename names (plugin "dataAi",
 * storage prefix "data-ai") to the Tocharian AI names. Saved objects are moved
 * with the internal repository; indices and the encrypted API key need a user
 * with privileges, so the migration runs on the first request of such a user
 * and is retried on later requests until it succeeds.
 *
 * 0.2.1 moved the profile index and the activity data stream under ".kibana-"
 * (written with Kibana's own identity); 0.2.0 data is moved the same way.
 */

import type { ElasticsearchClient, ISavedObjectsRepository, Logger, SavedObjectsClientContract } from '@kbn/core/server';
import type { EncryptedSavedObjectsClient } from '@kbn/encrypted-saved-objects-plugin/server';
import { CONFIG_ID, LEGACY, SO_CONFIG, SO_CONVERSATION, SO_SECRET } from '../../common';
import type { ProfileService } from './profiles';
import type { AuditService } from './audit';
import { defaultAction } from './masking';
import { DATA_VIEW_ID } from './dashboards';

export interface MigrationResult {
  done: boolean;
  steps: string[];
  error?: string;
}

export class LegacyMigration {
  private state: MigrationResult = { done: false, steps: [] };
  private running?: Promise<MigrationResult>;

  constructor(
    private readonly deps: {
      repo: ISavedObjectsRepository;
      eso: EncryptedSavedObjectsClient;
      profiles: ProfileService;
      audit: AuditService;
      profileIndex: string;
      auditDataStream: string;
      store: ElasticsearchClient;
      logger: Logger;
    }
  ) {}

  get status() {
    return this.state;
  }

  /** Runs (once) with the current user's clients; cheap no-op after success. */
  ensure(userEs: ElasticsearchClient, encryptingClient: SavedObjectsClientContract): Promise<MigrationResult> {
    if (this.state.done) return Promise.resolve(this.state);
    if (!this.running) {
      this.running = this.run(userEs, encryptingClient).finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async run(es: ElasticsearchClient, enc: SavedObjectsClientContract): Promise<MigrationResult> {
    const { repo, logger } = this.deps;
    const steps: string[] = [];
    try {
      // ---- settings ----
      const legacyConfig = await repo.get<any>(LEGACY.SO_CONFIG, CONFIG_ID).catch(() => undefined);
      if (legacyConfig) {
        const exists = await repo.get(SO_CONFIG, CONFIG_ID).catch(() => undefined);
        if (!exists) await repo.create(SO_CONFIG, legacyConfig.attributes, { id: CONFIG_ID });
        await repo.delete(LEGACY.SO_CONFIG, CONFIG_ID);
        steps.push('settings');
      }

      // ---- model API key: decrypt under the old type, encrypt under the new one ----
      const legacySecret = await this.deps.eso.getDecryptedAsInternalUser<any>(LEGACY.SO_SECRET, CONFIG_ID).catch((e: any) => {
        if (e?.output?.statusCode !== 404) logger.warn(`tocharian-ai: legacy API key not readable: ${e?.message}`);
        return undefined;
      });
      if (legacySecret) {
        const exists = await repo.get(SO_SECRET, CONFIG_ID).catch(() => undefined);
        if (!exists) {
          const { provider, baseUrl, apiKey } = legacySecret.attributes;
          await enc.create(SO_SECRET, { provider, baseUrl, apiKey }, { id: CONFIG_ID, overwrite: true });
        }
        await repo.delete(LEGACY.SO_SECRET, CONFIG_ID);
        steps.push('api key');
      } else {
        // undecryptable leftovers must not block anything
        await repo.delete(LEGACY.SO_SECRET, CONFIG_ID).catch(() => undefined);
      }

      // ---- conversations (per space, private to their owner) ----
      let moved = 0;
      for (;;) {
        const page = await repo.find<any>({ type: LEGACY.SO_CONVERSATION, namespaces: ['*'], perPage: 100 });
        if (!page.saved_objects.length) break;
        for (const so of page.saved_objects) {
          const ns = so.namespaces?.[0];
          const namespace = !ns || ns === 'default' ? undefined : ns;
          await repo.create(SO_CONVERSATION, { ...so.attributes, running: false }, { id: so.id, namespace, overwrite: true });
          await repo.delete(LEGACY.SO_CONVERSATION, so.id, { namespace });
          moved++;
        }
      }
      if (moved) steps.push(`${moved} conversation(s)`);

      // ---- profiles and knowledge: data-ai-profiles (dataAi) and tocharian-ai-profiles (0.2.0) ----
      // read with the administrator's identity, written with Kibana's (the new index lives under .kibana-)
      const { profileIndex, auditDataStream, store } = this.deps;
      let profilesMoved = false;
      for (const src of [LEGACY.PROFILE_INDEX_V120, LEGACY.PROFILE_INDEX]) {
        if (src === profileIndex) continue;
        const exists = await es.indices.exists({ index: src, expand_wildcards: ['open', 'hidden'] } as any).catch(() => false);
        if (!exists) continue;
        await this.deps.profiles.ensureIndex();
        const n = await this.copy(es, src, profileIndex, (d) => d);
        await es.indices.delete({ index: src, expand_wildcards: ['open', 'hidden'] } as any);
        steps.push(`${n} profile document(s) from ${src}`);
        profilesMoved = true;
      }
      if (profilesMoved) {
        // dataAi only flagged sensitive field names; turn such flags into masking rules
        const flagged: any = await store.search({
          index: profileIndex,
          size: 10000,
          _source: ['field'],
          query: { bool: { filter: [{ term: { kind: 'field' } }, { term: { masked: true } }], must_not: { exists: { field: 'sensitivity.level' } } } },
        } as any);
        const ops = (flagged.hits?.hits ?? []).flatMap((h: any) => [
          { update: { _index: profileIndex, _id: h._id } },
          { doc: { sensitivity: { level: 'sensitive', action: defaultAction(h._source.field), source: 'auto', reason: 'name' } } },
        ]);
        if (ops.length) await store.bulk({ operations: ops, refresh: true } as any);
      }

      // ---- activity records: data-ai-audit (dataAi) and tocharian-ai-audit (0.2.0) ----
      let auditMoved = false;
      for (const src of [LEGACY.AUDIT_DATA_STREAM_V120, LEGACY.AUDIT_DATA_STREAM]) {
        if (src === auditDataStream) continue;
        const exists = await es.indices.exists({ index: src, expand_wildcards: ['open', 'hidden'] } as any).catch(() => false);
        if (!exists) continue;
        await this.deps.audit.ensureReady();
        const n = await this.copy(es, src, auditDataStream, renameAuditDoc);
        // normally a data stream; a plain index if an older Kibana kept writing after its template was removed
        const ds: any = await es.indices.getDataStream({ name: src } as any).catch(() => undefined);
        if (ds?.data_streams?.length) await es.indices.deleteDataStream({ name: src } as any);
        else await es.indices.delete({ index: src, expand_wildcards: ['open', 'hidden'] } as any);
        await es.indices.deleteIndexTemplate({ name: `${src}-template` } as any).catch(() => undefined);
        steps.push(`${n} audit record(s) from ${src}`);
        auditMoved = true;
      }
      if (auditMoved) {
        // dashboards installed by 0.2.0 point their data view at the old name
        const views = await repo.find<any>({ type: 'index-pattern', namespaces: ['*'], perPage: 1000 });
        for (const v of views.saved_objects.filter((x) => x.id === DATA_VIEW_ID)) {
          const ns = v.namespaces?.[0];
          await repo.update('index-pattern', v.id, { title: auditDataStream, allowHidden: true }, { namespace: !ns || ns === 'default' ? undefined : ns });
        }
      }

      this.state = { done: true, steps: [...this.state.steps, ...steps] };
      if (steps.length) logger.info(`tocharian-ai: moved data from the previous version: ${steps.join(', ')}`);
    } catch (e: any) {
      const msg = e?.meta?.body?.error?.reason ?? e?.message ?? String(e);
      // typically: this user may not read/write the indices; another user will retry
      this.state = { done: false, steps: [...this.state.steps, ...steps], error: msg };
      logger.debug(`tocharian-ai: migration of previous data not finished: ${msg}`);
    }
    return this.state;
  }

  /** Copies all documents (keeping their ids) from an index the user can read into one written by Kibana. */
  private async copy(user: ElasticsearchClient, from: string, to: string, map: (doc: any) => any): Promise<number> {
    const store = this.deps.store;
    let n = 0;
    let r: any = await user.search({ index: from, scroll: '2m', size: 1000, sort: ['_doc'] } as any);
    try {
      while (r.hits?.hits?.length) {
        const ops = r.hits.hits.flatMap((h: any) => [{ create: { _index: to, _id: h._id } }, map(h._source)]);
        const b: any = await store.bulk({ operations: ops } as any);
        // already copied by an earlier, interrupted attempt
        const bad = b.items.filter((i: any) => i.create?.error && i.create.error.type !== 'version_conflict_engine_exception');
        if (bad.length) throw new Error(`copy of ${from}: ${bad.length} failure(s): ${bad[0].create.error.reason}`);
        n += r.hits.hits.length;
        r = await user.scroll({ scroll_id: r._scroll_id, scroll: '2m' } as any);
      }
    } finally {
      if (r?._scroll_id) await user.clearScroll({ scroll_id: r._scroll_id } as any).catch(() => undefined);
    }
    await store.indices.refresh({ index: to } as any).catch(() => undefined);
    return n;
  }
}

/** dataAi records used the "data_ai" field group and action prefix. */
function renameAuditDoc(d: any) {
  if (d.data_ai) {
    d.tocharian_ai = d.data_ai;
    delete d.data_ai;
  }
  if (typeof d.event?.action === 'string') d.event.action = d.event.action.replace(/^data_ai\./, 'tocharian_ai.');
  if (Array.isArray(d.tags)) d.tags = d.tags.filter((t: string) => t !== 'data_ai_audit');
  return d;
}
