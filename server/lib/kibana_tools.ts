/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Kibana objects as tools: dashboards and other saved objects, alerts, rules
 * and cases. Everything runs through Kibana's own clients scoped to the
 * current user, so Kibana's privileges and audit logging apply unchanged.
 * Changes (cases, comments, rules) are only proposed here; they are executed
 * by executeAction() after the user confirms.
 */

import type { ElasticsearchClient, SavedObjectsClientContract } from '@kbn/core/server';
import type { Evidence, PendingWrite } from '../../common';
import type { Masker } from './masking';
import { executeDashboard } from './dashboard_builder';
import { executeKibanaWrite } from './kibana_write';

export interface KibanaCtx {
  so: SavedObjectsClientContract;
  es: ElasticsearchClient;
  /** "/s/<space>" or "" */
  spacePrefix: string;
  rules?: any;
  cases?: any;
  /** app the user is in, used to pick the cases owner */
  app?: string;
  /** connectors (rule actions, case push) */
  actions?: any;
  /** rule registry alerts client (status of non-security alerts) */
  rac?: any;
  /** Security app detection rules client */
  detectionRules?: any;
  /** user profiles (case and alert assignees) */
  userProfiles?: any;
  /** Kibana's HTTP API as the current user (read-only allow-list) */
  kibanaGet?: (pathAndQuery: string) => Promise<any>;
  /** the user's Kibana advanced settings */
  uiSettings?: any;
}

const TYPE_APP: Record<string, (id: string) => string> = {
  dashboard: (id) => `/app/dashboards#/view/${id}`,
  search: (id) => `/app/discover#/view/${id}`,
  lens: (id) => `/app/lens#/edit/${id}`,
  visualization: (id) => `/app/visualize#/edit/${id}`,
  'index-pattern': (id) => `/app/management/kibana/dataViews/dataView/${id}`,
};

export async function findObjects(k: KibanaCtx, args: any): Promise<string> {
  const types: string[] = (Array.isArray(args.types) && args.types.length ? args.types : ['dashboard', 'lens', 'visualization', 'search', 'index-pattern']).filter(
    (t: string) => t in TYPE_APP
  );
  const q = String(args.query ?? '').trim();
  const r = await k.so.find<any>({
    type: types,
    perPage: 25,
    ...(q ? { search: q.split(/\s+/).map((w) => `${w}*`).join(' '), searchFields: ['title', 'description'], defaultSearchOperator: 'AND' } : {}),
  } as any);
  if (!r.saved_objects.length) return q ? `No Kibana objects match "${q}".` : 'No Kibana objects found.';
  return [
    `${r.total} object(s)${r.total > r.saved_objects.length ? `, first ${r.saved_objects.length}` : ''}:`,
    ...r.saved_objects.map(
      (o) => `- [${o.type}] ${o.attributes?.title ?? o.attributes?.name ?? o.id} (id ${o.id})${o.attributes?.description ? ` — ${String(o.attributes.description).slice(0, 120)}` : ''} → ${k.spacePrefix}${TYPE_APP[o.type]?.(o.id) ?? ''}`
    ),
  ].join('\n');
}

export async function describeDashboard(k: KibanaCtx, args: any): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Missing parameter "id" (find it with kibana_find_objects).';
  const d = await k.so.get<any>('dashboard', id);
  const panels: any[] = JSON.parse(d.attributes?.panelsJSON ?? '[]');
  const refs: any[] = d.references ?? [];
  const byRef = panels.map((p) => (p.panelRefName ? refs.find((r) => r.name === p.panelRefName || r.name === `${p.panelIndex}:${p.panelRefName}`) : undefined)).filter(Boolean);
  const loaded = new Map<string, any>();
  if (byRef.length) {
    const r = await k.so.bulkGet<any>(byRef.map((x: any) => ({ type: x.type, id: x.id })));
    for (const o of r.saved_objects as any[]) if (!o.error) loaded.set(`${o.type}:${o.id}`, o);
  }
  const dvIds = new Set<string>();
  for (const r of refs) if (r.type === 'index-pattern') dvIds.add(r.id);
  for (const o of loaded.values()) for (const r of o.references ?? []) if (r.type === 'index-pattern') dvIds.add(r.id);
  const dvTitles = new Map<string, string>();
  if (dvIds.size) {
    const r = await k.so.bulkGet<any>([...dvIds].map((x) => ({ type: 'index-pattern', id: x })));
    for (const o of r.saved_objects as any[]) if (!o.error) dvTitles.set(o.id, o.attributes?.title);
  }
  const lines = panels.slice(0, 40).map((p) => {
    const ref = p.panelRefName ? refs.find((r) => r.name === p.panelRefName || r.name === `${p.panelIndex}:${p.panelRefName}`) : undefined;
    const o = ref ? loaded.get(`${ref.type}:${ref.id}`) : undefined;
    const attrs = p.embeddableConfig?.attributes ?? o?.attributes ?? {};
    const title = p.title ?? p.embeddableConfig?.title ?? attrs.title ?? '(untitled)';
    const own = (o?.references ?? attrs.references ?? []).filter((r: any) => r.type === 'index-pattern').map((r: any) => dvTitles.get(r.id)).filter(Boolean);
    const prefixed = refs.filter((r) => r.type === 'index-pattern' && String(r.name).startsWith(`${p.panelIndex}:`)).map((r) => dvTitles.get(r.id));
    const sources = [...new Set([...own, ...prefixed].filter(Boolean))];
    const esql = attrs.state?.query?.esql ?? Object.values<any>(attrs.state?.datasourceStates?.textBased?.layers ?? {})[0]?.query?.esql;
    return `- ${title} [${p.type}${attrs.visualizationType ? `/${attrs.visualizationType}` : ''}]${sources.length ? ` on ${sources.join(', ')}` : ''}${esql ? ` ES|QL: ${esql}` : ''}`;
  });
  return [
    `Dashboard "${d.attributes?.title}" (id ${id}) → ${k.spacePrefix}${TYPE_APP.dashboard(id)}`,
    d.attributes?.description ? `Description: ${d.attributes.description}` : '',
    `Data sources: ${[...dvTitles.values()].join(', ') || 'none'}`,
    `Panels (${panels.length}):`,
    ...lines,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Alerts are documents in the .alerts-* indices: read with the user's Elasticsearch privileges. */
export async function searchAlerts(
  k: KibanaCtx,
  args: any,
  evId: () => string,
  mask?: Masker
): Promise<{ ok: boolean; content: string; evidence?: Evidence }> {
  const started = Date.now();
  const since = String(args.since ?? '24h').replace(/^now-/, '');
  const filter: any[] = [{ range: { '@timestamp': { gte: `now-${since}` } } }];
  if (args.status) filter.push({ term: { 'kibana.alert.status': String(args.status) } });
  if (args.rule) filter.push({ match_phrase: { 'kibana.alert.rule.name': String(args.rule) } });
  if (args.severity) filter.push({ term: { 'kibana.alert.severity': String(args.severity) } });
  const body = {
    size: Math.min(Number(args.size ?? 10), 50),
    sort: [{ '@timestamp': 'desc' }],
    query: { bool: { filter } },
    _source: ['@timestamp', 'kibana.alert.rule.name', 'kibana.alert.severity', 'kibana.alert.status', 'kibana.alert.workflow_status', 'kibana.alert.reason', 'host.name', 'user.name', 'source.ip', 'destination.ip'],
    aggs: {
      by_rule: { terms: { field: 'kibana.alert.rule.name', size: 15 }, aggs: { sev: { terms: { field: 'kibana.alert.severity', size: 4 } } } },
      by_status: { terms: { field: 'kibana.alert.workflow_status', size: 5 } },
    },
  };
  let res: any;
  try {
    res = await k.es.search({ index: '.alerts-*', expand_wildcards: ['open', 'hidden'], ignore_unavailable: true, allow_no_indices: true, track_total_hits: true, ...body } as any);
  } catch (e: any) {
    return { ok: false, content: `Cannot read alerts: ${e?.meta?.body?.error?.reason ?? e?.message}` };
  }
  const total = res.hits?.total?.value ?? 0;
  const docs = (res.hits?.hits ?? []).map((h: any) => ({ _index: h._index, _id: h._id, ...h._source }));
  const id = evId();
  const evidence: Evidence = {
    id,
    kind: 'dsl',
    purpose: args.purpose ?? 'alerts',
    dataset: '.alerts-*',
    query: `GET .alerts-*/_search\n${JSON.stringify(body, null, 2)}`,
    language: 'Query DSL',
    hits: total,
    docs,
    aggregations: res.aggregations,
    source: 'Kibana alerts',
    durationMs: Date.now() - started,
    ts: new Date().toISOString(),
  };
  const shown = mask ? docs.slice(0, 10).map((d: any) => mask.maskDoc(d)) : docs.slice(0, 10);
  const byRule = (res.aggregations?.by_rule?.buckets ?? [])
    .map((b: any) => `${b.key}: ${b.doc_count} (${(b.sev?.buckets ?? []).map((s: any) => `${s.key} ${s.doc_count}`).join(', ')})`)
    .join('; ');
  const byStatus = (res.aggregations?.by_status?.buckets ?? []).map((b: any) => `${b.key} ${b.doc_count}`).join(', ');
  return {
    ok: true,
    evidence,
    content: [
      `Evidence ${id}: ${total} alert(s) in the last ${since}${args.status ? ` with status ${args.status}` : ''}.`,
      byRule ? `By rule: ${byRule}` : '',
      byStatus ? `Workflow status: ${byStatus}` : '',
      shown.length ? `Latest: ${JSON.stringify(shown).slice(0, 5000)}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

export async function listRules(k: KibanaCtx, args: any): Promise<string> {
  if (!k.rules) return 'Alerting rules are not available in this Kibana.';
  const r = await k.rules.find({
    options: { perPage: 50, page: 1, sortField: 'name', sortOrder: 'asc', ...(args.search ? { search: String(args.search), searchFields: ['name', 'tags'] } : {}) },
  });
  const items = (r.data ?? []).filter((x: any) => !args.enabledOnly || x.enabled);
  if (!items.length) return 'No alerting rules found.';
  return [
    `${r.total} rule(s):`,
    ...items.slice(0, 50).map(
      (x: any) =>
        `- ${x.name} (id ${x.id}) type ${x.alertTypeId ?? x.ruleTypeId}, ${x.enabled ? 'enabled' : 'disabled'}, every ${x.schedule?.interval}, last run ${x.lastRun?.outcome ?? x.executionStatus?.status ?? '-'}${x.tags?.length ? `, tags ${x.tags.join(',')}` : ''}`
    ),
  ].join('\n');
}

export async function listCases(k: KibanaCtx, args: any): Promise<string> {
  if (!k.cases) return 'Cases are not available in this Kibana.';
  const r = await k.cases.cases.search({
    perPage: 20,
    page: 1,
    sortField: 'createdAt',
    sortOrder: 'desc',
    ...(args.status ? { status: String(args.status) } : {}),
    ...(args.search ? { search: String(args.search) } : {}),
  });
  const items = r.cases ?? [];
  if (!items.length) return 'No cases found.';
  return [
    `${r.total} case(s):`,
    ...items.map(
      (c: any) =>
        `- "${c.title}" (id ${c.id}) ${c.status}, severity ${c.severity}, owner ${c.owner}, ${c.totalComment ?? 0} comment(s), created ${c.created_at} by ${c.created_by?.username ?? '-'} → ${caseLink(k, c.owner, c.id)}`
    ),
  ].join('\n');
}

function caseLink(k: KibanaCtx, owner: string, id: string) {
  const path =
    owner === 'securitySolution' ? `/app/security/cases/${id}` : owner === 'observability' ? `/app/observability/cases/${id}` : `/app/management/insightsAndAlerting/cases/${id}`;
  return `${k.spacePrefix}${path}`;
}

export function defaultCaseOwner(app?: string) {
  if (app?.startsWith('security')) return 'securitySolution';
  if (app?.startsWith('observability') || app === 'apm' || app === 'logs' || app === 'metrics') return 'observability';
  return 'cases';
}

// ---------------- proposals (nothing runs until the user confirms) ----------------

export function proposeCase(k: KibanaCtx, args: any): PendingWrite | string {
  const title = String(args.title ?? '').trim().slice(0, 160);
  const description = String(args.description ?? '').trim().slice(0, 30000);
  if (!title || !description) return 'title and description are required.';
  const owner = ['cases', 'securitySolution', 'observability'].includes(args.owner) ? args.owner : defaultCaseOwner(k.app);
  const severity = ['low', 'medium', 'high', 'critical'].includes(args.severity) ? args.severity : 'low';
  const tags = Array.isArray(args.tags) ? args.tags.map(String).slice(0, 10) : [];
  return {
    id: '',
    kind: 'case',
    index: '',
    documents: [],
    payload: { title, description, owner, severity, tags: [...new Set(['tocharian-ai', ...tags])] },
    summary: title,
    reason: args.reason,
    status: 'pending',
  };
}

export function proposeComment(args: any): PendingWrite | string {
  const caseId = String(args.caseId ?? args.case_id ?? '').trim();
  const comment = String(args.comment ?? '').trim().slice(0, 30000);
  if (!caseId || !comment) return 'caseId and comment are required.';
  return { id: '', kind: 'case_comment', index: '', documents: [], payload: { caseId, comment }, summary: comment.slice(0, 120), reason: args.reason, status: 'pending' };
}

export function proposeRule(args: any): PendingWrite | string {
  const name = String(args.name ?? '').trim().slice(0, 120);
  const esql = String(args.esql ?? args.query ?? '').trim();
  if (!name || !/^from\s/i.test(esql)) return 'name and an ES|QL query starting with FROM are required.';
  const interval = /^\d+[smhd]$/.test(String(args.interval ?? '')) ? String(args.interval) : '5m';
  const windowMin = Math.max(1, Math.min(Number(args.windowMinutes ?? 5), 1440));
  return {
    id: '',
    kind: 'rule',
    index: '',
    documents: [],
    payload: { name, esql, interval, windowMinutes: windowMin, timeField: String(args.timeField ?? '@timestamp') },
    summary: `${name} — ${esql.slice(0, 120)}`,
    reason: args.reason,
    status: 'pending',
  };
}

/** Runs a confirmed Kibana action as the current user. */
export async function executeAction(k: KibanaCtx, w: PendingWrite): Promise<{ result: string; link?: string }> {
  const p: any = w.payload ?? {};
  if (w.kind === 'dashboard') return executeDashboard(k.so, k.spacePrefix, p);
  if (w.kind !== 'case' && w.kind !== 'case_comment' && (w.kind !== 'rule' || p.v === 2)) return executeKibanaWrite(k, w);
  if (w.kind === 'case') {
    if (!k.cases) throw new Error('Cases are not available in this Kibana');
    const c = await k.cases.cases.create({
      title: p.title,
      description: p.description,
      tags: p.tags ?? [],
      severity: p.severity ?? 'low',
      owner: p.owner,
      connector: { id: 'none', name: 'none', type: '.none', fields: null },
      settings: { syncAlerts: false },
      assignees: [],
      customFields: [],
    });
    return { result: `Case created: ${c.title}`, link: caseLink(k, c.owner, c.id) };
  }
  if (w.kind === 'case_comment') {
    if (!k.cases) throw new Error('Cases are not available in this Kibana');
    const existing = await k.cases.cases.get({ id: p.caseId, includeComments: false });
    await k.cases.attachments.add({ caseId: p.caseId, comment: { type: 'user', comment: p.comment, owner: existing.owner } });
    return { result: `Comment added to "${existing.title}"`, link: caseLink(k, existing.owner, existing.id) };
  }
  if (w.kind === 'rule') {
    if (!k.rules) throw new Error('Alerting rules are not available in this Kibana');
    const r = await k.rules.create({
      data: {
        name: p.name,
        alertTypeId: '.es-query',
        consumer: 'stackAlerts',
        schedule: { interval: p.interval },
        tags: ['tocharian-ai'],
        enabled: true,
        actions: [],
        throttle: null,
        notifyWhen: null,
        params: {
          searchType: 'esqlQuery',
          esqlQuery: { esql: p.esql },
          timeField: p.timeField,
          timeWindowSize: p.windowMinutes,
          timeWindowUnit: 'm',
          threshold: [0],
          thresholdComparator: '>',
          size: 0,
          excludeHitsFromPreviousRun: true,
          aggType: 'count',
          groupBy: 'all',
        },
      },
    });
    return { result: `Rule created: ${r.name}`, link: `${k.spacePrefix}/app/management/insightsAndAlerting/triggersActions/rule/${r.id}` };
  }
  throw new Error(`Unknown action ${w.kind}`);
}
