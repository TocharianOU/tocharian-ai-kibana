/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 */

import http from 'http';
import type { AddressInfo } from 'net';
import { chat } from './llm';

describe('model call time limit', () => {
  let server: http.Server;
  let url = '';
  beforeAll(async () => {
    // a model that never answers but keeps the socket busy with blanks
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const timer = setInterval(() => res.write(' '), 20);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const settings = (): any => ({ provider: 'openai', baseUrl: url, model: 'm', timeoutSec: 30, tlsVerify: true, proxyUrl: '', extraHeaders: '' });

  it('stops a call that keeps sending blanks', async () => {
    await expect(chat(settings(), undefined, [{ role: 'user', content: 'q' }], [], undefined, 300)).rejects.toThrow(/did not answer in time/);
  });

  it('a stop by the user is not reported as a time limit', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await expect(chat(settings(), undefined, [{ role: 'user', content: 'q' }], [], ac.signal, 5000)).rejects.not.toThrow(/in time/);
  });
});

describe('Anthropic format without tools (final answer round)', () => {
  let server: http.Server;
  let url = '';
  let seen: any;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', usage: {} }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('sends earlier tool calls and results as text, not as tool blocks', async () => {
    const settings: any = { provider: 'anthropic', baseUrl: url, model: 'm', timeoutSec: 30, tlsVerify: true, proxyUrl: '', extraHeaders: '' };
    const r = await chat(
      settings,
      undefined,
      [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'esql_query', args: { query: 'FROM x' } }] } as any,
        { role: 'tool', toolCallId: 't1', name: 'esql_query', content: '3 rows' },
        { role: 'user', content: 'Answer now.' },
      ],
      []
    );
    expect(r.text).toBe('answer');
    const blocks = seen.messages.flatMap((m: any) => m.content);
    expect(blocks.some((b: any) => b.type === 'tool_use' || b.type === 'tool_result')).toBe(false);
    expect(JSON.stringify(seen.messages)).toContain('3 rows');
    expect(seen.tools).toBeUndefined();
  });
});
