import { schema } from '@kbn/config-schema';
import type { IRouter } from '@kbn/core/server';
import { API_BASE, CHANGE_AREAS, PRIV_MANAGE, PRIV_USE, SO_SECRET, readWriteAccess, type SettingsResponse, type TocharianAiSettings } from '../../common';
import { testConnection } from '../lib/llm';
import { dashboardsInstalled, installDashboards } from '../lib/dashboards';
import { canManage, errorBody, migrateIfNeeded, spacePrefix, userOf, whoOf, type Svc } from './helpers';

const use = { authz: { requiredPrivileges: [PRIV_USE] } };
const manage = { authz: { requiredPrivileges: [PRIV_MANAGE] } };

const MASKING_KEYS: Array<keyof TocharianAiSettings> = ['maskingEnabled', 'maskingContentScan'];
/** who may use read-write mode and what it may change */
const RW_CONTROL_KEYS: Array<keyof TocharianAiSettings> = ['readWriteRoles', 'readWriteChanges'];

const CONNECTION_KEYS = ['baseUrl', 'proxyUrl', 'extraHeaders'] as const;
function withoutConnections(settings: TocharianAiSettings): TocharianAiSettings {
  const strip = <T extends object>(o: T): T => {
    const c: any = { ...o };
    for (const k of CONNECTION_KEYS) if (k in c) c[k] = '';
    return c;
  };
  const out: any = strip(settings);
  if (Array.isArray(out.models)) out.models = out.models.map((m: any) => strip(m));
  return out;
}

export function registerAdminRoutes(router: IRouter, svc: Svc) {
  router.get({ path: `${API_BASE}/config`, validate: false, security: use } as any, async (ctx, req, res) => {
    const s = svc();
    await migrateIfNeeded(s, ctx);
    const settings = await s.settings.get();
    const manager = await canManage(s, req);
    const body: SettingsResponse = {
      // model endpoints, proxies and headers may carry credentials: only for administrators
      settings: manager ? settings : withoutConnections(settings),
      secret: await s.settings.secretStatus(settings),
      secrets: manager ? await s.settings.secretStatuses(settings) : {},
      choices: s.settings.choices(settings),
      status: {
        encryptionKeyConfigured: s.encryptionKeyConfigured,
        serviceKeyConfigured: Boolean(s.config.serviceApiKey),
        profileIndex: s.config.profileIndex,
        auditDataStream: s.config.auditDataStream,
        esVersion: await s.esVersion(),
        pluginVersion: s.pluginVersion,
      },
      canManage: manager,
      license: await s.license.state(),
      readWrite: readWriteAccess(settings, (await whoOf(ctx)).roles),
    };
    return res.ok({ body });
  });

  router.put(
    { path: `${API_BASE}/config`, validate: { body: schema.recordOf(schema.string(), schema.any()) }, security: manage } as any,
    async (ctx, req, res) => {
      const s = svc();
      const before = await s.settings.get();
      const lic = await s.license.state();
      const next = { ...(req.body as Partial<TocharianAiSettings>) };
      // masking can only be changed while the license is active; an expired license keeps the last rules
      if (!lic.features.includes('masking')) for (const k of MASKING_KEYS) delete (next as any)[k];
      // the read-write controls too: without a license the last restrictions stay, and can only be lifted
      if (!lic.features.includes('rw')) {
        for (const k of RW_CONTROL_KEYS) {
          const v = (next as any)[k];
          const lifts = k === 'readWriteRoles' ? Array.isArray(v) && v.length === 0 : Array.isArray(v) && CHANGE_AREAS.every((a) => v.includes(a));
          if (!lifts) delete (next as any)[k];
        }
      }
      const after = await s.settings.save(next);
      const changed = Object.keys(after).filter((k) => JSON.stringify((after as any)[k]) !== JSON.stringify((before as any)[k]));
      await s.audit.log({ action: 'settings_change', user: await userOf(ctx), space: s.spaceOf(req), detail: changed.join(',') }, after);
      return res.ok({
        body: { settings: after, secret: await s.settings.secretStatus(after), secrets: await s.settings.secretStatuses(after), choices: s.settings.choices(after) },
      });
    }
  );

  router.put(
    {
      path: `${API_BASE}/secret`,
      validate: { body: schema.object({ apiKey: schema.string({ minLength: 1, maxLength: 4096 }), modelId: schema.maybe(schema.string({ maxLength: 64 })) }) },
      security: manage,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      if (!s.encryptionKeyConfigured) {
        return res.badRequest({ body: { message: 'xpack.encryptedSavedObjects.encryptionKey is not set in kibana.yml; secrets cannot be stored.' } });
      }
      const core = await ctx.core;
      const encClient = core.savedObjects.getClient({ includedHiddenTypes: [SO_SECRET], excludedExtensions: ['security'] } as any);
      const current = await s.settings.get();
      const modelId = (req.body as any).modelId || current.defaultModelId;
      if (!current.models.some((m) => m.id === modelId)) return res.badRequest({ body: { message: 'Save the model first, then its API key.' } });
      try {
        await s.settings.setSecret(modelId, (req.body as any).apiKey, encClient);
      } catch (e: any) {
        s.logger.error(`tocharian-ai: saving the model API key failed: ${e?.message}`);
        return res.customError({ statusCode: 500, body: { message: `Saving the API key failed: ${e?.message}` } });
      }
      const settings = await s.settings.get();
      await s.audit.log({ action: 'secret_change', user: await userOf(ctx), space: s.spaceOf(req), detail: `model API key replaced (${modelId})` }, settings);
      return res.ok({ body: { secret: await s.settings.secretStatus(settings, modelId), secrets: await s.settings.secretStatuses(settings) } });
    }
  );

  const modelQuery = { query: schema.object({ modelId: schema.maybe(schema.string({ maxLength: 64 })) }) };

  router.delete({ path: `${API_BASE}/secret`, validate: modelQuery, security: manage } as any, async (ctx, req, res) => {
    const s = svc();
    const current = await s.settings.get();
    const modelId = (req.query as any).modelId || current.defaultModelId;
    await s.settings.clearSecret(modelId);
    const settings = await s.settings.get();
    await s.audit.log({ action: 'secret_change', user: await userOf(ctx), space: s.spaceOf(req), detail: `model API key removed (${modelId})` }, settings);
    return res.ok({ body: { secret: await s.settings.secretStatus(settings, modelId), secrets: await s.settings.secretStatuses(settings) } });
  });

  router.post({ path: `${API_BASE}/test_connection`, validate: modelQuery, security: manage } as any, async (ctx, req, res) => {
    const s = svc();
    const stored = await s.settings.get();
    const modelId = (req.query as any).modelId || stored.defaultModelId;
    const settings = s.settings.forModel(stored, modelId);
    try {
      const r = await testConnection(settings, await s.settings.getApiKey(settings, modelId));
      return res.ok({ body: { ok: true, ...r } });
    } catch (e: any) {
      return res.ok({ body: { ok: false, message: e?.message ?? String(e) } });
    }
  });

  // ---------------- license ----------------
  router.get({ path: `${API_BASE}/license`, validate: false, security: use } as any, async (ctx, req, res) => {
    return res.ok({ body: await svc().license.state() });
  });

  router.put(
    { path: `${API_BASE}/license`, validate: { body: schema.object({ license: schema.any() }) }, security: manage } as any,
    async (ctx, req, res) => {
      const s = svc();
      try {
        const state = await s.license.install((req.body as any).license);
        await s.audit.log(
          { action: 'license_change', user: await userOf(ctx), space: s.spaceOf(req), detail: `installed ${state.licenseId} for ${state.issuedTo} (${state.type}, ${state.status})` },
          await s.settings.get()
        );
        return res.ok({ body: state });
      } catch (e: any) {
        return res.badRequest({ body: { message: e?.message ?? String(e) } });
      }
    }
  );

  /** Starts the built-in 30-day trial (once per Elasticsearch cluster). */
  router.post({ path: `${API_BASE}/license/trial`, validate: false, security: manage } as any, async (ctx, req, res) => {
    const s = svc();
    try {
      const state = await s.license.startTrial();
      await s.audit.log({ action: 'license_change', user: await userOf(ctx), space: s.spaceOf(req), detail: `trial started, ends ${state.expiresAt}` }, await s.settings.get());
      return res.ok({ body: state });
    } catch (e: any) {
      return res.badRequest({ body: { message: e?.message ?? String(e) } });
    }
  });

  router.delete({ path: `${API_BASE}/license`, validate: false, security: manage } as any, async (ctx, req, res) => {
    const s = svc();
    await s.license.remove();
    await s.audit.log({ action: 'license_change', user: await userOf(ctx), space: s.spaceOf(req), detail: 'removed' }, await s.settings.get());
    return res.ok({ body: await s.license.state() });
  });

  /** Usage report the customer can send to Tocharian when renewing; nothing is sent automatically. */
  router.get({ path: `${API_BASE}/license/report`, validate: false, security: manage } as any, async (ctx, req, res) => {
    const s = svc();
    const lic = await s.license.state();
    let usage: Record<string, unknown> = {};
    try {
      const r: any = await s.store.search({
        index: s.config.auditDataStream,
        size: 0,
        ignore_unavailable: true,
        query: { bool: { filter: [{ range: { '@timestamp': { gte: 'now-30d' } } }, { term: { 'event.action': 'tocharian_ai.ask' } }] } },
        aggs: {
          users: { cardinality: { field: 'user.name' } },
          spaces: { cardinality: { field: 'kibana.space_id' } },
          kinds: { terms: { field: 'tocharian_ai.kind', size: 5 } },
          tokens: { sum: { field: 'tocharian_ai.tokens.total' } },
          days: { date_histogram: { field: '@timestamp', calendar_interval: 'day', min_doc_count: 1 } },
        },
      } as any);
      usage = {
        period: 'last 30 days',
        questions: r.hits?.total?.value ?? 0,
        activeUsers: r.aggregations?.users?.value ?? 0,
        spaces: r.aggregations?.spaces?.value ?? 0,
        byKind: Object.fromEntries((r.aggregations?.kinds?.buckets ?? []).map((b: any) => [b.key, b.doc_count])),
        tokens: r.aggregations?.tokens?.value ?? 0,
        activeDays: r.aggregations?.days?.buckets?.length ?? 0,
      };
    } catch (e: any) {
      usage = { error: `audit data not readable: ${errorBody(e).message}` };
    }
    return res.ok({
      body: {
        generatedAt: new Date().toISOString(),
        product: 'Tocharian AI for Kibana',
        pluginVersion: s.pluginVersion,
        elasticsearch: { version: await s.esVersion(), clusterUuid: await s.clusterUuid() },
        license: { id: lic.licenseId, issuedTo: lic.issuedTo, type: lic.type, status: lic.status, expiresAt: lic.expiresAt, seats: lic.seats },
        usage,
      },
    });
  });

  // ---------------- dashboards ----------------
  router.get({ path: `${API_BASE}/dashboards`, validate: false, security: use } as any, async (ctx, req, res) => {
    const s = svc();
    const core = await ctx.core;
    const prefix = spacePrefix(s.spaceOf(req));
    return res.ok({
      body: {
        installed: await dashboardsInstalled(core.savedObjects.client),
        audit: `${prefix}/app/dashboards#/view/tocharian-ai-audit-dashboard`,
        usage: `${prefix}/app/dashboards#/view/tocharian-ai-usage-dashboard`,
      },
    });
  });

  router.post(
    {
      path: `${API_BASE}/dashboards/install`,
      validate: { body: schema.object({ lang: schema.maybe(schema.oneOf([schema.literal('zh'), schema.literal('en')])) }) },
      security: manage,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      if (!(await s.license.has('dashboards'))) return res.forbidden({ body: { message: 'The built-in dashboards need a Tocharian AI license.' } });
      const core = await ctx.core;
      const space = s.spaceOf(req);
      try {
        const settings = await s.settings.get();
        // make sure the data stream and its mapping exist, so the data view has fields
        await s.audit.ensureReady();
        const urls = await installDashboards(core.savedObjects.client, s.config.auditDataStream, 'en', spacePrefix(space));
        await s.audit.log({ action: 'dashboards_install', user: await userOf(ctx), space, detail: 'audit, usage' }, settings);
        return res.ok({ body: { installed: true, ...urls } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  router.get({ path: `${API_BASE}/migration`, validate: false, security: manage } as any, async (ctx, req, res) => {
    const s = svc();
    await migrateIfNeeded(s, ctx);
    return res.ok({ body: s.migration.status });
  });
}
