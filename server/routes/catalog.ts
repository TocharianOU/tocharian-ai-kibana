import { schema } from '@kbn/config-schema';
import type { IRouter } from '@kbn/core/server';
import { API_BASE, PRIV_MANAGE, PRIV_USE, type DatasetSummary } from '../../common';
import { canManage, dataViewNames, errorBody, personalScope, scopesFor, userOf, whoOf, type Svc } from './helpers';

const use = { authz: { requiredPrivileges: [PRIV_USE] } };
const manage = { authz: { requiredPrivileges: [PRIV_MANAGE] } };

export function registerCatalogRoutes(router: IRouter, svc: Svc) {
  // ---------------- catalog ----------------
  router.get(
    { path: `${API_BASE}/catalog`, validate: { query: schema.object({ refresh: schema.maybe(schema.boolean()) }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const es = core.elasticsearch.client.asCurrentUser;
      const who = await whoOf(ctx);
      const user = who.name;
      const space = s.spaceOf(req);
      try {
        const listed = await s.profiles.listDatasets(es, `${who.key}@${space}`, Boolean((req.query as any).refresh));
        const readable = await s.profiles.filterReadable(es, listed.map((d) => d.id));
        const summaries = await s.profiles.summaries();
        const datasets: DatasetSummary[] = listed.filter((d) => readable.has(d.id)).map((d) => s.profiles.toSummary(d, summaries.get(d.id)));
        const notes = (await s.profiles.notes(scopesFor(who, space))).filter((n) => !n.dataset || readable.has(n.dataset));
        // personal notes of an earlier version (keyed by user name) become this user's
        for (const n of notes) {
          if (n.scope === `user:${user}` && n.scope !== personalScope(who)) {
            n.scope = personalScope(who);
            await s.profiles.updateNote(n.id, { scope: n.scope }).catch(() => undefined);
          }
        }
        return res.ok({ body: { datasets, notes, canManage: await canManage(s, req), user } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  router.get(
    { path: `${API_BASE}/catalog/dataset`, validate: { query: schema.object({ id: schema.string(), scan: schema.maybe(schema.boolean()) }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const es = core.elasticsearch.client.asCurrentUser;
      const who = await whoOf(ctx);
      const user = who.name;
      const space = s.spaceOf(req);
      const q = req.query as any;
      try {
        const ds = await s.profiles.resolveDataset(es, `${who.key}@${space}`, q.id);
        if (!ds) return res.notFound({ body: { message: `No dataset for ${q.id}` } });
        const readable = await s.profiles.filterReadable(es, [ds.id]);
        if (!readable.has(ds.id)) return res.forbidden({ body: { message: 'No read privilege for this dataset' } });
        const viewer = { es, owner: who.key };
        let profile = await s.profiles.getProfile(ds.id, ds, scopesFor(who, space), viewer);
        if (!profile || q.scan) {
          await s.profiles.scan(es, ds, { dataViewNames: await dataViewNames(ctx, space)(), user });
          profile = await s.profiles.getProfile(ds.id, ds, scopesFor(who, space), viewer);
        }
        return res.ok({ body: { profile, canManage: await canManage(s, req), resolvedFrom: q.id, user } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  const scanning = new Set<string>();
  router.post(
    { path: `${API_BASE}/catalog/scan_all`, validate: { body: schema.object({ onlyMissing: schema.boolean({ defaultValue: true }) }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const es = core.elasticsearch.client.asCurrentUser;
      const who = await whoOf(ctx);
      const user = who.name;
      const space = s.spaceOf(req);
      const key = `${who.key}@${space}`;
      if (scanning.has(key)) return res.ok({ body: { started: false, message: 'already running' } });
      const listed = await s.profiles.listDatasets(es, key, true);
      const readable = await s.profiles.filterReadable(es, listed.map((d) => d.id));
      const summaries = await s.profiles.summaries();
      const todo = listed.filter((d) => readable.has(d.id) && (!(req.body as any).onlyMissing || !summaries.get(d.id)));
      scanning.add(key);
      const names = await dataViewNames(ctx, space)();
      (async () => {
        const t = Date.now();
        let ok = 0;
        for (let i = 0; i < todo.length; i += 3) {
          await Promise.all(
            todo.slice(i, i + 3).map((d) =>
              s.profiles
                .scan(es, d, { dataViewNames: names, user })
                .then(() => ok++)
                .catch((e) => s.logger.debug(`tocharian-ai scan ${d.id}: ${e?.message}`))
            )
          );
        }
        scanning.delete(key);
        const settings = await s.settings.get();
        await s.audit.log({ action: 'scan', user, space, detail: `${ok}/${todo.length} datasets`, durationMs: Date.now() - t }, settings);
      })();
      return res.ok({ body: { started: true, count: todo.length } });
    }
  );

  router.put(
    {
      path: `${API_BASE}/catalog/field`,
      validate: { body: schema.object({ dataset: schema.string(), field: schema.string(), meaning: schema.string({ maxLength: 1000 }), confirm: schema.boolean({ defaultValue: false }) }) },
      security: use,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const b = req.body as any;
      const user = await userOf(ctx);
      const manageOk = await canManage(s, req);
      const confidence = b.confirm && manageOk ? 'confirmed' : 'learned';
      try {
        await s.profiles.setField(b.dataset, b.field, b.meaning, confidence, user);
        const settings = await s.settings.get();
        await s.audit.log({ action: 'profile_update', user, space: s.spaceOf(req), target: `${b.dataset}:${b.field}`, detail: `${confidence}: ${b.meaning}` }, settings);
        return res.ok({ body: { confidence, syncDataView: confidence === 'confirmed' && settings.syncDataViewDescriptions } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  router.put(
    { path: `${API_BASE}/catalog/description`, validate: { body: schema.object({ dataset: schema.string(), description: schema.string({ maxLength: 1000 }) }) }, security: manage } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const b = req.body as any;
      const es = core.elasticsearch.client.asCurrentUser;
      const user = await userOf(ctx);
      try {
        await s.profiles.setDescription(b.dataset, b.description, user);
        const settings = await s.settings.get();
        let metaSynced = false;
        if (settings.syncMappingMeta) {
          // writes _meta.description into the current mappings of the dataset (as the current user)
          const ds = await s.profiles.resolveDataset(es, `${(await whoOf(ctx)).key}@${s.spaceOf(req)}`, b.dataset);
          if (ds) {
            await es.indices.putMapping({ index: ds.pattern, _meta: { description: b.description }, expand_wildcards: ['open', 'hidden'] } as any);
            metaSynced = true;
          }
        }
        await s.audit.log({ action: 'profile_update', user, space: s.spaceOf(req), target: b.dataset, detail: `description${metaSynced ? ' (+_meta)' : ''}: ${b.description}` }, settings);
        return res.ok({ body: { ok: true, metaSynced } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  router.post(
    {
      path: `${API_BASE}/notes`,
      validate: { body: schema.object({ text: schema.string({ minLength: 1, maxLength: 500 }), dataset: schema.maybe(schema.string()), scope: schema.oneOf([schema.literal('global'), schema.literal('space'), schema.literal('personal')]) }) },
      security: use,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const b = req.body as any;
      const who = await whoOf(ctx);
      const user = who.name;
      const space = s.spaceOf(req);
      const manageOk = await canManage(s, req);
      // shared notes go into the prompts of every user (of the space): administrators only
      if (b.scope !== 'personal' && !manageOk) return res.forbidden({ body: { message: 'Only an administrator can add notes for everyone. Add a personal note instead.' } });
      const scope = b.scope === 'personal' ? personalScope(who) : b.scope === 'space' ? `space:${space}` : 'global';
      const id = await s.profiles.addNote({ text: b.text, dataset: b.dataset, scope, confidence: manageOk || b.scope === 'personal' ? 'confirmed' : 'learned', createdBy: user, createdByKey: who.key });
      await s.audit.log({ action: 'note_update', user, space, target: b.dataset, detail: `add ${scope}: ${b.text}` }, await s.settings.get());
      return res.ok({ body: { id } });
    }
  );

  router.put(
    {
      path: `${API_BASE}/notes/{id}`,
      validate: { params: schema.object({ id: schema.string() }), body: schema.object({ text: schema.maybe(schema.string({ maxLength: 500 })), confirm: schema.maybe(schema.boolean()) }) },
      security: manage,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const b = req.body as any;
      await s.profiles.updateNote((req.params as any).id, { ...(b.text ? { text: b.text } : {}), ...(b.confirm ? { confidence: 'confirmed' } : {}) });
      await s.audit.log({ action: 'note_update', user: await userOf(ctx), space: s.spaceOf(req), detail: `update ${(req.params as any).id}` }, await s.settings.get());
      return res.ok({ body: { ok: true } });
    }
  );

  router.delete(
    { path: `${API_BASE}/notes/{id}`, validate: { params: schema.object({ id: schema.string() }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const who = await whoOf(ctx);
      const user = who.name;
      const id = (req.params as any).id;
      const notes = await s.profiles.notes(scopesFor(who, s.spaceOf(req)));
      const note = notes.find((n) => n.id === id);
      if (!note) return res.notFound();
      // the author: by key; in notes of earlier versions by name
      const author = note.createdByKey ? note.createdByKey === who.key : note.createdBy === user;
      if (!author && !(await canManage(s, req))) return res.forbidden({ body: { message: 'Only the author or an administrator can delete this note' } });
      await s.profiles.deleteNote(id);
      await s.audit.log({ action: 'note_update', user, space: s.spaceOf(req), detail: `delete ${id}: ${note.text}` }, await s.settings.get());
      return res.ok({ body: { ok: true } });
    }
  );

  router.put(
    {
      path: `${API_BASE}/catalog/field_sensitivity`,
      validate: {
        body: schema.object({
          dataset: schema.string(),
          field: schema.string(),
          level: schema.oneOf([schema.literal('sensitive'), schema.literal('none')]),
          action: schema.oneOf([schema.literal('pseudonymize'), schema.literal('partial'), schema.literal('drop')], { defaultValue: 'pseudonymize' }),
        }),
      },
      security: manage,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      if (!(await s.license.has('masking'))) return res.forbidden({ body: { message: 'Masking rules need an active Tocharian AI license.' } });
      const b = req.body as any;
      const user = await userOf(ctx);
      try {
        await s.profiles.setSensitivity(b.dataset, b.field, b.level, b.action, user);
        await s.audit.log(
          { action: 'masking_update', user, space: s.spaceOf(req), target: `${b.dataset}:${b.field}`, detail: `${b.level}${b.level === 'sensitive' ? ` (${b.action})` : ''}` },
          await s.settings.get()
        );
        return res.ok({ body: { ok: true } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );
}
