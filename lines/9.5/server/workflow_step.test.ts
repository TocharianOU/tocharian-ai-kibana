/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * The Workflows step against a fake Kibana: identity, privilege, space, time range, start and poll.
 */
import { investigateStep, resolveTimeRange } from './workflow_step';
import { RunBusyError, settleStaleRun, startRun } from './routes/helpers';

jest.mock('./routes/helpers', () => {
  const actual = jest.requireActual('./routes/helpers');
  return { ...actual, startRun: jest.fn(), settleStaleRun: jest.fn() };
});
// the owner key of analyst in realm native1 (see server/lib/owner.ts)
const OWNER = 'o1:["native1","analyst"]';
const startRunMock = startRun as jest.Mock;

const NOW = new Date('2026-08-26T12:00:00.000Z');

function services(opts: { allowed?: boolean; user?: string; conv?: any; publicBaseUrl?: string } = {}) {
  const spaces = new WeakMap<object, string>();
  return {
    core: {
      elasticsearch: { client: { asScoped: () => ({ asCurrentUser: { security: { authenticate: async () => ({ username: opts.user ?? 'analyst', lookup_realm: { name: 'native1' } }) } } }) } },
      savedObjects: { getScopedClient: () => ({}) },
      uiSettings: { asScopedToClient: () => ({}) },
      http: { basePath: { publicBaseUrl: opts.publicBaseUrl } },
    },
    security: {
      authz: {
        actions: { api: { get: (p: string) => `api:${p}` } },
        checkPrivilegesWithRequest: () => ({ atSpace: async () => ({ hasAllRequested: opts.allowed ?? true }) }),
      },
    },
    setSpace: (req: object, space: string) => spaces.set(req, space),
    spaces,
    conversations: { get: jest.fn(async () => opts.conv) },
  } as any;
}

const fakeRequest = {};
const ctx = (input: any, spaceId = 'default', state?: any) => ({
  input,
  state,
  attempt: 1,
  contextManager: { getFakeRequest: () => fakeRequest, getContext: () => ({ workflow: { spaceId } }) },
  logger: { info: jest.fn(), warn: jest.fn() },
});

const doneConv = (answer: string) => ({
  id: 'c1',
  updatedAt: NOW.toISOString(),
  evidence: [{ id: 'E1', language: 'ES|QL', dataset: 'logs', query: 'FROM logs | STATS MAX(@timestamp)', hits: 2, timeFilter: '@timestamp: a → b' }],
  messages: [
    { role: 'user', text: 'q' },
    { role: 'assistant', text: answer, evidenceIds: ['E1'], meta: { model: 'm1' } },
  ],
});

beforeEach(() => {
  startRunMock.mockReset();
  startRunMock.mockResolvedValue({ run: { id: 'r1' }, conv: { id: 'c1' } });
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
});
afterEach(() => jest.useRealTimers());

describe('resolveTimeRange', () => {
  it('fixes date math to absolute UTC times', () => {
    expect(resolveTimeRange({ from: 'now-24h', to: 'now' }, NOW)).toEqual({ from: '2026-08-25T12:00:00.000Z', to: '2026-08-26T12:00:00.000Z' });
  });
  it('accepts ISO times with an offset', () => {
    expect(resolveTimeRange({ from: '2026-08-01T08:00:00+08:00', to: 'now' }, NOW).from).toBe('2026-08-01T00:00:00.000Z');
  });
  it('rounds the end up, in UTC whatever the server time zone (jest runs in America/New_York)', () => {
    expect(resolveTimeRange({ from: 'now/d', to: 'now/d' }, NOW)).toEqual({ from: '2026-08-26T00:00:00.000Z', to: '2026-08-26T23:59:59.999Z' });
  });
  it('accepts ISO times', () => {
    expect(resolveTimeRange({ from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' }, NOW)).toEqual({ from: '2026-08-01T00:00:00.000Z', to: '2026-08-02T00:00:00.000Z' });
  });
  it('rejects nonsense and reversed ranges with a clear message', () => {
    expect(() => resolveTimeRange({ from: 'yesterday', to: 'now' }, NOW)).toThrow(/time_range.from "yesterday" is not a valid time/);
    expect(() => resolveTimeRange({ from: 'now', to: 'now-1h' }, NOW)).toThrow(/is after/);
  });
});

describe('investigate step: start', () => {
  it('starts a read-only run as the workflow user, in the workflow space, with a fixed time range', async () => {
    const s = services();
    const step = investigateStep(() => s);
    const c = ctx({ question: 'Why?', data: { rule: 'r' }, time_range: { from: 'now-1h', to: 'now' }, model: 'm2', deep: false }, 'sec');
    const r: any = await step.start(c as any);
    expect(r.error).toBeUndefined();
    expect(r.state).toEqual({ id: 'c1', user: 'analyst', owner: OWNER, space: 'sec', time: { from: '2026-08-26T11:00:00.000Z', to: '2026-08-26T12:00:00.000Z' } });
    const [, , , body] = startRunMock.mock.calls[0];
    expect(body).toMatchObject({ mode: 'ro', kind: 'chat', modelId: 'm2', lang: 'en' });
    expect(body.context.timeRange).toEqual({ from: '2026-08-26T11:00:00.000Z', to: '2026-08-26T12:00:00.000Z' });
    expect(body.message).toContain('"rule": "r"');
    expect(s.spaces.get(fakeRequest)).toBe('sec');
  });
  it('deep investigation by default and no time range when none is given', async () => {
    const step = investigateStep(() => services());
    await step.start(ctx({ question: 'q' }) as any);
    const body = startRunMock.mock.calls[0][3];
    expect(body.kind).toBe('api');
    expect(body.context.timeRange).toBeUndefined();
  });
  it('continues an earlier investigation', async () => {
    const step = investigateStep(() => services());
    await step.start(ctx({ question: 'and then?', investigation_id: 'c0' }) as any);
    expect(startRunMock.mock.calls[0][3].conversationId).toBe('c0');
  });
  it('refuses a user without the feature privilege, without starting anything', async () => {
    const step = investigateStep(() => services({ allowed: false, user: 'guest' }));
    const r: any = await step.start(ctx({ question: 'q' }, 'ops') as any);
    expect(r.error.message).toBe('Tocharian AI: user guest has no Tocharian AI privilege in space ops');
    expect(startRunMock).not.toHaveBeenCalled();
  });
  it('fails on an invalid time range before starting', async () => {
    const step = investigateStep(() => services());
    const r: any = await step.start(ctx({ question: 'q', time_range: { from: 'last week', to: 'now' } }) as any);
    expect(r.error.message).toMatch(/not a valid time/);
    expect(startRunMock).not.toHaveBeenCalled();
  });
  it('reports a busy investigation', async () => {
    startRunMock.mockRejectedValue(new RunBusyError('An answer is already being prepared'));
    const step = investigateStep(() => services());
    const r: any = await step.start(ctx({ question: 'q', investigation_id: 'c0' }) as any);
    expect(r.error.message).toBe('Tocharian AI: An answer is already being prepared');
  });
  it('reports a model error', async () => {
    startRunMock.mockRejectedValue(new Error('This model is not available.'));
    const r: any = await investigateStep(() => services()).start(ctx({ question: 'q', model: 'x' }) as any);
    expect(r.error.message).toBe('Tocharian AI: This model is not available.');
  });
});

describe('investigate step: poll', () => {
  const state = { id: 'c1', user: 'analyst', owner: OWNER, space: 'sec', time: { from: 'A', to: 'B' } };
  it('keeps waiting while running', async () => {
    const conv = { id: 'c1', messages: [{ role: 'user', text: 'q' }], evidence: [], activeRun: { id: 'r1', status: 'running' } };
    const r: any = await investigateStep(() => services({ conv })).poll(ctx({}, 'sec', state) as any);
    expect(r).toEqual({ state });
  });
  it('returns answer, evidence with time filter, time range, link and report when done', async () => {
    const s = services({ conv: doneConv('Answer [E1].'), publicBaseUrl: 'https://kb.example/' });
    const r: any = await investigateStep(() => s).poll(ctx({}, 'sec', state) as any);
    expect(s.conversations.get).toHaveBeenCalledWith('c1', { name: 'analyst', key: OWNER }, 'sec');
    expect(settleStaleRun).toHaveBeenCalled();
    expect(r.output).toMatchObject({
      id: 'c1',
      status: 'done',
      answer: 'Answer [E1].',
      model: 'm1',
      pending_changes: 0,
      time_range: { from: 'A', to: 'B' },
      url: 'https://kb.example/s/sec/app/tocharianAi/c/c1',
    });
    expect(r.output.evidence[0]).toMatchObject({ id: 'E1', time_filter: '@timestamp: a → b' });
    expect(r.output.evidence[0].timeFilter).toBeUndefined();
    expect(r.output.report).toContain('**Time range** A → B (UTC)');
    expect(r.output.report).toContain('time @timestamp: a → b');
  });
  it('a path when Kibana does not know its public address', async () => {
    const r: any = await investigateStep(() => services({ conv: doneConv('A') })).poll(ctx({}, 'default', { ...state, space: 'default' }) as any);
    expect(r.output.url).toBe('/app/tocharianAi/c/c1');
  });
  it('fails when the investigation failed or was interrupted', async () => {
    const failed = doneConv('Model error: timeout');
    (failed.messages[1] as any).meta = { error: 'timeout' };
    let r: any = await investigateStep(() => services({ conv: failed })).poll(ctx({}, 'sec', state) as any);
    expect(r.error.message).toBe('Tocharian AI: Model error: timeout');
    const interrupted = { ...doneConv('A'), messages: [{ role: 'user', text: 'q' }], activeRun: { id: 'r', status: 'interrupted' } };
    r = await investigateStep(() => services({ conv: interrupted })).poll(ctx({}, 'sec', state) as any);
    expect(r.error.message).toMatch(/interrupted/);
  });
  it('fails when the investigation is gone, keeps waiting on a passing error', async () => {
    let r: any = await investigateStep(() => services({ conv: undefined })).poll(ctx({}, 'sec', state) as any);
    expect(r.error.message).toMatch(/not found/);
    const s = services();
    s.conversations.get = jest.fn(async () => {
      throw new Error('es busy');
    });
    r = await investigateStep(() => s).poll(ctx({}, 'sec', state) as any);
    expect(r).toEqual({ state });
  });
  it('waits about 15 minutes at most', () => {
    const st = investigateStep(() => services());
    expect(st.policy.intervalMs * st.ceilings.maxAttempts).toBe(900_000);
  });
});
