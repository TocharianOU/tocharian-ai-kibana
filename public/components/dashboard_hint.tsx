/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Shown above the composer when the flyout opens on a dashboard: the server
 * re-runs the panels and reports noticeable changes; one click asks about them.
 */

import React, { useEffect, useState } from 'react';
import { EuiButtonEmpty, EuiFlexGroup, EuiFlexItem, EuiIcon, EuiLoadingSpinner, EuiPanel, EuiText, EuiToolTip } from '@elastic/eui';
import type { DashboardFinding, DashboardInsights, PageContext } from '../../common';
import { Api, t } from '../services';
import { ICONS } from '../icons';

const when = (f: DashboardFinding) => {
  if (!f.from) return '';
  const a = new Date(f.from);
  const b = f.to ? new Date(f.to) : undefined;
  const sameDay = b && a.toDateString() === b.toDateString();
  const d = (x: Date) => x.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return b && f.kind !== 'shift' ? `${d(a)}–${sameDay ? b.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : d(b)}` : d(a);
};

const num = (n?: number) => (typeof n === 'number' && isFinite(n) ? (Math.abs(n) >= 100 ? Math.round(n).toLocaleString() : String(Number(n.toFixed(2)))) : '-');

export function findingText(f: DashboardFinding): string {
  const usual = f.baseline ? t('dash.usual', { baseline: num(f.baseline) }) : '';
  return t(`dash.f.${f.kind}` as any, { panel: f.panel, series: f.series ? ` · ${f.series}` : '', value: num(f.value), baseline: num(f.baseline), usual, when: when(f) });
}

export const DashboardHint: React.FC<{ api: Api; ctx: PageContext; onAsk: (q: string) => void }> = ({ api, ctx, onAsk }) => {
  const [state, setState] = useState<{ loading: boolean; data?: DashboardInsights; error?: string }>({ loading: true });
  const id = ctx.dashboard?.id;
  const key = JSON.stringify([id, ctx.timeRange, ctx.query, ctx.filters, ctx.esqlVariables]);  // bounds change every second: not part of the key

  useEffect(() => {
    if (!id) return;
    let live = true;
    setState({ loading: true });
    api
      .dashboardInsights({ dashboardId: id, timeRange: ctx.timeRange, timeBounds: ctx.timeBounds, timeZone: ctx.timeZone, barTarget: ctx.barTarget, query: ctx.query, filters: ctx.filters, esqlVariables: ctx.esqlVariables })
      .then((data) => live && setState({ loading: false, data }))
      .catch((e) => live && setState({ loading: false, error: e?.body?.message ?? e?.message }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key]);

  if (!id) return null;
  if (state.loading) {
    return (
      <EuiText size="xs" color="subdued" style={{ marginBottom: 6 }}>
        <EuiLoadingSpinner size="s" /> {t('dash.checking')}
      </EuiText>
    );
  }
  if (state.error || !state.data) {
    return (
      <EuiToolTip content={state.error}>
        <EuiText size="xs" color="subdued" style={{ marginBottom: 6 }}>
          {t('dash.failed')}
        </EuiText>
      </EuiToolTip>
    );
  }
  const d = state.data;
  const checked = d.panels.filter((p) => p.status === 'ok').length;
  const skipped = d.panels.filter((p) => p.status !== 'ok');
  const skippedTip = skipped.length ? skipped.map((p) => `${p.title}: ${p.reason ?? p.status}`).join('\n') : undefined;
  if (!d.findings.length) {
    return (
      <EuiText size="xs" color="subdued" style={{ marginBottom: 6 }} data-test-subj="tocharianAiDashHint">
        <EuiIcon type={ICONS.ok} size="s" /> {t('dash.none', { n: checked })}
        {skipped.length ? (
          <EuiToolTip content={<span style={{ whiteSpace: 'pre-line' }}>{skippedTip}</span>}>
            <span> · {t('dash.skipped', { n: skipped.length })}</span>
          </EuiToolTip>
        ) : null}
      </EuiText>
    );
  }
  return (
    <EuiPanel paddingSize="s" color="warning" hasShadow={false} style={{ marginBottom: 8 }} data-test-subj="tocharianAiDashHint">
      <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiIcon type="visLine" />
        </EuiFlexItem>
        <EuiFlexItem>
          <EuiText size="xs">
            <strong>{t('dash.found', { n: d.findings.length })}</strong>
          </EuiText>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButtonEmpty size="xs" iconType="sparkles" onClick={() => onAsk(t('dash.explainPrompt'))}>
            {t('dash.explain')}
          </EuiButtonEmpty>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiText size="xs">
        <ul style={{ margin: '4px 0 0 0', paddingLeft: 18 }}>
          {d.findings.slice(0, 4).map((f, i) => (
            <li key={i} style={{ overflowWrap: 'anywhere' }}>
              {findingText(f)}
            </li>
          ))}
        </ul>
        {skipped.length ? (
          <EuiToolTip content={<span style={{ whiteSpace: 'pre-line' }}>{skippedTip}</span>}>
            <EuiText size="xs" color="subdued">
              {t('dash.skipped', { n: skipped.length })}
            </EuiText>
          </EuiToolTip>
        ) : null}
      </EuiText>
    </EuiPanel>
  );
};
