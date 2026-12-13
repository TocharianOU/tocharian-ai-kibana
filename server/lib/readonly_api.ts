/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Read-only access to Elasticsearch and Kibana APIs for the AI and for the
 * page providers. Everything runs as the current user: Elasticsearch through
 * the user's client, Kibana by calling Kibana's own HTTP API with the user's
 * own credentials (the headers of the user's request), so the result is what
 * the user may see in Kibana. Only allow-listed, read-only paths; secrets are
 * removed from responses.
 */

import http from 'http';
import https from 'https';
import type { ElasticsearchClient } from '@kbn/core/server';

/** GET paths (after the leading slash, without query string). */
const ES_ALLOW: RegExp[] = [
  // Kibana 9 / Elasticsearch 9 search features
  /^_query_rules(\/[^/]+)?$/,
  /^_synonyms(\/[^/]+)?$/,
  /^_cluster\/(health|stats|pending_tasks)(\/.*)?$/,
  /^_cluster\/allocation\/explain$/,
  /^_cat\/(indices|shards|nodes|allocation|thread_pool|pending_tasks|recovery|segments|aliases|templates|health|count|plugins|master|nodeattrs|ml\/[a-z_]+|transforms)(\/.*)?$/,
  /^_nodes(\/[^/]+)?\/(stats|hot_threads|usage)(\/.*)?$/,
  /^_nodes\/stats(\/.*)?$/,
  /^[^_/][^/]*\/(_stats|_settings|_mapping|_ilm\/explain|_count|_field_caps|_segments|_recovery|_shard_stores)(\/.*)?$/,
  /^_stats(\/.*)?$/,
  /^_data_stream(\/.*)?$/,
  /^_index_template(\/.*)?$/,
  /^_component_template(\/.*)?$/,
  /^_template(\/.*)?$/,
  /^_alias(\/.*)?$/,
  /^_resolve\/index\/.+$/,
  /^_ilm\/(policy|status)(\/.*)?$/,
  /^_ingest\/pipeline(\/.*)?$/,
  /^_snapshot(\/.*)?$/,
  /^_slm\/(policy|stats|status)(\/.*)?$/,
  /^_transform(\/.*)?$/,
  /^_rollup\/(job|data)(\/.*)?$/,
  /^_ccr\/(stats|auto_follow)(\/.*)?$/,
  /^[^_/][^/]*\/_ccr\/(info|stats)$/,
  /^_remote\/info$/,
  /^_enrich\/policy(\/.*)?$/,
  /^_ml\/(anomaly_detectors|datafeeds|data_frame\/analytics|trained_models|calendars|filters|info|memory)(\/.*)?$/,
  /^_inference(\/.*)?$/,
  /^_watcher\/(watch\/[^/]+|stats)(\/.*)?$/,
  /^_tasks(\/.*)?$/,
  /^_license$/,
  /^_xpack(\/usage)?$/,
  /^_security\/_authenticate$/,
  /^_security\/user\/_privileges$/,
  /^_security\/(user|role|role_mapping|privilege)(\/[^/]+)?$/,
  /^_migration\/deprecations$/,
  /^_health_report(\/.*)?$/,
  /^_connector(\/.*)?$/,
  /^_application\/(search_application|analytics)(\/.*)?$/,
  /^_query_rules(\/.*)?$/,
  /^_synonyms(\/.*)?$/,
];

const KB_ALLOW: RegExp[] = [
  // Kibana 9 apps: Streams, Workflows, Agent Builder (read only)
  /^api\/streams(\/_status|\/[^/_][^/]*(\/_ingest)?)?$/,
  /^api\/workflows(\/(stats|aggs|[^/]+))?$/,
  /^api\/workflows\/executions\/[^/]+(\/logs)?$/,
  /^api\/agent_builder\/(agents|tools)(\/[^/]+)?$/,
  /^api\/alerting\/(rules\/_find|rule\/[^/]+|rule_types|_health)$/,
  /^api\/actions\/(connectors|connector\/[^/]+|connector_types)$/,
  /^api\/cases(\/_find|\/[^/]+|\/[^/]+\/comments(\/_find)?|\/[^/]+\/user_actions(\/_find)?|\/status|\/tags|\/reporters|\/configure)?$/,
  /^api\/observability\/slos(\/[^/]+)?$/,
  /^api\/synthetics\/(monitors|monitor\/[^/]+|params|private_locations)$/,
  /^api\/fleet\/(agents|agents\/[^/]+|agent_status|agent_policies|agent_policies\/[^/]+|package_policies|epm\/packages|epm\/packages\/[^/]+(\/[^/]+)?|data_streams|outputs|fleet_server_hosts|settings|enrollment_api_keys|uninstall_tokens|agent_status\/data|agents\/action_status)$/,
  /^api\/saved_objects\/(_find|[^/]+\/[^/]+)$/,
  /^api\/spaces\/space(\/[^/]+)?$/,
  /^api\/data_views(\/data_view\/[^/]+)?$/,
  /^api\/status$/,
  /^api\/task_manager\/_health$/,
  /^api\/upgrade_assistant\/status$/,
  /^api\/detection_engine\/(rules\/_find|rules|rules\/prepackaged\/_status|privileges|index|tags)$/,
  /^api\/exception_lists\/(_find|items\/_find)$/,
  /^api\/lists(\/_find)?$/,
  /^api\/endpoint\/(metadata|metadata\/[^/]+|action|action\/[^/]+|policy_response|action_status)$/,
  /^api\/osquery\/(live_queries|live_queries\/[^/]+|saved_queries|packs)$/,
  /^api\/timeline(s)?(\/_find)?$/,
  /^api\/entity_store\/(status|engines)$/,
  /^internal\/risk_score\/engine\/(status|settings)$/,
  /^api\/apm\/settings\/agent-configuration$/,
  /^api\/fleet\/epm\/packages\/installed$/,
  /^internal\/alerting\/rules\/maintenance_window\/_find$/,
  /^internal\/reporting\/jobs\/list$/,
  /^internal\/apm\/(services|services\/[^/]+\/[a-z_/]+|traces|dependencies\/[a-z_]+|storage_explorer(_summary_stats)?|service-map|settings\/agent-configuration|fleet\/has_apm_policies)$/,
  /^internal\/ml\/(jobs\/jobs_summary|ml_capabilities|notifications|anomaly_detectors\/[^/]+\/results\/[a-z_]+|trained_models\/model_downloads)$/,
  /^internal\/observability\/(overview|alerts)(\/.*)?$/,
];

/** One allowed path per area, offered when a path is refused so the model can correct itself. */
export const ES_EXAMPLES = [
  '_cluster/health', '_cluster/stats', '_cluster/allocation/explain', '_cat/indices', '_cat/shards', '_cat/nodes', '_nodes/stats',
  'logs-*/_stats', 'logs-*/_mapping', 'logs-*/_ilm/explain', '_data_stream', '_index_template', '_component_template', '_alias',
  '_ilm/policy', '_ingest/pipeline', '_snapshot', '_slm/policy', '_transform/_stats', '_ml/anomaly_detectors/_stats',
  '_ml/datafeeds/_stats', '_ml/trained_models/_stats', '_inference', '_watcher/stats', '_tasks', '_license', '_xpack/usage',
  '_security/_authenticate', '_security/user/_privileges', '_security/role', '_security/role_mapping', '_migration/deprecations',
  '_health_report', '_enrich/policy', '_remote/info', '_ccr/stats', '_connector', '_synonyms', '_query_rules',
];
export const KB_EXAMPLES = [
  'api/spaces/space', 'api/data_views', 'api/saved_objects/_find?type=dashboard', 'api/status', 'api/task_manager/_health',
  'api/alerting/rules/_find', 'api/alerting/rule_types', 'api/alerting/_health', 'api/actions/connectors', 'api/actions/connector_types',
  'api/cases/_find', 'api/cases/configure', 'api/observability/slos', 'api/synthetics/monitors', 'api/fleet/agents',
  'api/fleet/agent_policies', 'api/fleet/package_policies', 'api/fleet/epm/packages/installed', 'api/streams', 'api/workflows',
  'api/agent_builder/agents', 'api/agent_builder/tools', 'api/upgrade_assistant/status', 'api/detection_engine/rules/_find',
  'api/detection_engine/privileges', 'api/exception_lists/_find', 'api/lists/_find', 'api/endpoint/metadata',
  'api/osquery/live_queries', 'api/timelines', 'api/entity_store/status', 'internal/risk_score/engine/status',
  'api/apm/settings/agent-configuration', 'internal/alerting/rules/maintenance_window/_find', 'internal/reporting/jobs/list',
  'internal/apm/services', 'internal/ml/jobs/jobs_summary', 'internal/observability/overview',
];

const SECRET_KEYS = /^(api_key|apiKey|token|secret|secrets|password|passwd|privateKey|private_key|access_token|refresh_token|client_secret|encrypted[A-Za-z_]*|ssl\.key|cookie|service_token)$/i;

/** Removes secret-looking fields everywhere in a response. */
export function stripSecrets(v: any, depth = 0): any {
  if (depth > 30 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => stripSecrets(x, depth + 1));
  const out: any = {};
  for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEYS.test(k) ? '[removed]' : stripSecrets(x, depth + 1);
  return out;
}

/** Keeps JSON small: long arrays cut with a count, long strings cut, deep levels summarised. */
export function compact(v: any, opts: { maxArray?: number; maxString?: number; maxDepth?: number } = {}, depth = 0): any {
  const { maxArray = 25, maxString = 300, maxDepth = 8 } = opts;
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') return v.length > maxString ? `${v.slice(0, maxString)}…` : v;
  if (typeof v !== 'object') return v;
  if (depth >= maxDepth) return Array.isArray(v) ? `[${v.length} item(s)]` : '{…}';
  if (Array.isArray(v)) {
    const head = v.slice(0, maxArray).map((x) => compact(x, opts, depth + 1));
    return v.length > maxArray ? [...head, `… ${v.length - maxArray} more`] : head;
  }
  const out: any = {};
  for (const [k, x] of Object.entries(v)) out[k] = compact(x, opts, depth + 1);
  return out;
}

const splitPath = (p: string) => {
  const s = p.trim().replace(/^GET\s+/i, '').replace(/^\/+/, '');
  const i = s.indexOf('?');
  return { path: i >= 0 ? s.slice(0, i) : s, query: i >= 0 ? s.slice(i + 1) : '' };
};

/**
 * Sub-paths that return documents (raw field values) rather than state: they would bypass the
 * field masking rules, which only the search tools apply. Searches go through the search tools.
 */
const ES_DOCUMENTS = /(^|\/)(_preview|_search|_msearch|_async_search|_render)(\/|$)/;

export function esAllowed(p: string) {
  const { path } = splitPath(p);
  return ES_ALLOW.some((r) => r.test(path)) && !ES_DOCUMENTS.test(path) && !/api_key|_security\/user\/[^/]+\/_password|keystore|secure/i.test(path);
}
export function kbAllowed(p: string) {
  const { path } = splitPath(p);
  return KB_ALLOW.some((r) => r.test(path));
}

const words = (p: string) =>
  splitPath(p)
    .path.toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && w !== 'api' && w !== 'internal')
    .map((w) => w.replace(/s$/, ''));
const near = (a: string, b: string) => a === b || (a.length > 3 && b.length > 3 && (a.startsWith(b) || b.startsWith(a)));

/** The allowed example paths sharing the most words with a refused path. */
export function closestPaths(target: 'elasticsearch' | 'kibana', p: string, n = 3): string[] {
  const asked = words(p);
  return (target === 'kibana' ? KB_EXAMPLES : ES_EXAMPLES)
    .map((e) => ({ e, score: words(e).filter((w) => asked.some((a) => near(a, w))).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map((x) => x.e);
}

const refused = (target: 'elasticsearch' | 'kibana', p: string) => {
  const close = closestPaths(target, p);
  return `Not on the read-only allow-list: GET ${p} (${target}). The path is wrong, not a missing permission. ${
    close.length ? `Closest allowed paths: ${close.join(', ')}.` : 'Use a path named in the read_api description.'
  }`;
};

export interface ApiCtx {
  es: ElasticsearchClient;
  /** Kibana's own HTTP API as the current user */
  kibanaGet?: (pathAndQuery: string) => Promise<any>;
}

export async function esGet(es: ElasticsearchClient, p: string): Promise<any> {
  const { path, query } = splitPath(p);
  const querystring: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(query)) querystring[k] = v;
  if (/^_cat\//.test(path)) querystring.format = 'json';
  return (es as any).transport.request({ method: 'GET', path: `/${path}`, querystring }, { requestTimeout: 20000 });
}

/** A Kibana GET as the user whose request is given (same credentials, same space). */
export function kibanaGetter(info: { protocol: string; hostname: string; port: number }, basePath: string, spacePrefix: string, headers: Record<string, any>) {
  const auth: Record<string, string> = {};
  for (const h of ['authorization', 'cookie', 'es-client-authentication']) if (headers[h]) auth[h] = String(headers[h]);
  return (pathAndQuery: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const { path, query } = splitPath(pathAndQuery);
      const host = !info.hostname || info.hostname === '0.0.0.0' || info.hostname === '::' ? 'localhost' : info.hostname;
      const mod = info.protocol === 'https' ? https : http;
      const r = mod.request(
        {
          host,
          port: info.port,
          method: 'GET',
          path: `${basePath}${spacePrefix}/${path}${query ? `?${query}` : ''}`,
          headers: { ...auth, 'kbn-xsrf': 'tocharian-ai', 'x-elastic-internal-origin': 'kibana', accept: 'application/json', 'elastic-api-version': path.startsWith('internal/') ? '1' : '2023-10-31' },
          rejectUnauthorized: false,
          timeout: 12000,
        } as any,
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            let body: any = data;
            try {
              body = JSON.parse(data);
            } catch {
              /* text */
            }
            // /api/status answers 503 while Kibana is degraded, with the status as body
            if (res.statusCode === 503 && body && typeof body === 'object' && body.status) resolve(body);
            else if ((res.statusCode ?? 500) >= 400)
              reject(
                Object.assign(new Error(`Kibana ${res.statusCode}: ${typeof body === 'object' ? body.message ?? JSON.stringify(body).slice(0, 200) : String(body).slice(0, 200)}`), {
                  statusCode: res.statusCode,
                })
              );
            else resolve(body);
          });
        }
      );
      r.on('timeout', () => r.destroy(new Error('Kibana request timed out')));
      r.on('error', reject);
      r.end();
    });
}

/** The tool: one read-only call, result compacted and without secrets. */
export async function readApi(ctx: ApiCtx, args: any): Promise<{ ok: boolean; content: string; data?: any; target?: string }> {
  const target = String(args?.target ?? args?.api ?? 'elasticsearch').toLowerCase().startsWith('k') ? 'kibana' : 'elasticsearch';
  const p = String(args?.path ?? '').trim();
  if (!p) return { ok: false, content: 'path is required, e.g. "_ml/anomaly_detectors/_stats" or "api/alerting/rules/_find?per_page=50".' };
  try {
    let data: any;
    if (target === 'elasticsearch') {
      if (!esAllowed(p)) return { ok: false, content: refused(target, p) };
      data = await esGet(ctx.es, p);
    } else {
      if (!ctx.kibanaGet) return { ok: false, content: 'Kibana API is not available in this run.' };
      if (!kbAllowed(p)) return { ok: false, content: refused(target, p) };
      data = await ctx.kibanaGet(p);
    }
    const clean = compact(stripSecrets(data), { maxArray: Number(args?.maxItems ?? 25) || 25 });
    const json = JSON.stringify(clean);
    return { ok: true, data: clean, target, content: json.length > 9000 ? `${json.slice(0, 9000)}… (cut; ask a narrower path or fewer items)` : json };
  } catch (e: any) {
    const reason = e?.meta?.body?.error?.reason ?? e?.meta?.body?.error?.type ?? e?.message;
    const status = e?.meta?.statusCode ?? e?.statusCode;
    if (status === 401 || status === 403) return { ok: false, content: `No permission (${status}): this user may not read GET ${p}. ${reason}` };
    return { ok: false, content: `Failed: ${reason}` };
  }
}
