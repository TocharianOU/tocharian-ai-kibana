import { schema } from '@kbn/config-schema';
import type { IRouter } from '@kbn/core/server';
import { API_BASE, PRIV_MANAGE, PRIV_USE, SO_SECRET, readWriteAccess, type SettingsResponse, type TocharianAiSettings } from '../../common';
import { testConnection } from '../lib/llm';
import { dashboardsInstalled, installDashboards } from '../lib/dashboards';
import { canManage, errorBody, migrateIfNeeded, spacePrefix, userOf, whoOf, type Svc } from './helpers';

const use = { authz: { requiredPrivileges: [PRIV_USE] } };
const manage = { authz: { requiredPrivileges: [PRIV_MANAGE] } };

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
      readWrite: readWriteAccess(settings, (await whoOf(ctx)).roles),
    };
    return res.ok({ body });
  });

  router.put(
    { path: `${API_BASE}/config`, validate: { body: schema.recordOf(schema.string(), schema.any()) }, security: manage } as any,
    async (ctx, req, res) => {
      const s = svc();
      const before = await s.settings.get();
      const next = { ...(req.body as Partial<TocharianAiSettings>) };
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
