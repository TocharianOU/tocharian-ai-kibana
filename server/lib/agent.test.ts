/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { compactMessages, evidenceRecord, fitBudget, historyForModel, repairArgs, stripEvidenceEcho } from './agent';

describe('stripEvidenceEcho', () => {
  it('removes a parenthesised evidence record a model copied into its answer', () => {
    const a = 'Hosts: a, b [E62].\n\n(Evidence from this turn: E62 = ES|QL on x, 6 hit(s): FROM a | STATS c = MAX(b) BY h | E63 = API (index listing, no ledger))';
    expect(stripEvidenceEcho(a)).toBe('Hosts: a, b [E62].');
  });
  it('removes an unparenthesised record up to the next paragraph', () => {
    expect(stripEvidenceEcho('Answer\n\nEvidence from this turn: E1 = API, 2 hit(s)\n\nMore text.')).toBe('Answer\n\nMore text.');
  });
  it('removes an echo of the new system record format, brackets inside included', () => {
    const a = 'Hi [E1].\n\n[System record for the next turns, not written by the user. Queries: E1 = DSL {"terms":[1,2]}]';
    expect(stripEvidenceEcho(a)).toBe('Hi [E1].');
  });
  it('removes several echoes', () => {
    expect(stripEvidenceEcho('A (Evidence from this turn: x) B (evidence from this turn: y)')).toBe('A  B');
  });
  it('leaves normal answers untouched', () => {
    const a = 'The evidence (see [E1]) shows 5 errors from this host.';
    expect(stripEvidenceEcho(a)).toBe(a);
  });
});

describe('historyForModel', () => {
  it('moves an old-format evidence record from the answer to the question', () => {
    const h = historyForModel([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'ans [E1]\n\n(Evidence from this turn: E1 = ES|QL on d, 3 hit(s): FROM d | LIMIT 3)' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' },
    ]);
    expect(h[1].content).toBe('ans [E1]');
    expect(h[0].content).toBe(`q1${evidenceRecord('E1 = ES|QL on d, 3 hit(s): FROM d | LIMIT 3')}`);
    expect(h[2].content).toBe('q2');
    expect(h[3].content).toBe('a2');
  });
  it('does not change the stored history', () => {
    const stored = [
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: 'a (Evidence from this turn: E1 = x)' },
    ];
    historyForModel(stored);
    expect(stored[1].content).toContain('Evidence from this turn');
  });
  it('never puts an evidence record into an assistant message', () => {
    const h = historyForModel([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }]);
    expect(h.filter((m) => m.role === 'assistant').every((m) => !/Evidence|System record/.test(m.content))).toBe(true);
  });
});

describe('fitBudget', () => {
  it('cuts the least important section first', () => {
    const s = [
      { prio: 9, text: 'A'.repeat(1000) },
      { prio: 1, text: 'B'.repeat(1000) },
    ];
    fitBudget(s, 1500);
    expect(s[0].text).toBe('A'.repeat(1000));
    expect(s[1].text.length).toBeLessThan(1000);
    expect(s[1].text).toMatch(/size limit/);
  });
  it('keeps everything when it fits', () => {
    const s = [{ prio: 1, text: 'x' }];
    fitBudget(s, 100);
    expect(s[0].text).toBe('x');
  });
});

describe('compactMessages', () => {
  it('shortens the oldest tool results first and leaves other messages alone', () => {
    const m: any[] = [
      { role: 'system', content: 'S'.repeat(100) },
      { role: 'tool', toolCallId: '1', name: 't', content: 'old'.repeat(2000) },
      { role: 'tool', toolCallId: '2', name: 't', content: 'new'.repeat(2000) },
    ];
    compactMessages(m, 8000);
    expect(m[0].content).toBe('S'.repeat(100));
    expect(m[1].content.length).toBeLessThan(6000);
    expect(m[2].content).toBe('new'.repeat(2000));
  });
});

describe('repairArgs', () => {
  it('maps arguments with garbage after the name back to the declared name', () => {
    expect(repairArgs({ queryQuery: 'FROM x', purpose: 'p' }, { query: {}, purpose: {} })).toEqual({ query: 'FROM x', purpose: 'p' });
  });
  it('keeps a declared argument over a repaired duplicate', () => {
    expect(repairArgs({ query: 'a', query2: 'b' }, { query: {} })).toEqual({ query: 'a' });
  });
});
