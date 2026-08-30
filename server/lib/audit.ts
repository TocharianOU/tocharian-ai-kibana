import crypto from 'crypto';
import type { ElasticsearchClient, Logger } from '@kbn/core/server';
import type { TocharianAiSettings } from '../../common';

export interface AuditEvent {
  action:
    | 'ask'
    | 'tool_call'
    | 'write_confirmed'
    | 'write_cancelled'
    | 'write_rejected'
    | 'profile_update'
    | 'note_update'
    | 'settings_change'
    | 'secret_change'
    | 'scan'
    | 'kibana_action'
    | 'license_change'
    | 'masking_update'
    | 'dashboards_install';
  outcome?: 'success' | 'failure' | 'unknown';
  user?: string;
  space?: string;
  conversationId?: string;
  model?: string;
  mode?: string;
  question?: string;
  tool?: string;
  query?: string;
  target?: string;
  hits?: number;
  durationMs?: number;
  detail?: string;
  runId?: string;
  kind?: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  llmCalls?: number;
  queries?: number;
  datasets?: string[];
  masked?: number;
}

/** Bump when the data stream mapping changes; the template is then updated. */
const TEMPLATE_VERSION = 3;

export class AuditService {
  private dsReady = false;

  /** `store` writes with Kibana's own identity (or the configured service API key), so every user's activity is recorded. */
  constructor(
    private readonly logger: Logger,
    private readonly dataStream: string,
    private readonly store: ElasticsearchClient
  ) {}

  async log(evt: AuditEvent, settings: TocharianAiSettings) {
    const question =
      evt.question === undefined
        ? undefined
        : settings.questionLogging === 'full'
        ? evt.question
        : settings.questionLogging === 'hash'
        ? `sha256:${crypto.createHash('sha256').update(evt.question).digest('hex').slice(0, 16)}`
        : undefined;
    const doc = {
      '@timestamp': new Date().toISOString(),
      event: { action: `tocharian_ai.${evt.action}`, outcome: evt.outcome ?? 'success', duration: evt.durationMs ? evt.durationMs * 1e6 : undefined },
      user: evt.user ? { name: evt.user } : undefined,
      kibana: { space_id: evt.space },
      tocharian_ai: {
        conversation_id: evt.conversationId,
        model: evt.model,
        mode: evt.mode,
        question,
        tool: evt.tool,
        query: evt.query?.slice(0, 4000),
        target: evt.target,
        hits: evt.hits,
        detail: evt.detail?.slice(0, 2000),
        run_id: evt.runId,
        duration_ms: evt.durationMs,
        kind: evt.kind,
        llm_calls: evt.llmCalls,
        queries: evt.queries,
        datasets: evt.datasets?.length ? evt.datasets : undefined,
        masked_values: evt.masked,
        tokens:
          evt.tokensIn !== undefined || evt.tokensOut !== undefined
            ? { input: evt.tokensIn ?? 0, output: evt.tokensOut ?? 0, total: (evt.tokensIn ?? 0) + (evt.tokensOut ?? 0) }
            : undefined,
        cost_usd: evt.costUsd,
      },
    };
    // Never put secrets or result data in here.
    this.logger.info(`${evt.action} ${evt.outcome ?? 'success'} user=${evt.user ?? '-'} target=${evt.target ?? '-'}`, {
      ...(doc as any),
      tags: ['tocharian_ai_audit'],
    });
    if (settings.auditToDataStream) {
      try {
        await this.ensureReady();
        await this.store.index({ index: this.dataStream, op_type: 'create', document: doc } as any);
      } catch (e: any) {
        this.logger.warn(`tocharian-ai: audit data stream write failed: ${e?.message}`);
      }
    }
  }

  async ensureReady() {
    if (this.dsReady) return;
    const writer = this.store;
    const name = `${this.dataStream}-template`;
    let current: number | undefined;
    try {
      const r: any = await writer.indices.getIndexTemplate({ name });
      current = r.index_templates?.[0]?.index_template?._meta?.version;
    } catch {
      current = undefined;
    }
    if (current !== TEMPLATE_VERSION) {
      await writer.indices.putIndexTemplate({
        name,
        index_patterns: [this.dataStream],
        data_stream: { hidden: true },
        priority: 200,
        _meta: { version: TEMPLATE_VERSION, managed_by: 'tocharian-ai' },
        template: {
          settings: { 'index.hidden': true, number_of_shards: 1, auto_expand_replicas: '0-1' },
          mappings: {
            dynamic: false,
            properties: {
              '@timestamp': { type: 'date' },
              event: { properties: { action: { type: 'keyword' }, outcome: { type: 'keyword' }, duration: { type: 'long' } } },
              user: { properties: { name: { type: 'keyword' } } },
              kibana: { properties: { space_id: { type: 'keyword' } } },
              tocharian_ai: {
                properties: {
                  conversation_id: { type: 'keyword' },
                  model: { type: 'keyword' },
                  mode: { type: 'keyword' },
                  question: { type: 'text' },
                  tool: { type: 'keyword' },
                  query: { type: 'text' },
                  target: { type: 'keyword' },
                  hits: { type: 'long' },
                  detail: { type: 'text' },
                  run_id: { type: 'keyword' },
                  duration_ms: { type: 'long' },
                  kind: { type: 'keyword' },
                  llm_calls: { type: 'long' },
                  queries: { type: 'long' },
                  datasets: { type: 'keyword' },
                  masked_values: { type: 'long' },
                  tokens: { properties: { input: { type: 'long' }, output: { type: 'long' }, total: { type: 'long' } } },
                  cost_usd: { type: 'double' },
                },
              },
            },
          },
        },
      } as any);
      // an existing data stream picks the new mapping up on its next backing index
      if (current !== undefined) {
        await writer.indices.rollover({ alias: this.dataStream } as any).catch(() => undefined);
      }
    }
    this.dsReady = true;
  }
}
