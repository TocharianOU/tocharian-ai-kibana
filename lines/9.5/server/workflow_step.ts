/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Server side of the Elastic Workflows step. It runs inside Kibana (no HTTP call back to Kibana,
 * so it works with self-signed certificates and without server.publicBaseUrl), as the user the
 * workflow runs as: their Elasticsearch privileges and the Tocharian AI feature privilege apply.
 * Durable start/poll: the engine keeps the investigation id between polls.
 */
import { z } from '@kbn/zod/v4';
import dateMath from '@kbn/datemath';
import moment from 'moment';
import type { KibanaRequest, RequestHandlerContext } from '@kbn/core/server';
import { PRIV_USE } from '../common';
import { buildQuestion, buildReport, investigateInput, investigateOutput, investigationPath, INVESTIGATE_STEP_ID, type InvestigateInput, type InvestigateOutput } from '../common/workflow_step';
import type { Services } from './plugin';
import { RunBusyError, settleStaleRun, startRun } from './routes/helpers';
import { investigationResult } from './routes/api';
import { whoFrom } from './lib/owner';

const state = z.object({
  id: z.string(),
  user: z.string(),
  /** owner key (see owner.ts); missing in the state of steps started by an earlier version */
  owner: z.string().optional(),
  space: z.string(),
  time: z.object({ from: z.string(), to: z.string() }).optional(),
});
type State = z.infer<typeof state>;

interface StepCtx {
  input: InvestigateInput;
  contextManager: { getFakeRequest(): KibanaRequest; getContext(): any };
  logger: { info(m: string): void; warn(m: string): void };
  abortSignal?: AbortSignal;
}

const fail = (m: string) => ({ error: new Error(`Tocharian AI: ${m}`) });

/** Date math in UTC (now/d is the UTC day, whatever the Kibana server's time zone); strings must be ISO. */
const utcMoment: any = (v?: any) => (typeof v === 'string' ? moment.utc(v, moment.ISO_8601, true) : moment.utc(v));
utcMoment.isMoment = moment.isMoment;

/**
 * The time_range input as absolute UTC times, fixed once when the step starts: every query of
 * the investigation, its evidence and the report then cover the same window, however long the
 * investigation takes or when a follow-up runs. Accepts Kibana date math (now-1h, now/d, rounded in UTC) and ISO times.
 */
export function resolveTimeRange(tr: { from: string; to: string }, now = new Date()): { from: string; to: string } {
  const opts = { forceNow: now, momentInstance: utcMoment };
  const from = dateMath.parse(tr.from, opts);
  const to = dateMath.parse(tr.to, { ...opts, roundUp: true });
  if (!from?.isValid()) throw new Error(`time_range.from "${tr.from}" is not a valid time (use e.g. now-1h or an ISO time)`);
  if (!to?.isValid()) throw new Error(`time_range.to "${tr.to}" is not a valid time (use e.g. now or an ISO time)`);
  if (from.valueOf() > to.valueOf()) throw new Error(`time_range.from (${from.toISOString()}) is after time_range.to (${to.toISOString()})`);
  return { from: from.toISOString(), to: to.toISOString() };
}

/** Who the workflow runs as: fake requests are not authenticated by Kibana, so ask Elasticsearch. */
async function whoAmI(s: Services, req: KibanaRequest): Promise<any> {
  const me: any = await s.core.elasticsearch.client.asScoped(req).asCurrentUser.security.authenticate();
  return { ...me, username: me?.username || 'anonymous' };
}

async function allowed(s: Services, req: KibanaRequest, space: string): Promise<boolean> {
  if (!s.security?.authz) return true;
  try {
    const r = await s.security.authz.checkPrivilegesWithRequest(req).atSpace(space, { kibana: [s.security.authz.actions.api.get(PRIV_USE)] });
    return Boolean(r.hasAllRequested);
  } catch {
    return false;
  }
}

/** The pieces of a route handler context that startRun uses, built for a fake request. */
function requestContext(s: Services, req: KibanaRequest, me: any): RequestHandlerContext {
  const so = s.core.savedObjects;
  const core = {
    security: { authc: { getCurrentUser: () => me } },
    savedObjects: { client: so.getScopedClient(req), getClient: (opts?: any) => so.getScopedClient(req, opts) },
    elasticsearch: { client: s.core.elasticsearch.client.asScoped(req) },
    uiSettings: { client: s.core.uiSettings.asScopedToClient(so.getScopedClient(req)) },
  };
  return { core: Promise.resolve(core) } as any;
}

/** Full link when Kibana knows its public address (server.publicBaseUrl), else a path. */
function linkTo(s: Services, space: string, id: string) {
  const base = (s.core.http.basePath.publicBaseUrl ?? '').replace(/\/$/, '');
  return `${base}${space && space !== 'default' ? `/s/${encodeURIComponent(space)}` : ''}${investigationPath(id)}`;
}

function outcome(s: Services, st: State, r: ReturnType<typeof investigationResult>) {
  const space = st.space;
  if (r.status === 'running') return undefined;
  if (r.status === 'done') {
    const evidence: InvestigateOutput['evidence'] = (r.evidence ?? []).map(({ timeFilter, ...e }: any) => ({
      ...e,
      ...(timeFilter ? { time_filter: timeFilter } : {}),
    }));
    const url = linkTo(s, space, r.id);
    const output: InvestigateOutput = {
      id: r.id,
      status: r.status,
      answer: r.answer ?? '',
      evidence,
      model: r.meta?.model,
      fallback: r.meta?.fallback,
      pending_changes: r.pendingChanges?.length ?? 0,
      time_range: st.time,
      url,
      report: buildReport(r.answer ?? '', evidence, url, st.time),
    };
    return { output };
  }
  return fail(r.status === 'interrupted' ? 'the investigation was interrupted (Kibana restarted)' : r.answer || 'the investigation failed');
}

export function investigateStep(svc: () => Services) {
  return {
    id: INVESTIGATE_STEP_ID,
    inputSchema: investigateInput,
    outputSchema: investigateOutput,
    stateSchema: state,
    start: async (ctx: StepCtx) => {
      const s = svc();
      const { input } = ctx;
      const req = ctx.contextManager.getFakeRequest();
      const space: string = ctx.contextManager.getContext()?.workflow?.spaceId || 'default';
      s.setSpace(req, space);
      let time: { from: string; to: string } | undefined;
      try {
        time = input.time_range ? resolveTimeRange(input.time_range) : undefined;
      } catch (e: any) {
        return fail(e.message);
      }
      let me: any;
      try {
        me = await whoAmI(s, req);
      } catch (e: any) {
        return fail(`cannot identify the workflow's user: ${e?.message ?? e}`);
      }
      const who = await whoFrom(me, s.core.elasticsearch.client.asScoped(req).asCurrentUser);
      const user = who.name;
      if (!(await allowed(s, req, space))) return fail(`user ${user} has no Tocharian AI privilege in space ${space}`);
      try {
        const { run, conv } = await startRun(s, requestContext(s, req, me), req, {
          conversationId: input.investigation_id,
          message: buildQuestion(input),
          mode: 'ro',
          context: time ? { app: 'workflows', appTitle: 'Workflows', timeRange: time, timeZone: 'UTC' } : { app: 'workflows', appTitle: 'Workflows' },
          lang: 'en',
          kind: input.deep === false ? 'chat' : 'api',
          modelId: input.model,
        });
        ctx.logger.info(`Tocharian AI investigation ${conv.id} started (run ${run.id}) for ${user} in ${space}`);
        return { state: { id: conv.id, user, owner: who.key, space, ...(time ? { time } : {}) } };
      } catch (e: any) {
        return fail(e instanceof RunBusyError ? e.message : e?.message ?? String(e));
      }
    },
    poll: async (ctx: StepCtx & { state?: State; attempt: number }) => {
      const st = ctx.state;
      if (!st) return fail('no investigation to wait for');
      const s = svc();
      try {
        // a step started by an earlier version knows the user name only: read-only match of old data
        const conv = await s.conversations.get(st.id, { name: st.user, key: st.owner ?? '' }, st.space);
        if (!conv) return fail(`investigation ${st.id} not found`);
        await settleStaleRun(s, conv, st.space);
        return outcome(s, st, investigationResult(conv)) ?? { state: st };
      } catch (e: any) {
        // a passing problem (e.g. Elasticsearch busy): keep waiting, the ceilings end the step eventually
        ctx.logger.warn(`Tocharian AI investigation ${st.id}: ${e?.message ?? e}`);
        return { state: st };
      }
    },
    policy: { strategy: 'fixed' as const, intervalMs: 4000 },
    // about 15 minutes in all; a deep investigation usually takes one or two
    ceilings: { maxAttempts: 225, maxWaitMs: 10_000 },
  };
}
