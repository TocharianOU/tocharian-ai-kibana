import type { ISavedObjectsRepository } from '@kbn/core/server';
import { SO_CONVERSATION, type Conversation, type ConversationSummary, type DisplayMessage, type Evidence, type RunInfo } from '../../common';
import type { ChatMessage } from './llm';
import { isLegacyOwner, kqlString, legacyName, owns, type Who } from './owner';

export interface ConversationAttrs {
  /** the owner's key (see owner.ts); the user name alone in conversations of earlier versions */
  user: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: string; // JSON DisplayMessage[]
  evidence: string; // JSON Evidence[]
  llmHistory: string; // JSON compact ChatMessage[] carried between turns
  /** a run in progress (JSON RunInfo); cleared when it ends */
  activeRun?: string;
  running?: boolean;
  /** code name → real value for masked values (JSON); private to the owner like the rest */
  maskMap?: string;
  maskSalt?: string;
}

export interface StoredConversation {
  id: string;
  user: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: DisplayMessage[];
  evidence: Evidence[];
  llmHistory: ChatMessage[];
  activeRun?: RunInfo;
  maskMap: Record<string, string>;
  maskSalt?: string;
  /** saved-object version when read: a save with it fails (409) if the conversation changed meanwhile */
  version?: string;
}

export class ConversationService {
  constructor(private readonly repo: ISavedObjectsRepository) {}

  private ns(space: string) {
    return space === 'default' ? undefined : space;
  }

  /** Conversations of this user: by key, and by name in those of earlier versions. */
  private ownerFilter(who: Who) {
    const legacy = legacyName(who);
    const f = (v: string) => `${SO_CONVERSATION}.attributes.user: "${kqlString(v)}"`;
    return legacy ? `(${f(who.key)} or ${f(legacy)})` : f(who.key);
  }

  /** A conversation of an earlier version, keyed by user name only, becomes this user's. */
  private async claim(id: string, who: Who, space: string, version?: string): Promise<string | undefined> {
    const r = await this.repo
      .update<Partial<ConversationAttrs>>(SO_CONVERSATION, id, { user: who.key }, { namespace: this.ns(space), version, refresh: false })
      .catch(() => undefined);
    return r?.version;
  }

  async list(who: Who, space: string): Promise<ConversationSummary[]> {
    const res = await this.repo.find<ConversationAttrs>({
      type: SO_CONVERSATION,
      namespaces: [space],
      perPage: 100,
      sortField: 'updatedAt',
      sortOrder: 'desc',
      fields: ['title', 'updatedAt', 'user', 'running'],
      filter: this.ownerFilter(who),
    });
    for (const so of res.saved_objects) if (isLegacyOwner(so.attributes.user, who)) await this.claim(so.id, who, space, so.version);
    return res.saved_objects.map((so) => ({ id: so.id, title: so.attributes.title, updatedAt: so.attributes.updatedAt, running: so.attributes.running || undefined }));
  }

  /** Runs still marked running (this user, this space). */
  async running(who: Who, space: string): Promise<Array<{ id: string; title: string; run?: RunInfo }>> {
    const res = await this.repo.find<ConversationAttrs>({
      type: SO_CONVERSATION,
      namespaces: [space],
      perPage: 50,
      fields: ['title', 'user', 'activeRun', 'running'],
      filter: `${this.ownerFilter(who)} and ${SO_CONVERSATION}.attributes.running: true`,
    });
    return res.saved_objects.map((so) => ({ id: so.id, title: so.attributes.title, run: parse(so.attributes.activeRun) }));
  }

  async get(id: string, who: Who, space: string): Promise<StoredConversation | undefined> {
    try {
      const so = await this.repo.get<ConversationAttrs>(SO_CONVERSATION, id, { namespace: this.ns(space) });
      if (!owns(so.attributes.user, who)) return undefined; // conversations are private to their owner
      let version = so.version;
      // the next save rekeys it anyway (with the version read here)
      if (isLegacyOwner(so.attributes.user, who)) version = (await this.claim(so.id, who, space, so.version)) ?? so.version;
      return {
        id: so.id,
        // without a key (read-only match of old data) the stored owner stays as it is
        user: who.key || so.attributes.user,
        title: so.attributes.title,
        createdAt: so.attributes.createdAt,
        updatedAt: so.attributes.updatedAt,
        messages: JSON.parse(so.attributes.messages || '[]'),
        evidence: JSON.parse(so.attributes.evidence || '[]'),
        llmHistory: JSON.parse(so.attributes.llmHistory || '[]'),
        activeRun: parse(so.attributes.activeRun),
        maskMap: parse(so.attributes.maskMap) ?? {},
        maskSalt: so.attributes.maskSalt,
        version,
      };
    } catch (e: any) {
      if (e?.output?.statusCode === 404) return undefined;
      throw e;
    }
  }

  async save(c: StoredConversation, space: string): Promise<void> {
    const attrs: ConversationAttrs = {
      user: c.user,
      title: c.title,
      createdAt: c.createdAt,
      updatedAt: new Date().toISOString(),
      messages: JSON.stringify(c.messages),
      evidence: JSON.stringify(c.evidence),
      llmHistory: JSON.stringify(c.llmHistory),
      activeRun: c.activeRun ? JSON.stringify(c.activeRun) : '',
      running: c.activeRun?.status === 'running',
      maskMap: JSON.stringify(c.maskMap ?? {}),
      maskSalt: c.maskSalt ?? '',
    };
    // with the version it was read with: fails with 409 when another request changed it meanwhile
    const so = await this.repo.create(SO_CONVERSATION, attrs, { id: c.id, overwrite: true, version: c.version, namespace: this.ns(space), refresh: false });
    c.version = so.version;
  }

  /**
   * Changes a stored conversation: reads the latest state, applies `change` and saves it, again
   * when another request saved in between. Returns undefined when the conversation is gone (deleted
   * meanwhile): it is not created again.
   */
  async mutate(id: string, who: Who, space: string, change: (c: StoredConversation) => void): Promise<StoredConversation | undefined> {
    for (let attempt = 0; ; attempt++) {
      const c = await this.get(id, who, space);
      if (!c) return undefined;
      change(c);
      try {
        await this.save(c, space);
        return c;
      } catch (e: any) {
        if (!isConflict(e) || attempt >= 4) throw e;
      }
    }
  }

  /** Progress of a run only: never touches messages written meanwhile by other requests. */
  /** Returns the new saved-object version, undefined when the update failed. */
  async updateRun(id: string, space: string, run: RunInfo | undefined): Promise<string | undefined> {
    const r = await this.repo
      .update<Partial<ConversationAttrs>>(
        SO_CONVERSATION,
        id,
        { activeRun: run ? JSON.stringify(run) : '', running: run?.status === 'running' },
        { namespace: this.ns(space), refresh: false }
      )
      .catch(() => undefined);
    return r?.version;
  }

  async delete(id: string, who: Who, space: string) {
    const c = await this.get(id, who, space);
    if (!c) return false;
    await this.repo.delete(SO_CONVERSATION, id, { namespace: this.ns(space) });
    return true;
  }

  async purgeOlderThan(days: number) {
    if (!days) return 0;
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    const res = await this.repo.find<ConversationAttrs>({
      type: SO_CONVERSATION,
      namespaces: ['*'],
      perPage: 500,
      fields: ['updatedAt'],
      filter: `${SO_CONVERSATION}.attributes.updatedAt < "${cutoff}"`,
    });
    for (const so of res.saved_objects) {
      await this.repo.delete(SO_CONVERSATION, so.id, { namespace: so.namespaces?.[0] === 'default' ? undefined : so.namespaces?.[0] }).catch(() => undefined);
    }
    return res.saved_objects.length;
  }

  toPublic(c: StoredConversation): Conversation {
    return { id: c.id, title: c.title, updatedAt: c.updatedAt, messages: c.messages, evidence: c.evidence, activeRun: c.activeRun };
  }
}

export const isConflict = (e: any) => e?.output?.statusCode === 409 || e?.statusCode === 409 || e?.meta?.statusCode === 409;

function parse<T = any>(s?: string): T | undefined {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
