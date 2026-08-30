import type { ElasticsearchClient } from '@kbn/core/server';
import dateMath from '@kbn/datemath';
import type { TocharianAiSettings, Evidence, PageContext } from '../../common';
import type { Masker } from './masking';

export interface QueryCtx {
  es: ElasticsearchClient;
  settings: TocharianAiSettings;
  page?: PageContext;
  timeFieldFor: (index: string) => Promise<{ field?: string; max?: string } | undefined>;
  knownFields: (index: string) => Promise<Map<string, string[]>>;
  nextEvidenceId: () => string;
  /** masks what is sent to the model; evidence shown to the user keeps the real values */
  mask?: Masker;
  /** the run's stop signal: requests are cancelled when the user stops the question */
  signal?: AbortSignal;
  /** epoch ms after which no query should still be running (the run's time for research) */
  deadline?: number;
}

/** Request options: at most `ms`, never past the run's deadline, cancelled with the run. */
export function reqOpts(ctx: Pick<QueryCtx, 'signal' | 'deadline'>, ms: number): { requestTimeout: number; signal?: AbortSignal } {
  const left = ctx.deadline ? ctx.deadline - Date.now() : ms;
  return { requestTimeout: Math.max(1000, Math.min(ms, left)), ...(ctx.signal ? { signal: ctx.signal } : {}) };
}

/** true when the run was stopped or its time for research is over */
const outOfTime = (ctx: Pick<QueryCtx, 'signal' | 'deadline'>) => Boolean(ctx.signal?.aborted || (ctx.deadline && Date.now() >= ctx.deadline));

export interface ToolOutcome {
  ok: boolean;
  forModel: string;
  evidence?: Evidence;
}

const MAX_EVIDENCE_BYTES = 250_000;

// ---------------- ES|QL ----------------

export function cleanQuery(q: string) {
  return q
    .trim()
    .replace(/^```(?:esql|sql|json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim()
    .replace(/;+\s*$/, '');
}

/** Split an ES|QL query into pipe segments, ignoring pipes inside quotes. */
export function splitPipes(q: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (quote) {
      cur += c;
      if (c === '\\') {
        cur += q[++i] ?? '';
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === '`') {
      // triple quotes
      if (q.startsWith('"""', i)) {
        const end = q.indexOf('"""', i + 3);
        const stop = end < 0 ? q.length : end + 3;
        cur += q.slice(i, stop);
        i = stop - 1;
        continue;
      }
      quote = c;
      cur += c;
      continue;
    }
    if (c === '|') {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** In WHERE segments, a lone "=" is a mistake for "==". */
function fixSingleEquals(seg: string): string {
  if (!/^where\b/i.test(seg)) return seg;
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += seg[++i] ?? '';
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === '`') {
      quote = c;
      out += c;
      continue;
    }
    if (c === '=' && !'=!<>'.includes(seg[i - 1] ?? '') && seg[i + 1] !== '=') {
      out += '==';
      continue;
    }
    out += c;
  }
  return out;
}

export function sourcesOf(q: string): string[] {
  const m = q.match(/^\s*FROM\s+([^|]+?)(?:\s+METADATA\b[^|]*)?(?:\||$)/i);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

export function prepareEsql(raw: string, settings: TocharianAiSettings) {
  const fixes: string[] = [];
  let segs = splitPipes(cleanQuery(raw));
  segs = segs.map((s) => {
    const f = fixSingleEquals(s);
    if (f !== s) fixes.push('= in WHERE changed to ==');
    return f;
  });
  segs = segs.map((s) => {
    const f = closeRelativeWindow(s, segs.join('\n'));
    if (f !== s) fixes.push('upper time bound <= NOW() added');
    return f;
  });
  const limitIdx = segs.findIndex((s) => /^limit\s+\d+/i.test(s));
  if (limitIdx >= 0) {
    const n = Number(segs[limitIdx].match(/\d+/)![0]);
    if (n > settings.maxRows) {
      segs[limitIdx] = `LIMIT ${settings.maxRows}`;
      fixes.push(`LIMIT capped at ${settings.maxRows}`);
    }
  } else {
    segs.push(`LIMIT ${settings.maxRows}`);
  }
  return { query: segs.join('\n| '), fixes };
}

/**
 * "Last 7 days" means NOW() - 7 days up to NOW(), as in Kibana's time picker. A WHERE with only the lower
 * bound also counts documents dated in the future (sample data, clock skew), so the upper bound is added
 * when the query has none for that field.
 */
export function closeRelativeWindow(seg: string, whole: string): string {
  if (!/^where\b/i.test(seg)) return seg;
  return seg.replace(/([\w.@`]+)\s*>=?\s*NOW\(\)\s*-\s*[\d.]+\s*[A-Za-z]+\b/g, (m, field: string) => {
    const f = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`${f}\\s*<|NOW\\(\\)\\s*>=?\\s*${f}|${f}\\s+BETWEEN`, 'i').test(whole)) return m;
    return `${m} AND ${field} <= NOW()`;
  });
}

function esError(e: any): string {
  const body = e?.meta?.body;
  const root = body?.error?.root_cause?.[0];
  const reason = body?.error?.reason ?? root?.reason ?? e?.message ?? String(e);
  return String(reason).slice(0, 1500);
}

const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True when the query limits the time field itself (then no time range is added). Only a
 * condition counts: MAX(@timestamp), SORT @timestamp or a date histogram still get the range.
 */
export function constrainsTime(field: string, query: string | object): boolean {
  if (typeof query === 'string') {
    const f = new RegExp(`(^|[^\\w.@])\`?${reEscape(field)}\`?(?![\\w.])`);
    return query.split('|').some((seg) => /^\s*where\b/i.test(seg) && f.test(seg));
  }
  const walk = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(walk);
    for (const [k, v] of Object.entries<any>(node)) {
      if ((k === 'range' || k === 'term' || k === 'terms') && v && typeof v === 'object' && field in v) return true;
      if ((k === 'query_string' || k === 'simple_query_string') && typeof v?.query === 'string' && v.query.includes(field)) return true;
      if (k !== 'aggs' && k !== 'aggregations' && k !== 'sort' && walk(v)) return true;
    }
    return false;
  };
  return walk((query as any).query ?? {});
}

export function timeFilterFor(info: { field?: string; max?: string } | undefined, query: string | object, ctx: Pick<QueryCtx, 'page' | 'settings'>) {
  const field = info?.field;
  if (!field) return undefined;
  if (constrainsTime(field, query)) return undefined; // the query already limits time itself
  const tr = ctx.page?.timeRange;
  if (!tr && info?.max) {
    // No page time range: cap to the last N days only when the dataset actually has
    // recent data. Otherwise a cap would silently empty every query on older data.
    const latest = Date.parse(info.max);
    if (Number.isFinite(latest) && latest < Date.now() - ctx.settings.maxTimeRangeDays * 86400_000) return undefined;
  }
  const from = tr?.from ?? `now-${ctx.settings.maxTimeRangeDays}d`;
  const to = tr?.to ?? 'now';
  return { field, from, to, auto: !tr, dsl: { range: { [field]: { gte: from, lte: to } } } };
}

/** the time filter as absolute ISO times, as it was when the query ran */
export function absoluteRange(tf: { field: string; from: string; to: string }): { field: string; from: string; to: string } {
  const from = dateMath.parse(tf.from);
  const to = dateMath.parse(tf.to, { roundUp: true });
  return { field: tf.field, from: from?.isValid() ? from.toISOString() : tf.from, to: to?.isValid() ? to.toISOString() : tf.to };
}

export async function runEsql(ctx: QueryCtx, rawQuery: string, purpose?: string): Promise<ToolOutcome> {
  const started = Date.now();
  let { query, fixes } = prepareEsql(rawQuery, ctx.settings);
  const sources = sourcesOf(query);
  if (!sources.length && !/^\s*(row|show)\b/i.test(query)) {
    return { ok: false, forModel: 'Error: an ES|QL query must start with FROM <index or data stream>.' };
  }
  // one time filter for all sources only when they share the time field; otherwise a range on
  // the first source's field would silently drop every row of the others
  const infos = await Promise.all(sources.map((src) => ctx.timeFieldFor(src).catch(() => undefined)));
  const fields = new Set(infos.map((i) => i?.field ?? ''));
  const mixedTime = sources.length > 1 && fields.size > 1;
  const latest = infos.map((i) => i?.max).filter(Boolean).sort().pop();
  const timeInfo = mixedTime || !infos[0] ? undefined : { field: infos[0].field, max: latest };
  let tf = timeFilterFor(timeInfo, query, ctx);

  const exec = async (q: string) =>
    (await ctx.es.transport.request(
      { method: 'POST', path: '/_query', querystring: { format: 'json' }, body: { query: q, ...(tf ? { filter: tf.dsl } : {}) } },
      { ...reqOpts(ctx, ctx.settings.timeoutSec * 1000), meta: false }
    )) as any;

  let res: any;
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt && outOfTime(ctx)) break;
    try {
      res = await exec(query);
      break;
    } catch (e: any) {
      lastErr = esError(e);
      // ES suggests a single close column name → fix it without asking the model
      const m = lastErr.match(/Unknown column \[([^\]]+)\], did you mean (?:\[([^\]]+)\]|any of \[([^\]]+)\])\?/);
      const single = m?.[2] ?? (m?.[3] && !m[3].includes(',') ? m[3] : undefined);
      if (m && single) {
        const re = new RegExp(`(?<![\\w.@])${escapeRe(m[1])}(?![\\w.])`, 'g');
        const next = query.replace(re, single);
        if (next !== query) {
          query = next;
          fixes.push(`field ${m[1]} changed to ${single}`);
          continue;
        }
      }
      break;
    }
  }
  if (!res) {
    return { ok: false, forModel: `ES|QL error (query not executed):\n${lastErr}\nFix the query and try again. Use describe_dataset to check exact field names.` };
  }

  // 0 rows only because of the default (not page) time cap → the data is older; drop the cap
  if (!(res.values ?? []).length && tf?.auto && !outOfTime(ctx)) {
    const saved = tf;
    tf = undefined;
    try {
      const r0 = await exec(query);
      if ((r0.values ?? []).length) {
        res = r0;
        fixes.push(`no data in the default time range (from ${saved.from}); time limit removed`);
      } else tf = saved;
    } catch {
      tf = saved;
    }
  }
  let columns: string[] = (res.columns ?? []).map((c: any) => c.name);
  let rows: unknown[][] = res.values ?? [];

  // 0 rows: check literal values against what the field really contains
  let hint = '';
  if (!rows.length && sources.length && !outOfTime(ctx)) {
    const checked = await checkLiterals(ctx, sources[0], query);
    if (checked.fixedQuery && !outOfTime(ctx)) {
      try {
        const r2 = await exec(checked.fixedQuery);
        if ((r2.values ?? []).length) {
          query = checked.fixedQuery;
          fixes.push(...checked.fixes);
          res = r2;
          columns = (r2.columns ?? []).map((c: any) => c.name);
          rows = r2.values ?? [];
        }
      } catch {
        /* keep empty result */
      }
    }
    if (!rows.length) hint = checked.hint;
  }

  const id = ctx.nextEvidenceId();
  const { kept, truncated } = capRows(rows);
  const evidence: Evidence = {
    id,
    kind: 'esql',
    purpose,
    dataset: sources.join(', '),
    query,
    language: 'ES|QL',
    hits: rows.length,
    columns,
    rows: kept,
    fixes: fixes.length ? fixes : undefined,
    timeFilter: tf ? `${tf.field}: ${tf.from} → ${tf.to}` : undefined,
    timeRange: tf ? absoluteRange(tf) : undefined,
    source: 'local',
    durationMs: Date.now() - started,
    truncated,
    ts: new Date().toISOString(),
  };
  const lines = [`Evidence ${id}: ES|QL returned ${rows.length} row(s)${rows.length >= ctx.settings.maxRows ? ' (row limit reached, results may be partial)' : ''}.`];
  if (tf) lines.push(`Time filter applied automatically: ${evidence.timeFilter}.`);
  if (mixedTime) lines.push(`No time filter applied automatically: the sources use different time fields (${[...fields].filter(Boolean).join(', ') || 'none'}); limit time in the query itself.`);
  if (fixes.length) lines.push(`Auto-fixes applied: ${fixes.join('; ')}. Executed query:\n${query}`);
  const shown = ctx.mask ? ctx.mask.maskTable(columns, rows.slice(0, 25), query) : { columns, rows };
  lines.push(tableForModel(shown.columns, shown.rows, 25));
  if (rows.length > 25) lines.push(`… ${rows.length - 25} more row(s) kept in the evidence`);
  if (hint) lines.push(hint);
  return { ok: true, forModel: lines.join('\n'), evidence };
}

async function checkLiterals(ctx: QueryCtx, index: string, query: string) {
  const fixes: string[] = [];
  const hints: string[] = [];
  let fixedQuery: string | undefined;
  const re = /([A-Za-z_@][\w.@]*)\s*==\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((m = re.exec(query))) {
    const [, field, value] = m;
    if (seen.has(field)) continue;
    if (outOfTime(ctx)) break;
    seen.add(field);
    try {
      const r: any = await ctx.es.search(
        {
          index,
          size: 0,
          ignore_unavailable: true,
          aggs: { v: { terms: { field, size: 25 } } },
          timeout: '5s',
        } as any,
        reqOpts(ctx, 10_000)
      );
      const values: string[] = (r.aggregations?.v?.buckets ?? []).map((b: any) => String(b.key_as_string ?? b.key));
      if (!values.length) continue;
      if (values.includes(value)) continue;
      if (ctx.mask?.ruleFor(field)) {
        hints.push(`Note: field ${field} never has the value given in the query. It is a sensitive field; take values from earlier results (code names) instead of guessing.`);
        continue;
      }
      const ci = values.find((v) => v.toLowerCase() === value.toLowerCase());
      if (ci) {
        // only this condition: the same literal may mean something else elsewhere in the query
        const cond = new RegExp(`((?<![\\w.@])${escapeRe(field)}\\s*==\\s*)"${escapeRe(value)}"`, 'g');
        fixedQuery = (fixedQuery ?? query).replace(cond, (_m, pre) => `${pre}"${ci.replace(/["\\]/g, '\\$&')}"`);
        fixes.push(`${field} value "${value}" changed to "${ci}" (case mismatch)`);
      } else {
        hints.push(`Note: field ${field} never has the value "${value}". Its most common values are: ${values.slice(0, 12).map((v) => JSON.stringify(v)).join(', ')}. The empty result is probably caused by the condition, not by an absence of data. Do not conclude "nothing found" before checking.`);
      }
    } catch {
      /* text fields etc. */
    }
  }
  return { fixedQuery, fixes, hint: hints.join('\n') };
}

// ---------------- Query DSL ----------------

const QUERY_FIELD_KEYS = new Set(['term', 'terms', 'match', 'match_phrase', 'match_phrase_prefix', 'range', 'prefix', 'wildcard', 'regexp', 'fuzzy', 'match_bool_prefix']);
const PARAM_KEYS = new Set(['boost', '_name', 'case_insensitive', 'value', 'query', 'operator', 'gte', 'gt', 'lte', 'lt', 'format', 'time_zone', 'relation', 'fuzziness', 'minimum_should_match']);

/**
 * Collects field names referenced by a search body. Inside "aggs"/"aggregations" the
 * keys are aggregation names and their definitions use "field": "...", so terms/range
 * there are aggregations, not query clauses.
 */
function collectFields(node: any, out: Set<string>, ctx: 'query' | 'aggs' | 'aggdef' = 'query') {
  if (Array.isArray(node)) {
    node.forEach((n) => collectFields(n, out, ctx));
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (ctx === 'aggs') {
    for (const def of Object.values<any>(node)) collectFields(def, out, 'aggdef');
    return;
  }
  for (const [k, v] of Object.entries<any>(node)) {
    if (k === 'aggs' || k === 'aggregations') {
      collectFields(v, out, 'aggs');
      continue;
    }
    if (ctx === 'aggdef') {
      // e.g. { terms: { field: 'ip', size: 5 }, aggs: {...} } or { filter: { term: {...} } }
      if (k === 'filter' || k === 'filters') {
        collectFields(v, out, 'query');
        continue;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (typeof v.field === 'string') out.add(v.field);
        if (Array.isArray(v.fields)) v.fields.forEach((x: any) => typeof x === 'string' && out.add(x));
        if (Array.isArray(v.sources)) collectFields(v.sources, out, 'aggs');
        if (v.sort) collectSort(v.sort, out);
      }
      continue;
    }
    if (QUERY_FIELD_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const f of Object.keys(v)) if (!PARAM_KEYS.has(f)) out.add(f);
      continue;
    }
    if (k === 'exists' && typeof v?.field === 'string') {
      out.add(v.field);
      continue;
    }
    if (k === 'sort') {
      collectSort(v, out);
      continue;
    }
    if (k === '_source' || k === 'fields' || k === 'script' || k === 'highlight') continue;
    collectFields(v, out, 'query');
  }
}

function collectExactFields(node: any, out: Set<string>, inAggs = false): void {
  if (Array.isArray(node)) return node.forEach((n) => collectExactFields(n, out, inAggs));
  if (!node || typeof node !== 'object') return;
  for (const [k, v] of Object.entries<any>(node)) {
    if (['term', 'terms', 'prefix', 'wildcard'].includes(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      if (typeof v.field === 'string') out.add(v.field); // terms aggregation
      else for (const f of Object.keys(v)) if (!PARAM_KEYS.has(f)) out.add(f);
    }
    if (['cardinality', 'composite'].includes(k) && typeof v?.field === 'string') out.add(v.field);
    collectExactFields(v, out, inAggs || k === 'aggs' || k === 'aggregations');
  }
}

function collectSort(v: any, out: Set<string>) {
  const arr = Array.isArray(v) ? v : [v];
  for (const s of arr) {
    if (typeof s === 'string' && !s.startsWith('_')) out.add(s);
    else if (s && typeof s === 'object') Object.keys(s).filter((x) => !x.startsWith('_')).forEach((x) => out.add(x));
  }
}

function renameField(node: any, from: string, to: string): any {
  if (Array.isArray(node)) return node.map((n) => renameField(n, from, to));
  if (!node || typeof node !== 'object') return node === from ? to : node;
  const out: any = {};
  for (const [k, v] of Object.entries<any>(node)) {
    const key = k === from ? to : k;
    out[key] = (k === 'field' && v === from) ? to : renameField(v, from, to);
  }
  return out;
}

function suggest(field: string, known: string[]): string[] {
  const lower = field.toLowerCase();
  const exactCi = known.filter((k) => k.toLowerCase() === lower);
  if (exactCi.length) return exactCi;
  const suffix = known.filter((k) => k.endsWith(`.${field}`) || k === `${field}.keyword`);
  if (suffix.length) return suffix.slice(0, 5);
  return known
    .map((k) => ({ k, d: lev(lower, k.toLowerCase()) }))
    .filter((x) => x.d <= 2)
    .sort((a, b) => a.d - b.d)
    .map((x) => x.k)
    .slice(0, 5);
}

export async function runDsl(ctx: QueryCtx, index: string, rawBody: any, purpose?: string): Promise<ToolOutcome> {
  const started = Date.now();
  let body: any = rawBody;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(cleanQuery(body));
    } catch (e: any) {
      return { ok: false, forModel: `Error: body is not valid JSON (${e.message}).` };
    }
  }
  if (!index) return { ok: false, forModel: 'Error: index is required.' };
  body = { ...(body ?? {}) };
  const fixes: string[] = [];

  // field validation against field_caps
  const known = await ctx.knownFields(index);
  const knownNames = [...known.keys()];
  const used = new Set<string>();
  collectFields(body, used);
  const problems: string[] = [];
  for (const f of used) {
    if (known.has(f) || f.includes('*')) continue;
    const s = suggest(f, knownNames);
    if (s.length === 1) {
      body = renameField(body, f, s[0]);
      fixes.push(`field ${f} changed to ${s[0]}`);
    } else {
      problems.push(`Unknown field [${f}]${s.length ? `, did you mean one of: ${s.join(', ')}` : ''}`);
    }
  }
  if (problems.length) {
    return { ok: false, forModel: `Query DSL not executed. ${problems.join('; ')}. Use describe_dataset to check field names.` };
  }
  // exact-match clauses (term/terms/prefix/wildcard) and terms aggregations on analysed text
  // fields silently match nothing or fail; use the keyword sub-field when there is one
  const exactOnText = new Set<string>();
  collectExactFields(body, exactOnText);
  for (const f of exactOnText) {
    const types = known.get(f) ?? [];
    if (types.includes('text') && !types.includes('keyword') && known.has(`${f}.keyword`)) {
      body = renameField(body, f, `${f}.keyword`);
      fixes.push(`${f} is a text field; exact match uses ${f}.keyword`);
    }
  }

  if (body.query) {
    try {
      const v: any = await ctx.es.indices.validateQuery({ index, query: body.query, explain: true, ignore_unavailable: true } as any);
      if (!v.valid) {
        const why = v.explanations?.find((x: any) => !x.valid)?.error ?? v.error ?? 'invalid query';
        return { ok: false, forModel: `Query DSL not executed, validation failed: ${String(why).slice(0, 800)}` };
      }
    } catch (e: any) {
      return { ok: false, forModel: `Query DSL validation error: ${esError(e)}` };
    }
  }

  const timeInfo = await ctx.timeFieldFor(index);
  let tf = timeFilterFor(timeInfo, body, ctx);
  const originalQuery = body.query;
  if (tf) body.query = { bool: { must: originalQuery ? [originalQuery] : [{ match_all: {} }], filter: [tf.dsl] } };
  const size = Math.min(Number.isFinite(body.size) ? body.size : 10, Math.min(ctx.settings.maxRows, 100));
  if (body.size !== size) fixes.push(`size set to ${size}`);
  body.size = size;
  body.track_total_hits = true;
  body.timeout = `${ctx.settings.timeoutSec}s`;
  // the index is the validated one; no scroll or point-in-time contexts left open
  for (const k of ['index', 'scroll', 'pit', 'keep_alive']) {
    if (k in body) {
      delete body[k];
      fixes.push(`${k} removed`);
    }
  }

  let res: any;
  try {
    res = await ctx.es.search({ ...body, index, ignore_unavailable: true } as any, reqOpts(ctx, ctx.settings.timeoutSec * 1000));
  } catch (e: any) {
    return { ok: false, forModel: `Search error (query not executed): ${esError(e)}` };
  }
  if (tf?.auto && !(res.hits?.total?.value ?? 0) && !outOfTime(ctx)) {
    try {
      const b2 = { ...body, query: originalQuery ?? { match_all: {} } };
      const r2: any = await ctx.es.search({ ...b2, index, ignore_unavailable: true } as any, reqOpts(ctx, ctx.settings.timeoutSec * 1000));
      if (r2.hits?.total?.value) {
        fixes.push(`no data in the default time range (from ${tf.from}); time limit removed`);
        res = r2;
        body = b2;
        tf = undefined;
      }
    } catch {
      /* keep */
    }
  }
  const total = res.hits?.total?.value ?? res.hits?.hits?.length ?? 0;
  const docs = (res.hits?.hits ?? []).map((h: any) => ({ _index: h._index, _id: h._id, ...trimSource(h._source) }));
  const id = ctx.nextEvidenceId();
  const evidence: Evidence = {
    id,
    kind: 'dsl',
    purpose,
    dataset: index,
    query: `GET ${index}/_search\n${JSON.stringify(body, null, 2)}`,
    language: 'Query DSL',
    hits: total,
    docs: docs.slice(0, 50),
    aggregations: res.aggregations,
    validatedFields: [...used],
    fixes: fixes.length ? fixes : undefined,
    timeFilter: tf ? `${tf.field}: ${tf.from} → ${tf.to}` : undefined,
    source: 'local',
    durationMs: Date.now() - started,
    ts: new Date().toISOString(),
  };
  const lines = [`Evidence ${id}: ${total} matching document(s)${res.hits?.total?.relation === 'gte' ? ' (at least)' : ''}.`];
  if (tf) lines.push(`Time filter applied automatically: ${evidence.timeFilter}.`);
  if (fixes.length) lines.push(`Auto-fixes: ${fixes.join('; ')}`);
  if (res.aggregations) {
    const aggs = ctx.mask ? ctx.mask.maskAggs(res.aggregations, body.aggs ?? body.aggregations) : res.aggregations;
    lines.push(`Aggregations: ${truncate(JSON.stringify(compactAggs(aggs)), 6000)}`);
  }
  if (docs.length) {
    const shownDocs = ctx.mask ? docs.slice(0, 5).map((d: any) => ctx.mask!.maskDoc(d)) : docs.slice(0, 5);
    lines.push(`First documents: ${truncate(JSON.stringify(shownDocs), 4000)}`);
  }
  return { ok: true, forModel: lines.join('\n'), evidence };
}

export async function fieldValues(ctx: QueryCtx, index: string, field: string) {
  if (ctx.mask?.isDropped(field)) return `Field ${field} is sensitive and not available.`;
  try {
    const r: any = await ctx.es.search(
      { index, size: 0, ignore_unavailable: true, aggs: { v: { terms: { field, size: 20 } }, c: { cardinality: { field } } }, timeout: '10s' } as any,
      reqOpts(ctx, 15_000)
    );
    const b = r.aggregations?.v?.buckets ?? [];
    const show = (v: unknown) => (ctx.mask ? ctx.mask.maskFieldValue(field, v) : v);
    return `Field ${field} in ${index}: about ${r.aggregations?.c?.value ?? '?'} distinct values. Top values: ${b.map((x: any) => `${JSON.stringify(show(x.key_as_string ?? x.key))} (${x.doc_count})`).join(', ') || 'none'}`;
  } catch (e: any) {
    return `Cannot get values for ${field}: ${esError(e)}`;
  }
}

// ---------------- helpers ----------------

function capRows(rows: unknown[][]) {
  const kept: unknown[][] = [];
  let bytes = 0;
  for (const r of rows) {
    const s = JSON.stringify(r).length;
    if (bytes + s > MAX_EVIDENCE_BYTES) return { kept, truncated: true };
    bytes += s;
    kept.push(r);
  }
  return { kept, truncated: false };
}

export function tableForModel(columns: string[], rows: unknown[][], max: number) {
  if (!rows.length) return 'No rows.';
  const head = columns.join(' | ');
  const body = rows
    .slice(0, max)
    .map((r) => r.map((v) => truncate(typeof v === 'string' ? v : JSON.stringify(v), 120)).join(' | '))
    .join('\n');
  return `${head}\n${body}${rows.length > max ? `\n… ${rows.length - max} more row(s) kept in the evidence` : ''}`;
}

function trimSource(src: any, depth = 0): any {
  if (!src || typeof src !== 'object') return typeof src === 'string' ? truncate(src, 300) : src;
  if (Array.isArray(src)) return src.slice(0, 10).map((x) => trimSource(x, depth + 1));
  if (depth > 4) return '…';
  const out: any = {};
  for (const [k, v] of Object.entries(src).slice(0, 60)) out[k] = trimSource(v, depth + 1);
  return out;
}

function compactAggs(a: any, depth = 0): any {
  if (!a || typeof a !== 'object') return a;
  if (Array.isArray(a)) return a.slice(0, 25).map((x) => compactAggs(x, depth + 1));
  const out: any = {};
  for (const [k, v] of Object.entries<any>(a)) {
    if (k === 'doc_count_error_upper_bound' || k === 'sum_other_doc_count' && !v) continue;
    out[k] = depth > 6 ? '…' : compactAggs(v, depth + 1);
  }
  return out;
}

function truncate(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lev(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
