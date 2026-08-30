/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Elastic Workflows: registers the "tocharian-ai.investigate" step (durable start / poll steps
 * exist from Kibana 9.5 on).
 */
import type { Services } from './plugin';

export function registerWorkflowStep(workflowsExtensions: any, services: () => Services): void {
  workflowsExtensions?.registerStepDefinition?.(() => import('./workflow_step').then((m) => m.investigateStep(services) as any));
}
