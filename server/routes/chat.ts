import { PassThrough } from 'stream';
import { schema } from '@kbn/config-schema';
import type { IRouter } from '@kbn/core/server';
import { API_BASE, PRIV_USE, changeAreaOf, readWriteAccess } from '../../common';
import { executeAction, type KibanaCtx } from '../lib/kibana_tools';
import type { RunEvent } from '../lib/runs';
import { dashboardInsights } from '../lib/dashboard_insights';
import { pagePreview } from '../lib/agent';
import { Masker, newSalt, redactKnown } from '../lib/masking';
import { isConflict } from '../lib/conversations';
import { canManage, errorBody, kibanaCtx, migrateIfNeeded, personalScope, RunBusyError, settleStaleRun, startRun, whoOf, type Svc } from './helpers';

const use = { authz: { requiredPrivileges: [PRIV_USE] } };
const pageContextSchema = schema.maybe(schema.object({}, { unknowns: 'allow' }));
const NDJSON = { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', 'content-encoding': 'identity' };

/** an empty line this often keeps proxies (nginx: 60-300 s) from cutting the stream during a long model call */
export const KEEPALIVE_MS = 20_000;

/** Streams a run's events as NDJSON until it ends. A disconnecting client only stops listening. */
export function streamRun(subscribe: (l: (e: RunEvent, i: number) => void) => (() => void) | undefined, aborted$: any) {
  const stream = new PassThrough();
  let unsub: (() => void) | undefined;
  const keepalive = setInterval(() => {
    if (!stream.writableEnded) stream.write('\n');
  }, KEEPALIVE_MS);
  const close = () => {
    clearInterval(keepalive);
    unsub?.();
    if (!stream.writableEnded) stream.end();
  };
  unsub = subscribe((e, i) => {
    if (stream.writableEnded) return;
    stream.write(`${JSON.stringify({ ...e, seq: i })}\n`);
    if (e.type === 'done') setImmediate(close);
  });
  if (!unsub) {
    clearInterval(keepalive);
    stream.write(`${JSON.stringify({ type: 'detached' })}\n`);
    stream.end();
  }
  aborted$.subscribe(() => {
    clearInterval(keepalive);
    unsub?.();
  });
  return stream;
}

export function registerChatRoutes(router: IRouter, svc: Svc) {
  // pending changes being confirmed by this Kibana instance (a double click, two tabs)
  const confirming = new Set<string>();
  router.post(
    {
      path: `${API_BASE}/chat`,
      validate: {
        body: schema.object({
          conversationId: schema.maybe(schema.string()),
          message: schema.string({ minLength: 1, maxLength: 8000 }),
          mode: schema.oneOf([schema.literal('ro'), schema.literal('rw')], { defaultValue: 'ro' }),
          context: pageContextSchema,
          editAt: schema.maybe(schema.number({ min: 0 })),
          lang: schema.maybe(schema.oneOf([schema.literal('zh'), schema.literal('en')])),
          background: schema.boolean({ defaultValue: false }),
          modelId: schema.maybe(schema.string({ maxLength: 64 })),
          /** working mode for this question: auto (from the page) or one of the skills */
          skill: schema.maybe(schema.oneOf([schema.literal('auto'), schema.literal('security'), schema.literal('observability'), schema.literal('analysis'), schema.literal('platform')])),
        }),
      },
      security: use,
      options: { timeout: { idleSocket: 20 * 60_000 } },
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const b = req.body as any;
      try {
        const { run } = await startRun(s, ctx, req, { ...b, kind: b.background ? 'background' : 'chat' });
        const stream = streamRun((l) => s.runs.subscribe(run.id, 0, l), req.events.aborted$);
        return res.ok({ body: stream, headers: NDJSON });
      } catch (e: any) {
        if (e instanceof RunBusyError) return res.conflict({ body: { message: e.message } });
        s.logger.error(`tocharian-ai chat failed: ${e?.stack ?? e}`);
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  /** Re-attach to a run (after reload, from another page): replays from `from`, then live. */
  router.get(
    {
      path: `${API_BASE}/runs/{id}/events`,
      validate: { params: schema.object({ id: schema.string() }), query: schema.object({ conversationId: schema.string(), from: schema.number({ defaultValue: 0 }) }) },
      security: use,
      options: { timeout: { idleSocket: 20 * 60_000 } },
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const { id } = req.params as any;
      const q = req.query as any;
      const conv = await s.conversations.get(q.conversationId, await whoOf(ctx), s.spaceOf(req));
      if (!conv) return res.notFound();
      if (!s.runs.owns(id, conv.id)) {
        // not on this Kibana instance (or long finished): the client polls the conversation instead
        return res.ok({ body: `${JSON.stringify({ type: 'detached', run: conv.activeRun })}\n`, headers: NDJSON });
      }
      return res.ok({ body: streamRun((l) => s.runs.subscribe(id, q.from, l), req.events.aborted$), headers: NDJSON });
    }
  );

  router.post(
    { path: `${API_BASE}/runs/{id}/cancel`, validate: { params: schema.object({ id: schema.string() }), body: schema.object({ conversationId: schema.string() }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const conv = await s.conversations.get((req.body as any).conversationId, await whoOf(ctx), s.spaceOf(req));
      if (!conv || !s.runs.owns((req.params as any).id, conv.id)) return res.notFound();
      return res.ok({ body: { cancelled: s.runs.cancel((req.params as any).id) } });
    }
  );

  /** Re-runs the panels of a dashboard and reports noticeable changes (hint shown when the flyout opens on a dashboard). */
  router.post(
    {
      path: `${API_BASE}/dashboard/insights`,
      validate: {
        body: schema.object({
          dashboardId: schema.string({ maxLength: 200 }),
          timeRange: schema.maybe(schema.object({ from: schema.string({ maxLength: 100 }), to: schema.string({ maxLength: 100 }) })),
          query: schema.maybe(schema.string({ maxLength: 4000 })),
          filters: schema.maybe(schema.arrayOf(schema.object({}, { unknowns: 'allow' }), { maxSize: 40 })),
          timeBounds: schema.maybe(schema.object({ from: schema.string({ maxLength: 40 }), to: schema.string({ maxLength: 40 }) })),
          timeZone: schema.maybe(schema.string({ maxLength: 60 })),
          barTarget: schema.maybe(schema.number({ min: 1, max: 1000 })),
          esqlVariables: schema.maybe(schema.arrayOf(schema.object({ key: schema.string({ maxLength: 200 }), value: schema.any(), type: schema.maybe(schema.string({ maxLength: 40 })) }), { maxSize: 50 })),
        }),
      },
      security: use,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const b: any = req.body;
      try {
        const r = await dashboardInsights(
          { es: core.elasticsearch.client.asCurrentUser, so: core.savedObjects.client, logger: s.logger, user: (await whoOf(ctx)).key, space: s.spaceOf(req) },
          { dashboardId: b.dashboardId, timeRange: b.timeRange, timeBounds: b.timeBounds, timeZone: b.timeZone, barTarget: b.barTarget, query: b.query, filters: b.filters, esqlVariables: b.esqlVariables }
        );
        return res.ok({ body: r.insights });
      } catch (e: any) {
        return res.customError({ statusCode: e?.output?.statusCode ?? e?.statusCode ?? 500, body: errorBody(e) });
      }
    }
  );

  /** What the model would get about the page (no model call): the "What Tocharian AI sees" view and page tests. */
  router.post(
    { path: `${API_BASE}/page_context/preview`, validate: { body: schema.object({ context: schema.object({}, { unknowns: 'allow' }) }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const space = s.spaceOf(req);
      const settings = await s.settings.get();
      const lic = await s.license.state();
      const maskOn = settings.maskingEnabled && (lic.features.includes('masking') || lic.frozen.includes('masking'));
      const masker = new Masker({ enabled: maskOn, fieldRules: maskOn ? await s.profiles.sensitiveFields() : new Map(), contentScan: settings.maskingContentScan, salt: newSalt(), map: {} });
      try {
        const r = await pagePreview({
          es: core.elasticsearch.client.asCurrentUser,
          kibana: await kibanaCtx(s, ctx, req, space, (req.body as any).context?.app),
          page: (req.body as any).context,
          logger: s.logger,
          masker,
          user: (await whoOf(ctx)).key,
          space,
        });
        return res.ok({ body: r });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  /** Runs of this user still in progress (for the "finished" notification). */
  router.get({ path: `${API_BASE}/runs/active`, validate: false, security: use } as any, async (ctx, req, res) => {
    const s = svc();
    const space = s.spaceOf(req);
    const list = await s.conversations.running(await whoOf(ctx), space);
    const out = [];
    for (const c of list) {
      if (!c.run) continue;
      const settled = await settleStaleRun(s, { id: c.id, activeRun: c.run } as any, space);
      out.push({ conversationId: c.id, title: c.title, run: settled.activeRun });
    }
    return res.ok({ body: { runs: out } });
  });

  router.post(
    {
      path: `${API_BASE}/confirm_write`,
      validate: {
        body: schema.object({
          conversationId: schema.string(),
          writeId: schema.string(),
          decision: schema.oneOf([schema.literal('confirm'), schema.literal('cancel')]),
          documents: schema.maybe(schema.arrayOf(schema.object({}, { unknowns: 'allow' }))),
        }),
      },
      security: use,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const core = await ctx.core;
      const b = req.body as any;
      const who = await whoOf(ctx);
      const user = who.name;
      const space = s.spaceOf(req);
      const settings = await s.settings.get();
      const rwAccess = readWriteAccess(settings, who.roles);
      const lock = `${space}/${b.conversationId}/${b.writeId}`;
      if (confirming.has(lock)) return res.conflict({ body: { message: 'This change is already being confirmed' } });
      confirming.add(lock);
      try {
        const conv = await s.conversations.get(b.conversationId, who, space);
        const pw = conv?.messages.flatMap((m) => m.pendingWrites ?? []).find((w) => w.id === b.writeId);
        if (!conv || !pw) return res.notFound({ body: { message: 'Pending change not found' } });
        if (pw.status !== 'pending') return res.badRequest({ body: { message: `Already ${pw.status}` } });
        // claimed by a request on another Kibana instance (the claim ends after 10 minutes, e.g. after a crash)
        if (pw.claimedAt && Date.now() - Date.parse(pw.claimedAt) < 600_000) return res.conflict({ body: { message: 'This change is already being confirmed' } });
        // claim it: the save fails if another request changed the conversation since it was read
        pw.claimedAt = new Date().toISOString();
        try {
          await s.conversations.save(conv, space);
        } catch (e) {
          if (isConflict(e)) return res.conflict({ body: { message: 'The conversation changed meanwhile. Try again.' } });
          throw e;
        }
        const kind = pw.kind ?? 'index';
        const target = kind === 'index' ? pw.index : `${kind}:${pw.summary ?? ''}`.slice(0, 200);
        if (b.decision === 'cancel') {
          pw.status = 'cancelled';
          await s.audit.log({ action: 'write_cancelled', user, space, conversationId: conv.id, target }, settings);
        } else if (!rwAccess.allowed || !rwAccess.changes.includes(changeAreaOf(kind))) {
          pw.status = 'error';
          pw.result = !settings.allowReadWrite ? 'read-write disabled by the administrator' : 'not allowed by the read-write settings';
          await s.audit.log({ action: 'write_rejected', outcome: 'failure', user, space, conversationId: conv.id, target, detail: pw.result }, settings);
        } else if (kind === 'index') {
          const docs = b.documents ?? pw.documents;
          try {
            const ops = docs.flatMap((d: any) => [{ index: { _index: pw.index } }, d]);
            const r: any = await core.elasticsearch.client.asCurrentUser.bulk({ operations: ops, refresh: 'wait_for' } as any);
            const failed = r.items.filter((i: any) => i.index?.error);
            pw.status = failed.length ? 'error' : 'done';
            pw.result = failed.length ? `${failed.length} failed: ${failed[0].index.error.reason}` : `${docs.length}`;
            pw.documents = docs;
            await s.audit.log(
              { action: 'write_confirmed', outcome: failed.length ? 'failure' : 'success', user, space, conversationId: conv.id, target: pw.index, hits: docs.length - failed.length, detail: JSON.stringify(docs).slice(0, 1500) },
              settings
            );
          } catch (e: any) {
            pw.status = 'error';
            pw.result = errorBody(e).message;
            await s.audit.log({ action: 'write_confirmed', outcome: 'failure', user, space, conversationId: conv.id, target: pw.index, detail: pw.result }, settings);
          }
        } else {
          const k: KibanaCtx = await kibanaCtx(s, ctx, req, space);
          try {
            const r = await executeAction(k, pw);
            pw.status = 'done';
            pw.result = r.result;
            pw.link = r.link;
            await s.audit.log({ action: 'kibana_action', user, space, conversationId: conv.id, target, detail: `${r.result} ${r.link ?? ''}` }, settings);
          } catch (e: any) {
            pw.status = 'error';
            pw.result = e?.output?.payload?.message ?? errorBody(e).message;
            await s.audit.log({ action: 'kibana_action', outcome: 'failure', user, space, conversationId: conv.id, target, detail: pw.result }, settings);
          }
        }
        // the outcome goes onto the latest stored state (a run may have saved meanwhile)
        pw.claimedAt = undefined;
        await s.conversations.mutate(conv.id, who, space, (c) => {
          const w = c.messages.flatMap((m) => m.pendingWrites ?? []).find((x) => x.id === pw.id);
          if (w) Object.assign(w, pw);
        });
        return res.ok({ body: { write: pw } });
      } finally {
        confirming.delete(lock);
      }
    }
  );

  router.post(
    {
      path: `${API_BASE}/memory`,
      validate: {
        body: schema.object({
          conversationId: schema.string(),
          proposalId: schema.string(),
          decision: schema.oneOf([schema.literal('shared'), schema.literal('personal'), schema.literal('dismiss')]),
          text: schema.maybe(schema.string({ maxLength: 500 })),
        }),
      },
      security: use,
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const b = req.body as any;
      const who = await whoOf(ctx);
      const user = who.name;
      const space = s.spaceOf(req);
      const conv = await s.conversations.get(b.conversationId, who, space);
      const p = conv?.messages.flatMap((m) => m.proposals ?? []).find((x) => x.id === b.proposalId);
      if (!conv || !p) return res.notFound({ body: { message: 'Proposal not found' } });
      if (p.status !== 'pending') return res.badRequest({ body: { message: 'This proposal was already handled' } });
      // knowledge for everyone goes into every user's prompts: administrators only
      if (b.decision === 'shared' && !(await canManage(s, req))) return res.forbidden({ body: { message: 'Only an administrator can share knowledge with everyone. Save it for yourself instead.' } });
      // values masked in this conversation do not go into notes (see redactKnown)
      const text = redactKnown(b.text?.trim() || p.text, conv.maskMap ?? {});
      try {
        if (b.decision === 'dismiss') p.status = 'dismissed';
        else {
          const scope = b.decision === 'shared' ? 'global' : personalScope(who);
          if (b.decision === 'shared' && p.dataset && p.field) {
            await s.profiles.setField(p.dataset, p.field, text, 'learned', user);
          }
          await s.profiles.addNote({ text, dataset: p.dataset, scope, confidence: b.decision === 'shared' ? 'learned' : 'confirmed', createdBy: user, createdByKey: who.key, sessionId: conv.id });
          p.status = b.decision === 'shared' ? 'saved_shared' : 'saved_personal';
          p.text = text;
          const settings = await s.settings.get();
          await s.audit.log({ action: 'note_update', user, space, conversationId: conv.id, target: p.dataset, detail: `${scope}: ${text}` }, settings);
        }
        await s.conversations.mutate(conv.id, who, space, (c) => {
          const x = c.messages.flatMap((m) => m.proposals ?? []).find((y) => y.id === p.id);
          if (x) Object.assign(x, p);
        });
        return res.ok({ body: { proposal: p } });
      } catch (e: any) {
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  // ---------------- conversations ----------------
  router.get({ path: `${API_BASE}/conversations`, validate: false, security: use } as any, async (ctx, req, res) => {
    const s = svc();
    await migrateIfNeeded(s, ctx);
    return res.ok({ body: { conversations: await s.conversations.list(await whoOf(ctx), s.spaceOf(req)) } });
  });
  router.get(
    { path: `${API_BASE}/conversations/{id}`, validate: { params: schema.object({ id: schema.string() }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const space = s.spaceOf(req);
      const c = await s.conversations.get((req.params as any).id, await whoOf(ctx), space);
      if (!c) return res.notFound();
      await settleStaleRun(s, c, space);
      return res.ok({ body: s.conversations.toPublic(c) });
    }
  );
  router.delete(
    { path: `${API_BASE}/conversations/{id}`, validate: { params: schema.object({ id: schema.string() }) }, security: use } as any,
    async (ctx, req, res) => {
      const s = svc();
      const space = s.spaceOf(req);
      const who = await whoOf(ctx);
      const c = await s.conversations.get((req.params as any).id, who, space);
      if (c?.activeRun) s.runs.cancel(c.activeRun.id);
      // a run on another Kibana instance cannot be stopped from here; its final save skips a deleted conversation
      const ok = await s.conversations.delete((req.params as any).id, who, space);
      return ok ? res.ok({ body: { ok } }) : res.notFound();
    }
  );
}
