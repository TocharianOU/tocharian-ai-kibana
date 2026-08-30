/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Every question is a run executed on the Kibana server, independent of the
 * browser request that started it: closing the page or losing the connection
 * does not stop it. Its progress is kept in memory for live subscribers and
 * saved with the conversation, so a later visit (on any Kibana instance) sees
 * where it is. A run keeps the identity of the user who started it.
 */

import crypto from 'crypto';
import type { Logger } from '@kbn/core/server';
import type { RunInfo, RunKind, RunStatus } from '../../common';
import type { ConversationService, StoredConversation } from './conversations';

export type RunEvent = { type: string; [k: string]: unknown };
type Listener = (e: RunEvent, index: number) => void;

interface LiveRun {
  info: RunInfo;
  space: string;
  events: RunEvent[];
  listeners: Set<Listener>;
  abort: AbortController;
  /** set once the final 'done' event was emitted */
  ended: boolean;
  persistTimer?: NodeJS.Timeout;
  heartbeat?: NodeJS.Timeout;
}

/** A run whose progress has not been saved for this long is considered lost (Kibana restarted). */
export const STALE_MS = 90_000;

export class RunManager {
  private readonly live = new Map<string, LiveRun>();

  constructor(
    private readonly conversations: ConversationService,
    private readonly logger: Logger
  ) {}

  isLive(runId: string) {
    const r = this.live.get(runId);
    return Boolean(r && !r.ended);
  }

  /**
   * Starts a run. `execute` performs the turn and saves the final result; it
   * receives an emitter and the run's abort signal.
   */
  async start(opts: {
    conv: StoredConversation;
    space: string;
    kind: RunKind;
    question: string;
    execute: (emit: (e: RunEvent) => void, signal: AbortSignal, info: RunInfo) => Promise<RunStatus>;
  }): Promise<RunInfo> {
    const now = new Date().toISOString();
    const info: RunInfo = {
      id: crypto.randomUUID(),
      conversationId: opts.conv.id,
      kind: opts.kind,
      status: 'running',
      question: opts.question.slice(0, 300),
      startedAt: now,
      updatedAt: now,
      steps: [],
      evidenceIds: [],
    };
    const run: LiveRun = { info, space: opts.space, events: [], listeners: new Set(), abort: new AbortController(), ended: false };
    opts.conv.activeRun = info;
    try {
      await this.conversations.save(opts.conv, opts.space);
    } catch (e) {
      opts.conv.activeRun = undefined;
      throw e;
    }
    this.live.set(info.id, run);

    const emit = (e: RunEvent) => {
      if (e.type === 'step' && e.step) {
        const st: any = e.step;
        const i = info.steps!.findIndex((x) => x.id === st.id);
        if (i >= 0) info.steps![i] = st;
        else info.steps!.push(st);
        this.schedulePersist(run);
      }
      if (e.type === 'evidence' && (e as any).evidence?.id) info.evidenceIds!.push((e as any).evidence.id);
      run.events.push(e);
      const idx = run.events.length - 1;
      for (const l of run.listeners) {
        try {
          l(e, idx);
        } catch {
          /* a broken subscriber must not stop the run */
        }
      }
    };
    run.heartbeat = setInterval(() => this.persist(run), 20_000);
    run.heartbeat.unref?.();

    emit({ type: 'conversation', id: opts.conv.id, title: opts.conv.title, runId: info.id, kind: info.kind });
    const t0 = Date.now();
    (async () => {
      let status: RunStatus = 'error';
      try {
        status = await opts.execute(emit, run.abort.signal, info);
      } catch (e: any) {
        this.logger.error(`tocharian-ai: run ${info.id} failed: ${e?.stack ?? e}`);
        emit({ type: 'error', message: e?.message ?? String(e) });
      } finally {
        if (run.abort.signal.aborted && status !== 'done') status = 'cancelled';
        info.status = status;
        info.updatedAt = new Date().toISOString();
        if (run.heartbeat) clearInterval(run.heartbeat);
        if (run.persistTimer) clearTimeout(run.persistTimer);
        emit({ type: 'done', ms: Date.now() - t0, status });
        run.ended = true;
        run.listeners.clear();
        // late subscribers can still replay a finished run for a while
        setTimeout(() => this.live.delete(info.id), 10 * 60_000).unref?.();
      }
    })();
    return info;
  }

  /** Replays events from `from`, then follows live. Returns undefined if the run is not on this instance. */
  subscribe(runId: string, from: number, listener: Listener): (() => void) | undefined {
    const run = this.live.get(runId);
    if (!run) return undefined;
    for (let i = Math.max(0, from); i < run.events.length; i++) listener(run.events[i], i);
    if (run.ended) return () => undefined;
    run.listeners.add(listener);
    return () => run.listeners.delete(listener);
  }

  /** Whether the run belongs to this conversation (the caller has checked the conversation's owner). */
  owns(runId: string, conversationId: string) {
    return this.live.get(runId)?.info.conversationId === conversationId;
  }

  cancel(runId: string) {
    const run = this.live.get(runId);
    if (!run || run.ended) return false;
    run.abort.abort();
    return true;
  }

  private schedulePersist(run: LiveRun) {
    if (run.persistTimer) return;
    run.persistTimer = setTimeout(() => {
      run.persistTimer = undefined;
      this.persist(run);
    }, 1500);
    run.persistTimer.unref?.();
  }

  private persist(run: LiveRun) {
    if (run.info.status !== 'running') return;
    run.info.updatedAt = new Date().toISOString();
    void this.conversations.updateRun(run.info.conversationId, run.space, run.info);
  }
}

/** A saved run marked running that nobody updates any more was lost in a restart. */
export function isStale(run: RunInfo | undefined, manager: RunManager) {
  return Boolean(run && run.status === 'running' && !manager.isLive(run.id) && Date.now() - Date.parse(run.updatedAt) > STALE_MS);
}
