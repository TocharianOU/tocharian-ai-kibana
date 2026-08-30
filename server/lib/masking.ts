/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Rule-based masking (no AI involved). Everything sent to the model goes
 * through a Masker:
 *  - field rules from the data catalog (fields marked sensitive, by name)
 *  - a content scan of every text value (e-mails, phone numbers, card numbers,
 *    IBANs, JWTs, API keys, private keys, password=… pairs)
 *
 * "pseudonymize" replaces a value with a code name such as EMAIL_3fa2c1d0. The
 * same value always gets the same code within a conversation, so the model can
 * still count and compare. Code names in the model's tool calls are turned back
 * into the real values before a query runs, and the answer shown to the user
 * has them restored. The real values never leave the cluster.
 */

import crypto from 'crypto';
import type { MaskAction } from '../../common';

export interface MaskRule {
  action: MaskAction;
}

type Kind = 'EMAIL' | 'PHONE' | 'CARD' | 'IBAN' | 'SECRET' | 'VALUE';

const TOKEN_RE = /\b(EMAIL|PHONE|CARD|IBAN|SECRET|VALUE)_[0-9a-f]{8}\b/g;

interface Pattern {
  kind: Kind;
  re: RegExp;
  check?: (m: string) => boolean;
  /** group holding the value (default: whole match) */
  group?: number;
  /** numeric patterns run only on single string values, never on whole result text */
  numeric?: boolean;
}

const PATTERNS: Pattern[] = [
  { kind: 'SECRET', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: 'SECRET', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: 'SECRET', re: /\b(?:sk-(?:ant-|or-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,})\b/g },
  { kind: 'SECRET', re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*"?([^\s"'&,;]{4,})/gi, group: 1 },
  { kind: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: 'IBAN', re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, check: ibanOk, numeric: true },
  { kind: 'PHONE', re: /\+\d{1,3}[ -]?\(?\d{1,4}\)?(?:[ -]?\d{2,4}){2,4}\b|(?<!\d)\(\d{2,4}\)[ -]?\d{3,4}[ -]?\d{3,4}\b|\b1[3-9]\d{9}\b/g, numeric: true },
  { kind: 'CARD', re: /\b\d(?:[ -]?\d){12,18}\b/g, check: luhnOk, numeric: true },
];

export class Masker {
  /** values replaced in this turn */
  count = 0;
  private readonly reverse = new Map<string, string>();

  constructor(
    private readonly opts: {
      enabled: boolean;
      fieldRules: Map<string, MaskRule>;
      contentScan: boolean;
      salt: string;
      /** token → original, persisted with the conversation */
      map: Record<string, string>;
    }
  ) {
    for (const [t, v] of Object.entries(opts.map)) this.reverse.set(v, t);
  }

  get enabled() {
    return this.opts.enabled;
  }

  get map() {
    return this.opts.map;
  }

  ruleFor(field: string): MaskRule | undefined {
    if (!this.opts.enabled) return undefined;
    const f = field.replace(/\.keyword$/, '');
    return this.opts.fieldRules.get(f) ?? this.opts.fieldRules.get(field);
  }

  isDropped(field: string) {
    return this.ruleFor(field)?.action === 'drop';
  }

  token(kind: Kind, value: string): string {
    const known = this.reverse.get(value);
    if (known) return known;
    const h = crypto.createHmac('sha256', this.opts.salt).update(value).digest('hex').slice(0, 8);
    const t = `${kind}_${h}`;
    this.opts.map[t] = value;
    this.reverse.set(value, t);
    return t;
  }

  /** A single value of a sensitive field. */
  maskFieldValue(field: string, v: unknown): unknown {
    const rule = this.ruleFor(field);
    if (!rule || v === null || v === undefined) return this.opts.enabled ? this.scanValue(v) : v;
    if (Array.isArray(v)) return v.map((x) => this.maskFieldValue(field, x));
    if (typeof v === 'object') return this.maskDoc(v, field);
    const s = String(v);
    if (!s) return v;
    this.count++;
    if (rule.action === 'partial') return partial(s);
    return this.token(kindOf(s), s);
  }

  /** Content scan of a value that is not covered by a field rule. */
  private scanValue(v: unknown): unknown {
    if (typeof v === 'string') return this.maskText(v);
    if (Array.isArray(v)) return v.map((x) => this.scanValue(x));
    if (v && typeof v === 'object') return this.maskDoc(v);
    return v;
  }

  /** The strictest rule of the source fields a column was computed from (see esqlColumnSources). */
  private derivedRule(sources: string[] | undefined): { field: string; rule: MaskRule } | undefined {
    let best: { field: string; rule: MaskRule } | undefined;
    for (const f of sources ?? []) {
      const rule = this.ruleFor(f);
      if (rule && (!best || RANK[rule.action] > RANK[best.rule.action])) best = { field: f, rule };
    }
    return best;
  }

  /**
   * ES|QL table: drops "drop" columns, masks sensitive columns, scans the rest. With the query,
   * columns renamed or computed from a sensitive field (RENAME, EVAL, STATS, DISSECT, GROK) get
   * that field's rule too; numbers computed from it (counts, sums) stay as they are.
   */
  maskTable(columns: string[], rows: unknown[][], query?: string): { columns: string[]; rows: unknown[][] } {
    if (!this.opts.enabled) return { columns, rows };
    const sources = query ? esqlColumnSources(query) : new Map<string, string[]>();
    const plan = columns.map((c, i) => {
      if (this.ruleFor(c)) return { c, i, field: c as string | undefined, derived: false, drop: this.isDropped(c) };
      const d = this.derivedRule(sources.get(c) ?? (c.includes('(') ? identifiers(c) : undefined));
      return { c, i, field: d?.field, derived: true, drop: d?.rule.action === 'drop' };
    });
    const keep = plan.filter((p) => !p.drop);
    const cell = (p: (typeof plan)[number], v: unknown): unknown => {
      if (!p.field) return this.maskFieldValue(p.c, v);
      if (!p.derived) return this.maskFieldValue(p.field, v);
      if (typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) return this.maskFieldValue(p.field, v);
      return this.scanValue(v);
    };
    return {
      columns: keep.map((k) => k.c),
      rows: rows.map((r) => keep.map((p) => cell(p, r[p.i]))),
    };
  }

  /** A document (_source or flattened fields), with dotted paths matched against the rules. */
  maskDoc(doc: any, prefix = ''): any {
    if (!this.opts.enabled || !doc || typeof doc !== 'object') return doc;
    if (Array.isArray(doc)) return doc.map((d) => this.maskDoc(d, prefix));
    const out: any = {};
    for (const [k, v] of Object.entries<any>(doc)) {
      // machine learning results name the field a value belongs to next to it
      // (by_field_name/by_field_value, influencer_field_name/influencer_field_values, …)
      const named = /^(.+)_field_values?$/.exec(k);
      const source = named ? doc[`${named[1]}_field_name`] : undefined;
      if (typeof source === 'string' && source) {
        if (this.isDropped(source)) {
          this.count++;
          continue;
        }
        out[k] = this.ruleFor(source) ? this.maskFieldValue(source, v) : this.scanValue(v);
        continue;
      }
      const path = prefix ? `${prefix}.${k}` : k;
      if (this.isDropped(path)) {
        this.count++;
        continue;
      }
      if (this.ruleFor(path)) out[k] = this.maskFieldValue(path, v);
      else if (v && typeof v === 'object') out[k] = this.maskDoc(v, path);
      else out[k] = this.scanValue(v);
    }
    return out;
  }

  /** A hit of a search or top_hits: _source, fields, highlight and sort values. */
  private maskHit(h: any, sortFields: string[] = []): any {
    if (!h || typeof h !== 'object') return h;
    const out: any = { ...h };
    if (h._source) out._source = this.maskDoc(h._source);
    if (h.fields) out.fields = this.maskDoc(h.fields);
    if (h.highlight && typeof h.highlight === 'object') {
      out.highlight = {};
      for (const [f, frags] of Object.entries<any>(h.highlight)) {
        if (this.isDropped(f)) continue;
        out.highlight[f] = this.ruleFor(f) ? this.maskFieldValue(f, frags) : this.scanValue(frags);
      }
    }
    if (Array.isArray(h.sort)) {
      out.sort = h.sort.map((v: unknown, i: number) => (sortFields[i] && this.ruleFor(sortFields[i]) ? this.maskFieldValue(sortFields[i], v) : this.scanValue(v)));
    }
    return out;
  }

  /**
   * Aggregation results: bucket keys of sensitive fields (terms, multi_terms, composite), top_hits
   * and top_metrics documents, then a content scan of everything else.
   */
  maskAggs(aggs: any, requestAggs: any): any {
    if (!this.opts.enabled || !aggs) return aggs;
    const fieldOf = new Map<string, string>();
    const multiOf = new Map<string, string[]>();
    const compositeOf = new Map<string, Map<string, string>>();
    const sortOf = new Map<string, string[]>();
    const walk = (defs: any) => {
      if (!defs || typeof defs !== 'object') return;
      for (const [name, def] of Object.entries<any>(defs)) {
        if (!def || typeof def !== 'object') continue;
        for (const t of ['terms', 'significant_terms', 'rare_terms', 'significant_text']) {
          if (def[t]?.field) fieldOf.set(name, def[t].field);
        }
        if (Array.isArray(def.multi_terms?.terms)) multiOf.set(name, def.multi_terms.terms.map((x: any) => x?.field ?? ''));
        if (Array.isArray(def.composite?.sources)) {
          const m = new Map<string, string>();
          for (const src of def.composite.sources) {
            for (const [srcName, srcDef] of Object.entries<any>(src ?? {})) {
              const f = srcDef?.terms?.field ?? srcDef?.histogram?.field ?? srcDef?.date_histogram?.field ?? srcDef?.geotile_grid?.field;
              if (f) m.set(srcName, f);
            }
          }
          compositeOf.set(name, m);
        }
        const sort = def.top_hits?.sort ?? def.top_metrics?.sort;
        if (sort) sortOf.set(name, (Array.isArray(sort) ? sort : [sort]).map((x: any) => (typeof x === 'string' ? x : Object.keys(x ?? {})[0] ?? '')));
        walk(def.aggs ?? def.aggregations);
      }
    };
    walk(requestAggs);
    const compositeKey = (m: Map<string, string>, key: any) => {
      if (!key || typeof key !== 'object') return this.scanValue(key);
      const out: any = {};
      for (const [k, v] of Object.entries<any>(key)) {
        const f = m.get(k);
        if (f && this.isDropped(f)) continue;
        out[k] = f ? this.maskFieldValue(f, v) : this.scanValue(v);
      }
      return out;
    };
    const visit = (node: any, name?: string): any => {
      if (Array.isArray(node)) return node.map((n) => visit(n, name));
      if (!node || typeof node !== 'object') return typeof node === 'string' ? this.maskText(node) : node;
      const out: any = {};
      for (const [k, v] of Object.entries<any>(node)) {
        if (k === 'buckets' && name && (fieldOf.has(name) || multiOf.has(name) || compositeOf.has(name))) {
          const list = Array.isArray(v) ? v : Object.values(v);
          out[k] = list.map((b: any) => {
            const bb = visit(b);
            if (fieldOf.has(name)) {
              const f = fieldOf.get(name)!;
              if ('key' in b) bb.key = this.maskFieldValue(f, b.key);
              if ('key_as_string' in b) bb.key_as_string = this.maskFieldValue(f, b.key_as_string);
            } else if (multiOf.has(name)) {
              const fs = multiOf.get(name)!;
              if (Array.isArray(b.key)) {
                bb.key = b.key.map((x: unknown, i: number) => (fs[i] ? this.maskFieldValue(fs[i], x) : this.scanValue(x)));
                if ('key_as_string' in b) bb.key_as_string = bb.key.map((x: unknown) => String(x)).join('|');
              }
            } else if ('key' in b) bb.key = compositeKey(compositeOf.get(name)!, b.key);
            return bb;
          });
        } else if (k === 'after_key' && name && compositeOf.has(name)) {
          out[k] = compositeKey(compositeOf.get(name)!, v);
        } else if (k === 'hits' && v?.hits) {
          out[k] = { ...v, hits: v.hits.map((h: any) => this.maskHit(h, name ? sortOf.get(name) : undefined)) };
        } else if (k === 'top' && Array.isArray(v) && v.some((t: any) => t?.metrics)) {
          // top_metrics: metric values keyed by field name
          out[k] = v.map((t: any) => ({ ...t, metrics: this.maskDoc(t?.metrics), sort: Array.isArray(t?.sort) ? t.sort.map((x: unknown) => this.scanValue(x)) : t?.sort }));
        } else out[k] = visit(v, k);
      }
      return out;
    };
    return visit(aggs);
  }

  /**
   * Free text: replaces values already known as sensitive, then runs the content
   * patterns. With wholeText (a formatted result, a log line list), numeric
   * patterns are skipped so counts and IDs in tables are not mistaken for phone
   * or card numbers; single string values get the full scan.
   */
  maskText(s: string, wholeText = false): string {
    if (!this.opts.enabled || !s) return s;
    let out = s;
    for (const p of PATTERNS) {
      if (!this.opts.contentScan) break;
      if (wholeText && p.numeric) continue;
      out = out.replace(p.re, (...m: any[]) => {
        const whole: string = m[0];
        if (TOKEN_RE.test(whole)) {
          TOKEN_RE.lastIndex = 0;
          return whole;
        }
        TOKEN_RE.lastIndex = 0;
        const value: string = p.group ? m[p.group] : whole;
        if (!value || (p.check && !p.check(value))) return whole;
        this.count++;
        const tok = this.token(p.kind, value);
        return p.group ? whole.replace(value, tok) : tok;
      });
    }
    // values pseudonymized elsewhere (e.g. echoed in a message or an error message), as whole
    // tokens only: "1001" must not turn "10010 events" into "VALUE_…0 events"
    for (const [orig, tok] of this.reverse) {
      if (orig.length < 4 || !out.includes(orig)) continue;
      out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(orig)}(?![\\p{L}\\p{N}_])`, 'gu'), tok);
    }
    return out;
  }

  /** Model → Elasticsearch: code names in tool arguments become real values again. */
  unmask<T>(v: T): T {
    if (typeof v === 'string') return v.replace(TOKEN_RE, (t) => this.opts.map[t] ?? t) as any;
    if (Array.isArray(v)) return v.map((x) => this.unmask(x)) as any;
    if (v && typeof v === 'object') {
      const out: any = {};
      for (const [k, x] of Object.entries<any>(v)) out[this.unmask(k)] = this.unmask(x);
      return out;
    }
    return v;
  }

  /** Answer shown to the user: code names replaced by the real values. */
  restore(text: string): string {
    return text.replace(TOKEN_RE, (t) => this.opts.map[t] ?? t);
  }
}

const RANK: Record<string, number> = { drop: 3, pseudonymize: 2, partial: 1 };

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NOT_FIELDS = new Set(['and', 'or', 'not', 'in', 'like', 'rlike', 'is', 'null', 'true', 'false', 'as', 'by', 'asc', 'desc', 'nulls', 'first', 'last', 'where']);
const STRINGS = /"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"/g;

/** Field names an ES|QL expression refers to (function names, keywords and string literals left out). */
export function identifiers(expr: string): string[] {
  const noStrings = expr.replace(STRINGS, ' ');
  const out: string[] = [];
  const re = /`([^`]+)`|([A-Za-z_@][\w.@]*)(\s*\()?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noStrings))) {
    if (m[1]) out.push(m[1]);
    else if (!m[3] && !NOT_FIELDS.has(m[2].toLowerCase())) out.push(m[2]);
  }
  return out;
}

/** splits on `sep` outside quotes and brackets */
function splitTop(s: string, sep: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"') cur += s[++i] ?? '';
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === '`') quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (depth === 0) {
      const m = sep.exec(s.slice(i));
      if (m && m.index === 0 && (!/^\w/.test(m[0]) || !/[\w.@]/.test(s[i - 1] ?? ''))) {
        parts.push(cur);
        cur = '';
        i += m[0].length - 1;
        continue;
      }
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/**
 * Output columns of an ES|QL query that are computed from other fields, with the source fields
 * they come from: RENAME, EVAL and STATS assignments (also unnamed STATS expressions, whose column
 * is named after the expression), DISSECT and GROK keys. Earlier aliases are followed.
 */
export function esqlColumnSources(query: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const resolve = (ids: string[]) => [...new Set(ids.flatMap((id) => out.get(id) ?? [id]))];
  const unquote = (n: string) => n.trim().replace(/^`(.*)`$/, '$1');
  const NAME = '(`[^`]+`|[\\w.@]+)';
  for (const cmd of splitTop(query, /\|/)) {
    const m = /^\s*(\w+)\s+([\s\S]*)$/.exec(cmd);
    if (!m) continue;
    const name = m[1].toLowerCase();
    const args = m[2];
    if (name === 'rename') {
      for (const part of splitTop(args, /,/)) {
        const as = new RegExp(`^\\s*${NAME}\\s+as\\s+${NAME}\\s*$`, 'i').exec(part);
        const eq = new RegExp(`^\\s*${NAME}\\s*=\\s*${NAME}\\s*$`).exec(part);
        if (as) out.set(unquote(as[2]), resolve([unquote(as[1])]));
        else if (eq) out.set(unquote(eq[1]), resolve([unquote(eq[2])]));
      }
    } else if (name === 'eval' || name === 'stats' || name === 'inlinestats') {
      for (const seg of splitTop(args, /by\b/i)) {
        for (const part of splitTop(seg, /,/)) {
          const a = new RegExp(`^\\s*${NAME}\\s*=(?!=)\\s*([\\s\\S]+)$`).exec(part);
          if (a) out.set(unquote(a[1]), resolve(identifiers(a[2])));
          else if (part.trim() && part.includes('(')) out.set(part.trim(), resolve(identifiers(part)));
        }
      }
    } else if (name === 'dissect' || name === 'grok') {
      const d = new RegExp(`^\\s*${NAME}\\s+("""[\\s\\S]*?"""|"(?:[^"\\\\]|\\\\.)*")`).exec(args);
      if (!d) continue;
      const src = resolve([unquote(d[1])]);
      const keys =
        name === 'dissect'
          ? [...d[2].matchAll(/%\{[+?*&]?([^}:\s]+)[^}]*\}/g)].map((k) => k[1])
          : [...d[2].matchAll(/%\{\w+:([^}:]+)(?::\w+)?\}/g)].map((k) => k[1]);
      for (const k of keys) out.set(k, src);
    }
  }
  return out;
}

/**
 * Text kept beyond the conversation (notes, field meanings): the real values the conversation
 * masked (its map: code name → value) become [masked], so they reach neither other users nor
 * later prompts, where the masker of another conversation would not know them.
 */
export function redactKnown(text: string, map: Record<string, string>): string {
  let out = text;
  const values = [...new Set(Object.values(map))].filter((v) => v && v.length >= 2).sort((x, y) => y.length - x.length);
  for (const v of values) {
    if (!out.includes(v)) continue;
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(v)}(?![\\p{L}\\p{N}_])`, 'gu'), '[masked]');
  }
  // code names the text may still carry (typed by the user) mean nothing outside the conversation
  return out.replace(TOKEN_RE, '[masked]');
}

export function newSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function kindOf(s: string): Kind {
  if (/^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(s)) return 'EMAIL';
  if (/^\+?[\d ()-]{8,18}$/.test(s) && s.replace(/\D/g, '').length >= 8) return 'PHONE';
  return 'VALUE';
}

function partial(s: string): string {
  if (s.includes('@')) {
    const [u, d] = s.split('@');
    return `${u.slice(0, 1)}***@${d}`;
  }
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 8 && digits.length >= s.length * 0.6) return `***${digits.slice(-4)}`;
  return s.length <= 3 ? '***' : `${s.slice(0, 2)}***`;
}

function luhnOk(m: string): boolean {
  const d = m.replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  // all-same digits or epoch-like numbers are not cards
  if (/^(\d)\1+$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

function ibanOk(m: string): boolean {
  const s = m.toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const re = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let r = 0;
  for (const ch of re) r = (r * 10 + Number(ch)) % 97;
  return r === 1;
}

// ---------------- suggestions for the data catalog ----------------

const NAME_RE = /(^|[._-])(pass(word|wd)?|pwd|secret|token|api[_.-]?key|credential|session[_.-]?id|cookie|e?mail|phone|mobile|msisdn|ssn|passport|iban|card[_.-]?(number|no)|cc[_.-]?num|birth|dob|address|national[_.-]?id|id[_.-]?card|tax[_.-]?id)([._-]|$)/i;

/** ECS fields that usually hold personal data or secrets. */
const ECS_SENSITIVE = new Set([
  'user.email',
  'user.full_name',
  'user.target.email',
  'user.target.full_name',
  'user.changes.email',
  'user.effective.email',
  'source.user.email',
  'destination.user.email',
  'client.user.email',
  'server.user.email',
  'email.from.address',
  'email.to.address',
  'email.cc.address',
  'email.bcc.address',
  'email.reply_to.address',
  'email.sender.address',
  'url.password',
  'url.username',
  'http.request.body.content',
  'process.env_vars',
]);

/**
 * Suggests whether a field is sensitive, from its name, the ECS list and the
 * format of sample values. Returns the reason, or undefined.
 */
export function suggestSensitivity(field: string, samples: string[] = []): string | undefined {
  if (ECS_SENSITIVE.has(field)) return 'ecs';
  if (NAME_RE.test(field)) return 'name';
  const vals = samples.filter((s) => typeof s === 'string' && s.length > 3).slice(0, 10);
  if (!vals.length) return undefined;
  const hits = vals.filter((v) => PATTERNS.some((p) => {
    p.re.lastIndex = 0;
    const m = p.re.exec(v);
    p.re.lastIndex = 0;
    return Boolean(m && (!p.check || p.check(p.group ? m[p.group] : m[0])));
  }));
  return hits.length >= Math.max(1, Math.ceil(vals.length / 2)) ? 'values' : undefined;
}

export function defaultAction(field: string): MaskAction {
  return /pass(word|wd)?|pwd|secret|token|api[_.-]?key|credential|cookie|session/i.test(field) ? 'drop' : 'pseudonymize';
}
