/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */
import { buildQuestion, buildReport, investigateInput, investigateOutput, investigationPath } from './workflow_step';

describe('investigateInput', () => {
  it('accepts a full input', () => {
    const r = investigateInput.safeParse({ question: 'q', data: { a: 1 }, time_range: { from: 'now-1h', to: 'now' }, model: 'm', deep: false, investigation_id: 'x' });
    expect(r.success).toBe(true);
  });
  it('rejects an empty question and a half time range', () => {
    expect(investigateInput.safeParse({ question: '' }).success).toBe(false);
    expect(investigateInput.safeParse({ question: 'q', time_range: { from: 'now-1h' } }).success).toBe(false);
  });
});

describe('buildQuestion', () => {
  it('returns the question alone without data', () => {
    expect(buildQuestion({ question: 'q' })).toBe('q');
    expect(buildQuestion({ question: 'q', data: '' })).toBe('q');
  });
  it('appends data as JSON', () => {
    const q = buildQuestion({ question: 'Why?', data: { rule: { name: 'r1' } } });
    expect(q.startsWith('Why?\n\nData from the workflow:\n```json\n')).toBe(true);
    expect(q).toContain('"name": "r1"');
    expect(q.endsWith('\n```')).toBe(true);
  });
  it('stays within the API limit for large data', () => {
    const q = buildQuestion({ question: 'q', data: { big: 'x'.repeat(50_000) } });
    expect(q.length).toBeLessThanOrEqual(8000);
    expect(q).toContain('…(truncated)');
  });
  it('drops data when the question leaves no room', () => {
    const long = 'q'.repeat(7900);
    expect(buildQuestion({ question: long, data: { a: 1 } })).toBe(long);
  });
});

describe('buildReport', () => {
  const ev = [{ id: 'E1', language: 'ES|QL', dataset: 'logs', query: 'FROM logs | STATS c = COUNT(*)', hits: 3, purpose: 'Count', time_filter: '@timestamp: a → b' }];
  it('has the answer, the time range, each query with its time filter and the link', () => {
    const r = buildReport('Answer [E1].', ev, 'https://k/app/x', { from: '2026-08-25T00:00:00.000Z', to: '2026-08-26T00:00:00.000Z' });
    expect(r).toContain('Answer [E1].');
    expect(r).toContain('**Time range** 2026-08-25T00:00:00.000Z → 2026-08-26T00:00:00.000Z (UTC)');
    expect(r).toContain('**E1** Count (ES|QL, logs, 3 rows, time @timestamp: a → b)');
    expect(r).toContain('```\nFROM logs | STATS c = COUNT(*)\n```');
    expect(r.endsWith('Full investigation: https://k/app/x')).toBe(true);
  });
  it('is the answer and the link when there is no evidence', () => {
    expect(buildReport('A', [], '/p')).toBe('A\n\nFull investigation: /p');
  });
  it('output schema accepts what the step produces', () => {
    const out = { id: 'i', status: 'done', answer: 'A', evidence: ev, pending_changes: 0, url: investigationPath('i'), report: 'r', time_range: { from: 'a', to: 'b' } };
    expect(investigateOutput.safeParse(out).success).toBe(true);
  });
});
