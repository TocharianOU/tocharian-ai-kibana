import crypto from 'crypto';
import type { KibanaRequest, RequestHandlerContext } from '@kbn/core/server';
import { PRIV_MANAGE, SO_SECRET, readWriteAccess, type DisplayMessage, type Evidence, type Mode, type PageContext, type RunInfo, type RunKind } from '../../common';
import type { Services } from '../plugin';
import { HISTORY_KEEP, runTurn } from '../lib/agent';
import type { ChatMessage } from '../lib/llm';
import { Masker, newSalt } from '../lib/masking';
import { isStale } from '../lib/runs';
import { isConflict, type StoredConversation } from '../lib/conversations';
import type { KibanaCtx } from '../lib/kibana_tools';
import { kibanaGetter } from '../lib/readonly_api';
import { legacyName, whoFrom, type Who } from '../lib/owner';

export type Svc = () => Services;

/** User name, for display and audit. Ownership goes by whoOf. */
export const userOf = async (ctx: RequestHandlerContext) => {
  const core = await ctx.core;
  return core.security.authc.getCurrentUser()?.username ?? 'anonymous';
};

/** The owner of this request's data: realm and name (see owner.ts). */
export const whoOf = async (ctx: RequestHandlerContext): Promise<Who> => {
  const core = await ctx.core;
  return whoFrom(core.security.authc.getCurrentUser(), core.elasticsearch.client.asCurrentUser);
};

export const canManage = async (s: Services, req: KibanaRequest) => {
  if (!s.security?.authz) return true;
  try {
    const check = s.security.authz.checkPrivilegesDynamicallyWithRequest(req);
    const r = await check({ kibana: [s.security.authz.actions.api.get(PRIV_MANAGE)] });
    return Boolean(r.hasAllRequested);
  } catch {
    return false;
  }
};

/** Personal notes of this user: `user:<key>`; `user:<name>` in notes of earlier versions. */
export const personalScope = (who: Who) => `user:${who.key}`;
export const scopesFor = (who: Who, space: string) => {
  const legacy = legacyName(who);
  return ['global', `space:${space}`, personalScope(who), ...(legacy ? [`user:${legacy}`] : [])];
};

export const errorBody = (e: any) => ({ message: e?.meta?.body?.error?.reason ?? e?.message ?? String(e) });

export const spacePrefix = (space: string) => (space === 'default' ? '' : `/s/${encodeURIComponent(space)}`);

/** Kibana clients of the current user (dashboards, alerts, rules, cases, connectors, detection rules). */
export async function kibanaCtx(s: Services, ctx: RequestHandlerContext, req: KibanaRequest, space: string, app?: string): Promise<KibanaCtx> {
  const core = await ctx.core;
  let detectionRules: any;
  try {
    // provided by the Security app (optional dependency); missing without it or without its privileges
    const sec: any = await (ctx as any).securitySolution;
    detectionRules = sec?.getDetectionRulesClient?.();
  } catch (e: any) {
    s.logger.debug(`tocharian-ai: detection rules client unavailable: ${e?.message}`);
    detectionRules = undefined;
  }
  return {
    so: core.savedObjects.client,
    es: core.elasticsearch.client.asCurrentUser,
    spacePrefix: spacePrefix(space),
    rules: await s.rulesClient(req),
    cases: await s.casesClient(req),
    actions: await s.actionsClient(req),
    rac: await s.racClient(req),
    detectionRules,
    userProfiles: s.security?.userProfiles,
    kibanaGet: kibanaGetter(s.core.http.getServerInfo(), s.core.http.basePath.serverBasePath, spacePrefix(space), req.headers as any),
    uiSettings: core.uiSettings.client,
    app,
  };
}

// per space and user: data views are space objects, and what a user may read differs
const dvCache = new Map<string, { at: number; map: Map<string, { name?: string; timeField?: string }> }>();
export const dataViewNames = (ctx: RequestHandlerContext, space = 'default') => async () => {
  const core = await ctx.core;
  const key = `${space}\u0000${(await whoFrom(core.security.authc.getCurrentUser(), core.elasticsearch.client.asCurrentUser)).key}`;
  const hit = dvCache.get(key);
  if (hit && Date.now() - hit.at < 300_000) return hit.map;
  const map = new Map<string, { name?: string; timeField?: string }>();
  try {
    const r = await core.savedObjects.client.find<any>({ type: 'index-pattern', perPage: 1000, fields: ['title', 'name', 'timeFieldName'] });
    for (const so of r.saved_objects) {
      const a = so.attributes;
      const prev = map.get(a.title) ?? {};
      map.set(a.title, { name: prev.name ?? (a.name && a.name !== a.title ? a.name : undefined), timeField: prev.timeField ?? a.timeFieldName });
    }
  } catch {
    /* ignore */
  }
  if (dvCache.size > 500) dvCache.clear();
  dvCache.set(key, { at: Date.now(), map });
  return map;
};

/** Moves data of the previous version (no-op once done). Never fails a request. */
export async function migrateIfNeeded(s: Services, ctx: RequestHandlerContext) {
  if (s.migration.status.done) return;
  try {
    const core = await ctx.core;
    const enc = core.savedObjects.getClient({ includedHiddenTypes: [SO_SECRET], excludedExtensions: ['security'] } as any);
    await s.migration.ensure(core.elasticsearch.client.asCurrentUser, enc);
  } catch {
    /* retried on the next request */
  }
}

/** A saved run that nobody updates any more was lost in a Kibana restart: mark it so. */
export async function settleStaleRun(s: Services, conv: StoredConversation, space: string) {
  if (conv.activeRun && isStale(conv.activeRun, s.runs)) {
    conv.activeRun = { ...conv.activeRun, status: 'interrupted', updatedAt: new Date().toISOString() };
    conv.version = (await s.conversations.updateRun(conv.id, space, conv.activeRun)) ?? conv.version;
  }
  return conv;
}

export class RunBusyError extends Error {}

/**
 * Starts a question as a server-side run. Used by the chat UI and the public
 * investigations API. The run keeps the caller's identity (their Elasticsearch
 * and Kibana privileges) and continues if the caller disconnects.
 */
export async function startRun(
  s: Services,
  ctx: RequestHandlerContext,
  req: KibanaRequest,
  body: { conversationId?: string; message: string; mode?: Mode; context?: PageContext; lang?: string; kind: RunKind; editAt?: number; modelId?: string; skill?: string }
): Promise<{ run: RunInfo; conv: StoredConversation }> {
  const core = await ctx.core;
  await migrateIfNeeded(s, ctx);
  const who = await whoOf(ctx);
  const user = who.name;
  const space = s.spaceOf(req);
  const stored = await s.settings.get();
  // users pick among the shared models; administrators may also try the others
  let modelId = stored.defaultModelId;
  if (body.modelId && body.modelId !== modelId) {
    const pickable =
      s.settings.choices(stored).some((c) => c.id === body.modelId) || ((await canManage(s, req)) && stored.models.some((m) => m.id === body.modelId));
    if (!pickable) throw new Error('This model is not available.');
    modelId = body.modelId;
  }
  const settings = s.settings.forModel(stored, modelId);
  const fallbackId = stored.fallbackModelId && stored.fallbackModelId !== modelId ? stored.fallbackModelId : '';
  const fallback = fallbackId ? s.settings.forModel(stored, fallbackId) : undefined;
  const lic = await s.license.state();
  const es = core.elasticsearch.client.asCurrentUser;
  const rwAccess = readWriteAccess(settings, who.roles);
  const mode: Mode = body.mode === 'rw' && rwAccess.allowed ? 'rw' : 'ro';
  const maskOn = settings.maskingEnabled && (lic.features.includes('masking') || lic.frozen.includes('masking'));

  let conv = body.conversationId ? await s.conversations.get(body.conversationId, who, space) : undefined;
  if (conv) {
    await settleStaleRun(s, conv, space);
    // a run still marked running and not stale may be live on another Kibana instance
    if (conv.activeRun?.status === 'running') throw new RunBusyError('A question is still being answered in this conversation.');
  } else {
    conv = {
      id: crypto.randomUUID(),
      user: who.key,
      title: body.message.slice(0, 60),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
      evidence: [],
      llmHistory: [],
      maskMap: {},
      maskSalt: newSalt(),
    };
  }
  if (!conv.maskSalt) conv.maskSalt = newSalt();
  const userMsg: DisplayMessage = { role: 'user', text: body.message, ts: new Date().toISOString(), context: body.context, meta: { kind: body.kind } };
  const masker = new Masker({
    enabled: maskOn,
    fieldRules: maskOn ? await s.profiles.sensitiveFields() : new Map(),
    contentScan: settings.maskingContentScan,
    salt: conv.maskSalt,
    map: conv.maskMap,
  });

  // edit / regenerate: the conversation continues from before the chosen question
  if (body.editAt !== undefined) {
    const at = body.editAt;
    const target = conv.messages[at];
    if (!target || target.role !== 'user') throw new Error('Only an own question can be edited or asked again.');
    const kept = conv.messages.slice(0, at);
    if (target.evAt !== undefined) conv.evidence = conv.evidence.slice(0, target.evAt);
    conv.messages = kept;
    // the model's memory is rebuilt from what is left, so nothing from the removed turns comes back
    const history: ChatMessage[] = [];
    for (let i = 0; i < kept.length; i++) {
      const u = kept[i];
      const a = kept[i + 1];
      if (u.role !== 'user' || a?.role !== 'assistant') continue;
      history.push({ role: 'user', content: masker.maskText(u.text) }, { role: 'assistant', content: masker.maskText(a.text, true) });
      i++;
    }
    conv.llmHistory = history.slice(-HISTORY_KEEP);
    if (at === 0) conv.title = body.message.slice(0, 60);
    // stored now: the run's final save starts from the stored state
    await s.conversations.save(conv, space);
  }
  userMsg.evAt = conv.evidence.length;
  conv.messages.push(userMsg);
  const kibana: KibanaCtx = await kibanaCtx(s, ctx, req, space, body.context?.app);
  const apiKey = await s.settings.getApiKey(settings, modelId);
  const fallbackLlm = fallback ? { settings: fallback, apiKey: await s.settings.getApiKey(fallback, fallbackId) } : undefined;
  const esVersion = await s.esVersion();
  const dvNames = dataViewNames(ctx, space);
  const working = conv;

  let run: RunInfo;
  try {
    run = await s.runs.start({
      conv: working,
      space,
      kind: body.kind,
      question: body.message,
      execute: async (emit, signal, info) => {
        const t0 = Date.now();
        const message = await runTurn(
          {
            es,
            settings,
            apiKey,
            fallback: fallbackLlm,
            profiles: s.profiles,
            audit: s.audit,
            logger: s.logger,
            user,
            owner: who.key,
            space,
            scopes: scopesFor(who, space),
            page: body.context,
            mode,
            esVersion,
            dataViewNames: dvNames,
            emit: (e) => emit(e as any),
            signal,
            lang: 'en',
            masker,
            kind: body.kind,
            kibana,
            writeChanges: rwAccess.changes,
            skill: body.skill as any,
          },
          working,
          body.message
        );
        message.meta = { ...message.meta, runId: info.id };
        const finalStatus = signal.aborted ? 'cancelled' : message.meta?.error ? 'error' : 'done';
        // stops progress saves, so they cannot overwrite the final state below
        info.status = finalStatus;
        // save on top of the latest stored state: cards may have been confirmed meanwhile; a
        // conversation deleted during the run stays deleted
        const latest =
          (await s.conversations.mutate(working.id, who, space, (c) => {
            if (!c.messages.some((m) => m.ts === userMsg.ts && m.role === 'user')) c.messages.push(userMsg);
            c.messages.push(message);
            const known = new Set(c.evidence.map((e) => e.id));
            c.evidence.push(...working.evidence.filter((e) => !known.has(e.id)));
            c.llmHistory = working.llmHistory;
            c.maskMap = { ...c.maskMap, ...working.maskMap };
            c.maskSalt = working.maskSalt;
            c.activeRun = undefined;
          })) ?? working;

        const turnEvidence: Evidence[] = latest.evidence.filter((e) => message.evidenceIds?.includes(e.id));
        emit({ type: 'message', message, evidence: turnEvidence });
        const datasets = [...new Set(turnEvidence.map((e) => e.dataset).filter(Boolean) as string[])];
        await s.audit.log(
          {
            action: 'ask',
            outcome: message.meta?.error ? 'failure' : 'success',
            user,
            space,
            conversationId: working.id,
            runId: info.id,
            kind: body.kind,
            model: message.meta?.model ?? settings.model,
            mode,
            question: body.message,
            target: datasets.join(',') || undefined,
            datasets,
            durationMs: Date.now() - t0,
            tokensIn: message.meta?.tokensIn ?? 0,
            tokensOut: message.meta?.tokensOut ?? 0,
            costUsd: message.meta?.costUsd,
            llmCalls: message.meta?.llmCalls,
            queries: message.meta?.queries,
            masked: message.meta?.masked ?? 0,
            detail: message.meta?.error,
          },
          settings
        );
        return finalStatus;
      },
    });
  } catch (e) {
    // the conversation changed between reading it and starting (another question or a confirmed card)
    if (isConflict(e)) throw new RunBusyError('The conversation changed meanwhile. Ask again.');
    throw e;
  }
  return { run, conv: working };
}
