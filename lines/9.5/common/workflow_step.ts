/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Elastic Workflows step "tocharian-ai.investigate" (Kibana 9.x): asks Tocharian AI a question,
 * waits for the answer and hands it to the next steps. Shared by the server and the browser.
 */
import { z } from '@kbn/zod/v4';

export const INVESTIGATE_STEP_ID = 'tocharian-ai.investigate';
/** public HTTP API the step drives (same as for scripts and webhooks) */
export const INVESTIGATIONS_API = '/api/tocharian_ai/investigations';
/** chat page of an investigation, relative to the space */
export const investigationPath = (id: string) => `/app/tocharianAi/c/${encodeURIComponent(id)}`;

export const investigateInput = z.object({
  question: z.string().min(1).max(8000).describe('What to investigate, in plain language.'),
  data: z
    .unknown()
    .optional()
    .describe('Optional data for the question, e.g. the alert or event that started the workflow. Sent along as JSON.'),
  time_range: z
    .object({ from: z.string(), to: z.string() })
    .optional()
    .describe('Optional time range to look at: Kibana date math or ISO times, e.g. { from: "now-1h", to: "now" }. Fixed to absolute times when the step starts.'),
  model: z.string().max(64).optional().describe('Id of a saved model; the default model when left out.'),
  deep: z.boolean().optional().describe('Structured report with more steps (default true).'),
  investigation_id: z.string().optional().describe('Continue an earlier investigation (its id) instead of starting a new one.'),
});

const evidenceItem = z.object({
  id: z.string(),
  language: z.string().optional(),
  dataset: z.string().optional(),
  query: z.string().optional(),
  hits: z.number().optional(),
  purpose: z.string().optional(),
  time_filter: z.string().optional().describe('Time range added to the query, when the query had none of its own.'),
});

export const investigateOutput = z.object({
  id: z.string().describe('Investigation id; pass it as investigation_id to ask a follow-up.'),
  status: z.string(),
  answer: z.string().describe('The answer (Markdown).'),
  evidence: z.array(evidenceItem).describe('Queries the answer is based on.'),
  model: z.string().optional(),
  fallback: z.boolean().optional().describe('True when the fallback model finished the answer.'),
  pending_changes: z.number().describe('Proposed changes waiting for a person to confirm in Kibana.'),
  time_range: z
    .object({ from: z.string(), to: z.string() })
    .optional()
    .describe('The time_range input as absolute UTC times, fixed when the step started.'),
  url: z.string().describe('Link to the investigation in Kibana (full URL when server.publicBaseUrl is set, else a path).'),
  report: z.string().describe('The answer plus its evidence (each query) and the link: ready for a case, an e-mail or a chat message.'),
});

export type InvestigateInput = z.infer<typeof investigateInput>;
export type InvestigateOutput = z.infer<typeof investigateOutput>;

/** Answer plus an evidence appendix, so [E1]-style references still make sense outside Kibana. */
export function buildReport(answer: string, evidence: InvestigateOutput['evidence'], url: string, timeRange?: { from: string; to: string }): string {
  const parts = [answer.trim()];
  if (evidence.length || timeRange) parts.push('---');
  if (timeRange) parts.push(`**Time range** ${timeRange.from} → ${timeRange.to} (UTC)`);
  if (evidence.length) {
    parts.push(
      '**Evidence**',
      ...evidence.map((e) => {
        const head = `**${e.id}**${e.purpose ? ` ${e.purpose}` : ''} (${[e.language, e.dataset, e.hits !== undefined ? `${e.hits} rows` : '', e.time_filter ? `time ${e.time_filter}` : ''].filter(Boolean).join(', ')})`;
        return e.query ? `${head}\n\`\`\`\n${e.query}\n\`\`\`` : head;
      })
    );
  }
  parts.push(`Full investigation: ${url}`);
  return parts.join('\n\n');
}

/** Question text sent to the API: the question plus the workflow's data, kept under the API's 8000 characters. */
export function buildQuestion(input: InvestigateInput): string {
  if (input.data === undefined || input.data === null || input.data === '') return input.question;
  let json: string;
  try {
    json = typeof input.data === 'string' ? input.data : JSON.stringify(input.data, null, 1);
  } catch {
    json = String(input.data);
  }
  const head = `${input.question}\n\nData from the workflow:\n\`\`\`json\n`;
  const tail = '\n```';
  const room = 8000 - head.length - tail.length;
  if (room < 200) return input.question;
  return head + (json.length > room ? `${json.slice(0, room - 20)}\n…(truncated)` : json) + tail;
}

export const investigateDocs = {
  label: 'Tocharian AI: investigate',
  description: 'Ask Tocharian AI a question about your Elasticsearch data and use its evidence-backed answer in the next steps.',
  details:
    'Runs a read-only Tocharian AI investigation as the user the workflow runs as (their Elasticsearch privileges apply), ' +
    'with data masking, audit and the configured models. The step waits for the answer. ' +
    'Output: answer (Markdown), evidence (the queries used), id (for follow-ups) and url (open it in Kibana).',
  example: `## Investigate an alert and open a case
\`\`\`yaml
steps:
  - name: investigate
    type: ${INVESTIGATE_STEP_ID}
    with:
      question: "Why did this alert fire, and what is the likely cause?"
      data: "\${{ event }}"
      time_range: { from: "now-1h", to: "now" }
  - name: open_case
    type: kibana.createCase
    with:
      title: "AI investigation: \${{ event.rule.name }}"
      description: "\${{ steps.investigate.output.report }}"
      owner: cases
      tags: [tocharian-ai]
\`\`\``,
};
