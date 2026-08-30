/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Kibana changes beyond creating a case / comment / ES|QL rule: case updates,
 * alerts attached to cases, pushing cases to external systems, alert workflow
 * (status, tags, assignees), alerting rules of several types with actions,
 * security detection rules, and rule management. Each tool only builds a
 * proposal (checked against the current state, with a dry run where a query
 * is involved); execute*() runs it after the user confirms, with the user's
 * own Kibana clients.
 */

import { fromKueryExpression, toElasticsearchQuery } from '@kbn/es-query';
import type { PendingWrite } from '../../common';
import type { KibanaCtx } from './kibana_tools';

const str = (v: any, max = 500) => (v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim().slice(0, max));
const reason = (e: any) => e?.output?.payload?.message ?? e?.meta?.body?.error?.reason ?? e?.message ?? String(e);
const pending = (kind: PendingWrite['kind'], payload: any, summary: string, details: PendingWrite['details'], extra: Partial<PendingWrite> = {}): PendingWrite => ({
  id: '',
  kind,
  index: '',
  documents: [],
  payload,
  summary,
  details,
  status: 'pending',
  ...extra,
});
const caseLink = (k: KibanaCtx, owner: string, id: string) =>
  `${k.spacePrefix}${owner === 'securitySolution' ? `/app/security/cases/${id}` : owner === 'observability' ? `/app/observability/cases/${id}` : `/app/management/insightsAndAlerting/cases/${id}`}`;
const ruleLink = (k: KibanaCtx, id: string, typeId?: string) =>
  `${k.spacePrefix}${typeId?.startsWith('siem.') ? `/app/security/rules/id/${id}` : `/app/management/insightsAndAlerting/triggersActions/rule/${id}`}`;
const INTERVAL = /^\d+[smhd]$/;
const isSecurityIndex = (i: string) => /\.alerts-security|\.siem-signals/.test(i);

// ------------------------------------------------------------------ connectors (read)
export async function listConnectors(k: KibanaCtx): Promise<string> {
  if (!k.actions) return 'Connectors are not available in this Kibana.';
  const all: any[] = await k.actions.getAll();
  const usable = all.filter((c) => !c.isMissingSecrets && !c.isDeprecated);
  if (!usable.length) return 'No connectors are configured. Connectors (Slack, e-mail, webhooks…) are created by the user in Stack Management → Connectors.';
  return [`${usable.length} connector(s):`, ...usable.map((c) => `- ${c.name} (id ${c.id}, type ${c.actionTypeId})`)].join('\n');
}

/** Rule actions from {connectorId, message, subject?, to?}; parameters depend on the connector type. */
async function buildActions(k: KibanaCtx, input: any, group: string): Promise<{ actions: any[]; names: string[]; types: string[] } | string> {
  // accepted: [{connectorId, message…}], a single object, or connector names / ids as strings
  const list: any[] = (Array.isArray(input) ? input : input ? [input] : []).map((x: any) => (typeof x === 'string' ? { connectorId: x } : { ...x, connectorId: x?.connectorId ?? x?.connector ?? x?.connectorName ?? x?.id ?? x?.name }));
  if (!list.length) return { actions: [], names: [], types: [] };
  if (!k.actions) return 'Connectors are not available.';
  const all: any[] = await k.actions.getAll();
  const actions: any[] = [];
  const names: string[] = [];
  const types: string[] = [];
  for (const a of list.slice(0, 5)) {
    const c = all.find((x) => x.id === a?.connectorId || x.name === a?.connectorId);
    if (!c) return `Unknown connector "${a?.connectorId}" (call connectors_list).`;
    const msg = str(a.message, 5000) ?? 'Rule {{rule.name}} fired: {{context.message}}';
    let params: any;
    switch (c.actionTypeId) {
      case '.slack':
      case '.teams':
        params = { message: msg };
        break;
      case '.slack_api':
        if (!a.channel) return `Connector ${c.name} (Slack API) needs "channel".`;
        params = { subAction: 'postMessage', subActionParams: { channels: [String(a.channel)], text: msg } };
        break;
      case '.email':
        if (!Array.isArray(a.to) || !a.to.length) return `Connector ${c.name} (e-mail) needs "to" (addresses).`;
        params = { to: a.to.map(String), subject: str(a.subject, 200) ?? 'Alert: {{rule.name}}', message: msg };
        break;
      case '.webhook':
        params = { body: str(a.body, 10000) ?? JSON.stringify({ rule: '{{rule.name}}', message: '{{context.message}}', alerts: '{{alerts.new.count}}' }) };
        break;
      case '.server-log':
        params = { level: 'warn', message: msg };
        break;
      case '.pagerduty':
        params = { eventAction: 'trigger', summary: msg.slice(0, 1000), severity: 'warning' };
        break;
      default:
        return `Connector type ${c.actionTypeId} (${c.name}) is not supported for rule actions here; the user can add it in the rule editor.`;
    }
    actions.push({ id: c.id, group, params, frequency: { summary: false, notifyWhen: 'onActiveAlert', throttle: null } });
    names.push(`${c.name} (${c.actionTypeId})`);
    types.push(c.actionTypeId);
  }
  return { actions, names, types };
}

// ------------------------------------------------------------------ cases
async function profileUids(k: KibanaCtx, users: string[]): Promise<{ uids: Array<{ uid: string }>; missing: string[] }> {
  const uids: Array<{ uid: string }> = [];
  const missing: string[] = [];
  for (const u of users.slice(0, 10)) {
    const r: any[] = (await k.userProfiles?.suggest?.({ name: u, size: 5 }).catch(() => [])) ?? [];
    const hit = r.find((p) => p.user?.username === u) ?? (r.length === 1 ? r[0] : undefined);
    if (hit) uids.push({ uid: hit.uid });
    else missing.push(u);
  }
  return { uids, missing };
}

export async function proposeCaseUpdate(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  if (!k.cases) return 'Cases are not available.';
  const id = str(a.caseId ?? a.case_id);
  if (!id) return 'caseId is required (cases_list).';
  const c: any = await k.cases.cases.get({ id, includeComments: false }).catch((e: any) => reason(e));
  if (typeof c === 'string') return `Case ${id}: ${c}`;
  const ch: any = {};
  const details: Array<{ label: string; value: string }> = [{ label: 'Case', value: c.title }];
  if (str(a.title, 160) && a.title !== c.title) {
    ch.title = str(a.title, 160);
    details.push({ label: 'Title', value: `${c.title} → ${ch.title}` });
  }
  if (str(a.description, 30000)) {
    ch.description = str(a.description, 30000);
    details.push({ label: 'Description', value: 'replaced (below)' });
  }
  if (a.status) {
    if (!['open', 'in-progress', 'closed'].includes(a.status)) return 'status must be open, in-progress or closed.';
    if (a.status !== c.status) {
      ch.status = a.status;
      details.push({ label: 'Status', value: `${c.status} → ${a.status}` });
    }
  }
  if (a.severity) {
    if (!['low', 'medium', 'high', 'critical'].includes(a.severity)) return 'severity must be low, medium, high or critical.';
    if (a.severity !== c.severity) {
      ch.severity = a.severity;
      details.push({ label: 'Severity', value: `${c.severity} → ${a.severity}` });
    }
  }
  if (Array.isArray(a.addTags) || Array.isArray(a.removeTags) || Array.isArray(a.tags)) {
    let tags: string[] = Array.isArray(a.tags) ? a.tags.map(String) : [...(c.tags ?? [])];
    tags = [...new Set([...tags, ...(a.addTags ?? []).map(String)])].filter((t) => !(a.removeTags ?? []).includes(t)).slice(0, 50);
    ch.tags = tags;
    details.push({ label: 'Tags', value: `${(c.tags ?? []).join(', ') || '-'} → ${tags.join(', ') || '-'}` });
  }
  if (Array.isArray(a.assignees)) {
    const { uids, missing } = await profileUids(k, a.assignees.map(String));
    if (missing.length) return `Unknown user(s) for assignment: ${missing.join(', ')} (users must have logged in to Kibana at least once).`;
    ch.assignees = uids;
    details.push({ label: 'Assignees', value: a.assignees.join(', ') || '(none)' });
  }
  if (!Object.keys(ch).length) return 'Nothing to change.';
  return pending('case_update', { caseId: id, version: c.version, changes: ch }, `${c.title}: ${Object.keys(ch).join(', ')}`, details, {
    reason: a.reason,
    link: caseLink(k, c.owner, id),
    ...(ch.description ? { code: { language: 'markdown', text: ch.description } } : {}),
  });
}

/** Alerts by id, or by a filter (rule name, host, status, time) — read with the user's privileges. */
async function findAlerts(k: KibanaCtx, a: any, max: number): Promise<Array<{ id: string; index: string; rule?: { id?: string; name?: string } }> | string> {
  if (Array.isArray(a.alerts) && a.alerts.length) {
    const ids = a.alerts.map((x: any) => (typeof x === 'string' ? x : x?.id)).filter(Boolean).slice(0, max);
    const r: any = await k.es.search({ index: '.alerts-*', expand_wildcards: ['open', 'hidden'], ignore_unavailable: true, size: ids.length, query: { ids: { values: ids } }, _source: ['kibana.alert.rule.uuid', 'kibana.alert.rule.name'] } as any);
    const hits = r.hits?.hits ?? [];
    const missing = ids.filter((id: string) => !hits.some((h: any) => h._id === id));
    if (missing.length) return `Alert(s) not found or not readable: ${missing.slice(0, 5).join(', ')}`;
    return hits.map((h: any) => ({ id: h._id, index: h._index, rule: { id: h._source?.['kibana.alert.rule.uuid'] ?? h._source?.kibana?.alert?.rule?.uuid, name: h._source?.['kibana.alert.rule.name'] ?? h._source?.kibana?.alert?.rule?.name } }));
  }
  const f = a.filter ?? {};
  const filter: any[] = [{ range: { '@timestamp': { gte: `now-${String(f.since ?? '24h').replace(/^now-/, '')}` } } }];
  if (f.rule) filter.push({ match_phrase: { 'kibana.alert.rule.name': String(f.rule) } });
  if (f.ruleId) filter.push({ term: { 'kibana.alert.rule.uuid': String(f.ruleId) } });
  if (f.host) filter.push({ term: { 'host.name': String(f.host) } });
  if (f.user) filter.push({ term: { 'user.name': String(f.user) } });
  if (f.severity) filter.push({ term: { 'kibana.alert.severity': String(f.severity) } });
  if (f.status) filter.push({ term: { 'kibana.alert.workflow_status': String(f.status) } });
  if (filter.length === 1) return 'Give "alerts" (ids) or a "filter" with at least one of rule, ruleId, host, user, severity, status.';
  const r: any = await k.es.search({
    index: '.alerts-*',
    expand_wildcards: ['open', 'hidden'],
    ignore_unavailable: true,
    size: max,
    sort: [{ '@timestamp': 'desc' }],
    track_total_hits: true,
    query: { bool: { filter } },
    _source: ['kibana.alert.rule.uuid', 'kibana.alert.rule.name'],
  } as any);
  const total = r.hits?.total?.value ?? 0;
  if (!total) return 'No alerts match this filter.';
  if (total > max) return `${total} alerts match; at most ${max} can be changed at once. Narrow the filter (shorter "since", a rule or host).`;
  return (r.hits?.hits ?? []).map((h: any) => ({ id: h._id, index: h._index, rule: { id: h._source?.['kibana.alert.rule.uuid'], name: h._source?.['kibana.alert.rule.name'] } }));
}

export async function proposeCaseAlerts(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  if (!k.cases) return 'Cases are not available.';
  const id = str(a.caseId ?? a.case_id);
  if (!id) return 'caseId is required.';
  const c: any = await k.cases.cases.get({ id, includeComments: false }).catch((e: any) => reason(e));
  if (typeof c === 'string') return `Case ${id}: ${c}`;
  const alerts = await findAlerts(k, a, 100);
  if (typeof alerts === 'string') return alerts;
  const rules = [...new Set(alerts.map((x) => x.rule?.name).filter(Boolean))];
  return pending('case_alerts', { caseId: id, owner: c.owner, alerts }, `${alerts.length} alert(s) → ${c.title}`, [
    { label: 'Case', value: c.title },
    { label: 'Alerts', value: String(alerts.length) },
    { label: 'Rules', value: rules.slice(0, 8).join(', ') || '-' },
  ], { reason: a.reason, link: caseLink(k, c.owner, id) });
}

export async function proposeCasePush(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  if (!k.cases) return 'Cases are not available.';
  const id = str(a.caseId ?? a.case_id);
  if (!id) return 'caseId is required.';
  const c: any = await k.cases.cases.get({ id, includeComments: false }).catch((e: any) => reason(e));
  if (typeof c === 'string') return `Case ${id}: ${c}`;
  let connector = c.connector;
  if (a.connectorId) {
    const all: any[] = (await k.actions?.getAll()) ?? [];
    const x = all.find((y) => y.id === a.connectorId || y.name === a.connectorId);
    if (!x) return `Unknown connector "${a.connectorId}" (connectors_list).`;
    if (!/^\.(jira|servicenow|servicenow-sir|resilient|swimlane|cases-webhook|thehive)$/.test(x.actionTypeId)) return `${x.name} (${x.actionTypeId}) cannot receive cases; use a Jira, ServiceNow, IBM Resilient, Swimlane, TheHive or Webhook-Case connector.`;
    connector = { id: x.id, name: x.name, type: x.actionTypeId, fields: null };
  }
  if (!connector || connector.id === 'none') return 'The case has no external connector. Give "connectorId" (connectors_list) of a Jira, ServiceNow… connector.';
  return pending('case_push', { caseId: id, version: c.version, connector, changeConnector: Boolean(a.connectorId && a.connectorId !== c.connector?.id) }, `${c.title} → ${connector.name}`, [
    { label: 'Case', value: c.title },
    { label: 'Push to', value: `${connector.name} (${connector.type})` },
  ], { reason: a.reason, link: caseLink(k, c.owner, id) });
}

// ------------------------------------------------------------------ alerts
export async function proposeAlertsUpdate(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  const status = str(a.status);
  if (status && !['open', 'acknowledged', 'closed'].includes(status)) return 'status must be open, acknowledged or closed.';
  const addTags: string[] = Array.isArray(a.addTags) ? a.addTags.map(String).slice(0, 20) : [];
  const removeTags: string[] = Array.isArray(a.removeTags) ? a.removeTags.map(String).slice(0, 20) : [];
  let assignees: Array<{ uid: string }> | undefined;
  if (Array.isArray(a.assignees)) {
    const r = await profileUids(k, a.assignees.map(String));
    if (r.missing.length) return `Unknown user(s): ${r.missing.join(', ')}`;
    assignees = r.uids;
  }
  if (!status && !addTags.length && !removeTags.length && !assignees) return 'Give status, addTags, removeTags or assignees.';
  const alerts = await findAlerts(k, a, 500);
  if (typeof alerts === 'string') return alerts;
  const nonSecurity = alerts.filter((x) => !isSecurityIndex(x.index));
  if ((addTags.length || removeTags.length || assignees) && nonSecurity.length) return `Tags and assignees exist only on security alerts; ${nonSecurity.length} of the alerts are not security alerts. Change only the status for them.`;
  const rules = [...new Set(alerts.map((x) => x.rule?.name).filter(Boolean))];
  return pending(
    'alerts_update',
    { alerts: alerts.map((x) => ({ id: x.id, index: x.index })), status, addTags, removeTags, assignees, assigneeNames: a.assignees },
    `${alerts.length} alert(s)${status ? ` → ${status}` : ''}`,
    [
      { label: 'Alerts', value: String(alerts.length) },
      { label: 'Rules', value: rules.slice(0, 8).join(', ') || '-' },
      ...(status ? [{ label: 'Status', value: status }] : []),
      ...(addTags.length ? [{ label: 'Add tags', value: addTags.join(', ') }] : []),
      ...(removeTags.length ? [{ label: 'Remove tags', value: removeTags.join(', ') }] : []),
      ...(assignees ? [{ label: 'Assignees', value: (a.assignees as string[]).join(', ') || '(none)' }] : []),
    ],
    { reason: a.reason }
  );
}

// ------------------------------------------------------------------ rules: dry run
interface DryRun {
  text: string;
  windows?: number;
  firing?: number;
}

async function dryRunCount(k: KibanaCtx, index: string[], query: any, timeField: string, windowMin: number, comparator: string, threshold: number, metric?: { agg: string; field?: string }): Promise<DryRun> {
  const aggs: any = { w: { date_histogram: { field: timeField, fixed_interval: `${windowMin}m`, min_doc_count: 0, extended_bounds: { min: 'now-24h', max: 'now' } } } };
  if (metric && metric.agg !== 'count') aggs.w.aggs = { v: { [metric.agg === 'avg' ? 'avg' : metric.agg === 'cardinality' ? 'cardinality' : metric.agg]: { field: metric.field } } };
  const r: any = await k.es.search({ index, size: 0, ignore_unavailable: true, allow_no_indices: true, timeout: '15s', query: { bool: { filter: [query, { range: { [timeField]: { gte: 'now-24h' } } }] } }, aggs } as any, { requestTimeout: 20000 });
  const b: any[] = r.aggregations?.w?.buckets ?? [];
  const vals = b.map((x) => (metric && metric.agg !== 'count' ? x.v?.value ?? 0 : x.doc_count));
  const cmp = (v: number) => (comparator === '>' ? v > threshold : comparator === '>=' ? v >= threshold : comparator === '<' ? v < threshold : comparator === '<=' ? v <= threshold : v > threshold);
  const firing = vals.filter(cmp).length;
  return { windows: vals.length, firing, text: `Dry run on the last 24 hours: the condition was met in ${firing} of ${vals.length} ${windowMin}-minute windows.` };
}

function kqlOrDsl(a: any): any | string {
  if (a.kql !== undefined) {
    try {
      return a.kql ? toElasticsearchQuery(fromKueryExpression(String(a.kql))) : { match_all: {} };
    } catch (e: any) {
      return `invalid KQL: ${String(e?.message).split('\n')[0]}`;
    }
  }
  if (a.dsl) {
    try {
      const q = typeof a.dsl === 'string' ? JSON.parse(a.dsl) : a.dsl;
      return q.query ?? q;
    } catch {
      return 'dsl must be a JSON query';
    }
  }
  return { match_all: {} };
}

// ------------------------------------------------------------------ rules: create
export async function proposeRuleV2(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  if (!a.actions && (a.connectorId || a.connector || a.notify)) a.actions = [{ connectorId: a.connectorId ?? a.connector ?? a.notify, message: a.message }];
  if (!k.rules) return 'Alerting rules are not available.';
  const name = str(a.name, 120);
  if (!name) return 'name is required.';
  const type = String(a.type ?? (a.esql ? 'esql' : 'kql'));
  const interval = INTERVAL.test(String(a.interval ?? '')) ? String(a.interval) : '5m';
  const windowMin = Math.max(1, Math.min(Number(a.windowMinutes ?? 5), 1440));
  const tags = [...new Set(['tocharian-ai', ...(Array.isArray(a.tags) ? a.tags.map(String) : [])])].slice(0, 20);
  const comparator = ['>', '>=', '<', '<='].includes(a.comparator) ? a.comparator : '>';
  const threshold = Number.isFinite(Number(a.threshold)) ? Number(a.threshold) : 0;
  let ruleTypeId: string;
  let consumer = 'stackAlerts';
  let params: any;
  let group: string;
  let dry: DryRun = { text: '' };
  let code: PendingWrite['code'];

  if (type === 'esql') {
    const esql = str(a.esql, 10000);
    if (!esql || !/^from\s/i.test(esql)) return 'type esql needs "esql" starting with FROM.';
    const timeField = str(a.timeField) ?? '@timestamp';
    try {
      const now: any = await k.es.esql.query({ query: esql, format: 'json', filter: { range: { [timeField]: { gte: `now-${windowMin}m` } } } } as any, { requestTimeout: 20000 });
      const day: any = await k.es.esql.query({ query: esql, format: 'json', filter: { range: { [timeField]: { gte: 'now-24h' } } } } as any, { requestTimeout: 20000 });
      dry = { text: `Dry run: ${now.values?.length ?? 0} row(s) in the last ${windowMin} minutes (the rule would ${now.values?.length ? '' : 'not '}fire now); ${day.values?.length ?? 0} row(s) in the last 24 hours.` };
    } catch (e: any) {
      return `The ES|QL query fails: ${reason(e)}`;
    }
    ruleTypeId = '.es-query';
    group = 'query matched';
    params = { searchType: 'esqlQuery', esqlQuery: { esql }, timeField, timeWindowSize: windowMin, timeWindowUnit: 'm', threshold: [0], thresholdComparator: '>', size: 0, excludeHitsFromPreviousRun: true, aggType: 'count', groupBy: 'all' };
    code = { language: 'sql', text: esql };
  } else if (type === 'kql' || type === 'dsl') {
    const index: string[] = (Array.isArray(a.index) ? a.index : [a.index]).filter(Boolean).map(String);
    if (!index.length) return `type ${type} needs "index".`;
    const timeField = str(a.timeField) ?? '@timestamp';
    const q = kqlOrDsl(type === 'kql' ? { kql: a.kql ?? a.query ?? '' } : { dsl: a.dsl ?? a.query });
    if (typeof q === 'string') return q;
    try {
      dry = await dryRunCount(k, index, q, timeField, windowMin, comparator, threshold);
    } catch (e: any) {
      return `The query fails on ${index.join(',')}: ${reason(e)}`;
    }
    ruleTypeId = '.es-query';
    group = 'query matched';
    const groupBy = a.groupByField ? 'top' : 'all';
    params = {
      searchType: 'esQuery',
      esQuery: JSON.stringify({ query: q }),
      index,
      timeField,
      timeWindowSize: windowMin,
      timeWindowUnit: 'm',
      threshold: [threshold],
      thresholdComparator: comparator,
      size: 10,
      excludeHitsFromPreviousRun: true,
      aggType: 'count',
      groupBy,
      ...(a.groupByField ? { termField: String(a.groupByField), termSize: 10 } : {}),
    };
    code = { language: 'json', text: JSON.stringify({ index, query: q }, null, 2) };
  } else if (type === 'index_threshold') {
    const index: string[] = (Array.isArray(a.index) ? a.index : [a.index]).filter(Boolean).map(String);
    if (!index.length) return 'index_threshold needs "index".';
    const aggType = ['count', 'avg', 'sum', 'min', 'max'].includes(a.aggType) ? a.aggType : 'count';
    if (aggType !== 'count' && !a.aggField) return `aggType ${aggType} needs "aggField".`;
    const timeField = str(a.timeField) ?? '@timestamp';
    const q = kqlOrDsl({ kql: a.kql ?? '' });
    if (typeof q === 'string') return q;
    try {
      dry = await dryRunCount(k, index, q, timeField, windowMin, comparator, threshold, { agg: aggType, field: a.aggField });
    } catch (e: any) {
      return `The query fails on ${index.join(',')}: ${reason(e)}`;
    }
    ruleTypeId = '.index-threshold';
    group = 'threshold met';
    params = {
      index,
      timeField,
      aggType,
      ...(aggType !== 'count' ? { aggField: String(a.aggField) } : {}),
      groupBy: a.groupByField ? 'top' : 'all',
      ...(a.groupByField ? { termField: String(a.groupByField), termSize: 10 } : {}),
      timeWindowSize: windowMin,
      timeWindowUnit: 'm',
      thresholdComparator: comparator,
      threshold: [threshold],
      ...(a.kql ? { filterKuery: String(a.kql) } : {}),
    };
    code = { language: 'json', text: JSON.stringify(params, null, 2) };
  } else if (type === 'custom_threshold') {
    const dataset = str(a.index ?? a.dataset);
    if (!dataset) return 'custom_threshold needs "index" (index pattern).';
    const aggType = ['count', 'avg', 'sum', 'min', 'max', 'cardinality', 'p95', 'p99', 'last_value'].includes(a.aggType) ? a.aggType : 'count';
    if (aggType !== 'count' && !a.aggField) return `aggType ${aggType} needs "aggField".`;
    const timeField = str(a.timeField) ?? '@timestamp';
    const q = kqlOrDsl({ kql: a.kql ?? '' });
    if (typeof q === 'string') return q;
    try {
      dry = await dryRunCount(k, [dataset], q, timeField, windowMin, comparator, threshold, { agg: aggType === 'p95' || aggType === 'p99' || aggType === 'last_value' ? 'max' : aggType, field: a.aggField });
    } catch (e: any) {
      return `The query fails on ${dataset}: ${reason(e)}`;
    }
    ruleTypeId = 'observability.rules.custom_threshold';
    consumer = String(a.consumer ?? 'logs');
    group = 'custom_threshold.fired';
    params = {
      criteria: [{ comparator, threshold: [threshold], timeSize: windowMin, timeUnit: 'm', metrics: [{ name: 'A', aggType, ...(aggType !== 'count' ? { field: String(a.aggField) } : {}) }] }],
      alertOnNoData: false,
      alertOnGroupDisappear: false,
      ...(a.groupByField ? { groupBy: [String(a.groupByField)] } : {}),
      searchConfiguration: { query: { query: String(a.kql ?? ''), language: 'kuery' }, index: { __dataset: dataset, timeField } },
    };
    code = { language: 'json', text: JSON.stringify({ index: dataset, kql: a.kql ?? '', aggType, aggField: a.aggField, comparator, threshold, windowMinutes: windowMin }, null, 2) };
  } else {
    return 'type must be esql, kql, dsl, index_threshold or custom_threshold (security detection rules: create_detection_rule).';
  }

  const acts = await buildActions(k, a.actions, group);
  if (typeof acts === 'string') return acts;
  return pending(
    'rule',
    { v: 2, name, ruleTypeId, consumer, params, schedule: { interval }, tags, actions: acts.actions, enabled: a.enabled !== false },
    `${name} — ${type}`,
    [
      { label: 'Name', value: name },
      { label: 'Type', value: `${ruleTypeId} (${type})` },
      { label: 'Check', value: `every ${interval}, last ${windowMin} minutes, ${type === 'esql' ? 'fires when rows are returned' : `${params.aggType ?? 'count'} ${comparator} ${threshold}`}` },
      ...(a.groupByField ? [{ label: 'Per', value: String(a.groupByField) }] : []),
      { label: 'Notify', value: acts.names.join(', ') || '(no actions; alerts only)' },
      { label: 'Dry run', value: dry.text },
      { label: 'Enabled', value: a.enabled === false ? 'no' : 'yes' },
    ],
    { reason: a.reason, code }
  );
}

// ------------------------------------------------------------------ security detection rules
const DR_TYPES = ['query', 'eql', 'esql', 'threshold', 'new_terms'];

export async function proposeDetectionRule(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  if (!a.actions && (a.connectorId || a.connector || a.notify)) a.actions = [{ connectorId: a.connectorId ?? a.connector ?? a.notify, message: a.message }];
  if (!k.detectionRules) return 'Security detection rules are not available (Security app missing or no privileges).';
  const name = str(a.name, 200);
  const description = str(a.description, 5000);
  const type = String(a.type ?? 'query');
  if (!name || !description) return 'name and description are required.';
  if (!DR_TYPES.includes(type)) return `type must be one of ${DR_TYPES.join(', ')}.`;
  const query = str(a.query, 20000);
  if (!query) return 'query is required.';
  const index: string[] = type === 'esql' ? [] : (Array.isArray(a.index) ? a.index : a.index ? [a.index] : ['logs-*']).map(String);
  const severity = ['low', 'medium', 'high', 'critical'].includes(a.severity) ? a.severity : 'medium';
  const risk = Number.isFinite(Number(a.riskScore)) ? Math.min(Math.max(Number(a.riskScore), 0), 100) : { low: 21, medium: 47, high: 73, critical: 99 }[severity as 'low'];
  const interval = INTERVAL.test(String(a.interval ?? '')) ? String(a.interval) : '5m';
  const lookback = INTERVAL.test(String(a.lookback ?? '')) ? String(a.lookback) : '1m';
  const minutes = (s: string) => Number(s.slice(0, -1)) * ({ s: 1 / 60, m: 1, h: 60, d: 1440 } as any)[s.slice(-1)];
  const from = `now-${Math.round(minutes(interval) + minutes(lookback))}m`;
  const language = a.language === 'lucene' ? 'lucene' : 'kuery';
  const props: any = {
    name,
    description,
    type,
    query,
    ...(type === 'esql' ? { language: 'esql' } : type === 'eql' ? { language: 'eql', index } : { language, index }),
    severity,
    risk_score: risk,
    interval,
    from,
    to: 'now',
    enabled: a.enabled !== false,
    tags: [...new Set(['tocharian-ai', ...(Array.isArray(a.tags) ? a.tags.map(String) : [])])],
    max_signals: 100,
    author: [],
    false_positives: Array.isArray(a.falsePositives) ? a.falsePositives.map(String) : [],
    references: [],
    threat: [],
  };
  if (type === 'threshold') {
    const field = (Array.isArray(a.thresholdFields) ? a.thresholdFields : a.thresholdField ? [a.thresholdField] : []).map(String);
    const value = Number(a.thresholdValue ?? 0);
    if (!value) return 'threshold rules need thresholdValue (and optionally thresholdFields).';
    props.threshold = { field, value };
  }
  if (type === 'new_terms') {
    const f = (Array.isArray(a.newTermsFields) ? a.newTermsFields : []).map(String).slice(0, 3);
    if (!f.length) return 'new_terms rules need newTermsFields (1–3 fields).';
    props.new_terms_fields = f;
    props.history_window_start = `now-${String(a.historyWindow ?? '7d').replace(/^now-/, '')}`;
  }
  // dry run on the last 24 hours
  let dry = '';
  try {
    if (type === 'esql') {
      const r: any = await k.es.esql.query({ query, format: 'json', filter: { range: { '@timestamp': { gte: 'now-24h' } } } } as any, { requestTimeout: 20000 });
      dry = `${r.values?.length ?? 0} row(s) in the last 24 hours`;
    } else if (type === 'eql') {
      const r: any = await k.es.eql.search({ index, query, size: 10, filter: { range: { '@timestamp': { gte: 'now-24h' } } } } as any, { requestTimeout: 20000 });
      dry = `${r.hits?.total?.value ?? (r.hits?.sequences ?? r.hits?.events ?? []).length} match(es) in the last 24 hours`;
    } else {
      const q = language === 'kuery' ? toElasticsearchQuery(fromKueryExpression(query)) : { query_string: { query } };
      const body: any = { size: 0, track_total_hits: true, query: { bool: { filter: [q, { range: { '@timestamp': { gte: 'now-24h' } } }] } } };
      if (type === 'threshold' && props.threshold.field.length) body.aggs = { t: { terms: { field: props.threshold.field[0], min_doc_count: props.threshold.value, size: 100 } } };
      const r: any = await k.es.search({ index, ignore_unavailable: true, allow_no_indices: true, ...body } as any, { requestTimeout: 20000 });
      dry =
        type === 'threshold'
          ? props.threshold.field.length
            ? `${r.aggregations?.t?.buckets?.length ?? 0} ${props.threshold.field[0]} value(s) reached ${props.threshold.value} events in the last 24 hours`
            : `${r.hits?.total?.value ?? 0} event(s) in the last 24 hours (threshold ${props.threshold.value})`
          : `${r.hits?.total?.value ?? 0} matching event(s) in the last 24 hours`;
    }
  } catch (e: any) {
    return `The ${type} query fails: ${reason(e)}`;
  }
  const acts = await buildActions(k, a.actions, 'default');
  if (typeof acts === 'string') return acts;
  if (acts.actions.length) props.actions = acts.actions.map((x, i) => ({ id: x.id, group: 'default', action_type_id: acts.types[i], params: x.params, frequency: { summary: true, notifyWhen: 'onActiveAlert', throttle: null } }));
  return pending('detection_rule', { props }, `${name} — ${type}`, [
    { label: 'Name', value: name },
    { label: 'Type', value: type },
    ...(index.length ? [{ label: 'Index', value: index.join(', ') }] : []),
    { label: 'Severity', value: `${severity} (risk ${risk})` },
    { label: 'Schedule', value: `every ${interval}, look-back ${lookback}` },
    ...(props.threshold ? [{ label: 'Threshold', value: `${props.threshold.value}${props.threshold.field.length ? ` per ${props.threshold.field.join(', ')}` : ''}` }] : []),
    ...(props.new_terms_fields ? [{ label: 'New terms', value: `${props.new_terms_fields.join(', ')} (history ${props.history_window_start})` }] : []),
    { label: 'Notify', value: acts.names.join(', ') || '(no actions)' },
    { label: 'Dry run', value: dry },
    { label: 'Enabled', value: props.enabled ? 'yes' : 'no' },
    { label: 'Description', value: description },
  ], { reason: a.reason, code: { language: type === 'eql' ? 'eql' : type === 'esql' ? 'sql' : 'text', text: query } });
}

// ------------------------------------------------------------------ rules: manage
const MANAGE = ['enable', 'disable', 'mute', 'unmute', 'snooze', 'unsnooze', 'update', 'clone', 'delete'];

export async function proposeRuleManage(k: KibanaCtx, a: any): Promise<PendingWrite | string> {
  if (!k.rules) return 'Alerting rules are not available.';
  const id = str(a.ruleId ?? a.id);
  const action = String(a.action ?? '');
  if (!id || !MANAGE.includes(action)) return `ruleId and action (${MANAGE.join(', ')}) are required.`;
  const r: any = await k.rules.get({ id }).catch((e: any) => reason(e));
  if (typeof r === 'string') return `Rule ${id}: ${r}`;
  const security = String(r.alertTypeId ?? r.ruleTypeId).startsWith('siem.');
  const details: Array<{ label: string; value: string }> = [
    { label: 'Rule', value: r.name },
    { label: 'Type', value: String(r.alertTypeId ?? r.ruleTypeId) },
    { label: 'Now', value: `${r.enabled ? 'enabled' : 'disabled'}${r.muteAll ? ', muted' : ''}${r.isSnoozedUntil ? `, snoozed until ${new Date(r.isSnoozedUntil).toISOString()}` : ''}, every ${r.schedule?.interval}` },
  ];
  const payload: any = { id, action, security, ruleTypeId: r.alertTypeId ?? r.ruleTypeId };
  let summary = `${action} ${r.name}`;
  if (action === 'snooze') {
    const min = Math.max(1, Math.min(Number(a.snoozeMinutes ?? 60), 60 * 24 * 90));
    payload.minutes = min;
    details.push({ label: 'Snooze', value: `${min} minutes (notifications paused; the rule keeps running)` });
  } else if (action === 'update') {
    const ch: any = {};
    if (str(a.name, 200)) ch.name = str(a.name, 200);
    if (INTERVAL.test(String(a.interval ?? ''))) ch.interval = String(a.interval);
    if (Array.isArray(a.tags)) ch.tags = a.tags.map(String);
    if (a.params && typeof a.params === 'object') ch.params = a.params;
    if (security && a.query) ch.query = String(a.query);
    if (security && a.severity) ch.severity = String(a.severity);
    if (Array.isArray(a.actions)) {
      const acts = await buildActions(k, a.actions, security ? 'default' : a.actionGroup ?? ruleGroup(String(r.alertTypeId)));
      if (typeof acts === 'string') return acts;
      ch.actions = acts.actions;
      ch.actionTypes = acts.types;
      details.push({ label: 'Notify', value: acts.names.join(', ') || '(none)' });
    }
    if (!Object.keys(ch).length) return 'Nothing to update (name, interval, tags, params, query, severity or actions).';
    payload.changes = ch;
    for (const [key, v] of Object.entries(ch)) if (key !== 'actions' && key !== 'actionTypes') details.push({ label: key, value: typeof v === 'string' ? v : JSON.stringify(v).slice(0, 500) });
  } else if (action === 'clone') {
    payload.newName = str(a.name, 200) ?? `${r.name} [copy]`;
    details.push({ label: 'New rule', value: payload.newName });
  } else if (action === 'delete') {
    details.push({ label: 'Delete', value: 'The rule and its schedule are removed. Existing alerts stay. This cannot be undone.' });
  }
  if (action === 'enable' && r.enabled) return 'The rule is already enabled.';
  if (action === 'disable' && !r.enabled) return 'The rule is already disabled.';
  summary = `${action} ${r.name}`;
  return pending('rule_manage', payload, summary, details, { reason: a.reason, link: ruleLink(k, id, r.alertTypeId) });
}

/** Actions as returned by get() → as accepted by update(). */
const cleanActions = (as: any[] = []) =>
  as.map((x) => ({ id: x.id, group: x.group, params: x.params, ...(x.frequency ? { frequency: x.frequency } : {}), ...(x.uuid ? { uuid: x.uuid } : {}), ...(x.alertsFilter ? { alertsFilter: x.alertsFilter } : {}) }));

/** update() data from a rule and changes; rule-level throttle / notifyWhen only when the actions carry no frequency. */
function updateData(full: any, ch: { name?: string; tags?: string[]; schedule?: any; params?: any; actions?: any[] }) {
  const actions = ch.actions ?? cleanActions(full.actions);
  const perAction = actions.some((a: any) => a.frequency);
  return {
    name: ch.name ?? full.name,
    tags: ch.tags ?? full.tags,
    schedule: ch.schedule ?? full.schedule,
    params: ch.params ?? full.params,
    actions,
    ...(!perAction && full.throttle ? { throttle: full.throttle } : {}),
    ...(!perAction && full.notifyWhen ? { notifyWhen: full.notifyWhen } : {}),
  };
}

const ruleGroup = (t: string) => (t === '.es-query' ? 'query matched' : t === '.index-threshold' ? 'threshold met' : t === 'observability.rules.custom_threshold' ? 'custom_threshold.fired' : 'default');

// ------------------------------------------------------------------ execution
async function currentCaseVersion(k: KibanaCtx, id: string, fallback: string): Promise<string> {
  try {
    const c: any = await k.cases!.cases.get({ id, includeComments: false } as any);
    return c?.version ?? fallback;
  } catch {
    return fallback;
  }
}

export async function executeKibanaWrite(k: KibanaCtx, w: PendingWrite): Promise<{ result: string; link?: string }> {
  const p: any = w.payload ?? {};
  switch (w.kind) {
    case 'case_update': {
      // the case may have changed since the card was made (e.g. a comment confirmed first): use its current version
      const latest = await currentCaseVersion(k, p.caseId, p.version);
      const [c] = await k.cases!.cases.bulkUpdate({ cases: [{ id: p.caseId, version: latest, ...p.changes }] });
      return { result: `Case updated: ${c.title}`, link: caseLink(k, c.owner, c.id) };
    }
    case 'case_alerts': {
      const byRule = p.alerts.map((x: any) => ({ type: 'alert', alertId: x.id, index: x.index, rule: { id: x.rule?.id ?? null, name: x.rule?.name ?? null }, owner: p.owner }));
      const c = await k.cases!.attachments.bulkCreate({ caseId: p.caseId, attachments: byRule });
      return { result: `${byRule.length} alert(s) attached to "${c.title}"`, link: caseLink(k, c.owner, c.id) };
    }
    case 'case_push': {
      let version = await currentCaseVersion(k, p.caseId, p.version);
      if (p.changeConnector) {
        const [u] = await k.cases!.cases.bulkUpdate({ cases: [{ id: p.caseId, version, connector: p.connector }] });
        version = u.version;
      }
      const c = await k.cases!.cases.push({ caseId: p.caseId, connectorId: p.connector.id });
      const ext = c.external_service;
      return { result: `Pushed to ${p.connector.name}${ext?.external_title ? `: ${ext.external_title}` : ''}`, link: ext?.external_url ?? caseLink(k, c.owner, c.id) };
    }
    case 'alerts_update': {
      const byIndex = new Map<string, string[]>();
      for (const x of p.alerts) byIndex.set(x.index, [...(byIndex.get(x.index) ?? []), x.id]);
      let n = 0;
      for (const [index, ids] of byIndex) {
        if (isSecurityIndex(index)) {
          // as the Security app does: an update by query with the user's own privileges
          const lines: string[] = [];
          if (p.status) lines.push("ctx._source['kibana.alert.workflow_status'] = params.status; ctx._source['kibana.alert.workflow_status_updated_at'] = params.now; if (ctx._source.signal != null) { ctx._source.signal.status = params.status; }");
          if (p.addTags?.length || p.removeTags?.length)
            lines.push(
              "def t = ctx._source['kibana.alert.workflow_tags']; if (t == null) { t = new ArrayList(); } for (x in params.add) { if (!t.contains(x)) { t.add(x); } } t.removeAll(params.remove); ctx._source['kibana.alert.workflow_tags'] = t;"
            );
          if (p.assignees) lines.push("ctx._source['kibana.alert.workflow_assignee_ids'] = params.assignees;");
          const r: any = await k.es.updateByQuery({
            index,
            conflicts: 'proceed',
            refresh: true,
            query: { ids: { values: ids } },
            script: { lang: 'painless', source: lines.join(' '), params: { status: p.status, now: new Date().toISOString(), add: p.addTags ?? [], remove: p.removeTags ?? [], assignees: (p.assignees ?? []).map((x: any) => x.uid) } },
          } as any);
          n += r.updated ?? 0;
        } else {
          if (!k.rac) throw new Error('Alert updates for this alert type are not available');
          await k.rac.bulkUpdate({ ids, index, status: p.status });
          n += ids.length;
        }
      }
      return { result: `${n} alert(s) updated` };
    }
    case 'detection_rule': {
      const r: any = await k.detectionRules.createCustomRule({ params: p.props });
      return { result: `Detection rule created: ${r.name}${r.enabled ? '' : ' (disabled)'}`, link: `${k.spacePrefix}/app/security/rules/id/${r.id}` };
    }
    case 'rule': {
      // created by create_rule (v2 payload); data views for custom threshold rules are resolved here
      const params = { ...p.params };
      if (params.searchConfiguration?.index?.__dataset) {
        const pattern = params.searchConfiguration.index.__dataset;
        const tf = params.searchConfiguration.index.timeField;
        const found = await k.so.find<any>({ type: 'index-pattern', search: `"${pattern}"`, searchFields: ['title'], perPage: 20 });
        let id = found.saved_objects.find((o) => o.attributes?.title === pattern)?.id;
        if (!id) id = (await k.so.create('index-pattern', { title: pattern, name: pattern, timeFieldName: tf, allowNoIndex: true })).id;
        params.searchConfiguration = { ...params.searchConfiguration, index: id };
      }
      const r = await k.rules!.create({
        // notify settings live on each action (frequency); rule-level throttle / notifyWhen must be absent
        data: { name: p.name, alertTypeId: p.ruleTypeId, consumer: p.consumer, schedule: p.schedule, tags: p.tags, enabled: p.enabled, actions: p.actions, params },
      });
      return { result: `Rule created: ${r.name}`, link: ruleLink(k, r.id, p.ruleTypeId) };
    }
    case 'rule_manage': {
      const id = p.id;
      switch (p.action) {
        case 'enable':
          await k.rules!.enableRule({ id });
          break;
        case 'disable':
          await k.rules!.disableRule({ id });
          break;
        case 'mute':
          await k.rules!.muteAll({ id });
          break;
        case 'unmute':
          await k.rules!.unmuteAll({ id });
          break;
        case 'snooze':
          await k.rules!.snooze({ id, snoozeSchedule: { duration: p.minutes * 60000, rRule: { dtstart: new Date().toISOString(), tzid: 'UTC', count: 1 } } });
          break;
        case 'unsnooze':
          await k.rules!.unsnooze({ id });
          break;
        case 'delete':
          await k.rules!.delete({ id });
          return { result: 'Rule deleted' };
        case 'clone': {
          const c: any = await k.rules!.clone({ id, newId: undefined });
          if (p.newName && c.name !== p.newName) {
            const full: any = await k.rules!.get({ id: c.id });
            await k.rules!.update({ id: c.id, data: updateData(full, { name: p.newName }) });
          }
          return { result: `Rule cloned: ${p.newName}`, link: ruleLink(k, c.id, p.ruleTypeId) };
        }
        case 'update': {
          const ch = p.changes;
          if (p.security && k.detectionRules) {
            await k.detectionRules.patchRule({
              rulePatch: {
                id,
                ...(ch.name ? { name: ch.name } : {}),
                ...(ch.interval ? { interval: ch.interval } : {}),
                ...(ch.tags ? { tags: ch.tags } : {}),
                ...(ch.query ? { query: ch.query } : {}),
                ...(ch.severity ? { severity: ch.severity } : {}),
                ...(ch.actions ? { actions: ch.actions.map((x: any, i: number) => ({ id: x.id, group: 'default', action_type_id: ch.actionTypes?.[i], params: x.params, frequency: { summary: true, notifyWhen: 'onActiveAlert', throttle: null } })) } : {}),
              },
            });
          } else {
            const full: any = await k.rules!.get({ id });
            await k.rules!.update({
              id,
              data: updateData(full, {
                name: ch.name,
                tags: ch.tags,
                schedule: ch.interval ? { interval: ch.interval } : undefined,
                params: ch.params ? { ...full.params, ...ch.params } : undefined,
                actions: ch.actions,
              }),
            });
          }
          break;
        }
      }
      return { result: `Rule ${p.action}${p.action.endsWith('e') ? 'd' : 'ed'}`, link: ruleLink(k, id, p.ruleTypeId) };
    }
    default:
      throw new Error(`Unknown action ${w.kind}`);
  }
}
