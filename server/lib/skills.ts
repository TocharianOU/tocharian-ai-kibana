/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Working modes: one assistant, a short method per kind of work. The page picks the default mode;
 * the user can pick another for the next question; the model loads a second one (load_skill) when
 * a question belongs to another kind of work. A skill says where the data is in Kibana, how to go
 * about it and what the answer must hold: no persona, kept short (a unit test caps the length).
 * Customers rarely follow ECS: skills name concepts and send the model to the dataset profile for
 * the real field names.
 */

import { skillForRoute, type SkillId } from '../../common';

export { skillForRoute };

export const SKILL_MAX_CHARS = 1500;
/** skills in one turn: the default one plus at most one loaded */
export const MAX_SKILLS = 2;

export const SKILLS: Record<SkillId, { title: string; summary: string; text: string }> = {
  security: {
    title: 'Security investigation',
    summary: 'alerts, detection rules, hosts/users/IPs, cases: reach a verdict with evidence',
    text: `Security investigation:
- Aim for a verdict the analyst can act on: malicious, benign or not enough data, and how sure you are.
- Detection alerts: alerts_search (index .alerts-security.alerts-*): rule, severity, risk score, the entity (host, user, IP, process) and time. The events behind them are in the indices the rule reads; they often do not follow ECS: take field names from the dataset profile (describe_dataset), never assume them.
- Work outward from the alert: what fired, on which entity, when; what that entity did shortly before and after (ES|QL on the source data); whether this was seen before or on other entities (7-30 days); related alerts and open cases (cases_list).
- Answer: verdict and confidence first, then a timeline (times, evidence ids), affected hosts and users, indicators (IPs, domains, hashes, command lines) as a list, next steps. Never call something malicious without evidence for it. In read-write mode, offer to add the findings to a case.`,
  },
  observability: {
    title: 'Observability',
    summary: 'services, hosts, logs, metrics, traces, SLOs: find what changed, when and what it hit',
    text: `Observability:
- Aim for the cause of a problem: what changed, when it started, what it affects.
- Data: logs (logs-* or custom log indices), metrics (metrics-*), traces (traces-apm*), SLOs and their burn rate (read_api: api/observability/slos), alerts of observability rules (alerts_search), ML anomalies (read_api _ml). Many sources are custom indices: take the service, host, status, latency and message fields from the dataset profile (describe_dataset).
- Method: find the change point first (count, error rate, latency or the metric over time, compared with the period before); then split it by service, host, endpoint or version to see where it is; then look at what happened just before (deploys, restarts, config changes, error messages, a dependency).
- Answer: what changed and since when (times), how big against normal, what it affects, the most likely cause with its evidence, and what to check or do next. Show a chart over time when it helps.`,
  },
  analysis: {
    title: 'Data analysis',
    summary: 'Discover, dashboards, Lens, any dataset: numbers, comparisons and charts',
    text: `Data analysis:
- Aim for exact numbers the user can trust and reuse.
- Data: whatever dataset the question is about; the user's dashboard and its panels when one is open. Field names and the time field come from the dataset profile (describe_dataset), not from conventions.
- Method: say what you count and over which time window; aggregate in the query (ES|QL STATS) instead of reading samples; compare with the previous period or with the other groups so a number has context; check that totals add up and that the data covers the whole window (gaps, late data).
- Answer: the numbers first, with their window and how they were computed; then the comparison and what stands out. Show an existing dashboard panel when one shows it (show_dashboard_panel), else a chart of your evidence (show_chart).`,
  },
  platform: {
    title: 'Platform operations',
    summary: 'cluster health, shards, indices, ILM, ingest, ML jobs, Fleet: diagnose and give fix steps',
    text: `Platform operations:
- Aim for the cause of a cluster or data pipeline problem, its risk, and the steps that fix it.
- Data (read_api, read-only): _cluster/health, _cat/shards and _cluster/allocation/explain (unassigned shards), _cat/indices and <index>/_stats (size, docs), <index>/_ilm/explain (stuck phases), _nodes/stats (heap, disk, CPU), _ingest/pipeline, _ml/anomaly_detectors/_stats, snapshots and SLM; Fleet agents (read_api kibana). Use filter_path and small sizes.
- Method: start from the symptom (red/yellow, slow, full disk, no new data), find the component it comes from, confirm with a second source; check whether data still arrives (newest timestamp of the affected datasets).
- Answer: cause, impact and risk (data loss, outage), then numbered fix steps with the exact API calls or settings, and what to watch afterwards. You cannot change the cluster: give the steps, do not claim they were done.`,
  },
};

export const SKILL_IDS = Object.keys(SKILLS) as SkillId[];

/** The skill list the model sees (one line each). */
export function skillCatalog(loaded: SkillId[]): string {
  const rest = SKILL_IDS.filter((id) => !loaded.includes(id));
  return rest.map((id) => `- ${id}: ${SKILLS[id].summary}`).join('\n');
}
