/*
 * Public HTTP API for automation: an alerting rule (webhook connector), an
 * Elastic Workflow or any script can start an investigation and fetch the
 * result. Authentication and privileges are Kibana's (basic auth or API key;
 * the Tocharian AI "read" feature privilege), and the run uses the caller's
 * Elasticsearch privileges.
 *
 *   POST /api/tocharian_ai/investigations   { question, context?, lang?, deep?, wait? }
 *   GET  /api/tocharian_ai/investigations/{id}
 */
import { schema } from '@kbn/config-schema';
import type { IRouter } from '@kbn/core/server';
import { PRIV_USE, type Evidence } from '../../common';
import { errorBody, RunBusyError, settleStaleRun, startRun, whoOf, type Svc } from './helpers';
import type { StoredConversation } from '../lib/conversations';

const use = { authz: { requiredPrivileges: [PRIV_USE] } };
const BASE = '/api/tocharian_ai/investigations';

/** Public view of an investigation (also used by the Workflows step). */
export function investigationResult(conv: StoredConversation) {
  const answer = [...conv.messages].reverse().find((m) => m.role === 'assistant');
  const lastUser = [...conv.messages].reverse().find((m) => m.role === 'user');
  const run = conv.activeRun;
  const status = run?.status === 'running' ? 'running' : run?.status === 'interrupted' ? 'interrupted' : answer?.meta?.error ? 'error' : answer ? 'done' : 'running';
  const evidence = (answer?.evidenceIds ?? [])
    .map((id) => conv.evidence.find((e) => e.id === id))
    .filter(Boolean)
    .map((e) => {
      const ev = e as Evidence;
      return { id: ev.id, language: ev.language, dataset: ev.dataset, query: ev.query, hits: ev.hits, purpose: ev.purpose, timeFilter: ev.timeFilter };
    });
  return {
    id: conv.id,
    question: lastUser?.text,
    status,
    runId: run?.id ?? answer?.meta?.runId,
    answer: status === 'done' || status === 'error' ? answer?.text : undefined,
    evidence: status === 'done' ? evidence : undefined,
    pendingChanges: answer?.pendingWrites?.filter((w) => w.status === 'pending').map((w) => ({ id: w.id, kind: w.kind ?? 'index', summary: w.summary })),
    meta: answer?.meta,
    updatedAt: conv.updatedAt,
  };
}

export function registerApiRoutes(router: IRouter, svc: Svc) {
  router.post(
    {
      path: BASE,
      validate: {
        body: schema.object({
          question: schema.string({ minLength: 1, maxLength: 8000 }),
          /** continue an earlier investigation */
          id: schema.maybe(schema.string()),
          context: schema.maybe(schema.object({}, { unknowns: 'allow' })),
          lang: schema.maybe(schema.oneOf([schema.literal('zh'), schema.literal('en')])),
          /** more steps, structured report (default true) */
          deep: schema.boolean({ defaultValue: true }),
          /** seconds to wait for the answer (0 = return at once with status "running") */
          wait: schema.number({ min: 0, max: 300, defaultValue: 0 }),
          /** id of a model the user may pick (default model when left out) */
          model: schema.maybe(schema.string({ maxLength: 64 })),
          /** working mode (default: from the context's page, else data analysis) */
          skill: schema.maybe(schema.oneOf([schema.literal('auto'), schema.literal('security'), schema.literal('observability'), schema.literal('analysis'), schema.literal('platform')])),
        }),
      },
      security: use,
      options: { access: 'public', timeout: { idleSocket: 6 * 60_000 } },
    } as any,
    async (ctx, req, res) => {
      const s = svc();
      const b = req.body as any;
      try {
        const { run, conv } = await startRun(s, ctx, req, {
          conversationId: b.id,
          message: b.question,
          mode: 'ro',
          context: b.context,
          lang: 'en',
          kind: b.deep ? 'api' : 'chat',
          modelId: b.model,
          skill: b.skill,
        });
        if (b.wait > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, b.wait * 1000);
            const unsub = s.runs.subscribe(run.id, 0, (e) => {
              if (e.type === 'done') {
                clearTimeout(timer);
                setImmediate(() => unsub?.());
                resolve();
              }
            });
          });
        }
        const latest = (await s.conversations.get(conv.id, await whoOf(ctx), s.spaceOf(req))) ?? conv;
        return res.ok({ body: investigationResult(latest) });
      } catch (e: any) {
        if (e instanceof RunBusyError) return res.conflict({ body: { message: e.message } });
        return res.customError({ statusCode: 500, body: errorBody(e) });
      }
    }
  );

  router.get(
    { path: `${BASE}/{id}`, validate: { params: schema.object({ id: schema.string() }) }, security: use, options: { access: 'public' } } as any,
    async (ctx, req, res) => {
      const s = svc();
      const space = s.spaceOf(req);
      const conv = await s.conversations.get((req.params as any).id, await whoOf(ctx), space);
      if (!conv) return res.notFound({ body: { message: 'Investigation not found' } });
      await settleStaleRun(s, conv, space);
      return res.ok({ body: investigationResult(conv) });
    }
  );
}
