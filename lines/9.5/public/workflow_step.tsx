/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Browser side of the Elastic Workflows step (label, icon, docs in the workflow editor).
 * Loaded on demand by the workflows app, so zod stays out of the main bundle.
 */
import React from 'react';
import { INVESTIGATE_STEP_ID, investigateDocs, investigateInput, investigateOutput } from '../common/workflow_step';
import { TocharianMark } from './components/logo';

const Icon: React.FC = () => <TocharianMark />;

export const investigateStepPublicDefinition = {
  id: INVESTIGATE_STEP_ID,
  inputSchema: investigateInput,
  outputSchema: investigateOutput,
  label: investigateDocs.label,
  description: investigateDocs.description,
  icon: Icon,
  documentation: { details: investigateDocs.details, examples: [investigateDocs.example] },
  // shown under "AI" in the editor's actions menu
  actionsMenuCatalog: 'ai',
};
