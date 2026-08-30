import axios, { type AxiosRequestConfig } from 'axios';
import http from 'http';
import https from 'https';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const HttpsProxyAgent = require('https-proxy-agent');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const HttpProxyAgent = require('http-proxy-agent');
import type { TocharianAiSettings } from '../../common';

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, any>;
  argsError?: string;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  usage?: { input?: number; output?: number };
  stopReason?: string;
}

export class LlmError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
  }
}

/**
 * Kibana's own outbound rules (xpack.actions.allowedHosts, proxyUrl, proxyBypassHosts, proxyOnlyHosts in
 * kibana.yml), the ones its connectors follow. Set once at setup from the actions plugin; without it the
 * model URL is not restricted and no Kibana proxy applies.
 */
export interface KibanaEgress {
  ensureUriAllowed(uri: string): void;
  getProxySettings(): undefined | { proxyUrl: string; proxyBypassHosts?: Set<string>; proxyOnlyHosts?: Set<string> };
}
let egress: KibanaEgress | undefined;
export function setKibanaEgress(e: KibanaEgress | undefined) {
  egress = e;
}

export function checkHostAllowed(url: string) {
  try {
    new URL(url);
  } catch {
    throw new LlmError(`Invalid URL: ${url}`);
  }
  if (!egress) return;
  try {
    egress.ensureUriAllowed(url);
  } catch {
    throw new LlmError(`Host ${hostOf(url)} is not allowed by xpack.actions.allowedHosts in kibana.yml`);
  }
}

/** The plugin's own proxy wins; otherwise Kibana's xpack.actions proxy, honouring its bypass and only-hosts lists. */
function proxyFor(settings: TocharianAiSettings, url: string): string | undefined {
  if (settings.proxyUrl) return settings.proxyUrl;
  const p = egress?.getProxySettings();
  if (!p?.proxyUrl) return undefined;
  const host = hostOf(url);
  if (p.proxyBypassHosts?.has(host)) return undefined;
  if (p.proxyOnlyHosts && !p.proxyOnlyHosts.has(host)) return undefined;
  return p.proxyUrl;
}

function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (text || '').split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function transport(settings: TocharianAiSettings, url: string, timeoutMs?: number): AxiosRequestConfig {
  const isHttps = url.startsWith('https:');
  const cfg: AxiosRequestConfig = {
    // with a time limit, chat() stops the call itself: axios only notices a silent socket, and some
    // servers send blanks while the model works
    timeout: timeoutMs !== undefined ? 0 : Math.max(10, settings.timeoutSec * 4) * 1000,
    proxy: false,
    maxBodyLength: 20 * 1024 * 1024,
    maxContentLength: 20 * 1024 * 1024,
    validateStatus: () => true,
  };
  const proxyUrl = proxyFor(settings, url);
  // agents are reused (one per kind of connection): a new keep-alive agent per call would keep
  // its idle sockets open long after the call
  const agent = (key: string, make: () => any) => {
    let a = AGENTS.get(key);
    if (!a) {
      a = make();
      AGENTS.set(key, a);
    }
    return a;
  };
  if (proxyUrl) {
    const proxy = new URL(proxyUrl);
    const opts: any = {
      host: proxy.hostname,
      port: proxy.port,
      protocol: proxy.protocol,
      auth: proxy.username ? `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}` : undefined,
      rejectUnauthorized: settings.tlsVerify,
    };
    const key = `proxy|${isHttps}|${settings.tlsVerify}|${proxyUrl}`;
    if (isHttps) cfg.httpsAgent = agent(key, () => new HttpsProxyAgent(opts));
    else cfg.httpAgent = agent(key, () => new HttpProxyAgent(opts));
  } else if (isHttps) {
    cfg.httpsAgent = agent(`https|${settings.tlsVerify}`, () => new https.Agent({ rejectUnauthorized: settings.tlsVerify, keepAlive: true }));
  } else {
    cfg.httpAgent = agent('http', () => new http.Agent({ keepAlive: true }));
  }
  return cfg;
}

const AGENTS = new Map<string, any>();

function safeJson(text: string): { value?: any; error?: string } {
  if (!text) return { value: {} };
  try {
    return { value: JSON.parse(text) };
  } catch (e: any) {
    // models sometimes wrap JSON in code fences
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return { value: JSON.parse(m[0]) };
      } catch {
        /* fallthrough */
      }
    }
    return { error: `Arguments are not valid JSON: ${e?.message}` };
  }
}

function redact(s: string) {
  return s.replace(/(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1…').replace(/(Bearer\s+)\S+/gi, '$1…');
}

const MAX_OUTPUT_TOKENS = 8192;

function hostOf(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export async function chat(
  settings: TocharianAiSettings,
  apiKey: string | undefined,
  messages: ChatMessage[],
  tools: ToolDef[],
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<ChatResult> {
  if (!settings.model) throw new LlmError('No model configured. Ask an administrator to set it up in Stack Management → Tocharian AI.');
  checkHostAllowed(settings.baseUrl);
  const call = settings.provider === 'anthropic' ? chatAnthropic : chatOpenAI;
  if (timeoutMs === undefined) return call(settings, apiKey, messages, tools, signal);
  const ac = new AbortController();
  const stop = () => ac.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  try {
    return await call(settings, apiKey, messages, tools, ac.signal, timeoutMs);
  } catch (e) {
    if (timedOut && !signal?.aborted) throw new LlmError(`The model did not answer in time (${Math.round(timeoutMs / 1000)} s timeout)`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

async function chatOpenAI(
  settings: TocharianAiSettings,
  apiKey: string | undefined,
  messages: ChatMessage[],
  tools: ToolDef[],
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<ChatResult> {
  const url = `${settings.baseUrl}/chat/completions`;
  const body: any = {
    model: settings.model,
    temperature: 0.1,
    messages: messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      if (m.role === 'assistant')
        return {
          role: 'assistant',
          content: m.content || (m.toolCalls?.length ? null : ''),
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((t) => ({
                  id: t.id,
                  type: 'function',
                  function: { name: t.name, arguments: JSON.stringify(t.args ?? {}) },
                })),
              }
            : {}),
        };
      return { role: m.role, content: m.content };
    }),
  };
  // a runaway generation (repetition loop) must not run for minutes; OpenAI's own API
  // wants max_completion_tokens, compatible servers (OpenRouter, vLLM, Ollama…) max_tokens
  if (/(^|\.)openai\.com$/i.test(hostOf(url))) body.max_completion_tokens = MAX_OUTPUT_TOKENS;
  else body.max_tokens = MAX_OUTPUT_TOKENS;
  if (tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: t }));
    body.tool_choice = 'auto';
  }
  const res = await axios.post(url, body, {
    ...transport(settings, url, timeoutMs),
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...parseHeaders(settings.extraHeaders),
    },
  });
  if (res.status >= 400) {
    const msg = typeof res.data === 'string' ? res.data : JSON.stringify(res.data?.error ?? res.data);
    throw new LlmError(`Model API error ${res.status}: ${redact(String(msg)).slice(0, 500)}`, res.status);
  }
  const choice = res.data?.choices?.[0];
  if (!choice) throw new LlmError(`Model API returned no choices: ${redact(JSON.stringify(res.data)).slice(0, 300)}`);
  const msg = choice.message ?? {};
  const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((tc: any, i: number) => {
    const parsed = safeJson(tc.function?.arguments ?? '');
    return {
      id: tc.id || `call_${Date.now()}_${i}`,
      name: tc.function?.name,
      args: parsed.value ?? {},
      argsError: parsed.error,
    };
  });
  let text: string = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((c: any) => c.text ?? '').join('') : '';
  text = stripThinking(text);
  if (!toolCalls.length && text.includes('<tool_call>')) {
    const x = extractTextToolCalls(text);
    toolCalls.push(...x.calls);
    text = x.rest;
  }
  return {
    text,
    toolCalls,
    usage: { input: res.data?.usage?.prompt_tokens, output: res.data?.usage?.completion_tokens },
    stopReason: choice.finish_reason,
  };
}

async function chatAnthropic(
  settings: TocharianAiSettings,
  apiKey: string | undefined,
  messages: ChatMessage[],
  tools: ToolDef[],
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<ChatResult> {
  const url = `${settings.baseUrl}/messages`;
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out: any[] = [];
  const push = (role: 'user' | 'assistant', block: any) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  // without tools (the final "answer now" round) the API refuses tool_use / tool_result blocks:
  // the earlier calls and their results are then sent as plain text
  const asText = !tools.length;
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') push('user', { type: 'text', text: m.content });
    else if (m.role === 'tool') {
      if (asText) push('user', { type: 'text', text: `Result of ${names.get(m.toolCallId ?? '') ?? 'a tool'}:\n${m.content}` });
      else push('user', { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content });
    } else {
      if (m.content) push('assistant', { type: 'text', text: m.content });
      for (const t of m.toolCalls ?? []) {
        names.set(t.id, t.name);
        if (asText) push('assistant', { type: 'text', text: `(called ${t.name} with ${JSON.stringify(t.args ?? {})})` });
        else push('assistant', { type: 'tool_use', id: t.id, name: t.name, input: t.args ?? {} });
      }
    }
  }
  const body: any = {
    model: settings.model,
    max_tokens: MAX_OUTPUT_TOKENS,
    temperature: 0.1,
    system,
    messages: out,
  };
  if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const res = await axios.post(url, body, {
    ...transport(settings, url, timeoutMs),
    signal,
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(apiKey ? { 'x-api-key': apiKey, Authorization: `Bearer ${apiKey}` } : {}),
      ...parseHeaders(settings.extraHeaders),
    },
  });
  if (res.status >= 400) {
    const msg = typeof res.data === 'string' ? res.data : JSON.stringify(res.data?.error ?? res.data);
    throw new LlmError(`Model API error ${res.status}: ${redact(String(msg)).slice(0, 500)}`, res.status);
  }
  const blocks: any[] = res.data?.content ?? [];
  const text = stripThinking(blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  const toolCalls: ToolCall[] = blocks
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
  return {
    text,
    toolCalls,
    usage: { input: res.data?.usage?.input_tokens, output: res.data?.usage?.output_tokens },
    stopReason: res.data?.stop_reason,
  };
}

/**
 * Some models (Qwen, Hermes-style templates) occasionally print the tool call as text
 * instead of returning a structured call. Recover those calls.
 */
export function extractTextToolCalls(text: string): { calls: ToolCall[]; rest: string } {
  const calls: ToolCall[] = [];
  let rest = text;
  const block = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  let m: RegExpExecArray | null;
  while ((m = block.exec(text))) {
    const inner = m[1].trim();
    const fn = inner.match(/<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/);
    if (fn) {
      const args: Record<string, any> = {};
      const pr = /<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g;
      let p: RegExpExecArray | null;
      while ((p = pr.exec(fn[2]))) {
        const raw = p[2].trim();
        try {
          args[p[1]] = /^[\[{]/.test(raw) ? JSON.parse(raw) : raw;
        } catch {
          args[p[1]] = raw;
        }
      }
      calls.push({ id: `text_${Date.now()}_${calls.length}`, name: fn[1], args });
    } else {
      const j = safeJson(inner);
      if (j.value?.name) calls.push({ id: `text_${Date.now()}_${calls.length}`, name: j.value.name, args: j.value.arguments ?? j.value.parameters ?? {} });
    }
    rest = rest.replace(m[0], '');
  }
  return { calls, rest: rest.trim() };
}

function stripThinking(text: string) {
  return (text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

export async function testConnection(settings: TocharianAiSettings, apiKey: string | undefined) {
  const started = Date.now();
  const r = await chat(settings, apiKey, [{ role: 'user', content: 'Reply with the single word: ok' }], []);
  return { ms: Date.now() - started, reply: r.text.slice(0, 60) };
}
