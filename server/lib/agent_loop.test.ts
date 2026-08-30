/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * The agent loop with a scripted model (no network): tool calls, evidence, time ranges,
 * citations, retries, fallback and the history kept for the next turn.
 */
import { runTurn, TURN_BUDGET_MS } from './agent';
import { chat, LlmError } from './llm';
import { Masker } from './masking';

jest.mock('./llm', () => {
  const actual = jest.requireActual('./llm');
  return { ...actual, chat: jest.fn() };
});
const chatMock = chat as jest.Mock;

type Reply = { text?: string; calls?: Array<{ name: string; args: any }>; stopReason?: string } | Error;
let callSeq = 0;
function script(...replies: Reply[]) {
  chatMock.mockReset();
  for (const r of replies) {
    if (r instanceof Error) chatMock.mockRejectedValueOnce(r);
    else
      chatMock.mockResolvedValueOnce({
        text: r.text ?? '',
        toolCalls: (r.calls ?? []).map((c) => ({ id: `call${++callSeq}`, name: c.name, args: c.args })),
        stopReason: r.stopReason,
        usage: { input: 100, output: 10 },
      });
  }
}

const settings: any = {
  model: 'primary',
  provider: 'openai',
  baseUrl: 'http://model',
  timeoutSec: 30,
  maxRows: 100,
  maxTimeRangeDays: 7,
  allowReadWrite: false,
};

function makeDeps(over: any = {}) {
  const esqlBodies: any[] = [];
  const es: any = {
    fieldCaps: jest.fn(async () => ({ fields: { '@timestamp': { date: {} }, 'host.name': { keyword: {} } } })),
    esql: { query: jest.fn(async () => ({ columns: [{ name: 'requests', type: 'long' }, { name: 'host', type: 'keyword' }], values: [[7, 'web-1']] })) },
    transport: {
      request: jest.fn(async (req: any) => {
        esqlBodies.push(req.body);
        return { columns: [{ name: 'last_seen', type: 'date' }, { name: 'host.name', type: 'keyword' }], values: [['2026-08-26T10:00:00Z', 'web-1'], ['2026-08-26T09:00:00Z', 'web-2']] };
      }),
    },
  };
  const profiles: any = {
    listDatasets: async () => [{ id: 'logs-*', pattern: 'logs-*', type: 'data stream' }],
    filterReadable: async (_es: any, ids: string[]) => new Set(ids),
    summaries: async () => new Map(),
    notes: async () => [],
    resolveDataset: async () => undefined,
    storedProfile: async () => undefined,
    searchHidden: async () => [],
    formatForModel: () => '',
  };
  const events: any[] = [];
  const deps: any = {
    es,
    settings,
    profiles,
    audit: { log: jest.fn() },
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    user: 'analyst',
    owner: 'o1:["native","analyst"]',
    space: 'default',
    scopes: [],
    mode: 'ro',
    esVersion: '9.5.1',
    dataViewNames: async () => new Map(),
    emit: (e: any) => events.push(e),
    lang: 'en',
    masker: new Masker({ enabled: false, fieldRules: new Map(), contentScan: false, salt: 's', map: {} }),
    kind: 'chat',
    writeChanges: ['documents', 'dashboards', 'cases', 'alerts', 'rules'],
    ...over,
  };
  return { deps, es, esqlBodies, events };
}

const newConv = (): any => ({ id: 'c1', user: 'analyst', title: '', createdAt: '', updatedAt: '', messages: [], evidence: [], llmHistory: [], maskMap: {} });
const MAXQ = 'FROM logs-* | STATS last_seen = MAX(@timestamp) BY host.name';

describe('agent loop', () => {
  it('runs a query, cites it, strips an echoed evidence record and keeps the record out of the answer history', async () => {
    script(
      { calls: [{ name: 'esql_query', args: { query: MAXQ, purpose: 'Last seen per host' } }] },
      { text: 'web-1 was seen last [E1].\n\n(Evidence from this turn: E1 = ES|QL on logs-*, 2 hit(s): FROM logs-*)' }
    );
    const { deps } = makeDeps();
    const conv = newConv();
    const msg: any = await runTurn(deps, conv, 'Which hosts were seen last?');
    expect(msg.text).toBe('web-1 was seen last [E1].');
    expect(conv.evidence.map((e: any) => e.id)).toEqual(['E1']);
    expect(conv.llmHistory).toHaveLength(2);
    expect(conv.llmHistory[0].role).toBe('user');
    expect(conv.llmHistory[0].content).toMatch(/^Which hosts were seen last\?\n\n\[System record/);
    expect(conv.llmHistory[0].content).toContain('E1 = ES|QL');
    expect(conv.llmHistory[1]).toEqual({ role: 'assistant', content: 'web-1 was seen last [E1].' });
  });

  it('the next turn sends no evidence record in an assistant message', async () => {
    script({ calls: [{ name: 'esql_query', args: { query: MAXQ } }] }, { text: 'A [E1].' }, { text: 'Follow-up answer [E1].' });
    const { deps } = makeDeps();
    const conv = newConv();
    await runTurn(deps, conv, 'q1');
    await runTurn(deps, conv, 'q2');
    const sent = chatMock.mock.calls[2][2] as any[];
    const assistants = sent.filter((m) => m.role === 'assistant');
    expect(assistants.length).toBeGreaterThan(0);
    expect(assistants.some((m) => /Evidence from this turn|System record/.test(m.content))).toBe(false);
  });

  it('applies the page / workflow time range to a MAX(@timestamp) query', async () => {
    script({ calls: [{ name: 'esql_query', args: { query: MAXQ } }] }, { text: 'Done [E1].' });
    const page = { app: 'workflows', timeRange: { from: '2026-08-25T12:00:00.000Z', to: '2026-08-26T12:00:00.000Z' }, timeZone: 'UTC' };
    const { deps, esqlBodies } = makeDeps({ page });
    const conv = newConv();
    await runTurn(deps, conv, 'q');
    expect(esqlBodies[0].filter).toEqual({ range: { '@timestamp': { gte: page.timeRange.from, lte: page.timeRange.to } } });
    expect(conv.evidence[0].timeFilter).toBe(`@timestamp: ${page.timeRange.from} → ${page.timeRange.to}`);
    const system = (chatMock.mock.calls[0][2] as any[])[0].content as string;
    expect(system).toContain(`time range ${page.timeRange.from} → ${page.timeRange.to}`);
  });

  it('filters a query on the time field of the Kibana data view (not @timestamp)', async () => {
    script({ calls: [{ name: 'esql_query', args: { query: 'FROM orders | STATS n = COUNT(*)' } }] }, { text: 'Done [E1].' });
    const { deps, esqlBodies } = makeDeps({ dataViewNames: async () => new Map([['orders', { timeField: 'event.created' }]]) });
    const conv = newConv();
    await runTurn(deps, conv, 'q');
    expect(Object.keys(esqlBodies[0].filter.range)).toEqual(['event.created']);
    expect(conv.evidence[0].timeRange.field).toBe('event.created');
  });

  it('removes citations of evidence that does not exist', async () => {
    script({ text: 'Made up [E9] and nothing else.' });
    const { deps } = makeDeps();
    const msg: any = await runTurn(deps, newConv(), 'q');
    expect(msg.text).toBe('Made up  and nothing else.');
  });

  it('asks once more after an empty reply', async () => {
    script({ text: '' }, { text: 'Second try.' });
    const { deps } = makeDeps();
    const msg: any = await runTurn(deps, newConv(), 'q');
    expect(msg.text).toBe('Second try.');
    expect(chatMock).toHaveBeenCalledTimes(2);
  });

  it('the fallback model finishes the turn when the model fails (e.g. a timeout)', async () => {
    script(new LlmError('timeout of 120000ms exceeded'), { text: 'Fallback answer.' });
    const fallback = { settings: { ...settings, model: 'backup' } };
    const { deps } = makeDeps({ fallback });
    const msg: any = await runTurn(deps, newConv(), 'q');
    expect(msg.text).toBe('Fallback answer.');
    expect(msg.meta.fallback).toBe(true);
    expect(chatMock.mock.calls[1][0].model).toBe('backup');
  });

  describe('time limit of a turn', () => {
    let offset = 0;
    let spy: jest.SpyInstance;
    beforeEach(() => {
      offset = 0;
      const real = Date.now.bind(Date);
      spy = jest.spyOn(Date, 'now').mockImplementation(() => real() + offset);
    });
    afterEach(() => spy.mockRestore());
    const limit = (i: number) => chatMock.mock.calls[i][5];
    const near = (ms: number, min: number) => {
      expect(ms).toBeLessThanOrEqual(min * 60_000);
      expect(ms).toBeGreaterThan(min * 60_000 - 10_000);
    };
    /** a model call that takes `min` minutes, then replies or fails */
    const slow = (min: number, reply: any) =>
      chatMock.mockImplementationOnce(async () => {
        offset += min * 60_000;
        if (reply instanceof Error) throw reply;
        return { toolCalls: [], usage: {}, ...reply };
      });

    it('is 5 minutes for a question and 15 for an investigation, a fifth of it for the answer', async () => {
      expect(TURN_BUDGET_MS).toEqual({ chat: 5 * 60_000, deep: 15 * 60_000 });
      script({ text: 'A.' });
      await runTurn(makeDeps({ kind: 'chat' }).deps, newConv(), 'q');
      near(limit(0), 4);
      for (const kind of ['background', 'api']) {
        script({ text: 'B.' });
        await runTurn(makeDeps({ kind }).deps, newConv(), 'q');
        near(limit(0), 12);
      }
    });

    it('a call that uses up the research time is followed by an answer, not an error', async () => {
      script({ calls: [{ name: 'esql_query', args: { query: MAXQ } }] });
      slow(12, new LlmError('The model did not answer in time'));
      slow(1, { text: 'Partial answer [E1].' });
      const msg: any = await runTurn(makeDeps({ kind: 'background' }).deps, newConv(), 'q');
      expect(msg.text).toContain('Partial answer [E1]');
      expect(msg.meta.error).toBeUndefined();
      expect(chatMock.mock.calls[2][3]).toEqual([]);
      near(limit(2), 3);
      expect(msg.steps.every((s: any) => s.status !== 'running')).toBe(true);
    });

    it('tool calls asked for after the research time are not run', async () => {
      script();
      slow(4, { text: '', toolCalls: [{ id: 'late', name: 'esql_query', args: { query: MAXQ } }] });
      slow(0, { text: 'Answer.' });
      const { deps, es } = makeDeps({ kind: 'chat' });
      const msg: any = await runTurn(deps, newConv(), 'q');
      expect(msg.text).toBe('Answer.');
      expect(es.transport.request).not.toHaveBeenCalled();
      near(limit(1), 1);
    });

    it('a hanging model leaves time for the fallback', async () => {
      script();
      slow(2, new LlmError('The model did not answer in time'));
      slow(0, { text: 'Fallback answer.' });
      const msg: any = await runTurn(makeDeps({ kind: 'chat', fallback: { settings: { ...settings, model: 'backup' } } }).deps, newConv(), 'q');
      expect(msg.text).toBe('Fallback answer.');
      near(limit(0), 2);
      near(limit(1), 2);
      expect(chatMock.mock.calls[1][3].length).toBeGreaterThan(0);
    });

    it('a timer that fires just before the clock still counts as out of time', async () => {
      script();
      slow(4 - 0.5 / 60, new LlmError('The model did not answer in time'));
      slow(0, { text: 'Answer.' });
      const msg: any = await runTurn(makeDeps({ kind: 'chat' }).deps, newConv(), 'q');
      expect(msg.text).toBe('Answer.');
      expect(chatMock.mock.calls[1][3]).toEqual([]);
    });

    it('a model that still asks for tools in the answer round does not go on', async () => {
      script();
      slow(4, new LlmError('The model did not answer in time'));
      slow(0, { text: 'What I found.', toolCalls: [{ id: 'x', name: 'esql_query', args: { query: MAXQ } }] });
      const msg: any = await runTurn(makeDeps({ kind: 'chat' }).deps, newConv(), 'q');
      expect(msg.text).toContain('What I found.');
      expect(chatMock).toHaveBeenCalledTimes(2);
    });

    it('a query that runs past the limit still leaves a minute for the answer', async () => {
      script({ calls: [{ name: 'esql_query', args: { query: MAXQ } }] });
      slow(0, { text: 'Answer [E1].' });
      const { deps, es } = makeDeps({ kind: 'chat' });
      const run = es.transport.request.getMockImplementation();
      es.transport.request.mockImplementation(async (r: any) => {
        offset += 6 * 60_000;
        return run(r);
      });
      const msg: any = await runTurn(deps, newConv(), 'q');
      expect(msg.text).toContain('Answer [E1]');
      near(limit(1), 1);
    });

    it('a final answer that takes too long ends the turn: nothing runs past the limit', async () => {
      script();
      slow(4, new LlmError('The model did not answer in time'));
      slow(1, new LlmError('The model did not answer in time'));
      const msg: any = await runTurn(makeDeps({ kind: 'chat' }).deps, newConv(), 'q');
      expect(msg.meta.error).toMatch(/in time/);
      expect(chatMock).toHaveBeenCalledTimes(2);
    });
  });

  it('without a fallback a model failure becomes an error answer', async () => {
    script(new LlmError('timeout of 120000ms exceeded'));
    const { deps } = makeDeps();
    const msg: any = await runTurn(deps, newConv(), 'q');
    expect(msg.meta.error).toMatch(/timeout/);
  });

  it('does not run the same tool call twice', async () => {
    const call = { name: 'esql_query', args: { query: MAXQ } };
    script({ calls: [call] }, { calls: [call] }, { text: 'A [E1].' });
    const { deps, es } = makeDeps();
    await runTurn(deps, newConv(), 'q');
    expect(es.transport.request).toHaveBeenCalledTimes(1);
  });

  it('stops calling tools after the step limit and answers', async () => {
    const replies: Reply[] = [];
    for (let i = 0; i < 7; i++) replies.push({ calls: [{ name: 'esql_query', args: { query: `${MAXQ} | LIMIT ${i + 1}` } }] });
    replies.push({ text: 'Final.' });
    script(...replies);
    const { deps } = makeDeps();
    const msg: any = await runTurn(deps, newConv(), 'q');
    expect(msg.text).toBe('Final.');
    expect(chatMock.mock.calls[7][3]).toEqual([]); // no tools offered in the last round
  });

  it('show_chart charts an evidence of the turn; show_dashboard_panel shows any panel type through the dashboard', async () => {
    script(
      { calls: [{ name: 'esql_query', args: { query: 'FROM logs-* | STATS requests = COUNT(*) BY host' } }] },
      { calls: [{ name: 'show_chart', args: { evidence: 'E1', title: 'Requests by host', chart: 'bar', x: 'host', y: ['requests'] } }] },
      { calls: [{ name: 'show_dashboard_panel', args: { dashboard: 'd1', panel: '1' } }] },
      { text: 'Here is the chart.' }
    );
    const so = { get: jest.fn(async () => ({ attributes: { title: 'D', panelsJSON: JSON.stringify([{ type: 'visualization', panelIndex: 'p', title: 'Notes' }]) }, references: [] })), find: jest.fn(async () => ({ saved_objects: [] })) };
    const { deps, es } = makeDeps({ kibana: { so, es: {}, spacePrefix: '' } });
    const msg: any = await runTurn(deps, newConv(), 'chart requests by host');
    expect(msg.visuals).toHaveLength(2);
    expect(msg.visuals[0]).toMatchObject({ source: 'chart', title: 'Requests by host', chart: 'bar', evidenceId: 'E1', timeField: '@timestamp' });
    expect(msg.visuals[0].attributes.state.query.esql).toBe(es.transport.request.mock.calls[0][0].body.query); // the query the evidence ran
    // the chart query uses the evidence time window on the same field
    const evFilter = es.transport.request.mock.calls[0][0].body.filter.range['@timestamp'];
    const chartFilter = es.esql.query.mock.calls[0][0].filter.range['@timestamp'];
    expect(Date.parse(chartFilter.gte)).toBe(Date.parse(msg.visuals[0].timeRange.from));
    expect(evFilter.gte).toBe('now-7d');
    expect(msg.visuals[1]).toMatchObject({ source: 'dashboard', panelId: 'p', panelType: 'visualization', title: 'Notes' });
  });

  it('working mode: a name that is no method is refused (also names every object has)', async () => {
    script({ calls: [{ name: 'load_skill', args: { name: 'constructor' } }] }, { text: 'Done.' });
    const msg: any = await runTurn(makeDeps({ skill: 'toString' }).deps, newConv(), 'q');
    expect((chatMock.mock.calls[1][2] as any[]).find((m) => m.role === 'tool').content).toMatch(/Unknown method/);
    expect(msg.meta.skills).toEqual(['analysis']);
    expect(msg.meta.error).toBeUndefined();
  });

  it('working mode: the page picks it, the model can load one more, the user can pick another', async () => {
    script({ calls: [{ name: 'load_skill', args: { name: 'observability' } }] }, { calls: [{ name: 'load_skill', args: { name: 'platform' } }] }, { text: 'Done.' });
    const { deps } = makeDeps({ page: { app: 'security', route: '/app/security/alerts' } });
    const msg: any = await runTurn(deps, newConv(), 'why is the CPU of web-1 high?');
    const system = (chatMock.mock.calls[0][2] as any[])[0].content as string;
    expect(system).toContain('Security investigation:');
    expect(system).not.toContain('Observability:\n');
    expect(system).toMatch(/^- observability: /m);
    const toolMsgs = (chatMock.mock.calls[2][2] as any[]).filter((m) => m.role === 'tool');
    expect(toolMsgs[0].content).toContain('Observability:');
    expect(toolMsgs[1].content).toMatch(/Already using security and observability/);
    expect(msg.meta.skills).toEqual(['security', 'observability']);

    script({ text: 'ok' });
    const picked: any = await runTurn(makeDeps({ page: { app: 'security', route: '/app/security/alerts' }, skill: 'platform' }).deps, newConv(), 'q');
    expect(picked.meta.skills).toEqual(['platform']);
    expect(((chatMock.mock.calls[0][2] as any[])[0].content as string)).toContain('Platform operations:');

    script({ text: 'ok' });
    expect(((await runTurn(makeDeps().deps, newConv(), 'q')) as any).meta.skills).toEqual(['analysis']);
  });
});

