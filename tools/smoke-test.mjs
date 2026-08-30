#!/usr/bin/env node
/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * API-level release checks: the [A] items of docs/development/testing.md.
 * Needs Node 18+ and a Kibana with the plugin installed and a model configured.
 *
 *   KBN_URL=http://127.0.0.1:5601 KBN_USER=elastic KBN_PASS=... \
 *   SMOKE_INDEX=my-logs \
 *   [LIMITED_USER=... LIMITED_PASS=...] [ES_URL=https://...:9200] [ES_INSECURE=1] \
 *   node tools/smoke-test.mjs
 *
 * Optional: SMOKE_SPACE (space id for the dashboards check), SMOKE_DASHBOARD (dashboard id for G5),
 * SMOKE_SKIP=chat,api,...
 * The script creates conversations named "smoke: …" and deletes them at the end.
 */

const env = process.env;
const KBN = (env.KBN_URL ?? 'http://127.0.0.1:5601').replace(/\/$/, '');
const INDEX = env.SMOKE_INDEX;
const SKIP = new Set((env.SMOKE_SKIP ?? '').split(',').filter(Boolean));
if (!env.KBN_USER || !env.KBN_PASS || !INDEX) {
  console.error('Set KBN_USER, KBN_PASS and SMOKE_INDEX (see the header of this file).');
  process.exit(2);
}
if (env.ES_INSECURE) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const auth = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const ADMIN = auth(env.KBN_USER, env.KBN_PASS);
const LIMITED = env.LIMITED_USER ? auth(env.LIMITED_USER, env.LIMITED_PASS ?? '') : undefined;

async function kbn(method, path, body, who = ADMIN, raw = false) {
  const r = await fetch(KBN + path, {
    method,
    headers: { authorization: who, 'kbn-xsrf': 'smoke', 'x-elastic-internal-origin': 'kibana', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw) return r;
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}: ${json.message ?? text.slice(0, 200)}`);
  return json;
}

async function es(method, path, body) {
  const r = await fetch(env.ES_URL.replace(/\/$/, '') + path, {
    method,
    headers: { authorization: ADMIN, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return r.json();
}

/** chat as NDJSON stream → final message */
async function ask(question, who = ADMIN, extra = {}) {
  const r = await kbn('POST', '/internal/tocharian_ai/chat', { message: question, mode: 'ro', lang: 'en', ...extra }, who, true);
  if (!r.ok) throw new Error(`chat → ${r.status}: ${(await r.text()).slice(0, 200)}`);
  let conversationId;
  let message;
  let error;
  for (const line of (await r.text()).split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e.type === 'conversation') conversationId = e.id;
    if (e.type === 'message') message = e;
    if (e.type === 'error') error = e.message;
  }
  return { conversationId, message: message?.message, evidence: message?.evidence ?? [], error };
}

const results = [];
const created = []; // [who, conversationId]
async function check(id, title, fn) {
  if (SKIP.has(id.split(' ')[0].toLowerCase()) || SKIP.has(id)) {
    results.push({ id, title, status: 'skip' });
    return;
  }
  const t = Date.now();
  try {
    const note = await fn();
    results.push({ id, title, status: 'pass', note: note ?? '', ms: Date.now() - t });
  } catch (e) {
    results.push({ id, title, status: 'FAIL', note: e?.message ?? String(e), ms: Date.now() - t });
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

let config;
await check('S1', 'plugin answers, storage under .kibana-', async () => {
  config = await kbn('GET', '/internal/tocharian_ai/config');
  const st = config.status;
  assert(st.profileIndex.startsWith('.kibana-'), `profile index is ${st.profileIndex}`);
  assert(st.auditDataStream.startsWith('.kibana-'), `activity data stream is ${st.auditDataStream}`);
  return `version ${st.pluginVersion}, Elasticsearch ${st.esVersion}`;
});

await check('S2', 'migration finished', async () => {
  const m = await kbn('GET', '/internal/tocharian_ai/migration');
  assert(m.done, `not done: ${m.error ?? 'unknown'}`);
  return m.steps.length ? m.steps.join('; ') : 'nothing to move';
});

let license;
await check('L1', 'license state', async () => {
  license = await kbn('GET', '/internal/tocharian_ai/license');
  return `${license.status}${license.issuedTo ? ` · ${license.issuedTo}` : ''}${license.features?.length ? ` · ${license.features.join(',')}` : ''}`;
});

await check('D1', 'catalog (admin)', async () => {
  const c = await kbn('GET', '/internal/tocharian_ai/catalog');
  assert(c.datasets.some((d) => d.id === INDEX || d.pattern === INDEX || d.id.startsWith(INDEX)), `${INDEX} not in the catalog`);
  return `${c.datasets.length} datasets, ${c.notes.length} notes`;
});

if (LIMITED) {
  await check('D1 limited', 'catalog (limited user) only shows readable datasets and their notes', async () => {
    const [mine, all] = await Promise.all([kbn('GET', '/internal/tocharian_ai/catalog', undefined, LIMITED), kbn('GET', '/internal/tocharian_ai/catalog')]);
    assert(mine.datasets.length < all.datasets.length, `limited user sees ${mine.datasets.length} of ${all.datasets.length} datasets`);
    const ids = new Set(mine.datasets.map((d) => d.id));
    const leaked = mine.notes.filter((n) => n.dataset && !ids.has(n.dataset));
    assert(!leaked.length, `notes about unreadable datasets: ${leaked.map((n) => n.dataset).join(', ')}`);
    return `${mine.datasets.length} datasets`;
  });
}

await check('C1', 'question with evidence', async () => {
  const r = await ask(`smoke: How many documents does ${INDEX} contain in total? Answer with the number.`);
  if (r.conversationId) created.push([ADMIN, r.conversationId]);
  assert(!r.error && r.message && !r.message.meta?.error, r.error ?? r.message?.meta?.error ?? 'no answer');
  assert(r.evidence.length > 0, 'no evidence');
  assert(r.message.text.trim().length > 0, 'empty answer');
  return `${r.evidence.length} evidence, ${r.message.meta?.tokensIn ?? '?'}+${r.message.meta?.tokensOut ?? '?'} tokens`;
});

await check('B3', 'active runs are listed', async () => {
  const p = kbn('POST', '/api/tocharian_ai/investigations', { question: `smoke: List the 3 most common values of one keyword field in ${INDEX}.`, wait: 0 });
  const started = await p;
  created.push([ADMIN, started.id]);
  assert(started.status === 'running', `status ${started.status}`);
  // saved without an index refresh: becomes searchable within about a second
  let listed = false;
  for (let i = 0; i < 5 && !listed; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const active = await kbn('GET', '/internal/tocharian_ai/runs/active');
    listed = active.runs.some((r) => r.conversationId === started.id);
  }
  assert(listed, 'run not listed');
  // A2: poll to the end
  for (let i = 0; i < 60; i++) {
    const s = await kbn('GET', `/api/tocharian_ai/investigations/${started.id}`);
    if (s.status !== 'running') {
      assert(s.status === 'done', `ended with ${s.status}: ${s.answer ?? ''}`);
      return `done after ~${i * 5}s (also covers A2)`;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error('still running after 5 minutes');
});

await check('A1', 'investigations API with wait', async () => {
  const r = await kbn('POST', '/api/tocharian_ai/investigations', { question: `smoke: What time range does ${INDEX} cover?`, wait: 180, deep: false });
  created.push([ADMIN, r.id]);
  assert(r.status === 'done', `status ${r.status}`);
  assert(r.evidence?.length, 'no evidence');
  return `${r.evidence.length} evidence`;
});

if (LIMITED) {
  await check('S4', 'limited user question is recorded in the activity data stream', async () => {
    const r = await ask(`smoke: How many documents are in ${INDEX}?`, LIMITED);
    if (r.conversationId) created.push([LIMITED, r.conversationId]);
    assert(r.message && !r.message.meta?.error, r.error ?? r.message?.meta?.error ?? 'no answer');
    if (!env.ES_URL) return 'answered (set ES_URL to also check the record)';
    await new Promise((res) => setTimeout(res, 2000));
    const ds = config.status.auditDataStream;
    const q = await es('POST', `/${ds}/_search`, {
      size: 1,
      query: { bool: { filter: [{ term: { 'event.action': 'tocharian_ai.ask' } }, { term: { 'user.name': env.LIMITED_USER } }, { range: { '@timestamp': { gte: 'now-5m' } } }] } },
    });
    assert(q.hits?.total?.value > 0, `no record for ${env.LIMITED_USER} in ${ds}`);
    return 'recorded';
  });
}

await check('G1', 'dashboards install', async () => {
  if (!license?.features?.includes('dashboards')) return 'not licensed: skipped';
  const prefix = env.SMOKE_SPACE ? `/s/${env.SMOKE_SPACE}` : '';
  const r = await kbn('POST', `${prefix}/internal/tocharian_ai/dashboards/install`, { lang: 'en' });
  assert(r.installed, 'not installed');
  const dv = await kbn('GET', `${prefix}/api/data_views/data_view/tocharian-ai-audit`);
  assert(dv.data_view?.title === config.status.auditDataStream, `data view points at ${dv.data_view?.title}`);
  return 'installed; data view ok';
});

if (env.SMOKE_DASHBOARD) {
  await check('G5', 'dashboard panels re-run and checked for changes', async () => {
    const prefix = env.SMOKE_SPACE ? `/s/${env.SMOKE_SPACE}` : '';
    const r = await kbn('POST', `${prefix}/internal/tocharian_ai/dashboard/insights`, { dashboardId: env.SMOKE_DASHBOARD, timeRange: { from: 'now-24h', to: 'now' } });
    const ok = r.panels.filter((p) => p.status === 'ok').length;
    assert(ok > 0, `no panel re-run: ${r.panels.map((p) => `${p.title}: ${p.reason}`).join('; ')}`);
    return `${ok} of ${r.panels.length} panels re-run, ${r.findings.length} change(s), ${r.ms} ms`;
  });
}

// cleanup
for (const [who, id] of created) await kbn('DELETE', `/internal/tocharian_ai/conversations/${encodeURIComponent(id)}`, undefined, who).catch(() => undefined);

const w = Math.max(...results.map((r) => r.id.length));
for (const r of results) console.log(`${r.status.padEnd(4)}  ${r.id.padEnd(w)}  ${r.title}${r.note ? ` — ${r.note}` : ''}`);
const failed = results.filter((r) => r.status === 'FAIL').length;
console.log(`\n${results.length - failed} of ${results.length} passed or skipped${failed ? `, ${failed} FAILED` : ''}. Now do the [M] items of docs/development/testing.md.`);
process.exit(failed ? 1 : 0);
