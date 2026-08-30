/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * One panel of an existing dashboard, rendered by Kibana's own dashboard: the real dashboard is
 * loaded (its controls, panel settings, references and saved query/filters included) with only the
 * asked panel, full width (see singlePanelOptions in compat.ts). Nothing is saved: session storage,
 * the URL and the global time picker are not touched. Clicks and brushes are taken over in
 * chart_events.ts, so they never reach Kibana's own filter actions.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { EuiText } from '@elastic/eui';
import { DashboardRenderer, type DashboardApi, type DashboardCreationOptions } from '@kbn/dashboard-plugin/public';
import type { Visual } from '../../common';
import { t } from '../services';
import { chartEvents, type ChartEvents } from '../chart_events';
import { singlePanelOptions } from '../compat';

export const DashboardPanel: React.FC<{ visual: Visual; timeRange: { from: string; to: string }; events?: ChartEvents }> = ({ visual, timeRange, events }) => {
  const [missing, setMissing] = useState(false);
  const apiRef = useRef<DashboardApi | null>(null);
  const eventsRef = useRef<ChartEvents | undefined>(events);
  eventsRef.current = events;
  const viewRef = useRef({ visual, timeRange });
  viewRef.current = { visual, timeRange };
  // one set of options per card: it holds what Kibana loaded between two of its calls
  const [options] = useState(() =>
    singlePanelOptions(
      () => ({ panelId: viewRef.current.visual.panelId, timeRange: viewRef.current.timeRange, query: viewRef.current.visual.query, filters: viewRef.current.visual.filters }),
      (found) => setMissing(!found)
    )
  );

  const getCreationOptions = useCallback(
    async (): Promise<DashboardCreationOptions> =>
      ({
        getInitialInput: options.getInitialInput,
        validateLoadedSavedObject: options.validateLoadedSavedObject,
        useSessionStorageIntegration: false,
        useUnifiedSearchIntegration: false,
        useSearchSessionsIntegration: false,
        isEmbeddedExternally: true,
      } as any),
    [options]
  );

  const onApiAvailable = useCallback(
    (api: DashboardApi) => {
      apiRef.current = api;
      chartEvents.addDashboard(api, () => eventsRef.current);
      options.applyView(api);
      // the window may have changed while the dashboard was loading
      (api as any).setTimeRange?.(viewRef.current.timeRange);
    },
    [options]
  );

  useEffect(() => {
    (apiRef.current as any)?.setTimeRange?.(timeRange);
  }, [timeRange]);

  return (
    <div className="tocharianAi__dashboardPanel" data-test-subj="tocharianAiDashboardPanel">
      {missing ? (
        <EuiText size="xs" color="subdued">
          {t('visual.panelMissing')}
        </EuiText>
      ) : null}
      <div style={missing ? { display: 'none' } : undefined}>
        <DashboardRenderer savedObjectId={visual.dashboard?.id} getCreationOptions={getCreationOptions} onApiAvailable={onApiAvailable} showPlainSpinner />
      </div>
    </div>
  );
};
