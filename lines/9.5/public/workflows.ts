/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Elastic Workflows: the "tocharian-ai.investigate" step in the workflow editor.
 */
export function registerWorkflowStep(workflowsExtensions: any): void {
  workflowsExtensions?.registerStepDefinition?.(() => import('./workflow_step').then((m) => m.investigateStepPublicDefinition as any));
}
